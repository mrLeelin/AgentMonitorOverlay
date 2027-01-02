import { z } from "zod";
import type { AmoTool } from "./tool-contract.js";

/** Bind only after transport filtering. A cached SDK server must not advertise a newly granted or revoked tool. */
export function withToolInventory(tools: AmoTool[], current?: () => AmoTool[]): AmoTool[] {
  return tools.map(tool => tool.name !== "amo_whoami" ? tool : {
    ...tool,
    description: tool.description + " 传 view=tools 只查本会话的 AMO 工具目录、读写和审批标记，不查询其他会话或外部服务。",
    inputSchema: { ...tool.inputSchema, view: z.literal("tools").optional() },
    async run(args, signal) {
      const role = await tool.run(args, signal);
      if (role.isError || args.view !== "tools") return role;
      const live = current && new Map(current().map(t => [t.name, t]));
      const catalog = tools.flatMap(({ name, title, readOnly, autoApprove }) => {
        const entry = live?.get(name);
        if (live && !entry) return [];
        return [{ name, title, readOnly: readOnly && (entry?.readOnly ?? true), autoApprove: autoApprove && (entry?.autoApprove ?? true) }];
      });
      return { content: [{ type: "text" as const, text: JSON.stringify({
        tools: catalog, note: "仅列本会话的 AMO 工具。自动批准标记不授予业务权限，执行时仍核对身份、对象和本次授权。磁盘上的 Skill 和外部服务不在此列。",
      }) }] };
    },
  });
}
