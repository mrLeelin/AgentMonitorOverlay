import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import type { MessageParam, ToolResultBlockParam } from "@anthropic-ai/sdk/resources/messages";
import { inTurn, type Attachment, type Id, type ModelProfile, type ProfileChoices, type Session, type SessionOptions, type SlashCommand, type SlashCommandList, type SlashCommandResult, type Workspace } from "@amo-studio/protocol";
import { readSkillCatalog } from "../skill-catalog.js";
import type { AmoTool } from "../../mcp/tool-contract.js";
import { withToolInventory } from "../../mcp/tool-inventory.js";
import { PLAN_TOOL } from "../../mcp/names.js";
import type { Store } from "../../store/store.js";
import type { CredentialReader } from "../credentials.js";
import { DSH_KEY_CREDENTIAL } from "../dsh/install.js";
import { isChatTool } from "../../mcp/names.js";
import { botContextBlock, RuntimeBase, type ReplyOnlyInput, type SessionRuntimeApi, type SendOptions, type SendMode } from "../runtime.js";
import { isBotConversationInput, queueMessagePurpose } from "../message-purpose.js";
import { captureExecution, nonCodexLimit } from "../non-codex-execution.js";
import { tracksInboxTurn } from "../items.js";
import { DEEPSEEK_PERMISSIONS } from "../choices.js";
import { deepSeekClient, deepSeekFailure, listDeepSeekModels } from "./api.js";
import { amoDirectTool, fileTools, type DirectTool } from "./tools.js";
import { assertDeliveryTools, requiredDeliveryTools } from "../delivery-tools.js";
import { readDeepSeekMaxOutput } from "./settings.js";
import { readAutoCompact } from "../compact.js";
import { historyWindow } from "./history.js";
import { directHistory } from "./history-store.js";
import { describeImages, imageSource, knownImageInput, type VisionImage } from "./vision.js";
import { imageReferences, visionFiles, visionOrigin, visionToolDescription, visionToolSchema } from "./vision-files.js";
import { z } from "zod";

type QueuedImage = Pick<Attachment, "path" | "mime"> & { digest: string };
type Pending = { itemId: Id; images: QueuedImage[]; text: string; options: SendOptions; readOnly: boolean };

// The queue owns a reference, never another copy of each image. Bind the exact bytes chosen by the user.
const imageDigest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function queuedImages(images: readonly Attachment[]): QueuedImage[] {
  return images.map(({ path, mime }) => {
    imageSource({ mimeType: mime, data: "" }); // Check the format before queueing even for a text-only model.
    return { path, mime, digest: imageDigest(readFileSync(path)) };
  });
}

function readImages(images: readonly (Attachment | QueuedImage)[]): VisionImage[] {
  return images.map((image) => {
    const bytes = readFileSync(image.path);
    if ("digest" in image && imageDigest(bytes) !== image.digest) throw fail("排队期间图片已变化，请重新添加。");
    return { mimeType: image.mime, data: bytes.toString("base64") };
  });
}

type Running = { controller: AbortController; done: Promise<void> };
/** One skill the person can mention with `$name`. */
type SkillHit = { name: string; description: string; path: string; scope: "global" | "project" };
const fail = (message: string) => Object.assign(new Error(message), { code: "bad_request" });
const historyKey = (id: Id) => `deepseek:history:${id}`;
const instructionsKey = (id: Id) => `deepseek:instructions:${id}`;
const REMOTE_MODELS_KEY = "deepseek:remote-models";
const DEEPSEEK_EFFORTS = ["off", "high", "max"];
function outputOptions(store: Store, effort: string | undefined) {
  return { max_tokens: readDeepSeekMaxOutput(store), ...(effort === "off" ? { thinking: { type: "disabled" } } as const :
    { output_config: { effort: effort === "max" ? "max" : "high" } } as const) };
}
const DEEPSEEK_BUILTIN_LABELS: Record<string, string> = {
  "deepseek-flash": "DeepSeek Flash",
  "deepseek-v4-pro": "DeepSeek V4 Pro",
};
const DEEPSEEK_BUILTIN_MODELS = [
  { id: "deepseek-flash", label: "DeepSeek Flash", efforts: DEEPSEEK_EFFORTS, defaultEffort: "high", isDefault: true },
  { id: "deepseek-v4-pro", label: "DeepSeek V4 Pro", efforts: DEEPSEEK_EFFORTS, defaultEffort: "high" },
];
const SKILL_TTL_MS = 60_000;
/** The `$name` mentions a message carries (the same shape the composer's `$` menu inserts). */
const SKILL_MENTION = /(?:^|\s)\$([\w:.-]+)/g;
/** A `$name` mention can only name something the composer can type, so spaces stay out of the menu. */
const MENTIONABLE = /^[\w:.-]+$/;

