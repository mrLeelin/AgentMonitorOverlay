import { readFileSync } from "node:fs";
import { botCanSeeProject, type Id } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { HostError } from "../../core/shared.js";
import { personalChatContact } from "../../store/responsibility.js";
import { BOT_OPERATION_PREFIX as prefix } from "../../store/kv-keys.js";
import { assertBotsEnabled } from "../botdata/data.js";
import { assignmentFingerprint } from "./assignment.js";
import { roomBinding, visibleJob, type Origin } from "./operation-scope.js";
import type { BotsFeature } from "./service.js";

type Host=FeatureHost<"attachments">;
export type Source={origin:Origin;messageId:string;botId:string;workspaceId:string;path:string;jobId?:string;audience?:string};
type Saved=Source & {state:"started"|"done";summary?:string;detail?:string;imageId?:string;binding:string};
export type Output={summary:string;detail:string;image?:Buffer;mime?:"image/jpeg"|"image/png"};
export type Receipt={reply:string;operation:{id:Id;image?:true;taskId?:Id}};
const denied=()=>new HostError("read_only","原聊天或项目权限已变化，暂时无法查看这次操作。");

// Keep large results out of session items, model history, and public group posts. A result never becomes a user attachment.
export class OperationRecords {
  constructor(private readonly host:Host,private readonly bots:BotsFeature) {}

  private load(id:Id) {
    const row=this.host.store.getKv(prefix+id);
    return row && JSON.parse(row.value) as Saved;
  }

  prepare(source:Source,binding:string) {
    const id=assignmentFingerprint([source.origin.kind,source.messageId]);
    const existing=this.load(id);
    const receipt=(row:Saved):Receipt=>({reply:row.summary!,operation:{id,...(row.imageId && {image:true}),...(row.jobId && {taskId:row.jobId})}});
    if (existing && (existing.binding!==binding || existing.state!=="done"))
      throw new HostError("conflict","这次操作已开始，请先核对实际结果，不会重复执行。");
    const key=prefix+id,store=this.host.store;
    return {
      previous:existing && receipt(existing),
      reserve:()=>{
        if (store.getKv(key)) throw new HostError("conflict","这次操作已经登记。");
        store.setKv(key,JSON.stringify({...source,binding,state:"started"}));
      },
      save:(result:Output)=>{
        const imageId=result.image && result.mime && this.host.attachments.save(result.image,{
          name:result.mime==="image/jpeg"?"preview.jpg":"preview.png",mime:result.mime,
        }).id;
        const record:Saved={...source,binding,state:"done",summary:result.summary,detail:result.detail,imageId};
        store.setKv(key,JSON.stringify(record));
        return receipt(record);
      },
    };
  }

  read(id:Id,part:string|null,expected?:Origin):{detail:string;image?:string} {
    const {store}=this.host;
    assertBotsEnabled(store);
    const record=this.load(id);
    if (!record || record.state!=="done") throw denied();
    const {origin,workspaceId,botId,jobId,messageId}=record;
    const project=this.host.requireLiveWorkspace(workspaceId);
    const actor=this.bots.bot(botId);
    if (project.path!==record.path || !actor.enabled || !botCanSeeProject(actor,project)) throw denied();
    if (origin.kind==="bot") {
      if (expected && (expected.kind!=="bot" || expected.sessionId!==origin.sessionId)) throw denied();
      const session=store.getSession(origin.sessionId);
      const item=store.getItem(messageId);
      const reply=item?.type==="notice" && item.botConversation;
      if (!session || session.archivedAt || session.holderRetired || session.writer!=="workbench" ||
          personalChatContact(store,session.id)?.id!==botId || item?.sessionId!==session.id || !reply ||
          reply.kind!=="answer" || reply.botId!==botId || reply.workspaceId!==workspaceId || reply.operation?.id!==id) throw denied();
    } else {
      if (expected && (expected.kind!=="group" || expected.id!==origin.id)) throw denied();
      const group=this.bots.group(origin.id);
      const post=this.bots.workSource(origin.id,origin.postId);
      if (!group.policy || !group.memberIds.includes(botId) || roomBinding(group.memberIds)!==record.audience ||
          group.memberIds.some(key=>!botCanSeeProject(this.bots.bot(key),project)) ||
          post.scope?.workspaceId!==workspaceId || post.scope.revoked || post.coordination?.operation?.id!==id ||
          post.coordination.stopped || post.coordination.issue || post.coordination.device) throw denied();
    }
    if (jobId) visibleJob(this.host,actor,project,origin,jobId);
    const detail=part==="image" ? "" : record.detail??"";
    if (!record.imageId || part==="detail") return {detail};
    const image=this.host.attachments.get(record.imageId);
    if (image.mime!=="image/jpeg" && image.mime!=="image/png") throw denied();
    return {detail,image:"data:"+image.mime+";base64,"+readFileSync(image.path).toString("base64")};
  }
}
