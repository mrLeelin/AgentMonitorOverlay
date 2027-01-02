import { HostError } from "../../core/shared.js";

type Row=Record<string,unknown>;
const row=(value:unknown): value is Row=>!!value && typeof value==="object" && !Array.isArray(value);
const list=(value:unknown):Row[]=>Array.isArray(value) ? value : [];
const omitted="〔已省略〕";
export const CHAT_WINDOW_LIMIT=32_000;
const hint="历史和资料有省略。上下文与轮次记录逐项对应，轮次、交办和成员沿用原编号。摘录不能作为完整授权，需要时按原编号补读，未核实范围前不要执行。";
export class ChatWindowError extends HostError {
  constructor(message="本轮原话、补读内容或必要的权限和编号超出上下文预算。请缩小项目或补读范围后重试。") {
    super("bad_request",message);
    this.name="ChatWindowError";
  }
}
const image=/data:image\/[\w.+-]+;base64,[a-z0-9+/=_-]+/gi;
const imageHint="〔内嵌图片已省略〕";

// JSON escaping counts against the actual payload, not just the number of characters in the source.
function excerpt(text:string,room:number) {
  let left=0,right=Math.min(room,text.length);
  let answer=omitted;
  while (left<right) {
    const count=Math.ceil((left+right)/2);
    let head=Math.ceil(count/2),tail=text.length-Math.floor(count/2);
    if (/[\ud800-\udbff]/.test(text[head-1]??"")) head--;
    if (/[\udc00-\udfff]/.test(text[tail]??"")) tail++;
    const part=text.slice(0,head)+omitted+text.slice(tail);
    if (JSON.stringify(part).length<=room) { left=count; answer=part; }
    else right=count-1;
  }
  return answer;
}

type Slot={cost:number;write:(room:number)=>void};
const cost=(slots:Slot[])=>slots.reduce((sum,slot)=>sum+slot.cost,0);
function reserve(slots:Slot[],target:Row|unknown[],key:string) {
  const fields=target as Row;
  const text=fields[key];
  if (typeof text!=="string" || text.length<=omitted.length) return;
  const size=JSON.stringify(text).length,minimum=omitted.length+2;
  fields[key]=omitted;
  slots.push({cost:size-minimum,write:room=>{fields[key]=room>=size-minimum ? text : excerpt(text,minimum+room);}});
}

// A small field should fit in full before a single large report can consume the remaining allowance.
function restore(slots:Slot[],room:number) {
  slots.sort((a,b)=>a.cost-b.cost);
  for (const [i,slot] of slots.entries()) {
    const grant=Math.min(slot.cost,Math.floor(room/(slots.length-i)));
    slot.write(grant);
    room-=grant;
  }
  return room;
}

// A selection is made against this exact manifest. Dropping even one row or editing a path would
// make two different operations look identical. Only the optional change counts can be omitted.
function commitWindow(data:Row,repository:Row,limit:number) {
  const raw=JSON.stringify(data);
  if (raw.length<=limit) return raw;
  const files=list(repository.files).map(({summary,...file})=>file);
  const compact=JSON.stringify({...data,仓库:{...repository,files},上下文提示:"已省略文件变更统计。请按清单中的原编号、路径和暂存状态核对范围。"});
  if (compact.length<=limit) return compact;
  throw new ChatWindowError("本次提交的原话和完整文件清单超出上下文预算，未提交。请先在 Git 中分批整理改动。");
}