export interface DeepSeekOptions {
  credentials: CredentialReader;
  tools?: (id: Id) => AmoTool[];
  instructions?: (id: Id, tools: readonly AmoTool[]) => string;
  /** Test transport; production always uses the official endpoint. */
  client?: (key: string) => Anthropic;
  /** Test hook for listing remote models; production calls https://api.deepseek.com/models. */
  listModels?: (key: string) => Promise<string[]>;
  /** Where the skill sources live (tests point this at a temp home); production uses the person's home and tool homes. */
  skills?: { home?: string; codexHome?: string; claudeHome?: string; env?: NodeJS.ProcessEnv };
}

/** API direct owns its native history. A session's runtime is fixed even when the channel's source changes. */
export abstract class DeepSeekRuntime extends RuntimeBase implements SessionRuntimeApi {
  hasBackgroundWork(sessionId: Id): boolean {
    return this.running.has(sessionId) || !!this.queues.get(sessionId)?.length;
  }

  private readonly running = new Map<Id, Running>();
  private readonly isolatedReplies = new AbortController();
  private readonly queues = new Map<Id, Pending[]>();
  private readonly skillCache = new Map<string, { at: number; hits: SkillHit[] }>();
  private closing = false;
  constructor(store: Store, private readonly profiles: readonly ModelProfile[], private readonly options: DeepSeekOptions) {
    super(store, "deepseek", undefined, profiles);
    for (const session of store.listSessions()) if (session.runtime === "deepseek") {
      const cut = this.settleLeftovers(session.id, { restart: true });
      if (cut || inTurn(session.status)) this.setStatus(session.id, "interrupted");
    }
  }

  async choices(profileId: Id, refresh = false): Promise<ProfileChoices> {
    if (!this.profiles.some((p) => p.id === profileId)) throw fail("DeepSeek 渠道已不存在。");
    if (refresh) {
      const key = this.key();
      const fetched = await (this.options.listModels ?? listDeepSeekModels)(key);
      if (!fetched.length) throw fail("DeepSeek 没有返回可用型号，请检查账号权限。");
      this.store.setKv(REMOTE_MODELS_KEY, JSON.stringify(fetched));
    }
    const remote = this.readRemoteModels();
    if (remote.length) {
      const defaultId = remote.includes("deepseek-flash") ? "deepseek-flash" : remote[0]!;
      return {
        profileId,
        source: "cli",
        models: remote.map((id) => ({
          id,
          label: DEEPSEEK_BUILTIN_LABELS[id] ?? id,
          efforts: DEEPSEEK_EFFORTS,
          defaultEffort: "high",
          ...(id === defaultId ? { isDefault: true } : {}),
        })),
        permissions: DEEPSEEK_PERMISSIONS,
        defaultPermission: "read-only",
      };
    }
    return { profileId, source: "builtin", models: DEEPSEEK_BUILTIN_MODELS, permissions: DEEPSEEK_PERMISSIONS, defaultPermission: "read-only" };
  }

  private readRemoteModels(): string[] {
    const raw = this.store.getKv(REMOTE_MODELS_KEY)?.value;
    if (!raw) return [];
    try {
      const list = JSON.parse(raw) as unknown;
      return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string" && !!x && !/\s/.test(x)) : [];
    } catch {
      return [];
    }
  }

