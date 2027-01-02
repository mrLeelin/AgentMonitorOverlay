import { defaultScript, type MockScript } from "@amo-studio/testkit";

type Conversation = {
  本人: string;
  上下文: { 本人: string; 回复: string }[];
  可用项目: { 编号: number; 名称: string }[];
  近期交办: { 编号: number; 标题: string }[];
};

/** Script only the isolated model. The actual composer, Host, grants and receipts stay in the loop. */
export function composerModel(decide: (conversation: Conversation) => object, respond: MockScript = defaultScript): MockScript {
  return request => {
    const text = request.lastUserText;
    if (text.startsWith("{")) {
      let data;
      try { data = JSON.parse(text); }
      catch { return respond(request); }
      if (data.单聊意图) return { kind: "text", text: JSON.stringify(decide(data)) };
      if (data.收尾核对) return { kind: "text", text: '{"action":"wait"}' };
    }
    return respond(request);
  };
}

export function assign(evidence: string, title: string, options: { kind?: "execute" | "lead"; changesAllowed?: boolean; useWorktree?: boolean; project?: number } = {}) {
  return { action: "assign", kind: "execute", changesAllowed: true, title, evidence, ...options };
}
