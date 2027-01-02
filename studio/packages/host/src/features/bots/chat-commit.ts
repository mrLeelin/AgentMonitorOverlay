import { z } from "zod";
import { supportsIsolatedReply, type SessionRuntime, type StudioBot, type Workspace } from "@amo-studio/protocol";
import type { HostCore } from "../../core/feature.js";
import { HostError } from "../../core/shared.js";
import { botChatWhoami, botChatSkill } from "../../core/bot-chat-skill.js";
import type { Store } from "../../store/store.js";
import { chatAccess, chatWriteNeedsApproval } from "./chat-access.js";
import { jsonAnswer } from "../botdata/conversation.js";
import { assertLocalCommitAvailable, reserveChatCommit } from "../botdata/group-dispatch.js";
import { assignmentFingerprint } from "./assignment.js";
import { prepareChatCommit } from "./chat-git.js";
import { CHAT_COMMIT_PREFIX } from "../../store/kv-keys.js";
import { chatWindow } from "./chat-window.js";
import { safeText } from "./group-files.js";

const message=z.string().trim().min(1).max(4000).refine(safeText);
const scope=z.union([
  z.object({mode:z.literal("staged"),message}).strict(),
  z.object({mode:z.literal("files"),files:z.array(z.number().int().positive()).min(1).max(160),message}).strict(),
  z.object({action:z.literal("clarify"),question:z.string().trim().min(1).max(240).refine(safeText)}).strict(),
]);
// A private Bot selects files from the manifest in its own ongoing conversation.
export const commitSelection=z.object({manifest:z.string().length(64),selection:scope,previous:z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).nullable().optional()}).strict();
const receiptKey=(operation:string)=>CHAT_COMMIT_PREFIX+assignmentFingerprint([operation]);
export function batchReceipt(store:Store,operation:string) {
  const row=store.getKv(receiptKey(operation));
  if (!row) return;
  const saved=JSON.parse(row.value);
  if (saved.batch && saved.reply) return saved.batch as {sha:string;branch:string;workspaceId:string;path:string;version:string;previous:string|null};
}
export type CommitSelection=z.infer<typeof commitSelection>;
export function commitManifest(version:unknown,projectId:string,stamp:string) {
  return assignmentFingerprint([version,projectId,stamp]);
}

type Runtime=Pick<HostCore,"runtime"|"commonWorkspace"|"stopping">;
export interface ChatCommit {
  branch:string;
  preview:string;
  confirmation:boolean;
  policyApproval:boolean;
  run:(operation:string,check:()=>void,origin:{sessionId:string}|{id:string},beforeWrite?:()=>void)=>Promise<string>;
}

export function commitAccess(store:Store,bot:StudioBot,project:Workspace,runtime:SessionRuntime,sessionId?:string) {
  const access=chatAccess(store,bot,project.id,runtime,sessionId);
  if (!bot.enabled || access.mode==="read-only" || (sessionId ? runtime==="remote" : !supportsIsolatedReply(runtime)))
    throw new HostError("read_only","当前机器人没有本地提交权限，请核对项目和执行授权。");
  return access;
}

