// Scripted mock for `agy acp --process-per-session`, matching the real Antigravity ACP v1 handshake probed on 1.5.22.
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";

const args = process.argv.slice(2);
const skipPermissions = args.includes("--dangerously-skip-permissions");
const sandboxed = args.includes("--sandbox");
const failAuth = process.env.MOCK_AGY_AUTH_FAIL === "1";

if (process.env.MOCK_AGY_BLOCKED === "1") {
  await new Promise(resolve => process.stderr.write("AMO: model processes are blocked. Use session_start with model, or report the failure.\n", resolve));
  process.exit(64);
}

if (args[0] === "usage") {
  if (failAuth) {
    process.stderr.write("Authentication required: run agy to sign in.\n");
    process.exit(1);
  }
  if (process.env.MOCK_AGY_USAGE_JSON) {
    process.stdout.write(`${process.env.MOCK_AGY_USAGE_JSON}\n`);
    process.exit(0);
  }
  const now = Date.now();
  const fiveHourReset = new Date(now + (4 * 60 + 35) * 60_000).toISOString();
  const weeklyReset = new Date(now + (5 * 24 * 60 + 8 * 60) * 60_000).toISOString();
  const payload = {
    conversation_id: "",
    status: "SUCCESS",
    response: `Gemini Models\tWeekly Limit Remaining\t60%\t${weeklyReset}\nGemini Models\tFive Hour Limit Remaining\t90%\t${fiveHourReset}\n`,
    duration_seconds: 0,
    num_turns: 0,
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.5964, reset_time: weeklyReset },
              { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.9034, reset_time: fiveHourReset },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
              { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
            ],
          },
        ],
      },
    },
  };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exit(0);
}

const MODELS_PAYLOAD = {
  currentModelId: "gemini-4-neon-high",
  availableModels: [
    { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
    { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
    { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
    { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
    { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
    { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
    { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
    { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  ],
};

function makeConfigOptions(model = "gemini-4-neon", thought = "high", mode = "default") {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: model,
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: thought,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra" },
      ],
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: mode,
      options: [
        { value: "default", name: "Default" },
        { value: "accept-edits", name: "Accept edits" },
        { value: "auto", name: "Auto" },
        { value: "plan", name: "Plan" },
      ],
    },
  ];
}

const sessions = new Map();
const pendingAgentReq = new Map();
let nextReqId = 1;

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}
function notify(sessionId, update) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}
function askHost(method, params) {
  const id = nextReqId++;
  send({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolve) => pendingAgentReq.set(id, resolve));
}

async function callMcpTool(server, tool, toolArgs = {}) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  for (const h of server.headers ?? []) headers[h.name] = h.value;
  const post = async (body) => {
    const r = await fetch(server.url, { method: "POST", headers, body: JSON.stringify(body) });
    return r.json();
  };
  const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mock-agy", version: "1.0" } } });
  const call = await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: toolArgs } });
  return { instructions: String(init.result?.instructions ?? ""), result: JSON.stringify(call.result ?? call.error ?? {}) };
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (raw) => {
  const line = raw.trim();
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.method === undefined && msg.id !== undefined) {
    const resolve = pendingAgentReq.get(Number(msg.id));
    if (resolve) {
      pendingAgentReq.delete(Number(msg.id));
      resolve(msg.result ?? { outcome: { outcome: "cancelled" } });
    }
    return;
  }

  if (msg.method === "session/cancel") {
    const s = sessions.get(msg.params?.sessionId);
    if (s?.cancel) s.cancel();
    return;
  }

  void handle(msg.method, msg.params ?? {}).then(
    (result) => { if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result }); },
    (err) => {
      if (msg.id !== undefined) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: err.code ?? -32000, message: err.message ?? String(err) } });
      }
    },
  );
});

rl.on("close", () => process.exit(0));

