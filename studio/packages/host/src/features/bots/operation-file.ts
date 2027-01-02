import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { HostError } from "../../core/shared.js";
import { readableSource, safeEvidence as safeText } from "./group-files.js";

const maxFile=1024*1024, maxExcerpt=8000;
const pathSchema=z.string().min(1).max(280).refine(path=>readableSource(path) && safeText(path) &&
  !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029:*?"<>|~]/u.test(path) &&
  !path.split("/").some(part=>/^[. ]|[. ]$|^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)));
const safeFragment=(s:string)=>safeText(s) && !/[\p{Cs}\uFEFF\u202a-\u202e\u2066-\u2069]/u.test(s) &&
  !/[\p{Cc}]/u.test(s.replace(/[\n\r\t]/g,""));

export const readTool=z.object({tool:z.literal("read"),path:pathSchema,from:z.number().int().positive().max(maxFile).optional(),
  lines:z.number().int().positive().max(200).optional()}).strict();
export const editTool=z.object({tool:z.literal("edit"),path:pathSchema,before:z.string().min(1).max(4000).refine(safeFragment),
  after:z.string().max(4000).refine(safeFragment)}).strict();

const changed=()=>new HostError("conflict","原文件或所在目录已变化，请重新核对后再修改。");
const denied=()=>new HostError("read_only","请使用项目内可见的普通 UTF-8 文本，不能经过链接或包含敏感内容，文件上限为 1 MB。");
const hash=(data:Buffer)=>createHash("sha256").update(data).digest("hex");
const identity=(s:BigIntStats)=>[s.dev,s.ino,s.birthtimeNs].join("/");
const stamp=(s:BigIntStats)=>[identity(s),s.mode,s.nlink,s.size,s.mtimeNs,s.ctimeNs].join("/");
const normalize=(s:string)=>s.replace(/\r\n?/g,"\n");

// Paths from the model are never absolute. Verify every component and pin identities including the root.
function locate(cwd:string,path:string) {
  if (!isAbsolute(cwd)) throw denied();
  const parts=path.split("/");
  const directories:string[]=[];
  let file=resolve(cwd);
  for (const part of parts) {
    const dir=lstatSync(file,{bigint:true});
    if (!dir.isDirectory() || dir.isSymbolicLink()) throw denied();
    directories.push(identity(dir));
    file=join(file,part);
  }
  const info=lstatSync(file,{bigint:true});
  if (!info.isFile() || info.isSymbolicLink() || info.nlink!==1n || info.size>maxFile || relative(file,realpathSync.native(file))) throw denied();
  return {file,info,version:directories.join(":")+":"+stamp(info)};
}

function snapshot(cwd:string,path:string) {
  try {
    const {file,info,version}=locate(cwd,path);
    const fd=openSync(file,constants.O_RDONLY | (constants.O_NOFOLLOW??0));
    try {
      if (stamp(fstatSync(fd,{bigint:true}))!==stamp(info)) throw changed();
      const bytes=Buffer.alloc(Number(info.size));
      for (let offset=0;offset<bytes.length;) {
        const read=readSync(fd,bytes,offset,bytes.length-offset,offset);
        if (!read) throw changed();
        offset+=read;
      }
      if (stamp(fstatSync(fd,{bigint:true}))!==stamp(info) || locate(cwd,path).version!==version) throw changed();
      if (!isUtf8(bytes)) throw denied();
      const text=bytes.toString("utf8");
      if (!safeText(text)) throw denied();
      return {file,text,mode:Number(info.mode & 0o777n),version:version+":"+hash(bytes)};
    } finally { closeSync(fd); }
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw denied();
  }
}

export async function runRead(cwd:string,input:z.infer<typeof readTool>,check:()=>void,signal:AbortSignal) {
  signal.throwIfAborted();
  check();
  const parsed=readTool.safeParse(input);
  if (!parsed.success) throw new HostError("bad_request","请提供可读的项目相对路径和有效行号，每次最多读取 200 行。");
  const {path,from=1,lines=80}=parsed.data;
  const body=normalize(snapshot(cwd,path).text.replace(/^\uFEFF/,""));
  const rows=body.split("\n");
  if (body.endsWith("\n") || !body) rows.pop();
  if (from>Math.max(1,rows.length)) throw new HostError("bad_request","起始行超出文件范围。");
  const selected=rows.slice(from-1,from-1+lines);
  // Keep complete lines whenever possible. A minified first line still respects the reply budget.
  let detail="",count=0;
  for (const line of selected) {
    if (count && detail.length+1+line.length>maxExcerpt) break;
    detail+=(count?"\n":"")+line;
    count++;
  }
  const partial=detail.length>maxExcerpt;
  if (partial) detail=detail.slice(0,maxExcerpt).replace(/[\uD800-\uDBFF]$/,"");
  signal.throwIfAborted();
  check();
  const summary=!rows.length ? path+" 为空文件。" :
    "已读取 "+path+" 第 "+from+" 至 "+(from+count-1)+" 行，共 "+rows.length+" 行。"+(partial?"该行过长，仅显示开头。":"");
  return {summary,detail};
}

