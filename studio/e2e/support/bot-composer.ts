import { chatScript } from "./chat-tools.js";
import { defaultScript, type MockScript } from "@amo-studio/testkit";

type Conversation = {
  本人: string;
  上下文: { 本人: string; 回复: string }[];
  可用项目: { 编号: number; 名称: string }[];
  近期交办: { 编号: number; 标题: string }[];
};

/** The mock employee reads the same live tool result that supplies the real grant and receipt checks. */
export function composerModel(decide: (conversation: Conversation) => object, respond: MockScript = defaultScript): MockScript {
  return chatScript(()=>true,facts=>decide(facts as Conversation),request => {
    const text = request.lastUserText;
    if (text.startsWith("{")) {
      let data;
      try { data = JSON.parse(text); }
      catch { return respond(request); }
      if (data.收尾核对) return { kind: "text", text: '{"action":"wait"}' };
    }
    return respond(request);
  });
}

export function assign(evidence: string, title: string, options: { kind?: "execute" | "lead"; confirmFirst?:true; changesAllowed?: boolean; useWorktree?: boolean; project?: number } = {}) {
  return { action: "assign", kind: "execute", changesAllowed: true, title, evidence, ...options };
}
