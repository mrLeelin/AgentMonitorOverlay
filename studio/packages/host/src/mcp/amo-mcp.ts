import type { IncomingMessage, ServerResponse } from "node:http";
import { timeSync } from "../core/stalls.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { HostService } from "../service.js";
import { MCP_SESSION_HEADER, McpIdentities, type McpDiscovery } from "./identity.js";
import { AMO_MCP_NAME, botInstructions, amoInstructions, amoToolsFor, isBotCaller, leadCatalog, type McpCaller } from "./tools.js";
import { PROMPTED_WRITE_TOOLS } from "./names.js";
import { recordRole, roleCard } from "../features/guide/role.js";
import { withToolInventory } from "./tool-inventory.js";

// AMO MCP over Streamable HTTP, stateless (one server per request), served by the Host at /mcp. Codex sessions reach
// it with a token that opens /mcp only, plus a per-thread header naming the session; Claude sessions get the same
// tools in-process (see tools.ts). DSH sessions (stage 17) come the same way as Codex ones; DSH puts a server's
// instructions into its system prompt, so theirs carry the session's role card (as Claude's do), and DSH runs MCP
// tools without asking, so writes requiring approval stay hidden unless a lead may manage them directly.

/** `connecting`: the request is the client's `initialize`, the one that reads the instructions. */
export function createAmoMcpServer(service: HostService, caller: McpCaller | null = null, connecting = false, botOnly = false, discovery?: McpDiscovery): McpServer {
  const session = caller ? service.store.getSession(caller.sessionId) : null;
  const dsh = session?.runtime === "dsh";
  const lead = leadCatalog(service, caller);
  const prompted = new Set<string>(PROMPTED_WRITE_TOOLS);
  const tools = amoToolsFor(service, caller, botOnly, discovery).filter(t=>!dsh || !prompted.has(t.name) || (lead && t.autoApprove));
  const instructions = botOnly || isBotCaller(service, caller) ? botInstructions(service.hasTeamPlatform,tools) : dsh && caller ? dshInstructions(service, caller.sessionId, connecting) : amoInstructions(service);
  const server = new McpServer({ name: AMO_MCP_NAME, version: "0.5.0" }, { instructions });
  for (const t of withToolInventory(tools)) {
    const annotations = { readOnlyHint: t.readOnly, destructiveHint: t.name === "task_archive" || t.name === "topic_archive", openWorldHint: t.name === "view_image" || t.name === "gorilla_people_find" || t.name === "gorilla_dm_send" || t.name === "gorilla_group_members" || t.name === "gorilla_group_send" || t.name === "gorilla_group_watch" || t.name.startsWith("team_task_") };
    server.registerTool(t.name, { title: t.title, description: t.description, inputSchema: t.inputSchema, annotations }, (args: Record<string, unknown>, extra) => timeSync(`MCP ${t.name}`, () => t.run(args, extra.signal)));
  }
  return server;
}

/** The role card goes into the instructions; the session counts as told only when it connects. */
function dshInstructions(service: HostService, sessionId: string, connecting: boolean): string {
  const instructions = `${amoInstructions(service)}\n\nThis ACP session has no native user-question channel. When you need the person's decision, use decision_request: AMO shows its shared question popup, and the answer returns as mail (mailbox_read) during your turn, or as a message once your turn is over.`;
  try {
    const card = roleCard(service, sessionId);
    if (connecting) recordRole(service, sessionId);
    return `${instructions}

${card}`;
  } catch {
    return instructions;
  }
}

/** Handles one /mcp request (already authenticated). */
export async function handleMcpRequest(service: HostService, req: IncomingMessage, res: ServerResponse, body: unknown, identities?: McpIdentities): Promise<void> {
  const header = req.headers[MCP_SESSION_HEADER.toLowerCase()];
  const token = Array.isArray(header) ? header[0] : header;
  const method = (body as { method?: unknown } | null)?.method;
  if (method === "tools/list") await identities?.catalogReady(token);
  const sessionId = identities?.sessionFor(token) ?? null;
  const connecting = method === "initialize";
  const server = createAmoMcpServer(service, sessionId ? { sessionId } : null, connecting, McpIdentities.isBotToken(token), identities?.discovery(token));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
