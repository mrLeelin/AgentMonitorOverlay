import { randomBytes, randomInt, randomUUID, X509Certificate } from "node:crypto";
import type { Server } from "node:https";
import { hostname } from "node:os";
import { z } from "zod";
import type { DeviceBotBinding, DeviceGrant, DevicePeer, DeviceState, DeviceResult, SessionItem } from "@amo-studio/protocol";
import { Feature } from "../../core/feature.js";
import { HostError } from "../../core/shared.js";
import { callPlugin, pluginEnabled } from "../../plugins/ports.js";
import type { RemoteIntent } from "../../plugins/remote.js";
import { StaticCredentialReader, WindowsCredentialReader } from "../../runtime/credentials.js";
import { discover } from "./discovery.js";
import { FocusWatch } from "./watch.js";
import { offerPhone } from "./install-code.js";
import { actionSchema, grantSchema, operate } from "./actions.js";
import { addresses, checkCode, DeviceError, exchange, fail, hash, listen, pinOf } from "./transport.js";

import { MobileState } from "./mobile.js";
import { botBinding, deviceSource, DeviceChannel, mayDeliver, validReturn, type DeviceContext } from "./chat.js";

const code = z.string().regex(/^\d{6}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const label = z.string().trim().min(1).max(50).regex(/^[^\p{C}]+$/u);
const pair = z.object({ name: label, code, digest });
const change = z.discriminatedUnion("op", [
  z.object({op:z.literal("shareWindow"),id:z.uuid(),ticket:z.uuid(),image:z.string().max(1500000).regex(/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/).optional()}),
  z.object({ op: z.literal("enable"), address: z.string() }),
  z.object({ op: z.enum(["disable", "invite", "cancel", "offer", "withdraw"]) }),
  z.object({ op: z.literal("allow"), id: z.uuid(), grant: grantSchema, personalConfirmed:z.boolean().optional(), check: z.string() }),
  z.object({ op: z.literal("edit"), id: z.uuid(), grant: grantSchema, personalConfirmed:z.boolean().optional() }),
  z.object({ op: z.literal("relocate"), id: z.uuid(), address:z.string() }),
  z.object({ op: z.enum(["forget", "revoke"]), id: z.uuid() }),
  z.object({ op: z.literal("pair"), address: z.string(), name: label, code, pin: digest.optional() }),
]);
type Trusted = DevicePeer & DeviceGrant & { digest: string; recent: string[]; confirmed?:string[]; generation?:string };
type Registry = { identity?: { id: string; cert: string }; trusted: Trusted[]; peers: (DevicePeer & { pin: string })[]; roleVersions?:Record<string,string> };
const DEVICES_KEY = "devices.direct.v1";

// Never forward the action object: it may contain files, approval answers, prompts or a screen capture.
function intent(action: z.infer<typeof actionSchema>): RemoteIntent {
  if (action.op === "desk") {
    const c = action.command;
    return { kind: "desk", op: c.type, answer: c.type === "item" && c.op === "answer",
      adopt: c.type === "suggestion" && c.op === "adopt", newChat: c.type === "botChat" && c.newChat };
  }
  if (action.op === "mobile") return { kind: "mobile", op: action.command.type };
  return { kind: "session", op: action.op, upload: action.op === "send" && !!action.upload,
    watch: action.op === "list" && !!action.focus && !!action.watch?.since };
}

export class DevicesFeature extends Feature<"config" | "sessions" | "tasks" | "attachments" | "topics" | "bots" | "orchestration" | "canvases"> {
  private readonly mobile=new MobileState();
  private readonly channels=new Map<string,DeviceChannel>();
  groupWork?:DeviceContext["work"];

  roleChanged(id:string) {
    const data=this.registry;
    if(!data.trusted.some(peer=>peer.mode==="personal"))return;
    (data.roleVersions??={})[id]=randomUUID();
    this.save(data);
  }

  canSendReturn(taskId:string,resultId:string,origin:{sessionId:string;source:{account:string;device:string}}) {
    const grant=this.registry.trusted.find(p=>p.id===origin.source.device);
    try {
      return !!(this.server && grant && pluginEnabled(this.store,"remote") &&
        validReturn(this.host,grant,origin.source,taskId,origin.sessionId,resultId));
    } catch {return false;}
  }

  botInput(binding:DeviceBotBinding,id:string,sessionId?:string) {
    const peer=this.registry.trusted.find(p=>p.id===binding.device);
    if(!peer || !this.server || !pluginEnabled(this.store,"remote") ||
       botBinding(this.host,peer,peer.id,id,binding.create,binding.organize).stamp!==binding.stamp)
      throw new HostError("read_only","设备授权或机器人配置已变化，首条消息未发送。");
    if(sessionId) return deviceSource(this.host,peer,peer.id,sessionId,false);
  }

  validateQueued(item:SessionItem) {
    if(item.type!=="user")return;
    if(!item.queuedFromDevice || !("direct" in item.queuedFromDevice)) {
      // A queued first message saved by an older Host has no pairing with which to validate a retry.
      if(item.queuedFromDevice || !item.id.startsWith("bot-chat:") || !this.store.db.prepare(
        "SELECT 1 FROM studio_bot_requests WHERE id=? AND session_id=? AND json_extract(data,'$.directOrigin')='device'"
      ).get(item.id.slice("bot-chat:".length),item.sessionId))return;
    }
    const id=item.queuedFromDevice?.device;
    const grant=this.registry.trusted.find(p=>p.id===id);
    try {
      if(this.server && grant && pluginEnabled(this.store,"remote") && mayDeliver(this.host,grant,item))return;
    } catch { /* A removed session, role or workspace also invalidates the old pairing. */ }
    const reason="设备授权、接收会话或模型已经变化，原消息未继续发送。请在设备上重新核对。";
    this.host.sessions.inbox.expire(item.id,reason);
    throw new HostError("read_only",reason);
  }
  reading(raw:unknown){
    const {session,item}=z.object({session:z.string().max(160),item:z.string().max(160).optional()}).parse(raw);
    const enabled=pluginEnabled(this.store,"remote")&&!!this.server&&this.registry.trusted.some(p=>p.rights.includes("reading"));
    return {enabled,spot:enabled?this.mobile.read(this.host,session,item,"desktop"):undefined};
  }
  private readonly windows = new WindowsCredentialReader("AmoStudio/direct/");
  private get vault() {
    const credentials = this.options.credentials;
    return credentials instanceof StaticCredentialReader ? credentials : this.windows;
  }
  private get testing() { return this.vault instanceof StaticCredentialReader; }
  private stopDiscovery?:()=>void;
  private watch?:FocusWatch;
  private server?: Server;
  private pending?: NonNullable<DeviceState["pending"]> & { digest: string; check: string };
  private invitation?: DeviceState["invitation"];
  private offer?: Awaited<ReturnType<typeof offerPhone>>;
  private attempts = 0;
  private busy = false;
  private epoch = 0;
  private lifetime = new AbortController();
  private requireEnabled(signal: AbortSignal) {
    if (signal.aborted || !pluginEnabled(this.store, "remote")) throw new HostError("read_only", "远程控制插件已停用，请先在插件管理中启用。");
  }
  private get registry(): Registry { return JSON.parse(this.store.getKv(DEVICES_KEY)?.value ?? '{"trusted":[],"peers":[]}'); }
  private save(data: Registry) { this.store.setKv(DEVICES_KEY, JSON.stringify(data)); }
  private get address() {
    const addr = this.server?.address();
    return addr && typeof addr !== "string" ? addr.address + ":" + addr.port : undefined;
  }
  private expire() {
    if (this.pending && Date.now() >= this.pending.expires) this.pending = undefined;
    if (this.invitation && Date.now() >= this.invitation.expires) this.invitation = undefined;
  }
  state(): DeviceState {
    this.expire();
    const data = this.registry;
    const pending = this.pending;
    return { screenRequests:this.mobile.requests(), name: hostname(), address: this.address, addresses: this.testing ? ["127.0.0.1"] : addresses(), invitation: this.invitation, offer:this.offer?.state(),
      pending: pending && { id: pending.id, name: pending.name, address: pending.address, expires: pending.expires },
      trusted: data.trusted.map(({ digest, recent, confirmed, generation, ...peer }) => peer), peers: data.peers.map(({ pin, ...peer }) => peer) };
  }
  stop() {
    // Plugin retirement also cancels outgoing commands, unlike closing only the local listener.
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.disconnect();
  }
  private disconnect() {
    this.mobile.clear();
    this.channels.clear();
    this.epoch++;
    this.stopDiscovery?.();this.stopDiscovery=undefined;
    this.watch?.close();this.watch=undefined;
    this.offer?.close(); this.offer=undefined;
    this.pending = this.invitation = undefined;
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = undefined;
  }
  private async enable(ip: string) {
    if (this.server || !this.state().addresses.includes(ip)) return fail("请选择这台电脑的内网地址");
    const epoch = this.epoch;
    const data = this.registry;
    if (data.identity && Date.parse(new X509Certificate(data.identity.cert).validTo) <= Date.now()) {
      // Never keep previous grants if the identity pinned by a client expires.
      data.identity = undefined;
      data.trusted = [];
    }
    if (!data.identity) {
      const { generate } = await import("selfsigned");
      const pem = await generate([{ name: "commonName", value: "Studio Direct" }], { keyType: "ec", curve: "P-256", algorithm: "sha256", notAfterDate: new Date(Date.now() + 730 * 86400000) });
      if (epoch !== this.epoch) return;
      const id = randomUUID();
      this.vault.write(id, pem.private);
      data.identity = { id, cert: pem.cert };
      this.save(data);
    }
    const secret = this.vault.read(data.identity.id);
    if (!secret) return fail("未找到这台电脑的设备密钥，请使用原 Windows 账户");
    const server = await listen(ip, this.testing ? 0 : 47862, data.identity.cert, secret, async (...args) => {
      if (epoch !== this.epoch || !this.server || !pluginEnabled(this.store, "remote")) throw new DeviceError("设备连接已关闭");
      return this.receive(...args);
    }).catch(() => fail("无法开启连接，请检查内网地址和端口 47862"));
    if (epoch !== this.epoch) { server.close(); return; }
    this.server = server;
    this.watch=new FocusWatch(this.host);
    if(!this.testing)this.stopDiscovery=discover(ip,pinOf(data.identity.cert));
  }
  private validateGrant(g: DeviceGrant, confirmed?:boolean) {
    if (g.mode==="personal") {
      if(confirmed!==true) return fail("请在电脑上确认允许这台设备访问当前和未来的项目、专题与机器人");
      return;
    }
    if(g.rights.some(r=>["dispatch","configureBots","reviewWork","board","organize"].includes(r))) return fail("此权限需要在电脑上确认「我的设备」");
    for (const id of [g.workspaceId, ...g.extraWorkspaces ?? []]) if (this.requireLiveWorkspace(id).builtin) return fail("请选择普通项目");
    for (const id of [g.profileId, ...g.extraProfiles ?? []]) if (this.requireProfile(id).hidden) return fail("请选择可用模型");
  }
  async configure(raw: unknown) {
    const { signal } = this.lifetime;
    this.requireEnabled(signal);
    const parsed = change.safeParse(raw);
    if (!parsed.success) return fail("请检查配对码、地址和设备名称");
    if (this.busy) return fail("正在处理设备请求，请稍候");
    this.busy = true;
    const c = parsed.data;
    try {
      this.expire();
      // Closing, forgetting and revoking must remain available even if the worker has faulted.
      const op = c.op;
      if (op === "enable" || op === "offer" || op === "invite" || op === "pair" || op === "relocate") {
        const status = await callPlugin(this.store, "remote", "remote.link", () => ({
          op, listening: !!this.address, pairing: !!this.invitation || !!this.pending,
        }));
        this.requireEnabled(signal);
        if (status === "listening") return fail("这台电脑已开启连接");
        if (status === "offline") return fail("请先开启连接");
        if (status === "pairing") return fail("请先完成当前配对");
      }
      const data = this.registry;
      if(c.op==="edit"||c.op==="revoke"){this.mobile.forget(c.id);this.channels.delete(c.id);}
      switch (c.op) {
        case "shareWindow":{
          if(!data.trusted.some(t=>t.id===c.id&&t.rights.includes("screen")))return fail("设备未获截图授权");
          this.mobile.share(c.id,c.ticket,c.image);
          break;
        }
        case "enable": await this.enable(c.address); break;
        case "disable": this.disconnect(); break;
        case "offer": {
          const address=this.address;
          if(!address || this.invitation || this.pending)return fail("请先开启连接并完成当前配对");
          const epoch=this.epoch;
          this.offer?.close();
          const next=await offerPhone(address.split(":")[0]!,signal);
          if(this.epoch!==epoch) next.close(); else this.offer=next;
          break;
        }
        case "withdraw": this.offer?.close();this.offer=undefined;break;
        case "invite": {
          this.offer?.close();this.offer=undefined;
          if (!this.address || !data.identity) return fail("请先开启连接");
          this.pending = undefined;
          const code = randomInt(1000000).toString().padStart(6, "0");
          const link = "amo-studio://pair/" + this.address + "/" + pinOf(data.identity.cert) + "/" + code;
          this.invitation = { link, code, expires: Date.now() + 120000 };
          this.attempts = 0;
          break;
        }
        case "cancel": this.invitation = this.pending = undefined; break;
        case "allow": {
          const p = this.pending;
          if (!p || p.id !== c.id || p.check !== c.check.trim().toUpperCase()) return fail("校验码不符或请求已过期");
          this.validateGrant(c.grant,c.personalConfirmed);
          const { expires, ...peer } = p;
          data.trusted.push({ ...peer, ...c.grant, recent: [], generation:randomUUID() });
          this.save(data);
          this.pending = undefined;
          break;
        }
        case "edit": {
          this.validateGrant(c.grant,c.personalConfirmed);
          const current = data.trusted.find(t => t.id === c.id);
          if (!current) return fail("授权已被撤销");
          // Replace all optional scopes, including when the user removes the last extra project.
          Object.assign(current, { mode:"selected", extraProfiles: [], extraWorkspaces: [], confirmed:[], generation:randomUUID() }, c.grant);
          this.save(data);
          break;
        }
        case "revoke":
          data.trusted = data.trusted.filter(t => t.id !== c.id);
          this.save(data);
          break;
        case "pair": {
          const secret = randomBytes(32).toString("hex");
          const id = randomUUID();
          const digest = hash(secret);
          const { value, pin } = await exchange(c.address, c.pin, { name: c.name, code: c.code, digest }, undefined, this.testing, signal);
          this.requireEnabled(signal);
          const name = z.object({ name: label }).parse(value).name;
          const current = this.registry;
          this.vault.write(id, secret);
          current.peers.unshift({ id, name, address: c.address, check: checkCode(pin, digest), pin });
          this.save(current);
          break;
        }
        case "relocate": {
          const peer=data.peers.find(t=>t.id===c.id);
          const secret=peer&&this.vault.read(peer.id);
          if(!peer||!secret)return fail("请先配对电脑");
          await exchange(c.address,peer.pin,{op:"list"},secret,this.testing,signal);
          this.requireEnabled(signal);
          const current=this.registry;
          const verified=current.peers.find(t=>t.id===c.id);
          if(!verified)return fail("设备已移除");
          verified.address=c.address;
          this.save(current);
          break;
        }
        case "forget":
          if (data.peers.some(t => t.id === c.id)) this.vault.remove(c.id);
          data.peers = data.peers.filter(t => t.id !== c.id);
          this.save(data);
          break;
      }
      this.requireEnabled(signal);
      return this.state();
    } catch (error) {
      if (error instanceof HostError) throw error;
      return fail("设备配置失败，请检查 Windows 凭据管理器和设备信息");
    } finally { this.busy = false; }
  }

  private async receive(pairing: boolean, address: string, token: string, raw: unknown) {
    this.expire();
    const data = this.registry;
    if (pairing) {
      const req = pair.safeParse(raw);
      if (!this.invitation || !req.success || this.invitation.code !== req.data.code || !data.identity) {
        if (++this.attempts >= 5) this.invitation = undefined;
        throw new DeviceError("配对码错误或已过期");
      }
      this.invitation = undefined;
      const { name, digest } = req.data;
      this.pending = { id: randomUUID(), address, name, digest, check: checkCode(pinOf(data.identity.cert), digest), expires: Date.now() + 180000 };
      return { name: hostname() };
    }
    if (!token) throw new DeviceError("未授权");
    const digest = hash(token);
    if (this.pending?.digest === digest) throw new DeviceError("请在电脑上核对校验码并授权");
    const peer = data.trusted.find(t => t.digest === digest);
    if (!peer) throw new DeviceError("设备未授权或已撤销，请重新配对");
    // Looking up a provider's model catalog can take seconds. Recheck the current authorization before
    // dispatching any deferred write, and never replace a newer registry with an old snapshot.
    const epoch=this.epoch;
    const scope=({recent,confirmed,...g}:Trusted)=>JSON.stringify(g);
    const check=()=>{
      if(epoch!==this.epoch || !pluginEnabled(this.store, "remote"))throw new DeviceError("设备连接已关闭");
      const current=this.registry;
      const active=current.trusted.find(t=>t.digest===digest);
      if(!active||scope(active)!==scope(peer))throw new DeviceError("设备授权已变化，请刷新");
      return {current,active};
    };
    const request=actionSchema.parse(raw);
    const plan = await callPlugin(this.store, "remote", "remote.command", () => {
      check();
      return intent(request);
    });
    check();
    if (plan.personal && peer.mode !== "personal") throw new DeviceError("这项操作需要在电脑的设备连接中确认「我的设备」");
    const checkRights = () => {
      if (!plan.required.every(right => peer.rights.includes(right))) throw new DeviceError("电脑未授权这项操作");
    };
    // Session writes check visibility first so a read-only child still reports its specific restriction.
    if (!("requestId" in request) || request.op === "desk") checkRights();
    if(plan.watch && request.op==="list"&&request.focus&&request.watch?.since){
      await this.watch?.wait(request.watch.since);
      check();
    }
    let submitted:string|undefined;
    const channel=this.channels.get(peer.id)??new DeviceChannel();
    this.channels.set(peer.id,channel);
    const context:DeviceContext={channel,work:this.groupWork,
      bot:(id,create,organize)=>botBinding(this.host,peer,peer.id,id,create,organize),
      source:id=>deviceSource(this.host,peer,peer.id,id,false),check:()=>{
      check();
      checkRights();
      if(this.channels.get(peer.id)!==channel)throw new DeviceError("设备授权已变化，请刷新");
    }};
    const response=await operate(this.host, peer, hostname(), request, requestId => {
      const {current,active}=check();
      checkRights();
      if(active.recent.includes(requestId)) throw new DeviceError("操作已提交，请刷新确认");
      submitted=requestId;
      active.recent=[requestId,...active.recent.slice(0,127)];
      this.save(current);
    },peer.confirmed,this.mobile,peer.id,context);
    // Reserve before dispatch to prevent replay. Only successful writes get a receipt.
    const {current,active}=check();
    if(submitted&&active.recent.includes(submitted)){
      active.confirmed=[submitted,...(active.confirmed??[]).filter(id=>active.recent.includes(id))];
      this.save(current);
    }
    return response;
  }
  async command(raw: unknown): Promise<DeviceResult> {
    const { signal } = this.lifetime;
    this.requireEnabled(signal);
    const input = z.object({ id: z.uuid(), action: actionSchema }).safeParse(raw);
    if (!input.success) return fail("请检查操作内容");
    const plan = await callPlugin(this.store, "remote", "remote.command", () => intent(input.data.action));
    this.requireEnabled(signal);
    const peer = this.registry.peers.find(p => p.id === input.data.id);
    const secret = peer && this.vault.read(peer.id);
    if (!peer || !secret) return fail("请先配对电脑");
    const action = input.data.action;
    const outgoing = action.op === "list" && !plan.watch ? { ...action, watch: undefined } : action;
    const response = await exchange(peer.address, peer.pin, outgoing, secret, this.testing, signal);
    this.requireEnabled(signal);
    return response.value as DeviceResult;
  }
}