// This is the selected employee's tool turn. Only the original request and the live list of changes determine the selection.
export async function planChatCommit(host:Runtime,store:Store,bot:StudioBot,project:Workspace,
  input:{entry:string;request:string;context?:string;native?:{version:unknown;commit:CommitSelection};signal?:AbortSignal;access:ReturnType<typeof commitAccess>;confirmFirst?:true;options?:{model?:string;effort?:string}},check:()=>void
):Promise<ChatCommit|{reply:string;clarify?:true}> {
  const signal=AbortSignal.any([...(input.signal?[input.signal]:[]),AbortSignal.timeout(60000)]);
  const fresh=()=>{
    signal.throwIfAborted();
    if (host.stopping) throw new HostError("conflict","本次提交已取消。");
    check();
  };
  fresh();
  if (!input.native && !host.runtime.replyOnly) throw new HostError("conflict","当前模型无法核对提交范围。");
  assertLocalCommitAvailable(store,project.id);
  const confirmation=chatWriteNeedsApproval("commit",input.access,input.confirmFirst);
  const {facts,commit,stamp}=await prepareChatCommit(project.path,fresh,input.access.mode==="limited");
  if (input.native && input.native.commit.manifest!==commitManifest(input.native.version,project.id,stamp))
    throw new HostError("conflict","本次消息、仓库或清单已变化，未提交。请重新核对改动。");
  const previous=input.native?.commit.previous;
  if (previous && facts.head!==previous) throw new HostError("conflict","当前 HEAD 与上批提交不一致，请核对版本。");
  if (facts.empty) return {reply:"已检查本地 Git，当前项目没有需要提交的改动。"};
  if (!facts.files.length) return {reply:"当前改动无法在聊天里安全核对，未提交。"};
  const text=input.native ? undefined : await host.runtime.replyOnly!({
    cwd:host.commonWorkspace().path,signal,profileId:bot.profileId,
    options:input.options??{model:bot.model??undefined,effort:bot.effort??undefined},
    instructions:[botChatWhoami(bot,{入口:input.entry,项目:project.name,本轮能力:"核对本地提交范围",对话对象:"本机本人",执行权限:input.access.mode,需本人确认:confirmation}),
      botChatSkill(),botChatSkill("commit")].join("\n\n"),
    text:chatWindow({本地提交:true,本人:input.request,上文:input.context,仓库:facts}),
  });
  fresh();
  const parsed=scope.safeParse(input.native ? input.native.commit.selection : jsonAnswer(text!));
  if (!parsed.success) throw new HostError("conflict","没有收到有效的提交范围，未修改仓库。");
  const selection=parsed.data;
  if ("action" in selection) return {reply:selection.question,clarify:true};
  const selected=selection.mode==="staged" ? facts.files.filter(f=>f.staged) : facts.files.filter(f=>selection.files.includes(f.id));
  if (selection.mode==="staged" ? !facts.stagedAllowed : selected.length!==selection.files.length || selected.some(f=>!f.selectable))
    throw new HostError("conflict","选中的改动无法按原范围提交，未修改仓库。");
  const review=selected.filter(f=>"requiresReview" in f && f.requiresReview);
  const preview=[selection.mode==="staged"?"只提交当前暂存的内容":"按文件提交下列改动",...selected.map(f=>review.includes(f)?"内容检查提示，请先在本机核对是否含敏感信息，再确认提交："+f.path:f.path),"",selection.message].join("\n");
  return {branch:facts.branch,preview,policyApproval:confirmation,confirmation:confirmation || review.length>0,async run(operation,guard,origin,beforeWrite) {
    const key=receiptKey(operation);
    const binding=assignmentFingerprint([bot.id,project.id,project.path,input.entry,input.request,input.context,selection,stamp]);
    const prior=store.getKv(key);
    if (prior) {
      const saved=JSON.parse(prior.value);
      if (saved.binding===binding && saved.reply) return saved.reply as string;
      throw new HostError("conflict","本次操作已登记，请核对本地提交记录，不会重复提交。");
    }
    guard();
    const release=reserveChatCommit(store,project.id);
    try {
      // Keep a durable reservation across the Git write. A crash or a lost response must never commit subsequent edits.
      const result=await commit(selection,guard,()=>{
        beforeWrite?.();
        store.setKv(key,JSON.stringify({binding,origin,workspaceId:project.id}));
      });
      const reply="已在本地提交 "+result.count+" 个文件，提交号 `"+result.sha+"`。没有推送。";
      const batch=previous===undefined ? undefined : {previous,sha:result.sha,branch:result.branch,workspaceId:project.id,path:project.path,version:input.native!.version};
      store.setKv(key,JSON.stringify({binding,origin,workspaceId:project.id,reply,batch}));
      return reply;
    } finally { release(); }
  }};
}