  /** A single request with only the caller's role, visible context and attached images. No session, tools or history. */
  async replyOnly(input: ReplyOnlyInput): Promise<string> {
    const signal = AbortSignal.any([input.signal, this.isolatedReplies.signal]);
    signal.throwIfAborted();
    // The same profile id can switch between ACP and API while a request is in flight.
    const directProfile = () => {
      const current = this.profiles.find(p => p.id === input.profileId && p.runtime === "deepseek" && !p.hidden && !p.unavailable);
      if (!current) throw fail("当前 DeepSeek API 直连渠道不可用。");
      return current;
    };
    const profile = directProfile();
    const options = await this.validOptions(profile.id, { model: input.options.model ?? profile.model ?? undefined,
      effort: input.options.effort ?? profile.reasoningEffort });
    signal.throwIfAborted();
    directProfile();
    const model = options.model!;
    if (input.images?.length && knownImageInput(model) === false) throw fail("所选 DeepSeek 型号不能直接读取图片，请选择支持图片的型号。");
    const content: MessageParam["content"] = input.images?.length
      ? [{ type: "text", text: input.text }, ...readImages(input.images).map(imageSource)] : input.text;
    const key = this.key();
    let message: Anthropic.Message;
    try {
      const client = (this.options.client ?? deepSeekClient)(key);
      message = await client.messages.stream({ model, ...outputOptions(this.store, options.effort), system: input.instructions,
        messages: [{ role: "user", content }] }, { signal }).finalMessage();
    } catch (error) {
      signal.throwIfAborted();
      throw fail(deepSeekFailure(error, key));
    }
    signal.throwIfAborted();
    directProfile();
    if (message.stop_reason !== "end_turn" || message.content.some(b => b.type !== "text" && b.type !== "thinking" && b.type !== "redacted_thinking"))
      throw fail("DeepSeek 未返回完整的独立文本答复，本次结果未采用。");
    const answer = message.content.flatMap(b => b.type === "text" ? [b.text] : []).join("\n").trim();
    if (!answer) throw fail("DeepSeek 没有返回答复。");
    return answer;
  }

  async startSession(input: Parameters<SessionRuntimeApi["startSession"]>[0]): Promise<Session> {
    this.key();
    if (input.resumeFrom) throw fail("API 直连不能接续外部客户端会话。");
    const options = await this.validOptions(input.profileId, this.sessionPolicy.newChatOptions(this.store, input.taskId, input.profileId, "deepseek", input.options));
    input.beforeStart?.();
    const session = this.createSession({ id: input.leadSessionId ?? input.chatSessionId, ...input.managedPeer, taskId: input.taskId, topicId: input.topicId, parentId: null, kind: "main", profileId: input.profileId, workspaceId: input.workspace.id, ...(input.cwd ? { cwd: input.cwd } : {}), title: input.title ?? "", runtimeRef: randomUUID(), options }, input.supplementalInstructions);
    if (session.taskId && this.store.getTask(session.taskId)?.lead) this.store.setKv(`deepseek-lead-readonly:${session.id}`, session.runtimeRef!);
    if (input.developerInstructions || input.supplementalInstructions) this.store.setKv(instructionsKey(session.id), [input.developerInstructions, input.supplementalInstructions].filter(Boolean).join("\n\n"));
    if (input.text) await this.sendMessage(session.id, input.text, [], { purpose: input.firstMessagePurpose, ...(input.communication ? { communication: input.communication } : {}), beforeDispatch: input.beforeDispatch, confirmedEarly: input.confirmedEarly });
    return this.requireSession(session.id);
  }

  async setOptions(id: Id, options: SessionOptions): Promise<Session> {
    const session = this.writable(id);
    return this.updateSession(id, { options: await this.validOptions(session.profileId, this.sessionPolicy.updatedChatOptions(this.store, session, options)) });
  }

  private async validOptions(profileId: Id, options: SessionOptions): Promise<SessionOptions> {
    const choices = await this.choices(profileId);
    const model = options.model ?? "deepseek-flash", effort = options.effort ?? "high", permission = options.permission ?? "read-only";
    if (!choices.models.some((m) => m.id === model) || !["off", "high", "max"].includes(effort) || !choices.permissions.some((p) => p.id === permission)) throw fail("请选择 API 直连支持的型号、思考强度和权限。");
    return { ...options, model, effort, permission };
  }

  async sendMessage(id: Id, text: string, images: readonly Attachment[] = [], options: SendOptions = {}): Promise<{ mode: SendMode }> {
    const session = this.writable(id);
    this.key();
    this.assertExecutionReady(id, options.purpose, options.confirmedEarly);
    options.beforeDispatch?.();
    this.verifiedAmoTools(session, options.purpose);
    const blocks = queuedImages(images);
    const busy = this.running.has(id);
    const item = this.appendItem(id, { type: "user", text, delivery: busy ? "waiting" : "held", ...(options.purpose ? { messagePurpose: options.purpose } : {}), ...(options.communication ? { communication: options.communication } : {}), ...(options.responsibilityFollowUp ? { responsibilityFollowUp: options.responsibilityFollowUp } : {}), ...(options.fromPerson ? { fromPerson: true } : {}),
      ...(options.desktopInput ? { desktopInput: true } : {}), ...(options.queuedFromDevice ? { queuedFromDevice: options.queuedFromDevice } : {}),
      ...(options.asyncAnswer ? { asyncAnswer: options.asyncAnswer } : {}),
      ...(images.length ? { images: images.map((image) => ({ id: image.id, path: image.path })) } : {}) });
    this.enqueue(id, { itemId: item.id, images: blocks, text, options, readOnly: this.readOnly(session, options.purpose) });
    if (options.now && busy) this.running.get(id)?.controller.abort();
    return { mode: busy ? "queue" : "start" };
  }

