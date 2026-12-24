import { fail, json, type AmoTool, type ToolContext } from "../../mcp/tool-kit.js";
import { HostError, isRemoteCopy } from "../../core/shared.js";

/** The caller cannot pass a different session ID. A cached tool must re-check permission on every call. */
export function statsTools({ service, caller }: ToolContext): AmoTool[] {
  if (!caller) return [];
  const { sessionId } = caller;
  const name = "session_token_usage";
  const current = service.internalPlugins.guard(["usage"]);
  const available = () => {
    if (!current() || !service.internalPlugins.allows("usage", name)) return false;
    const session = service.store.getSession(sessionId);
    return !!session && !session.archivedAt && !isRemoteCopy(session) && (!session.taskId || !service.store.getTask(session.taskId)?.remote);
  };
  if (!available()) return [];
  return [{
    name, title: "查询本会话用量", description: "读取本会话已记录的轮次、非缓存输入、缓存命中和输出 token 总数。不含其他会话或项目。",
    inputSchema: {}, readOnly: true, autoApprove: true,
    async run(args) {
      if (Object.keys(args).length || !available()) return fail("只能查询当前已授权会话的用量。");
      try {
        const totals = await service.internalPlugins.call("usage", name, () => {
          if (!available()) throw new HostError("read_only", "本会话用量工具已停用。");
          return { rows: service.store.listTurnUsage(sessionId).map(({ input, cached, output }) => ({ input, cached, output })) };
        });
        return available() ? json(totals) : fail("本会话用量工具已停用。");
      } catch (error) { return fail(error instanceof HostError ? error.message : "无法查询用量。"); }
    },
  }];
}
