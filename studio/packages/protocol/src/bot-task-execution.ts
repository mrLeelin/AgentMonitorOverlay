const requestLeadIn = /^(?:(?:请你来|请你|请|帮我|麻烦你来|麻烦你|麻烦|给我|替我|由你|你来|你负责|我需要你|我想让你|交给你|你(?=帮我|独立|单独|自己|一个人|带队|牵头|统筹)|直接|现在|(?:自己|独立|单独|一个人)(?:来做|做|完成|执行|处理)(?=[，,：:])|独立|单独|自己|一个人|先|务必|please\b)[\s，,：:]*)+/iu;
const leadVerb = /^(?:开(?:启|个)?主控(?:任务)?(?:来|完成)?|带队(?:来|完成)?|牵头(?:完成)?|统筹|拆分(?:任务|工作)|安排(?:分工|团队)|让[^，。；!?！？\n]{1,14}带队|lead\b|coordinate\b)/iu;
const fullSystem = /^(?:(?:开发|实现|搭建|制作|设计|做)\s*(?:一套|一个)?\s*(?:完整的?|整套|一整套|从零)|(?:开发|实现|搭建|制作|做)\s*(?:一套|一个)|从零(?:开始)?(?:开发|实现|搭建|制作|做)|(?:build|implement|create)\s+(?:(?:a|an|the)\s+)?(?:complete|full|end-to-end)\b)[^，,。；;\n]{0,38}(?:系统|平台|应用|\b(?:system|platform|app|application)\b)(?=$|[\s，,。；;！!、：:（(]|并(?:部署|上线|交付|验收))/iu;
const projectStart = /^(?:(?:请|先|麻烦)\s*)?(?:在|给|为|针对|到|去)\s*/u;
type Project = { id: string; name: string };
const assignmentPrefix = /^(?:请|麻烦|由|让|交给|还是|就|只让|帮我|给我|直接|现在|这次|这项工作|这个任务|这个|我想让|我需要|你|来|负责|\s)*/u;
const solo = /^(?:独立|单独|自己|一个人)(?:做|完成|来|负责|处理|搞定|开发|实现|搭建|制作|设计|从零|修复|修改|执行|解决|$)(?!的|后交给|完交给)|^(?:不(?:要|用|必)?|别|禁止|无需)(?:你)?(?:带队|分工|拆分|派工|找人|找(?:其他|别的|其它)(?:人|机器人)|安排其他|委托|开主控)|\b(?:on your own|by yourself|solo|independently)\b/iu;
const teamInstruction = /^(?:带队|牵头|统筹|分工|安排分工|拆分任务|组织团队|安排团队)(?:做|完成|处理|执行|开发|实现|交付|协作|来|吧|即可|就好)*$/u;

function stripProject(text: string, project?: Project, unknownProject = false) {
  let request = text.trim().replace(requestLeadIn, "");
  if (project) {
    const start = request.replace(projectStart, "").replace(/^@/u, "").replace(/^(?:项目|工程|仓库)\s*[:：]?\s*/u, "");
    const prefix = [project.name, project.id].sort((a, b) => b.length - a.length).find(token => start.toLowerCase().startsWith(token.toLowerCase()));
    if (prefix) request = start.slice(prefix.length).replace(/^(?:\s*(?:项目|工程|仓库|里|中|内))*[\s，,:：]*/u, "");
  }
  request = request.replace(/^(?:在|到|针对)?\s*(?:当前|默认|这个|本)(?:项目|工程|仓库)(?:里|中|内)?[\s，,:：]*/u, "");
  if (!project && unknownProject) {
    request = request.replace(/^(?:(?:在|到|针对|切到)\s*[^\s，。！？]{1,80}\s*(?:项目|工程|仓库)|(?:在|到|针对|切到)\s+[\w./-]+|(?:项目|工程|仓库)\s*[:：]?\s*[^\s，。！？]+)[\s，,:：]*/u, "");
  }
  return request;
}

// Choose the execution path only. The main chat checks intent, existing work and grants separately.
export function botTaskRequest(text: string, project?: Project, unknownProject = false) {
  const projectStripped = stripProject(text, project, unknownProject);
  const request = projectStripped.replace(requestLeadIn, "");
  const lead = leadVerb.exec(request);
  const clauses = [text, projectStripped].flatMap(value => value.replace(/「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|"[^"]*"|'[^']*'|\x60[^\x60]*\x60/gu, "引用")
    .split(/[\n，,。！？!；;：:]/u).map(part => part.trim().replace(assignmentPrefix, "")));
  const independent = clauses.some(part => solo.test(part));
  const team = lead || clauses.some(part => teamInstruction.test(part)) || fullSystem.test(request.split(/[\n，,。！？!；;]/u, 1)[0]!);
  return { request, lead, independent, execution: !independent && team ? "lead" : "execute" } as const;
}

export function botTaskExecution(text: string, project?: Project): "lead" | "execute" {
  return botTaskRequest(text, project).execution;
}

export function homeWorkLocation(text: string, defaultIsolated: boolean) {
  const quotedText = /「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|"[^"]*"|'[^']*'|`[^`]*`/gu;
  const instruction = text.replace(quotedText, "");
  const readOnly = /(?:只读|仅读取|仅阅读|只看不改|不(?:要|用|必)?(?:修改|改动|写入|更改|改)(?:任何|项目|本地)?(?:文件|代码|源码)|read[ -]?only\b)/iu.test(instruction)
    && !/(?:不要|不是|取消|解除)只读/u.test(instruction);
  const separate = /(?:独立|隔离|新建|新开)(?:的)?工作树|(?:指定|检出|基于|按|仅查|只看)\s*(?:提交|commit|HEAD)\b|\b(?:commit|提交)\s*[0-9a-f]{7,40}\b/iu.test(instruction);
  const current = /(?:不必|不需要|不要|不用|无需|禁止|别|不)\s*再?另?去?(?:开|建|启用|使用|用|创建|新开|新建|切换到)?\s*(?:一个)?(?:新的?)?(?:独立|隔离)?的?工作树|(?:当前|原)(?:项目|工程|仓库)?(?:工作区|目录|工作树)|包含未提交/u.test(instruction);
  return { readOnly, useWorktree: !current && (separate || defaultIsolated && !readOnly) };
}
