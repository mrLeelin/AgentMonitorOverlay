import { botTaskRequest, coordinatedMessage, sessionRoutingMention, splitAnnotationRefs, splitFileRefItems, type Workspace } from "@amo-studio/protocol";
import { mentionedWorkspaces } from "../../core/workspace-mentions.js";

const workVerb = /^(?:修复|修正|修好|修改|调整|重构|删除|添加|新增|更新|实现|开发|制作|搭建|设计|编写|整理|生成|交付|完成|解决|优化|编排|撰写|排查|处理|补上|(?:修|改)一下|从零(?:开始)?(?:开发|实现|搭建|制作|做)|写(?=一|个|份)|做(?=一|个|份|套|完整|整套)|fix\b|implement\b|build\b|write\b|create\b|update\b|refactor\b)/iu;
const quotedStart = /^[/>「『【“‘"'`]|^(?:举例|例如|比如|假设|引用|转述|示例|原话|原文)(?:[\s，,：:]|如下|是)/u;
const question = /[?？]|(?:怎么|如何|为什么|什么意思|啥意思|为啥|啥时候|什么时候|多久能|能不能|能否|是否|可否|有没有|行不行|要不要|要多久|需要多久|到哪(?:了|儿|一步)|什么进度|进度(?:怎么样|到)|(?:做完|完成|修好|好了|搞定)了吗)|(?:吗|么|怎么样)(?=$|[\s，,。！!；;])|\b(?:what if|how to|how (?:do|can|should)|could you|can you|would you)\b/iu;
const chatOnly = /(?:只|仅|先)(?:是|想|需要|用于)?(?:讨论|聊|探讨|想想|看看|讲讲|问问|了解|说明|解释|分析|评估|给建议|提供(?:建议|思路|方案)|查进度)|(?:不要|不用|不必|别|禁止|无需|先不|暂不|不想|暂缓)(?:你|直接|真的|实际|现在|马上|帮我|给我|另|再)*\s*(?:建|新建|创建|开工|开(?:新)?(?:卡|任务)|执行|实施|改|做|修|开发|动手|带队|派工|分工)|不(?:建卡|建任务|开工|动手|执行)|\b(?:do not|don['’]t|just discuss|hypothetically|remind me)\b/iu;
const checkStatus = /^(?:(?:继续|接着)\s*)?(?:查(?:询|看)|看(?:下|看)|跟进|提醒|汇报|说明|读(?:一下)?|讨论|聊聊|了解)/u;
const continuingWork = /^(?:上次|昨天|之前|刚才|此前)[^。！？\n]{1,45}(?:继续|接着|追加|补充|再改)|^(?:继续|接着)[^。！？\n]{0,15}(?:上次|昨天|之前|刚才|此前).{1,40}(?:改|做|开发|实现|修复)/u;
const extraWork = /^(?:(?:再|顺便|另外再|也)(?:帮我)?(?:加上?|新增|添加|补上?|补充|改下|改一下|调整|优化|修复)|(?:继续|接着)(?:修复|修改|开发|实现|完善|优化|做)|追加(?:要求|需求)|补充(?:要求|需求|测试))(?!了|过|完|好|建议|说明)\s*\S+/u;
const reviseWork = /^(?:把|将)?[\p{L}\p{N} _-]{1,40}(?:改成|改为|换成|调整为|改得|改漂亮)(?!了)\s*\S+/u;
const followUpDiscussion = /^(?:不要|不用|别|先不|暂不|如果|假如|我|他|她|已经|已|听说|据说|建议|考虑|可以|能|想|打算|是不是|假设|讨论|比如|举例)|(?:等我|等你|等到|确认后|同意后|批准后|先不|不要|别发|别把|别急|暂不|假如|如果|解释|说明一下|例子|示例|举例|建议|讨论)|了[。！!\s]*$/u;
const existingAction = /^(?:继续|接着|沿用|恢复|追加|补充|返工|重做|升级主控|continue\b|resume\b)/iu;
const appendToCard = /^(?:在|往|给|把)[^，。；\n]{1,36}(?:追加|补充|继续|接着|恢复|升级主控)|^在[^，。；\n]{1,36}(?:上(?:面)?|里(?:面)?|内)\s*(?:做|改|修|实现|处理)/u;
const taskId = /\btask-[\w-]+/iu;
const existingCard = /(?:原|现有|已有)(?:任务|卡片|卡|工单)|(?:昨天|上次|之前|此前|刚才|那张|这张|上一张).{0,12}(?:任务|卡片|卡|工单)|\bexisting (?:task|card)\b/iu;
const quotedText = /「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|"[^"]*"|'[^']*'|`[^`]*`/gu;
const reviewSubject = /^\s*(?:只读)?(?:核对|检查|复核|审核|评审|验收|审查|排查|调查|审阅)/u;
const noFileEdits = /(?:不要|禁止|不用|无需|不必)(?:改动|修改|改)(?:任何|项目|本地)?(?:文件|代码|源码)(?=$|[\s，,。！？!；;、])/gu;
const requestedDeliverable = /^(?:请\s*)?(?:给我|帮我)\s*(?:一|两|三|几|[1-9]\d*)(?:个|套|份|版|张|篇)(?!\s*(?:建议|思路|想法|解释|意见))[^\s，。！？；;：:]+/u;
const adviceOnly = /^[^，,。！？!；;\n]*(?:建议|思路|想法|意见)(?:吧|就好|即可)?[\s。.!！…]*$/u;
const objectFirstWork = /^(?:把|将)\s*(.+?)\s*(?:(?:修好|修复|删掉|删除|重写|重构|更新|做好|做完)(?:吧)?$|(?:改成|改为|换成|调整为)\s*\S+)/u;
const noSubject = /^(?:(?:一下|下|看看|试试|事情|这个|那个|这件事|那件事|这东西|点东西|它|一套|一个|一份|it|this|that|something|whatever)\s*)*[.。!！…:：]*$/iu;
const clauseBreak = /[\n，,。！？!；;]/u;
/** Only an unquoted id in the addressed clause may restrict the target project. */
export const homeTargetIds = (text: string) => new Set(text.split(quotedText, 1)[0]!.split(clauseBreak, 1)[0]!.match(/\btask-[\w-]+/gu));
export const homeProjects = (projects: readonly Workspace[], text: string) => mentionedWorkspaces(projects, text, true, true);
const projectPrefix = /(?:\bws-[\w-]+|(?:项目|工程|仓库)\s*[:：]|(?:在|针对|到|切到)\s*[^\s，。！？]{1,80}\s*(?:项目|工程|仓库)|(?:在|针对|切到)\s+[\w./-]+\s+|(?:另一个|其他|外部|别的|两个|多个|所有)(?:项目|工程|仓库)|\b[\w.-]+\s+(?:项目|工程|仓库)|\b(?:project|repo)\s*[:：]|^\s*@)/iu;
const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

export const hasHomeProjectReference = (text: string) => {
  const rest = text.replace(/(?:在|到|针对)?\s*@?(?:当前|默认|这个|本)(?:\s*(?:项目|工程|仓库))?/gu, "");
  return projectPrefix.test(rest) || /^(?:项目|工程|仓库)\s+\S/u.test(rest.trim());
};
export const homeWorkSubject = (title: string) => title.replace(workVerb, "").replace(/(?:的)?(?:问题|故障)$/u, "").trim();

export { homeWorkLocation } from "@amo-studio/protocol";

export function targetHomeProject(projects: readonly Workspace[], text: string, selected?: string | null) {
  const all = homeProjects(projects, text);
  const byId = all.filter(project => text.toLowerCase().includes(project.id.toLowerCase()));
  const named = byId.length === 1 && all.every(project => project.name.toLowerCase() === byId[0]!.name.toLowerCase()) ? byId : all;
  if (named.length > 1) return;
  const project = named[0] ?? projects.find(row => row.id === selected);
  const name = named[0];
  const tokens = name ? [name.name, name.id].map(escapePattern).join("|") : "";
  if (tokens && new RegExp("(?:参考|对照|参照|沿用|类似|借用|比照|来自|摘自)\\s*(?:项目\\s*)?@?(?:" + tokens + ")", "iu").test(text)) return;
  const rest = tokens ? text.replaceAll(new RegExp("@?(?:" + tokens + ")", "giu"), "当前") : text;
  if (hasHomeProjectReference(rest.replace(/(?:项目|工程|仓库)\s*[:：]?\s*当前/gu, ""))) return;
  if (selected && named.length && selected !== named[0]!.id) return;
  return project;
}

export function homeIntent(text: string, project?: Workspace, inContext = false): { kind: "chat" | "existing" | "execute" | "lead"; title?: string; contextual?: boolean } {
  text = text.trim();
  if (quotedStart.test(text) || question.test(text) ||
      coordinatedMessage(text) || sessionRoutingMention(text) || splitFileRefItems(text).refs.length || splitAnnotationRefs(text).refs.length) return { kind: "chat" };
  const instruction = botTaskRequest(text, project, !project && hasHomeProjectReference(text));
  const request = instruction.request;
  if (quotedStart.test(request) || checkStatus.test(request)) return { kind: "chat" };
  const { lead, execution } = instruction;
  // A standalone staffing instruction still needs a concrete assignment after it.
  const follow = lead && /^[，,]/u.test(request.slice(lead[0].length)) ? request.slice(lead[0].length + 1).trimStart() : "";
  if (follow && !workVerb.test(follow) && !objectFirstWork.test(follow) && !reviewSubject.test(follow)) return { kind: "chat" };
  const firstClause = (lead && follow ? lead[0] + follow : request).split(clauseBreak, 1)[0]!.trim();
  // "带队核对，不要改文件" still explicitly asks for a review. Keep the original limits in the handoff.
  const reference = request.replace(quotedText, "").split(clauseBreak, 1)[0]!;
  const referencesId = taskId.test(reference);
  const explicitContinuation = (referencesId || existingCard.test(reference)) && (existingAction.test(reference) || appendToCard.test(reference));
  const intent = lead && reviewSubject.test(firstClause.slice(lead[0].length)) || explicitContinuation ? text.replace(noFileEdits, "") : text;
  if (chatOnly.test(intent) || /(?:不要|不用|不必|别|禁止|无需|先不|暂不|不想|暂缓)\s*开(?:启|个)?主控/u.test(intent)) return { kind: "chat" };
  const work = workVerb.exec(firstClause);
  const action = lead ?? work;
  // Match the whole request so generating a file or carrying out a suggestion remains work.
  const deliverable = !action && requestedDeliverable.test(text);
  if ((work?.[0] === "生成" || deliverable) && adviceOnly.test(request)) return { kind: "chat" };
  if (inContext && followUpDiscussion.test(explicitContinuation ? request.replace(noFileEdits, "") : request) && (referencesId || existingCard.test(reference) || continuingWork.test(reference))) return { kind: "chat" };
  if ((referencesId || existingCard.test(reference)) &&
      (existingAction.test(reference) || appendToCard.test(reference) || (action && referencesId))) return { kind: "existing" };
  if (continuingWork.test(reference)) return { kind: "existing" };
  // A reference to earlier work alone doesn't authorize the following conversation as a work order.
  if (inContext && !action && continuingWork.test(request.replace(quotedText, ""))) {
    const next = request.replace(quotedText, "").split(clauseBreak)[1]?.trim();
    if (!next || !extraWork.test(next) || adviceOnly.test(request) || followUpDiscussion.test(request)) return { kind: "chat" };
    return { kind: "existing", contextual: true };
  }
  if (inContext && !lead && !work && (extraWork.test(reference) || reviseWork.test(reference))) {
    if (adviceOnly.test(request) || followUpDiscussion.test(request)) return { kind: "chat" };
    return { kind: "existing", contextual: true };
  }
  // A progress report with a completed verb is a statement, even if it starts with an action word.
  if (action && /^(?:了|过了|完了|完毕|好了)(?=\S|$)/u.test(firstClause.slice(action[0].length))) return { kind: "chat" };
  const subject = action ? firstClause.slice(action[0].length).trim() : objectFirstWork.exec(firstClause)?.[1]?.trim();
  if (subject === undefined ? !deliverable : noSubject.test(subject)) return { kind: "chat" };
  const title = request.split(/[\n。！？；;]/u, 1)[0]!.trim().replace(/[,，。!！]+$/u, "").slice(0, 100);
  return { kind: execution, title };
}
