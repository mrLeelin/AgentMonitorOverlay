import type { BotItemStatus, BotRequest } from "./bots.js";
import type { TaskColumn } from "./entities.js";

export interface DirectTask {
  /** A review-column card can still be in the Host's automatic check, without requiring a human decision. */
  checkingDelivery?:true;
  reviewId?:string; decisionIds?:string[];
  id:string; title:string; workspaceId:string; topicId?:string; column:TaskColumn; updatedAt:string;
  description?:string; lead?:boolean; managerId?:string; holder?:{id:string;name:string}; archived?:boolean;
}
export interface DirectBot {
  avatar?:string|null;
  id:string; name:string; enabled:boolean; profileId:string; workspaceId:string|null;
  taskId:string|null; homeSessionId:string|null; model?:string|null; open:number; waiting:number;
}
export interface DirectGroup {id:string;name:string;memberIds:string[]}
/** Host-owned provenance of a deferred first message, never a client-supplied grant. */
export interface DeviceBotBinding {device:string;stamp:string;create:boolean;organize:boolean}
export interface DeviceGroupChat {
  revision:string; project?:string; canPropose:boolean; proposal?:string; follow?: "append"|"return"; status?:string;
}
export interface DeviceGroupPreview {
  postId:string; token:string; project:string; title:string; botId:string; name:string; action:"execute"|"lead"|"append"|"return";
  version?:number; summary?:string;
  message:string; profile:string; model?:string; effort?:string;
}
export interface DirectPost {
  id:string; text:string; createdAt:string; author?:string;
  replies:(Pick<BotRequest,"botId"|"botName"|"status"|"result">&{postId?:string})[];
}
export interface DirectBotConfig {
  name:string;profileId:string;workspaceId:string|null;purpose:string;
  model?:string|null;effort?:string|null;fast?:boolean|null;allowGroupAsk?:boolean;
}
export interface DirectBotItem {
  id:string;number:number;title:string;description?:string;status:BotItemStatus;version:number;
  ask?:{question:string;options:string[]};waitNote?:string;doneMeans?:string;sessionId?:string|null;
  comments:{by:"person"|"bot";text:string;at:string}[];
}
export interface DirectBotPage {
  avatar?:string|null;
  items:DirectBotItem[]; suggestions:{id:string;title:string;reason:string;action:string}[];
  config?:DirectBotConfig; revision?:string; skillNames:string[]; permission?:string|null;
}
export interface DirectWorkflow {
  decisions:{id:string;question:string;options:string[];detail?:string}[];
  results:{id:string;summary:string;verification:string;state:string;review?:string;recognizedAt?:string;chatRevision?:true;reviewable:boolean}[];
}
export interface DirectDirectory {
  personal:boolean; tasks:DirectTask[]; bots:DirectBot[]; groups:DirectGroup[]; botsEnabled:boolean;
}
export type DeskCommand =
  | {type:"createTopic";title:string;workspaceIds:string[]}
  | {type:"editTopic";id:string;title:string;description:string;workspaceIds:string[]}
  | {type:"topicChat";id:string;workspaceId:string;profileId:string;text:string;options?:import("./devices.js").DeviceTuning}
  | {type:"fileTask";title:string;workspaceId:string;topicId?:string;description?:string}
  | {type:"editTask";id:string;title:string;column:TaskColumn;description?:string;topicId:string|null;updatedAt:string}
  | {type:"archiveTask";id:string;archived:boolean}
  | {type:"workflow";id:string}
  | {type:"decision";id:string;taskId:string;text:string}
  | {type:"reviewDelivery";id:string;taskId:string;accept:boolean;text:string}
  | {type:"bot";id:string}
  | {type:"saveBot";id?:string;revision?:string;config:DirectBotConfig}
  | {type:"pauseBot";id:string;enabled:boolean}
  | {type:"botChat";id:string;newChat:boolean;text:string}
  | {type:"dispatch";id:string;text:string;title?:string;workspaceId:string;topicId?:string}
  | {type:"item";botId:string;id:string;version:number;op:"comment"|"answer"|"done"|"canceled"|"planned"|"working";text?:string}
  | {type:"suggestion";botId:string;id:string;op:"adopt"|"dismiss";text?:string}
  | {type:"group";id:string}
  | {type:"saveGroup";id?:string;name:string;memberIds:string[]}
  | {type:"post";id:string;text:string;targetIds:string[];revision?:string}
  | {type:"groupWork";id:string;postId:string;token?:string}
  | {type:"groupFollow";id:string;postId:string;token?:string}
  | {type:"stopReply";id:string;postId:string;botId:string};
