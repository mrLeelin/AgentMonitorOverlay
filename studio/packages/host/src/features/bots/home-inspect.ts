import type { Workspace } from "@amo-studio/protocol";
import { z } from "zod";
import { HostError } from "../../core/shared.js";
import { projectDirectories } from "./group-directories.js";
import { checkedRoot, inspectFiles, type Inspection } from "./group-files.js";
import { inspectGit } from "./group-git.js";
import { directoryReport, projectQuery } from "./group-intent.js";

const project=z.number().int().positive().optional();
export const homeLookup=z.discriminatedUnion("action",[
  z.object({action:z.literal("directories"),depth:z.union([z.literal(1),z.literal(2)]).optional(),project}).strict(),
  z.object({action:z.literal("inspect"),query:projectQuery,project}).strict(),
]);

// Only the workspace chosen from the caller's current roster supplies a path. Shared readers enforce the same
// visibility, filesystem and Git boundaries as team chat. A model can explain their evidence but cannot replace it.
export async function inspectHome(workspace:Workspace,lookup:z.infer<typeof homeLookup>,question:string,
    history:{本人:string;回复:string;查询?:true}[],revalidate:()=>void,signal:AbortSignal=AbortSignal.timeout(60000)):Promise<{reply:string;inspection?:true}> {
  const check=()=>{signal.throwIfAborted();revalidate();};
  check();
  if (lookup.action==="directories") {
    const depth=lookup.depth??1;
    const list=await projectDirectories(workspace.path,signal,depth).catch(()=>undefined);
    check();
    if (!list) return {reply:"无法读取项目目录，请检查项目路径和读取权限。"};
    if (!list.paths.length) return {reply:list.truncated?"在已查看的范围内未找到普通子目录。":"项目根目录没有可列出的普通子目录。"};
    return {reply:directoryReport(list,"",depth),inspection:true};
  }
  const query=lookup.query;
  if (query.kind==="git" && query.workingFiles?.some(name=>!question.includes(name) && !history.some(r=>r.本人.includes(name))))
    return {reply:"未能在本人消息中核对指定文件，请提供项目相对路径。"};
  let evidence:Inspection;
  if (query.kind==="previous") {
    const prior=history.findLast(r=>r.查询);
    if (!prior) return {reply:"没有可复用的同项目查询结果，本次没有重新读取。"};
    evidence={report:"沿用此前的只读结果，未重新查询。",excerpts:[prior.回复]};
  } else {
    try {
      const before=await checkedRoot(workspace.path);
      check();
      evidence=query.kind==="git" || query.kind==="diff" ? await inspectGit(workspace.path,query,check) :
        await inspectFiles(workspace.path,query.terms,query.kind==="source",check,undefined,signal);
      const after=await checkedRoot(workspace.path);
      if (before.ino!==after.ino || before.dev!==after.dev) throw new Error();
    } catch (error) {
      check();
      if (error instanceof HostError) throw error;
      return {reply:"本次只读查询未完成，请检查项目路径、读取权限和仓库状态。"};
    }
    check();
  }
  if (evidence.blocked) return {reply:evidence.report};
  return {reply:[evidence.report,...evidence.excerpts??[]].join("\n\n").slice(0,8000),inspection:true};
}
