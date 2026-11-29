import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import type { MessageParam, ToolResultBlockParam } from "@anthropic-ai/sdk/resources/messages";
import { inTurn, type Attachment, type Id, type ModelProfile, type ProfileChoices, type Session, type SessionOptions } from "@amo-studio/protocol";
import type { AmoTool } from "../../mcp/tool-kit.js";
import type { Store } from "../../store/store.js";
import type { CredentialReader } from "../credentials.js";
import { DSH_KEY_CREDENTIAL } from "../dsh/install.js";
import { RuntimeBase, type SessionRuntimeApi, type SendOptions, type SendMode } from "../runtime.js";
import { queueMessagePurpose } from "../message-purpose.js";
import { deepSeekClient } from "./api.js";
import { amoDirectTool, fileTools } from "./tools.js";

type Pending = { itemId: Id; content: MessageParam["content"]; text: string; options: SendOptions };
type Running = { controller: AbortController; done: Promise<void> };
const fail = (message: string) => Object.assign(new Error(message), { code: "bad_request" });
const historyKey = (id: Id) => `deepseek:history:${id}`;
const instructionsKey = (id: Id) => `deepseek:instructions:${id}`;

export interface DeepSeekOptions {
  credentials: CredentialReader;
  tools?: (id: Id) => AmoTool[];
  instructions?: (id: Id) => string;
  /** Test transport; production always uses the official endpoint. */
  client?: (key: string) => Anthropic;
}

/** API direct owns its native history. A session's runtime is fixed even when the channel's source changes. */
export class DeepSeekRuntime extends RuntimeBase implements SessionRuntimeApi {
  private readonly running = new Map<Id, Running>();
  private readonly queues = new Map<Id, Pending[]>();
  private closing = false;
  constructor(store: Store, private readonly profiles: readonly ModelProfile[], private readonly options: DeepSeekOptions) {
    super(store, "deepseek", undefined, profiles);
    for (const session of store.listSessions()) if (session.runtime === "deepseek") {
      const cut = this.settleLeftovers(session.id);
      if (cut || inTurn(session.status)) this.setStatus(session.id, "interrupted");
    }
  }

  async choices(profileId: Id): Promise<ProfileChoices> {
    if (!this.profiles.some((p) => p.id === profileId)) throw fail("DeepSeek 渠道已不存在。");
    return { profileId, source: "builtin", models: [
      { id: "deepseek-flash", label: "DeepSeek Flash", efforts: ["off", "high", "max"], defaultEffort: "high", isDefault: true },
      { id: "deepseek-v4-pro", label: "DeepSeek V4 Pro", efforts: ["off", "high", "max"], defaultEffort: "high" },
    ], permissions: [{ id: "read-only", label: "只读", description: "只提供读文件、列目录和只读 AMO 工具，不执行命令或写文件。" }, { id: "full-access", label: "完全访问", description: "允许直接读写文件和执行命令，没有逐项审批。" }], defaultPermission: "read-only" };
  }

  async startSession(input: Parameters<SessionRuntimeApi["startSession"]>[0]): Promise<Session> {
    this.key();
    if (input.resumeFrom) throw fail("API 直连不能接续外部客户端会话。");
    const options = await this.validOptions(input.profileId, input.options ?? {});
    input.beforeStart?.();
    const session = this.createSession({ taskId: input.taskId, topicId: input.topicId, parentId: null, kind: "main", profileId: input.profileId, workspaceId: input.workspace.id, ...(input.cwd ? { cwd: input.cwd } : {}), title: input.title ?? "", runtimeRef: randomUUID(), options }, input.botSkillPrompt);
    if (input.developerInstructions || input.botSkillPrompt) this.store.setKv(instructionsKey(session.id), [input.developerInstructions, input.botSkillPrompt].filter(Boolean).join("\n\n"));
    if (input.text) await this.sendMessage(session.id, input.text, [], { purpose: input.firstMessagePurpose, beforeDispatch: input.beforeDispatch, confirmedEarly: input.confirmedEarly });
    return this.requireSession(session.id);
  }

