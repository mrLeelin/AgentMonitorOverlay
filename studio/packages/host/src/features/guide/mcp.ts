import { z } from "zod";
import { fail, type AmoTool, type ToolContext } from "../../mcp/tool-kit.js";
import { GUIDE_SECTIONS, guideText } from "./guide.js";
import { roleCard } from "./role.js";

/** The AMO MCP tools of this feature (gathered in mcp/tools.ts): who you are, and how AMO works. */
export function guideTools({ service, caller }: ToolContext): AmoTool[] {
  return [
    {
      name: "amo_whoami",
      title: "我的角色",
      description: "Read your current role card in AMO Studio: your role (主控 / 执行 / 专题会话 / 分支), task, project, topic and scope. Use the opening role card to get started. Call this if the card is missing, your role has changed, or you need to refresh it.",
      inputSchema: {},
      readOnly: true,
      autoApprove: true,
      run: () => (caller ? { content: [{ type: "text", text: roleCard(service, caller.sessionId) }] } : fail("这次调用没有 AMO 会话身份（例如由 Codex 自己派生的子 agent）：你在主会话的任务里做事，只能使用只读工具。")),
    },
    {
      name: "amo_guide",
      title: "AMO 用法",
      description: `How AMO Studio works and which tools to use, by section: ${GUIDE_SECTIONS.join(", ")} (overview when left out).`,
      inputSchema: { section: z.enum(GUIDE_SECTIONS).optional() },
      readOnly: true,
      autoApprove: true,
      run: (args) => ({ content: [{ type: "text", text: guideText(args.section === undefined ? undefined : String(args.section)) }] }),
    },
  ];
}