/** Project one already-authorized turn. Never alter the original history used by dispatch or change its numbering. */
export function chatWindow(input:object,limit=CHAT_WINDOW_LIMIT):string {
  if (!Number.isSafeInteger(limit) || limit<=0) throw new ChatWindowError();
  const prompt=input as Row;
  if (prompt.本地提交===true && row(prompt.仓库)) return commitWindow(prompt,prompt.仓库,limit);
  const raw=JSON.stringify(input,function(key,value) {
    if (typeof value!=="string" || this===input && (key==="本人" || key==="议题")) return value;
    return value.replace(image,imageHint);
  });
  if (raw.length<=limit) return raw;
  const data:Row=JSON.parse(raw);
  const history=list(data.上下文),records=list(data.轮次记录),older=list(data.早前对话);
  const paired=records.length>0 && records.length===history.length;
  const tools=list(data.工具回执);
  const current:Slot[]=[],jobs:Slot[]=[],evidence:Slot[]=[],old:Slot[]=[];
  data.上下文提示=hint;
  // Remove only fields with known narrative meaning. Names, permissions, ids, versions, the current
  // message and any explicit re-read stay intact even if that means rejecting an oversized request.
  for (const entry of list(data.近期交办)) {
    for (const key of ["本人","原议题","最近追加"]) {
      const value=entry[key];
      // Equal wording is not evidence that two jobs or two different projects share a source.
      const index=paired && typeof entry.编号==="number" && typeof value==="string" && value.length>100 ?
        history.findLastIndex((h,i)=>records[i]?.交办编号===entry.编号 && h.本人===value) : -1;
      const round=records[index]?.轮次;
      if (typeof round==="number") entry[key]="〔同第 "+round+" 轮本人原话〕";
      else reserve(jobs,entry,key);
    }
    if (row(entry.执行人最新回复)) reserve(jobs,entry.执行人最新回复,"内容");
  }
  for (const item of tools) {
    const slots=item===tools.at(-1) ? current : evidence;
    reserve(slots,item,"摘要");
    reserve(slots,item,"详情");
  }
  for (const item of list(data.已有意见)) reserve(evidence,item,"text");
  for (const item of list(data.上轮原话)) reserve(old,item,"意见");
  if (row(data.目录记录)) reserve(old,data.目录记录,"当时的结果");
  reserve(old,data,"近期经历");
  reserve(old,data,"参考资料");
  const source=data.只读依据;
  if (row(source)) {
    reserve(evidence,source,"report");
    if (Array.isArray(source.excerpts)) for (const i of source.excerpts.keys()) reserve(evidence,source.excerpts,String(i));
  }
  if (older.length) data.早前对话=[];
  if (history.length) data.上下文=[];
  if (paired) data.轮次记录=[];
  const room=limit-JSON.stringify(data).length;
  if (room<0) throw new ChatWindowError();

  // The latest full exchange precedes older context. Keep a contiguous suffix with explicit source
  // numbers when even the list of turns would swamp the window. Never rewrite a user's round reference.
  let start=history.length,historical=0;
  const recent:Slot[]=[];
  for (let i=history.length-1;i>=0;i--) {
    const part=history[i]!,slots:Slot[]=[];
    reserve(slots,part,"本人");
    reserve(slots,part,"回复");
    if (!paired) part.轮次??=i+1;
    const size=JSON.stringify(part).length+1+(paired ? JSON.stringify(records[i]).length+1 : 0);
    // Avoid spending the window on hundreds of empty placeholders. A complete recent exchange
    // should not be fragmented just to retain a longer index of older turns.
    if (i!==history.length-1 && (historical+size>room/3 || historical+size+cost(recent)+32>room)) break;
    historical+=size;
    start=i;
    if (i===history.length-1) recent.push(...slots);
    else { old.push(...slots); historical+=Math.min(128,cost(slots)); }
  }
  if (history.length) {
    if (start && !paired && records.length) throw new ChatWindowError();
    data.上下文=history.slice(start);
    if (paired) data.轮次记录=records.slice(start);
    if (start) data.已省略较早轮数=start;
  }

  let left=limit-JSON.stringify(data).length;
  if (left<0) throw new ChatWindowError();
  // Preserve usable excerpts of the other jobs even when one receipt alone is larger than the whole window.
  const supporting=jobs.concat(evidence);
  const reserveOthers=cost(recent)+cost(current)<=left ? 0 : Math.min(Math.floor(left/4),cost(supporting)+cost(old)+(older.length ? 2048 : 0));
  const reserveTool=Math.min(Math.ceil((left-reserveOthers)/2),cost(current));
  left=reserveOthers+reserveTool+restore(recent,left-reserveOthers-reserveTool);
  left=reserveOthers+restore(current,left-reserveOthers);
  if (older.length) {
    let from=older.length;
    let used=0;
    const allowance=Math.max(Math.floor(left/4),left-cost(supporting)-cost(old));
    while (from>0) {
      const size=JSON.stringify(older[from-1]).length+1;
      if (used+size>allowance) break;
      used+=size;
      from--;
    }
    data.早前对话=older.slice(from);
    left-=used;
  }
  const other=Math.min(Math.floor(left/3),cost(old));
  left=other+restore(supporting,left-other);
  restore(old,left);
  const projected=JSON.stringify(data);
  if (projected.length>limit) throw new ChatWindowError();
  return projected;
}