  async setOptions(id: Id, options: SessionOptions): Promise<Session> {
    const session = this.writable(id);
    return this.updateSession(id, { options: await this.validOptions(session.profileId, options) });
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
    const content: MessageParam["content"] = images.length ? [
      ...(text ? [{ type: "text" as const, text }] : []),
      ...images.map((image) => {
        if (session.options.model !== "deepseek-flash" || !["image/jpeg", "image/png", "image/gif", "image/webp"].includes(image.mime)) throw fail("这个型号或附件格式不支持看图，请选择 DeepSeek Flash 和 PNG、JPEG、GIF 或 WebP 图片。");
        return { type: "image" as const, source: { type: "base64" as const, media_type: image.mime as "image/png", data: readFileSync(image.path).toString("base64") } };
      }),
    ] : text;
    const busy = this.running.has(id);
    const item = this.appendItem(id, { type: "user", text, delivery: busy ? "waiting" : "held", ...(options.purpose ? { messagePurpose: options.purpose } : {}), ...(options.fromPerson ? { fromPerson: true } : {}), ...(images.length ? { images: images.map((image) => ({ id: image.id, path: image.path })) } : {}) });
    this.enqueue(id, { itemId: item.id, content, text, options });
    if (options.now && busy) this.running.get(id)?.controller.abort();
    return { mode: busy ? "queue" : "start" };
  }