async function handle(method, params) {
  if (method === "initialize") {
    return {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} },
        mcpCapabilities: { http: true },
      },
      agentInfo: { name: "Antigravity ACP Server (Mock)", version: "1.5.22" },
    };
  }
  if (method === "session/new" || method === "session/resume" || method === "session/load") {
    if (failAuth) throw Object.assign(new Error("Authentication required"), { code: -32000 });
    const id = params.sessionId || randomUUID();
    const s = sessions.get(id) ?? { id, model: "gemini-4-neon", thought: "high", mode: "default", mcp: params.mcpServers ?? [], turns: 0, cancel: null };
    s.mcp = params.mcpServers ?? s.mcp;
    sessions.set(id, s);
    notify(id, {
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "compact", description: "Compact the conversation now." },
        { name: "plan", description: "Plan carefully before executing." },
      ],
    });
    notify(id, { sessionUpdate: "usage_update", used: 0, size: 1048576 });
    return { sessionId: id, models: MODELS_PAYLOAD, configOptions: makeConfigOptions(s.model, s.thought, s.mode) };
  }
  if (method === "session/set_config_option") {
    const s = sessions.get(params.sessionId);
    if (!s) throw Object.assign(new Error("session not found"), { code: -32000 });
    if (params.configId === "model") s.model = params.value;
    if (params.configId === "thought_level") s.thought = params.value;
    if (params.configId === "mode") s.mode = params.value;
    return { configOptions: makeConfigOptions(s.model, s.thought, s.mode) };
  }
  if (method === "session/close") {
    sessions.delete(params.sessionId);
    return {};
  }
  if (method === "session/prompt") {
    const s = sessions.get(params.sessionId);
    if (!s) throw Object.assign(new Error("session not found"), { code: -32000 });
    s.turns += 1;
    const blocks = Array.isArray(params.prompt) ? params.prompt : [];
    const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    const images = blocks.filter((b) => b.type === "image").length;
    const msgId = `m-${s.turns}`;

    if (text.includes("[[lose-session]]")) {
      sessions.delete(s.id);
      throw new Error(`Session not found: ${s.id}`);
    }
    if (text.includes("[[auth-err]]")) throw Object.assign(new Error("Authentication required"), { code: -32000 });

    notify(s.id, { sessionUpdate: "agent_thought_chunk", messageId: msgId, content: { type: "text", text: "分析需求…" } });

    if (text.includes("[[tool]]")) {
      const callId = `tc-${s.turns}`;
      notify(s.id, { sessionUpdate: "tool_call", toolCallId: callId, title: "run_command", kind: "execute", status: "in_progress", rawInput: { command: "git status" } });
      notify(s.id, { sessionUpdate: "tool_call_update", toolCallId: callId, status: "completed", content: [{ type: "content", content: { type: "text", text: "On branch master" } }] });
    }

    const askMatch = /\[\[ask:\s*([^\]]+)\]\]/.exec(text);
    if (askMatch) {
      const cmd = askMatch[1].trim();
      const callId = `ask-${s.turns}`;
      notify(s.id, { sessionUpdate: "tool_call", toolCallId: callId, title: "run_command", kind: "execute", status: "pending", rawInput: { command: cmd } });
      let allowed = skipPermissions;
      if (!allowed) {
        const ans = await askHost("session/request_permission", {
          sessionId: s.id,
          toolCall: { toolCallId: callId, title: "run_command", kind: "execute", rawInput: { command: cmd } },
          options: [
            { optionId: "allow_once", name: "Allow", kind: "allow_once" },
            { optionId: "reject_once", name: "Deny", kind: "reject_once" },
          ],
        });
        if (ans?.outcome?.outcome === "cancelled") {
          notify(s.id, { sessionUpdate: "tool_call_update", toolCallId: callId, status: "failed", content: [{ type: "content", content: { type: "text", text: "cancelled" } }] });
          return { stopReason: "cancelled" };
        }
        allowed = ans?.outcome?.optionId === "allow_once";
      }
      notify(s.id, {
        sessionUpdate: "tool_call_update",
        toolCallId: callId,
        status: allowed ? "completed" : "failed",
        content: [{ type: "content", content: { type: "text", text: allowed ? `ran: ${cmd}` : "denied by user" } }],
      });
      notify(s.id, { sessionUpdate: "agent_message_chunk", messageId: msgId, content: { type: "text", text: allowed ? `MOCK-AGY APPROVED: ${cmd}` : `MOCK-AGY DENIED: ${cmd}` } });
      notify(s.id, { sessionUpdate: "usage_update", used: 4200, size: 1048576 });
      return { stopReason: "end_turn" };
    }

    if (text.includes("[[hold]]")) {
      const callId = `hold-${s.turns}`;
      notify(s.id, { sessionUpdate: "tool_call", toolCallId: callId, title: "run_command", kind: "execute", status: "in_progress", rawInput: { command: "wait" } });
      const cancelled = await new Promise((resolve) => {
        const timer = setTimeout(() => { s.cancel = null; resolve(false); }, 30_000);
        s.cancel = () => { clearTimeout(timer); s.cancel = null; resolve(true); };
      });
      notify(s.id, { sessionUpdate: "tool_call_update", toolCallId: callId, status: cancelled ? "failed" : "completed", content: [{ type: "content", content: { type: "text", text: cancelled ? "cancelled" : "done" } }] });
      if (cancelled) return { stopReason: "cancelled" };
    }

    const mcpMatch = /\[\[(mcp|ask-mcp):\s*([^\]]+)\]\]/.exec(text);
    if (mcpMatch) {
      const tool = mcpMatch[2].trim();
      const amo = s.mcp.find((m) => m.url);
      if (!amo) throw new Error("no HTTP MCP server configured");
      if (mcpMatch[1] === "ask-mcp") {
        const toolCall = {
          toolCallId: `mcp-${s.turns}`, title: `Run mcp_amo_${tool}`, kind: "other",
          rawInput: { toolSummary: `Call ${tool}` },
        };
        notify(s.id, { sessionUpdate: "tool_call", ...toolCall, status: "pending" });
        const ans = await askHost("session/request_permission", {
          sessionId: s.id, toolCall,
          options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
        });
        const allowed = ans?.outcome?.outcome === "selected" && ans.outcome.optionId === "allow";
        notify(s.id, { sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId, status: allowed ? "completed" : "failed" });
        if (!allowed) return { stopReason: "end_turn" };
      }
      // The task and session identities follow the role instructions. Keep the full tool result in this fixture.
      const out = await callMcpTool(amo, tool);
      notify(s.id, { sessionUpdate: "agent_message_chunk", messageId: msgId, content: { type: "text", text: `MCP_OK:${out.instructions.slice(0, 40)}|${out.result}` } });
      notify(s.id, { sessionUpdate: "usage_update", used: 3000, size: 1048576 });
      return { stopReason: "end_turn" };
    }

    const flags = [sandboxed ? "sandbox" : "", skipPermissions ? "full" : "ask"].filter(Boolean).join(",");
    const imgNote = images ? ` images=${images}` : "";
    notify(s.id, {
      sessionUpdate: "agent_message_chunk",
      messageId: msgId,
      content: { type: "text", text: `MOCK-AGY ${s.turns} [${s.model}/${s.thought}/${flags}]${imgNote}: ${text}` },
    });
    notify(s.id, { sessionUpdate: "usage_update", used: 1200 * s.turns, size: 1048576 });
    return { stopReason: "end_turn" };
  }
  throw Object.assign(new Error(`unknown method ${method}`), { code: -32601 });
}