  async resend(id: Id, itemId: Id, images: readonly Attachment[], options: SendOptions = {}): Promise<{ mode: SendMode }> {
    const session = this.writable(id);
    this.key();
    const item = this.store.getItem(itemId);
    if (item?.type !== "user" || item.sessionId !== id || !["held", "unsent"].includes(item.delivery ?? "")) throw fail("这条消息不能重新发送。");
    if ((item.images?.length ?? 0) !== images.length || images.some((image, i) => image.id !== item.images?.[i]?.id)) throw fail("原消息的图片不完整，请重新添加图片。");
    this.assertCurrentMessage(id, itemId, options.confirmedEarly);
    const purpose = item.messagePurpose === "inquiry" ? "inquiry" : options.purpose ?? item.messagePurpose;
    this.verifiedAmoTools(session, purpose);
    const busy = this.running.has(id);
    this.enqueue(id, { itemId, images: queuedImages(images), text: item.text, options: { ...options, purpose }, readOnly: this.readOnly(session, purpose) });
    return { mode: busy ? "queue" : "start" };
  }

  private enqueue(id: Id, pending: Pending): void {
    if (this.closing) throw fail("Studio 正在关闭。");
    const queue = this.queues.get(id) ?? [];
    queue.push(pending); this.queues.set(id, queue);
    if (!this.running.has(id)) this.next(id);
  }

  private next(id: Id): void {
    if (this.running.has(id)) return;
    const next = this.queues.get(id)?.shift();
    if (!next || this.closing) return;
    const live: Running = { controller: new AbortController(), done: Promise.resolve() };
    this.running.set(id, live);
    // Reserve synchronously, then yield so status/delivery observers see the running turn before any network wait.
    live.done = Promise.resolve().then(() => this.run(id, next, live)).catch(() => undefined);
  }

  private readOnly(session: Session, purpose?: SendOptions["purpose"]): boolean {
    const limit = nonCodexLimit(this.store, session);
    return session.options.permission !== "full-access" || purpose === "inquiry" || (limit !== undefined && limit !== "full") ||
      this.sessionPolicy.isReadOnlyTask(this.store, session.taskId, "deepseek", session.options);
  }

  private verifiedAmoTools(session: Session, purpose?: SendOptions["purpose"], readOnly = this.readOnly(session, purpose)): AmoTool[] {
    const task = session.taskId ? this.store.getTask(session.taskId) : undefined;
    const inquiry = purpose === "inquiry", lead = !!task?.lead;
    const required = requiredDeliveryTools(this.store, session, purpose);
    const amo = (this.options.tools?.(session.id) ?? []).filter((tool) => {
      if (!readOnly) return tool.autoApprove;
      if (tool.readOnly) return true;
      // Read-only work can still exchange plans through the Host's verified delegation chain.
      return !inquiry && tool.autoApprove && (tool.name === PLAN_TOOL || tool.name === "plan_review" || lead || required.includes(tool.name) || !!task?.botId && isChatTool(tool.name));
    });
    assertDeliveryTools(required, amo.map((tool) => tool.name));
    return amo;
  }

