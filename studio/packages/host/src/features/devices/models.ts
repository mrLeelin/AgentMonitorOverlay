import { z } from "zod";
import type { DeviceModel, DeviceTuning, ProfileChoices, Session } from "@amo-studio/protocol";
import type { DirectHost, Access } from "./catalog.js";
import { DeviceError } from "./transport.js";

export const tuningSchema=z.object({model:z.string().trim().min(1).max(256).optional(),effort:z.string().trim().min(1).max(50).optional(),fast:z.boolean().optional()}).strict();
export const chooseId=z.string().trim().min(1).max(160);
export async function choicesFor(host:DirectHost,access:Access,profileId:string,session?:Session) {
  if(!access.models.some(p=>p.id===profileId&&!p.unavailable))throw new DeviceError("模型渠道不可用或未授权");
  let choices:ProfileChoices;
  try {
    choices=session&&session.profileId===profileId?await host.config.sessionChoices(session.id):await host.config.choices(profileId);
  }catch{throw new DeviceError("暂时无法读取型号，请在电脑检查模型渠道或稍后重试");}
  if(choices.profileId!==profileId||!choices.models.length)throw new DeviceError("当前渠道没有可选型号，可使用电脑默认设置");
  const models:DeviceModel[]=choices.models.map(m=>({
    id:m.id,label:m.label,efforts:m.efforts,defaultEffort:m.defaultEffort&&m.efforts.includes(m.defaultEffort)?m.defaultEffort:undefined,
    isDefault:m.isDefault,fast:!!m.fast,
  }));
  return {models,defaultFast:choices.defaultFast};
}

/** Reject stale picker values on the host, independent of any UI checks. No permission, environment or MCP overrides. */
export function verified(models:DeviceModel[],input:DeviceTuning) {
  const chosen=input.model?models.find(m=>m.id===input.model):models.find(m=>m.isDefault)??models[0];
  if(!chosen)throw new DeviceError("这个型号已隐藏或不可用，请重新选择");
  if(input.effort&&!chosen.efforts.includes(input.effort))throw new DeviceError("当前型号不支持该推理强度，请重新选择");
  if(input.fast&&!chosen.fast)throw new DeviceError("当前型号不支持快速模式");
  const out:DeviceTuning={};
  if(input.model||input.effort||input.fast!==undefined)out.model=chosen.id;
  if(input.effort)out.effort=input.effort;
  if(input.fast!==undefined&&chosen.fast)out.fast=input.fast;
  return out;
}
export async function forNewSession(host:DirectHost,access:Access,profileId:string,input?:DeviceTuning) {
  if(!input||(!input.model&&!input.effort&&input.fast===undefined))return undefined;
  const choices=await choicesFor(host,access,profileId);
  return verified(choices.models,input);
}