// The model sees LF even when the file mixes CRLF and LF. Translate only the selected span back to the file's endings.
function replacement(source:string,before:string,after:string) {
  const bom=source.startsWith("\uFEFF")?"\uFEFF":"";
  const text=source.slice(bom.length),plain=normalize(text);
  const old=normalize(before),next=normalize(after);
  const start=plain.indexOf(old);
  if (start<0 || start!==plain.lastIndexOf(old)) throw new HostError("conflict","原文未唯一匹配，请先读取文件并提供一处完整的原文。");
  if (old===next) throw new HostError("bad_request","替换前后没有变化。");
  const offset=(index:number)=>{
    let result=index;
    for (let i=0;i<result;i++) if (text[i]==="\r" && text[i+1]==="\n") { result++;i++; }
    return result;
  };
  const from=offset(start),to=offset(start+old.length);
  const endings=text.slice(from,to).match(/\r\n?|\n/g)??[];
  const fallback=endings.at(-1)??text.slice(from).match(/\r\n?|\n/)?.[0]??text.match(/\r\n?|\n/)?.[0]??"\n";
  let i=0;
  const result=bom+text.slice(0,from)+next.replace(/\n/g,()=>endings[i++]??fallback)+text.slice(to);
  if (!result.slice(bom.length) || !safeText(result) || Buffer.byteLength(result)>maxFile) throw denied();
  return {output:Buffer.from(result),line:plain.slice(0,start).split("\n").length};
}

function apply(cwd:string,edit:z.infer<typeof editTool>,version:string,guard:()=>void,beforeWrite:()=>void) {
  guard();
  const original=snapshot(cwd,edit.path);
  if (original.version!==version) throw changed();
  const {output,line}=replacement(original.text,edit.before,edit.after);
  const tmp=join(dirname(original.file),".amo-edit-"+randomUUID()+".tmp");
  let temporary:BigIntStats|undefined,renamed=false;
  try {
    const fd=openSync(tmp,"wx",0o600);
    try {
      temporary=fstatSync(fd,{bigint:true});
      writeFileSync(fd,output);
      fchmodSync(fd,original.mode);
      fsyncSync(fd);
      temporary=fstatSync(fd,{bigint:true});
    } finally { closeSync(fd); }
    // No asynchronous gap after the last authorization. Never replace a changed file, even if the selected fragment is unchanged.
    guard();
    if (snapshot(cwd,edit.path).version!==version || stamp(lstatSync(tmp,{bigint:true}))!==stamp(temporary)) throw changed();
    beforeWrite();
    if (snapshot(cwd,edit.path).version!==version || stamp(lstatSync(tmp,{bigint:true}))!==stamp(temporary)) throw changed();
    renameSync(tmp,original.file);
    renamed=true;
    if (snapshot(cwd,edit.path).text!==output.toString("utf8")) throw changed();
    return {summary:"已修改 "+edit.path+" 第 "+line+" 行起的一处内容。",detail:"已重新读取并核对修改后的文件。\n"+edit.after};
  } catch (error) {
    if (renamed) throw new HostError("conflict","文件已写入，但回读核对未通过。请先检查当前内容，勿重复修改。");
    if (error instanceof HostError) throw error;
    throw new HostError("conflict","无法完成本次写入，未替换原文件。");
  } finally {
    if (temporary && !renamed) {
      try {
        if (identity(lstatSync(tmp,{bigint:true}))===identity(temporary) && !relative(tmp,realpathSync.native(tmp))) unlinkSync(tmp);
      } catch { /* A moved or missing directory must not redirect cleanup. */ }
    }
  }
}

export async function planEdit(cwd:string,input:z.infer<typeof editTool>,check:()=>void,signal:AbortSignal) {
  signal.throwIfAborted();
  check();
  const parsed=editTool.safeParse(input);
  if (!parsed.success) throw new HostError("bad_request","请核对项目相对路径及原文、替换内容，每段最多 4000 字。");
  const edit=parsed.data;
  const {text,version,mode}=snapshot(cwd,edit.path);
  if (!(mode&0o222)) throw denied();
  const {line}=replacement(text,edit.before,edit.after);
  signal.throwIfAborted();
  check();
  return {preview:[edit.path+" · 第 "+line+" 行起","原文",edit.before,"替换为",edit.after].join("\n"),
    apply:async(guard:()=>void,beforeWrite:()=>void)=>apply(cwd,edit,version,guard,beforeWrite)};
}