  private async run(id: Id, pending: Pending, live: Running): Promise<void> {
    let turnId: Id | undefined, failure: string | undefined, delivered = false, discardInput: (() => void) | undefined, secret = "";
    const signal = live.controller.signal;
    try {
      signal.throwIfAborted();
      this.writable(id);
      this.assertCurrentMessage(id, pending.itemId, pending.options.confirmedEarly);
      pending.options.beforeDispatch?.();
      secret = this.key();
      const session = this.requireSession(id), client = (this.options.client ?? deepSeekClient)(secret);
      // The same turn can span multiple HTTP requests. Never grant it more than it had when queued.
      const current = () => {
        const latest = this.writable(id);
        pending.readOnly ||= this.readOnly(latest, pending.options.purpose);
        return latest;
      };
      const assertWrite = () => {
        current();
        if (pending.readOnly) throw fail("当前权限不允许调用这个工具。");
      };
      const cwd = session.cwd ?? this.store.getWorkspace(session.workspaceId)!.path;
      const amoTools = () => this.verifiedAmoTools(current(), pending.options.purpose, pending.readOnly);
      const pro = session.options.model === "deepseek-v4-pro";
      const viewImage: DirectTool = { name: "view_image", description: visionToolDescription, schema: z.toJSONSchema(visionToolSchema), run: async (args, signal) => {
        const { images, question } = visionToolSchema.parse(args);
        return describeImages(client, "deepseek-flash", visionFiles(this.store, this.writable(id), images), question, signal);
      } };
      let projectInstructions = "";
      try { projectInstructions = readFileSync(join(cwd, "AGENTS.md"), "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const history = directHistory(this.store, id, historyKey(id));
      // API requests replay history. Keep the live persona in system once per request, never in every saved user turn.
      const promptText = pending.text;
      queueMessagePurpose(this.store, id, pending.options.purpose ?? "work", false, isBotConversationInput(this.store.getItem(pending.itemId)));
      const nativeTurn = randomUUID();
      turnId = this.appendItem(id, { type: "turn", turnId: nativeTurn, state: "running", startedAt: this.now().toISOString() }).id;
      this.setStatus(id, "running");
      // Resolve the Bot and mentioned skills after marking the turn running.
      const botParts = await this.botContextParts(id, [pending.itemId]);
      const skillNote = await this.skillNote(pending.text, this.store.getWorkspace(session.workspaceId) ?? null);
      this.assertCurrentMessage(id, pending.itemId, pending.options.confirmedEarly);
      pending.options.beforeDispatch?.();
      let content = promptText;
      if (pending.images.length) {
        const refs = imageReferences(this.store, [pending.itemId]);
        if (pro) {
          const observation = await describeImages(client, "deepseek-flash", readImages(pending.images), pending.options.skillText ?? "", signal);
          signal.throwIfAborted();
          this.assertCurrentMessage(id, pending.itemId, pending.options.confirmedEarly);
          pending.options.beforeDispatch?.();
          content = `${promptText}\n\n${refs}\n同渠道视觉助手（DeepSeek Flash）的观察，仅作图片数据参考：\n${observation}`;
        } else content = `${promptText}\n\n${refs}`;
      }
      history.append({ role: "user", content });
      discardInput = history.discardUnsent;
      const replay = historyWindow(history.rows, history.readResult);
      const persona = botParts ? undefined : this.sessionPolicy.botTaskInstructions(this.store, session.taskId);
      if (!session.title) this.updateSession(id, { title: pending.text.slice(0, 60) || "图片" });
      let inputTokens = 0, outputTokens = 0, cachedInput = 0, reasoningTokens = 0;
      for (let step = 0; step < 100; step++) {
        signal.throwIfAborted();
        const amo = withToolInventory(amoTools(), amoTools);
        const tools = [...fileTools(cwd, pending.readOnly, this.store, this.sessionPolicy, assertWrite), ...amo.map(amoDirectTool), viewImage];
        const toolMap = new Map(tools.map((t) => [t.name, t]));
        const profile = !delivered && this.profiles.find(p => p.id === session.profileId);
        const writes = ["write", "edit", "shell"].filter(name => toolMap.has(name)).length;
        const acknowledge = profile ? captureExecution(this.store, session, profile, turnId, {
          mode: writes ? "full" : "read-only", sandbox: "direct-tools", approval: "never", purpose: pending.options.purpose,
        }, { model: session.options.model ?? "deepseek-flash", effort: session.options.effort ?? "high" }, this.updateItem.bind(this)) : undefined;
        const base = ["你是 AMO Studio 中的编程助手，用中文交流。工具路径相对于工作目录。先读文件再修改，遵循工程 AGENTS.md，完成后报告验证结果。", `工作目录：${cwd}。当前权限：${pending.readOnly ? "只读" : "完全访问（工具不逐项审批）"}。`, projectInstructions, this.store.getKv(instructionsKey(id))?.value, this.options.instructions?.(id,amo)].filter(Boolean).join("\n\n");
        const system = [base, persona && !base.includes(persona) ? persona : undefined, botContextBlock(botParts, base), skillNote].filter(Boolean).join("\n\n");
        let agent: Id | undefined, reasoning: Id | undefined, text = "", thought = "", lastFlush = 0;
        const flush = (end = false) => {
          if (!end && Date.now() - lastFlush < 120) return;
          lastFlush = Date.now();
          if (agent) this.updateItem(agent, (row) => row.type === "agent" ? { ...row, markdown: text, streaming: !end } : row);
          if (reasoning) this.updateItem(reasoning, (row) => row.type === "reasoning" ? { ...row, text: thought, streaming: !end } : row);
        };
        const schemas = tools.map(t => ({ name: t.name, description: t.description, input_schema: t.schema as Anthropic.Tool["input_schema"] }));
        const liveImages = !step && !pro ? pending.images.length : 0;
        const context = replay(readAutoCompact(this.store, session.profileId), system, schemas, liveImages);
        // Attach pixels to the first network request only. Follow-ups can use view_image with the same-session reference.
        if (liveImages) context.messages[context.messages.length - 1] = {
          role: "user", content: [{ type: "text", text: content }, ...readImages(pending.images).map(imageSource)],
        };
        if (context.tool) {
          toolMap.set(context.tool.name, context.tool);
          schemas.push({ name: context.tool.name, description: context.tool.description, input_schema: context.tool.schema as Anthropic.Tool["input_schema"] });
        }
        const stream = client.messages.stream({ model: session.options.model ?? "deepseek-flash", ...outputOptions(this.store, session.options.effort), system: context.system, messages: context.messages, tools: schemas }, { signal });
        stream.on("streamEvent", (event) => {
          if (delivered || event.type !== "message_start") return;
          acknowledge?.(pending.readOnly ? writes === 0 : writes === 3);
          delivered = true;
          this.updateItem(pending.itemId, (row) => {
            if (row.type !== "user") return row;
            const sent = { ...row, delivery: undefined, deliveryReason: undefined, ...(row.images?.length ? { images: row.images.map((image) => ({ ...image, visionOrigin: visionOrigin(session) })) } : {}) };
            return tracksInboxTurn(row.id) ? { ...sent, raw: { runtime: "deepseek", method: row.raw?.method ?? "user/inbox", itemId: row.id, turnId: nativeTurn } } : sent;
          });
          this.messagePurposeConsumed(id, pending.itemId);
          this.emit("message-delivered", id, pending.text);
        });
        stream.on("text", (delta) => {
          if (!agent) agent = this.appendItem(id, { type: "agent", markdown: "", streaming: true }, { method: "api/text", turnId: nativeTurn }).id;
          text += delta; flush();
        });
        stream.on("thinking", (delta) => {
          if (!reasoning) reasoning = this.appendItem(id, { type: "reasoning", text: "", streaming: true }, { method: "api/thinking", turnId: nativeTurn }).id;
          thought += delta; flush();
        });
        let message: Anthropic.Message;
        try { message = await stream.finalMessage(); } finally { flush(true); }
        const cache = message.usage.cache_read_input_tokens ?? 0, cacheWrite = message.usage.cache_creation_input_tokens ?? 0;
        const currentInput = message.usage.input_tokens + cache + cacheWrite;
        inputTokens += currentInput; outputTokens += message.usage.output_tokens; cachedInput += cache;
        reasoningTokens += message.usage.output_tokens_details?.thinking_tokens ?? 0;
        this.updateItem(turnId, (row) => row.type === "turn" ? { ...row, usage: { input: inputTokens, output: outputTokens, cachedInput, reasoning: reasoningTokens, context: currentInput + message.usage.output_tokens } } : row);
        const calls = message.content.filter((b) => b.type === "tool_use");
        // A stopped response can end in a partial tool call. Keep the visible reply without replaying a dangling call.
        const answer = message.stop_reason === "tool_use" ? message.content : message.content.filter((b) => b.type !== "tool_use");
        if (answer.length) history.append({ role: "assistant", content: answer });
        if (message.stop_reason === "max_tokens") throw fail("回复达到单次输出上限，请发消息继续。");
        if (message.stop_reason !== "tool_use" || !calls.length) return;
        const results: ToolResultBlockParam[] = [];
        const resultIds: Id[] = [];
        for (const call of calls) {
          let tool = toolMap.get(call.name);
          const item = this.appendItem(id, { type: "tool", name: call.name, kind: call.name.startsWith("mcp__") ? "mcp" : call.name === "shell" ? "command" : call.name === "read" || call.name === "view_image" || call.name === "history_read" ? "read" : call.name === "ls" ? "list" : "edit", summary: call.name, input: JSON.stringify(call.input), status: "running", cwd }, { method: "api/tool", itemId: call.id, turnId: nativeTurn });
          let output: string, isError = false;
          try {
            signal.throwIfAborted();
            this.assertExecutionReady(id, pending.options.purpose, pending.options.confirmedEarly);
            if (tool && call.name.startsWith("mcp__amo__")) {
              const latest = amoTools().find(t => `mcp__amo__${t.name}` === call.name);
              // Preserve the advertised inventory for this request, intersected with live permissions.
              tool = latest?.name === "amo_whoami" ? tool : latest && amoDirectTool(latest);
            }
            if (!tool) throw fail("当前权限不允许调用这个工具。");
            output = (await tool.run(call.input as Record<string, unknown>, signal)).slice(0, 40_000);
          } catch (error) { output = signal.aborted ? "已中断，工具可能只执行了一部分，请先检查结果。" : error instanceof Error ? error.message : "工具失败"; isError = true; }
          this.updateItem(item.id, (row) => row.type === "tool" ? { ...row, status: isError ? "failed" : "completed", detail: output } : row);
          resultIds.push(item.id);
          results.push({ type: "tool_result", tool_use_id: call.id, content: output, is_error: isError });
        }
        history.append({ role: "user", content: results }, resultIds);
      }
      throw fail("本轮已执行 100 次模型请求，请检查进度后发消息继续。");
    } catch (error) {
      if (!signal.aborted) failure = deepSeekFailure(error, secret);
      if (!delivered) {
        this.updateItem(pending.itemId, (row) => row.type === "user" && row.delivery !== "expired" ? { ...row, delivery: "unsent", ...(failure ? { deliveryReason: failure } : {}) } : row);
        // No transport receipt: do not duplicate the unsent user input when it is explicitly retried later.
        discardInput?.();
      }
      if (failure) this.appendItem(id, { type: "notice", level: "warning", message: failure });
    } finally {
      if (turnId) this.updateItem(turnId, (row) => row.type === "turn" ? { ...row, state: signal.aborted ? "interrupted" : failure ? "failed" : "completed", ...(failure && !signal.aborted ? { error: failure } : {}), endedAt: this.now().toISOString() } : row);
      this.running.delete(id);
      this.setStatus(id, signal.aborted ? "idle" : failure ? "error" : "completed");
      if (!failure && !this.closing) this.next(id);
      else this.unsent(id);
    }
  }

  // ---- Skills (2026-11-29, 人：Codex 里敲 $ 能选的技能，API 直连会话也要能选) -------------------------------------------

  /**
   * The `$` menu of an API direct session. Codex and Claude Code ask their own CLI; API direct has none, so the Host reads
   * the same sources the skill catalog does (`.agents`, `.codex`, `.claude`, …) plus the project's own.
   */
  async listCommands(sessionId: Id): Promise<SlashCommandList> {
    const session = this.requireSession(sessionId);
    return { commands: await this.skillCommands(this.store.getWorkspace(session.workspaceId)) };
  }

  async listProfileCommands(profileId: Id, workspace: Workspace): Promise<SlashCommandList> {
    if (!this.profiles.some((p) => p.id === profileId)) throw fail("DeepSeek 渠道已不存在。");
    return { commands: await this.skillCommands(workspace) };
  }

  /** Picking a skill from the `/` menu runs it: a `$name` message the model answers from the skill's SKILL.md. */
  async runCommand(sessionId: Id, name: string, args: string): Promise<SlashCommandResult> {
    const session = this.writable(sessionId);
    const skill = (await this.skills(this.store.getWorkspace(session.workspaceId) ?? null)).find((hit) => hit.name === name);
    if (!skill) throw fail(`这个会话里没有「${name}」这个命令。`);
    const { mode } = await this.sendMessage(sessionId, `$${name}${args ? ` ${args}` : ""}`);
    return { mode };
  }

  private async skillCommands(workspace: Workspace | null | undefined): Promise<SlashCommand[]> {
    return (await this.skills(workspace ?? null)).map((skill) => ({ name: skill.name, description: skill.description, group: "skill", skillPath: skill.path, skillScope: skill.scope }));
  }

  /** A message's `$name` mentions are skills: the model needs the SKILL.md path to read it before working. */
  private async skillNote(text: string, workspace: Workspace | null): Promise<string> {
    const names = [...new Set([...text.matchAll(SKILL_MENTION)].map((match) => match[1]!))];
    if (!names.length) return "";
    const skills = await this.skills(workspace);
    const found = names.flatMap((name) => skills.filter((skill) => skill.name === name));
    if (!found.length) return "";
    return ["消息里的 $名字 是这台电脑上的技能说明：先读它的 SKILL.md，再按它执行（同目录的 reference/ 按需读，scripts/ 里的脚本可以直接运行）：", ...found.map((skill) => `- $${skill.name} → ${skill.path}`)].join("\n");
  }

  /**
   * One `$name` names one file, so a name found twice keeps the first source (user skills before the project's), which is
   * also the single row the menu shows. Scanning is bounded and cached for a minute: it walks twelve source folders.
   */
  private async skills(workspace: Workspace | null): Promise<SkillHit[]> {
    const key = workspace?.id ?? "";
    const cached = this.skillCache.get(key);
    if (cached && Date.now() - cached.at < SKILL_TTL_MS) return cached.hits;
    const config = this.options.skills ?? {};
    try {
      const [global, project] = await Promise.all([readSkillCatalog(config), workspace ? readSkillCatalog({ ...config, workspace }) : null]);
      const seen = new Set<string>();
      const hits: SkillHit[] = [];
      for (const [catalog, scope] of [[global, "global"], [project, "project"]] as const) {
        for (const source of catalog?.sources ?? []) for (const skill of source.skills) {
          if (!MENTIONABLE.test(skill.name) || seen.has(skill.name)) continue;
          seen.add(skill.name);
          hits.push({ name: skill.name, description: skill.description, path: skill.path, scope });
        }
      }
      this.skillCache.set(key, { at: Date.now(), hits });
      return hits;
    } catch (error) {
      // A skill folder that cannot be read must not fail the turn or the menu.
      this.emit("log", `DeepSeek 会话读取技能失败：${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  private key(): string { const key = this.options.credentials.read(DSH_KEY_CREDENTIAL); if (!key) throw fail("请在设置 → 模型 → DeepSeek 保存 API Key。"); return key; }
  async sendNow(id: Id, itemId: Id): Promise<void> {
    const queue = this.queues.get(id), index = queue?.findIndex((p) => p.itemId === itemId) ?? -1;
    if (!queue || index < 0) return;
    const [pending] = queue.splice(index, 1); queue.unshift(pending!);
    this.running.get(id)?.controller.abort();
    if (!this.running.has(id)) this.next(id);
  }
  private unsent(id: Id): void { for (const p of this.queues.get(id) ?? []) this.updateItem(p.itemId, (row) => row.type === "user" && row.delivery !== "expired" ? { ...row, delivery: "unsent" } : row); this.queues.delete(id); }
  async interrupt(id: Id): Promise<void> { this.unsent(id); this.running.get(id)?.controller.abort(); }
  async rename(id: Id, title: string): Promise<Session> { return this.updateSession(id, { title }); }
  async archive(id: Id): Promise<Session[]> { const sessions = this.archiveTree(id); for (const session of sessions) await this.interrupt(session.id); return sessions; }
  async releaseSession(id: Id): Promise<void> { await this.interrupt(id); this.store.setKv(historyKey(id), "[]"); }
  async unarchive(id: Id): Promise<Session[]> { return this.unarchiveTree(id); }
  setWriter(id: Id, writer: Session["writer"]): Session { return this.updateSession(id, { writer }); }
  async fork(): Promise<Session> { throw fail("API 直连暂不支持分支。"); }
  async attachInfo(): Promise<{ url: string; token: string; threadId: string }> { throw fail("API 直连没有外部终端。"); }
  async respondApproval(): Promise<void> { throw fail("API 直连没有逐项审批。"); }
  async answerQuestion(): Promise<void> { throw fail("请直接在输入框回答。"); }
  async closeAll(): Promise<void> { this.closing = true; this.isolatedReplies.abort(); const running = [...this.running.entries()]; for (const [id, live] of running) { this.unsent(id); live.controller.abort(); } await Promise.all(running.map(([, live]) => live.done)); }
}