  async resend(id: Id, itemId: Id, images: readonly Attachment[], options: SendOptions = {}): Promise<{ mode: SendMode }> {
    this.writable(id);
    this.key();
    const item = this.store.getItem(itemId);
    if (item?.type !== "user" || item.sessionId !== id || !["held", "unsent"].includes(item.delivery ?? "")) throw fail("这条消息不能重新发送。");
    if (images.length) throw fail("图片消息请从输入框重新发送。");
    this.assertCurrentMessage(id, itemId, options.confirmedEarly);
    const busy = this.running.has(id);
    this.enqueue(id, { itemId, content: item.text, text: item.text, options: { ...options, purpose: options.purpose ?? item.messagePurpose } });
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

  private loadHistory(id: Id): MessageParam[] {
    const history = JSON.parse(this.store.getKv(historyKey(id))?.value ?? "[]") as MessageParam[];
    // A killed Host may have saved an assistant tool call before it saved all results. Never rerun its side effects.
    const last = history.at(-1);
    if (last?.role === "assistant" && Array.isArray(last.content)) {
      const calls = last.content.filter((b) => b.type === "tool_use");
      if (calls.length) history.push({ role: "user", content: calls.map((b) => ({ type: "tool_result", tool_use_id: b.id, content: "Host 已中断，工具可能只执行了一部分。请先检查结果。", is_error: true })) });
    }
    return history;
  }

  private async run(id: Id, pending: Pending, live: Running): Promise<void> {
    let turnId: Id | undefined, failure: string | undefined, delivered = false, secret = "";
    const signal = live.controller.signal;
    try {
      signal.throwIfAborted();
      this.writable(id);
      this.assertCurrentMessage(id, pending.itemId, pending.options.confirmedEarly);
      pending.options.beforeDispatch?.();
      secret = this.key();
      const session = this.requireSession(id), client = (this.options.client ?? deepSeekClient)(secret);
      const readOnly = session.options.permission !== "full-access" || pending.options.purpose === "inquiry" || !!(session.taskId && this.store.getTask(session.taskId)?.lead);
      const cwd = session.cwd ?? this.store.getWorkspace(session.workspaceId)!.path;
      const tools = [...fileTools(cwd, readOnly), ...(this.options.tools?.(id) ?? []).filter((t) => readOnly ? t.readOnly : t.autoApprove).map(amoDirectTool)];
      const toolMap = new Map(tools.map((t) => [t.name, t]));
      let projectInstructions = "";
      try { projectInstructions = readFileSync(join(cwd, "AGENTS.md"), "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const system = ["你是 AMO Studio 中的编程助手，用中文交流。工具路径相对于工作目录。先读文件再修改，遵循工程 AGENTS.md，完成后报告验证结果。", `工作目录：${cwd}。当前权限：${readOnly ? "只读" : "完全访问（工具不逐项审批）"}。`, projectInstructions, this.store.getKv(instructionsKey(id))?.value, this.options.instructions?.(id)].filter(Boolean).join("\n\n");
      const history = this.loadHistory(id);
      history.push({ role: "user", content: pending.content });
      this.store.setKv(historyKey(id), JSON.stringify(history));
      queueMessagePurpose(this.store, id, pending.options.purpose ?? "work", false);
      const nativeTurn = randomUUID();
      turnId = this.appendItem(id, { type: "turn", turnId: nativeTurn, state: "running", startedAt: this.now().toISOString() }).id;
      this.setStatus(id, "running");
      if (!session.title) this.updateSession(id, { title: pending.text.slice(0, 60) || "图片" });
      let inputTokens = 0, outputTokens = 0, cachedInput = 0, reasoningTokens = 0;
      const effort = session.options.effort === "max" ? "max" : "high";
      for (let step = 0; step < 100; step++) {
        signal.throwIfAborted();
        let agent: Id | undefined, reasoning: Id | undefined, text = "", thought = "", lastFlush = 0;
        const flush = (end = false) => {
          if (!end && Date.now() - lastFlush < 120) return;
          lastFlush = Date.now();
          if (agent) this.updateItem(agent, (row) => row.type === "agent" ? { ...row, markdown: text, streaming: !end } : row);
          if (reasoning) this.updateItem(reasoning, (row) => row.type === "reasoning" ? { ...row, text: thought, streaming: !end } : row);
        };
        const stream = client.messages.stream({ model: session.options.model ?? "deepseek-flash", max_tokens: 16384, ...(session.options.effort === "off" ? { thinking: { type: "disabled" } } : { output_config: { effort } }), system, messages: history, tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema as Anthropic.Tool["input_schema"] })) }, { signal });
        stream.on("streamEvent", (event) => {
          if (delivered || event.type !== "message_start") return;
          delivered = true;
          this.updateItem(pending.itemId, (row) => row.type === "user" ? { ...row, delivery: undefined } : row);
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
        const content = message.stop_reason === "tool_use" ? message.content : message.content.filter((b) => b.type !== "tool_use");
        if (content.length) {
          history.push({ role: "assistant", content });
          this.store.setKv(historyKey(id), JSON.stringify(history));
        }
        if (message.stop_reason === "max_tokens") throw fail("回复达到单次输出上限，请发消息继续。");
        if (message.stop_reason !== "tool_use" || !calls.length) return;
        const results: ToolResultBlockParam[] = [];
        for (const call of calls) {
          const tool = toolMap.get(call.name);
          const item = this.appendItem(id, { type: "tool", name: call.name, kind: call.name.startsWith("mcp__") ? "mcp" : call.name === "shell" ? "command" : call.name === "read" ? "read" : call.name === "ls" ? "list" : "edit", summary: call.name, input: JSON.stringify(call.input), status: "running", cwd }, { method: "api/tool", itemId: call.id, turnId: nativeTurn });
          let output: string, isError = false;
          try {
            signal.throwIfAborted();
            this.assertExecutionReady(id, pending.options.purpose, pending.options.confirmedEarly);
            if (!tool) throw fail("当前权限不允许调用这个工具。");
            output = (await tool.run(call.input as Record<string, unknown>, signal)).slice(0, 40_000);
          } catch (error) { output = signal.aborted ? "已中断，工具可能只执行了一部分，请先检查结果。" : error instanceof Error ? error.message : "工具失败"; isError = true; }
          this.updateItem(item.id, (row) => row.type === "tool" ? { ...row, status: isError ? "failed" : "completed", detail: output } : row);
          results.push({ type: "tool_result", tool_use_id: call.id, content: output, is_error: isError });
        }
        history.push({ role: "user", content: results });
        this.store.setKv(historyKey(id), JSON.stringify(history));
      }
      throw fail("本轮已执行 100 次模型请求，请检查进度后发消息继续。");
    } catch (error) {
      if (!signal.aborted) failure = error instanceof Error ? error.message.replaceAll(secret || "\0", "[Key]") : "DeepSeek 请求失败";
      if (!delivered) {
        this.updateItem(pending.itemId, (row) => row.type === "user" && row.delivery !== "expired" ? { ...row, delivery: "unsent" } : row);
        // No transport receipt: do not duplicate the unsent user input when it is explicitly retried later.
        if (turnId) { const history = this.loadHistory(id); history.pop(); this.store.setKv(historyKey(id), JSON.stringify(history)); }
      }
      if (failure) this.appendItem(id, { type: "notice", level: "warning", message: failure });
    } finally {
      if (turnId) this.updateItem(turnId, (row) => row.type === "turn" ? { ...row, state: signal.aborted ? "interrupted" : failure ? "failed" : "completed", endedAt: this.now().toISOString() } : row);
      this.running.delete(id);
      this.setStatus(id, signal.aborted ? "idle" : failure ? "error" : "completed");
      if (!failure && !this.closing) this.next(id);
      else this.unsent(id);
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
  async unarchive(id: Id): Promise<Session[]> { return this.unarchiveTree(id); }
  setWriter(id: Id, writer: Session["writer"]): Session { return this.updateSession(id, { writer }); }
  async fork(): Promise<Session> { throw fail("API 直连暂不支持分支。"); }
  async attachInfo(): Promise<{ url: string; token: string; threadId: string }> { throw fail("API 直连没有外部终端。"); }
  async respondApproval(): Promise<void> { throw fail("API 直连没有逐项审批。"); }
  async answerQuestion(): Promise<void> { throw fail("请直接在输入框回答。"); }
  async closeAll(): Promise<void> { this.closing = true; const running = [...this.running.entries()]; for (const [id, live] of running) { this.unsent(id); live.controller.abort(); } await Promise.all(running.map(([, live]) => live.done)); }
}
