import type { GroupPolicy } from "./bot-library.js";
import type { GroupWorkSource } from "./bot-group-work.js";
import { botMentionNames } from "./bot-mentions.js";
import type { BotGroupPost } from "./bots.js";

type Named = { id: string; name: string };
type SendDecision =
  | { action: "discuss"; workspaceId?: string }
  | { action: "clarify"; issue: string }
  | { action: "work"; workspaceId: string; source?: GroupWorkSource; title: string; nominee?: string };

const normalized = (text: string) => text.normalize("NFKC").toLowerCase();

export function groupProjectNames<P extends Named>(text: string, projects: readonly P[]): P[] {
  const input = normalized(text);
  return projects.filter(p => {
    const name = normalized(p.name.trim());
    if (!name) return false;
    let index = input.indexOf(name);
    while (index !== -1) {
      const end = index + name.length;
      const embedded = /^[a-z0-9]/.test(name) && /[a-z0-9_-]/.test(input[index - 1] ?? "") ||
        /[a-z0-9]$/.test(name) && /[a-z0-9_-]/.test(input[end] ?? "");
      if (!embedded && (name.length > 1 || input[end] === ":")) return true;
      index = input.indexOf(name, index + 1);
    }
    return false;
  });
}

// Check the entire message for reservations first, including clauses after a positive imperative.
// Only the person's own text goes through this path, never a model reply.
const quoted = /[“”‘’「」『』"\x60]|(?:^|\s)[>【]|记住[:：]|记录规则|存入知识库|通用讨论|举例|示例|原文|转述|引用|他说|她说|比如|例如|假如|如果|假设|假装|举个例子/u;
const question = /[?？]|是不是|会不会|该不该|合不合适|难不难|对不对|值不值|好不|是否|能否|可否|要不要|能不能|可不可以|怎么|如何|为什么|什么|啥意思|行不行|有没有|好不好|何时|有多|行吗|多少|多久|多长时间|几天|哪[个些里]|有何|可行性|工作量|[吗呢嘛](?:\s|[。!，,]|$)|(?:可以|行|好|行得通)不[。!]?$|(?:可以|行|好|行得通)么[。!]?$|了没|完成没|做完没/u;
const deferred = /讨论|聊聊|先看|先给|先出|先说|先问|先评估|先分析|先确认|先研究|先想|看看|给我看|等我|等下|待确认|待定|再决定|再说|之前|暂缓|暂停|取消|停止|撤销|暂时|暂不|先不|不(?:用|必|要|许|准|开工|改|做|动|执行|开发|实现|需要|着急|急|可以|打算)|没让|还没|(?:^|[，,\s]|先|暂时)别|禁止|不得|不允许|不能|切勿|等(?:待)?(?:我|本人|审批|确认|同意|评审)|别(?:做|改|执行|开工|动手)|仅供|只(?:看|说|分析|评估|复核|讨论|考虑)|请示|问一下|征求|提意见|觉得|考虑|想法/u;
const statusOrProposal = /^(?:实现|开发|新增加|新增|增加|修改|改进|修复|调整|更新|完成|优化|检查|验证|测试)(?:了|过|通过|失败|没通过|结束|完成|前|后|中|进度|情况|状态|方案|思路|建议|成本|记录|计划|报告|结果|方法|难度|方式|人员)|(?:进度|状态|情况|问题|做完|好了|搞定|成功|完成)了[。!]*$|(?:出|给|写|聊|看|想|讨论).{0,18}(?:方案|建议|思路|可行性|计划)/u;
const approval = /^(?:直接|现在|正式|立即|马上)?(?:按(?:照)?|照着?|采用)(?:这(?:一)?(?:个|版|份|套)?|刚才的?|上面(?:的)?|第[一二三四五六七八九十\d]+个|推荐的?|你(?:们)?的?)?(?:方案|计划|设计稿|改进方案|建议)?(?:来)?(?:执行|实施|开工|开始|实现|做|改|开发|推进|落地|动手)吧?(?:[。!,\s]|$)/u;
const briefApproval = /^(?:直接|现在|正式|立即|马上)?(?:开工|开始(?:执行|实施|开发|制作)|这么做|这样做|照办)(?:吧)?[。!.\s]*$/u;
const imperative = /^(?:实现|开发|新增|增加|添加|加上|加一个|改一下|改下|设计一个|制作|重做|重构|重写|修改|改造|改进|优化|修复|修好|调整|更新|完成|做一个|做一套|做个|设计并实现|重新设计|接入|补上|补齐|写一个|处理|解决|核对|测试|验证|检查|排查|编写|交办:)\s*[\p{L}\p{N}][^\r\n]+/u;
const changeObject = /^(?:把|将|给|为).{1,100}(?:改成|改为|改好|改掉|增加|新增|添加|加一个|加上|加到|改一下|重新设计|做完|做好|做出来|替换|实现|修好|修复|优化|调整|补上|接入|更新|重做|落地|完成)/u;

export function groupWorkIntent(content: string): "discuss" | "assign" | "approve" {
  const text = content.normalize("NFKC").trim();
  if (!text || quoted.test(text) || question.test(text) || deferred.test(text)) return "discuss";
  const request = text.replace(/^(?:(?:好(?:的)?|可以|同意|确认|没问题)[,、\s]*)?(?:那就|就|那)?(?:请|麻烦)?(?:你们|你)?/u,"").trim();
  if (/^可以开工了[。!.\s]*$/u.test(text) || approval.test(request) || briefApproval.test(request)) return "approve";
  const command = request.replace(/^(?:帮我|给我|请|直接|立刻|立即|马上|现在|开始|动手|你们|我需要你们|我要求你们|交给你们|安排|着手|去|先|\s|[:,])*/u,"");
  if (statusOrProposal.test(command)) return "discuss";
  if (/^(?:实现|执行|落实|采纳|采用|实施|落地|继续做|做|完成)(?:这(?:一)?[个份套版]?|刚才的?|上面的?|推荐的?|第[一二三四五六七八九十\d]+个)(?:方案|计划|设计稿|改进方案)/u.test(command) ||
      /^(?:把|将)(?:这[个份套版]?|刚才的?|上面的?)(?:方案|计划|设计稿).{0,6}(?:落地|实现|做完|做好)/u.test(command)) return "approve";
  return imperative.test(command) || changeObject.test(command) ? "assign" : "discuss";
}

/** Only the latest user topic can be approved by a pronoun. A later unfinished topic invalidates an older plan. */
function latestPlan(posts: readonly BotGroupPost[]) {
  const root = posts.find(p => !p.rootPostId && !p.author && !p.acknowledgement);
  if (!root?.scope?.workspaceId || root.scope.invite || root.scope.batch || root.discussion ||
    root.coordination?.stage !== "input" || root.coordination.rootId !== root.id || root.coordination.stopped || root.coordination.issue) return;
  const summary = posts.find(p => p.rootPostId === root.id && p.coordination?.stage === "summary");
  if (!summary?.coordination || summary.coordination.rootId !== root.id || summary.coordination.hostId !== root.coordination.hostId ||
    summary.coordination.stopped || summary.coordination.issue) return;
  const result = summary.replies.find(r => r.botId === root.coordination!.hostId && r.status === "completed" && r.result?.trim());
  if (!result?.result) return;
  // Isolated answers and actual proposals both have a summary post. A casual reply is not a plan.
  const proposal = /方案|提案|设计稿|实施计划|改进建议|分工|第一步|第一阶段|改版方向|分镜|步骤/u;
  if (!proposal.test(result.result) && !proposal.test(root.text) && !/讨论|改进|改版|设计|怎么改/u.test(root.text) &&
      groupWorkIntent(root.text) !== "assign") return;
  if (/^(?:好的?[。！!]?|谢谢|收到|没问题|不清楚|不知道|可以)[。！!\s]*$/u.test(result.result.trim())) return;
  return { workspaceId: root.scope.workspaceId, request: root.text, answer:result.result, source: { postId:summary.id, replyId:result.id } };
}

function matchesOption(request:string, answer:string) {
  const selection = /第([一二三四五六七八九十\d]+)个方案/u.exec(request)?.[1];
  if (!selection) return true;
  const position = Number(selection) || "一二三四五六七八九十".indexOf(selection) + 1;
  if (position < 1 || position > 10) return false;
  const labels = [String(position), "一二三四五六七八九十"[position - 1], "abcdefghij"[position - 1]];
  for (const match of normalized(answer).matchAll(/方案\s*([a-j一二三四五六七八九十]|\d+)|第([一二三四五六七八九十]|\d+)个方案/gu))
    if (labels.includes(match[1] ?? match[2])) return true;
  return false;
}

/** Shared between the composer and the work transaction. Never use a group default to move a plan across projects. */
export function groupSendDecision(content: string, policy: GroupPolicy, projects: readonly Named[], members: readonly Named[],
  posts: readonly BotGroupPost[]): SendDecision {
  const text = content.trim();
  if (/^通用讨论\s*[：:]/u.test(text)) return { action:"discuss" };
  const names = groupProjectNames(text, projects);
  const project = names.length === 1 ? names[0] : undefined;
  const workspaceId = project?.id ?? policy.workspaceId;
  const addressed = botMentionNames(text, ["everyone", ...members.map(b => b.name)]);
  let request = normalized(text);
  let nominee: string | undefined;
  for (let i=0; i<2; i++) {
    if (project && request.startsWith(normalized(project.name) + ":")) {
      request = request.slice(normalized(project.name).length + 1).trim();
      continue;
    }
    const member = members.find(b => {
      const name = normalized(b.name);
      return [name, "@" + name].some(prefix => request.startsWith(prefix) && /^[,:\s]/u.test(request.slice(prefix.length)));
    });
    if (!member || nominee) break;
    nominee = member.id;
    request = request.slice(normalized(member.name).length + Number(request.startsWith("@"))).replace(/^[,:\s]+/u, "");
  }
  const intent = groupWorkIntent(request);
  if (policy.mode === "review" || intent === "discuss" || (policy.mode === "plan" && intent !== "approve"))
    return {action:"discuss",workspaceId};
  const unknownName = !project && projects.some(p=>p.name.length>1 && normalized(text).includes(normalized(p.name)));
  if (unknownName || !project && /(?:[\p{L}\d._-]+\s*项目|(?:给|为|在)\s*[a-z0-9._-]+\s*(?:添加|加一个|增加|新增|开发|实现))/iu.test(text.replace(/(?:本|当前|这个|该|默认)项目/gu,"")))
    return { action:"clarify", issue:"找不到消息中提到的项目，请写明工作台里的项目名。" };
  if (project && project.id !== policy.workspaceId && !normalized(text).startsWith(normalized(project.name) + ":") &&
      /参考|参照|对标|类似|像|一样|借鉴|沿用|模仿|仿照|对比|学习|复用|借用|风格/u.test(text))
    return {action:"clarify",issue:"项目名可能是参考对象。请在开头写「目标项目名：」再交办。"};
  if (names.length > 1 || /另一个项目|其他项目|多个项目|两个项目|所有项目|跨项目|这几个项目|各个项目/u.test(text))
    return { action:"clarify", issue:"这条交办涉及多个项目。请每次只交办一个项目，或先分项目讨论。" };
  if (addressed.length && (addressed.length !== 1 || !members.some(b => b.id === nominee && addressed.includes(b.name))) || /[@＠]/u.test(request))
    return { action:"clarify", issue:"请在开头只点名一位带队成员，或去掉点名由团队安排。" };
  const plan = intent === "approve" ? latestPlan(posts) : undefined;
  if (intent === "approve" && !plan)
    return {action:"clarify",issue:"没有可直接采用的最新方案。请等讨论完成，或在原方案下交办。"};
  if (plan && !matchesOption(request, plan.answer))
    return {action:"clarify",issue:"最新汇总中没有对应编号的方案。请写明要采用的内容。"};
  if (plan && project && project.id !== plan.workspaceId)
    return {action:"clarify",issue:"这份方案属于另一个项目，请先在目标项目讨论。"};
  const id = plan?.workspaceId ?? workspaceId;
  if (!id || !projects.some(p => p.id === id)) return {action:"clarify",issue:"请在消息中写明项目名，例如「SuperCards：实现入场动画」。"};
  if (text.length > 6000) return {action:"clarify",issue:"交办要求最多 6000 字，请精简后再发。"};
  return {action:"work",workspaceId:id,source:plan?.source,nominee,title:(plan?.request ?? text).replace(/\s+/gu," ").slice(0,40)};
}
