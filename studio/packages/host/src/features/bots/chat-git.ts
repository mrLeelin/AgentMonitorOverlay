import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { constants } from "node:fs";
import { access, copyFile, lstat, mkdtemp, open, readFile, realpath, rename, rm, unlink } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { HostError } from "../../core/shared.js";
import { git } from "../repository/git.js";
import { withinReviewPath } from "../repository/review-repository.js";
import { checkedRoot, safeText, visibleProjectPath } from "./group-files.js";
import { commitNeedsReview } from "./commit-content.js";

type Selection = {mode:"staged"|"files";files?:number[];message:string};
type Fact = {id:number;path:string;staged:string;unstaged:string;selectable:boolean;summary?:string};
const conflict=(message:string)=>new HostError("conflict",message);
const changed=()=>conflict("分支、暂存区或文件已变化，请重新核对本次提交。");
const digest=(data:Buffer|string)=>createHash("sha256").update(data).digest("hex");
const limit=16*1024*1024;
const operations=["MERGE_HEAD","CHERRY_PICK_HEAD","REVERT_HEAD","rebase-merge","rebase-apply","sequencer"];
const exists=async(path:string)=>lstat(path).then(()=>true,error=>{if(error.code!=="ENOENT")throw error;return false;});

// No file contents, hook output, or raw Git errors leave this adapter. Paths always come from Git.
function environment() {
  const env={...process.env};
  for (const k of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG.*|NAMESPACE|PREFIX|QUARANTINE_PATH)$/i.test(k)) delete env[k];
  return {...env,GIT_NO_LAZY_FETCH:"1",GIT_NO_REPLACE_OBJECTS:"1",GIT_TERMINAL_PROMPT:"0",GIT_OPTIONAL_LOCKS:"0"};
}

function repository(cwd:string) {
  const env=environment();
  const invoke=(index?:string)=> (...args:string[])=>git(cwd,["-c","core.fsmonitor=false",...args],limit,60000,
    {...env,...(index && {GIT_INDEX_FILE:index})});
  return invoke;
}

// Git locks HEAD and its referent during prepare. Verify the branch under those locks: the old SHA alone
// cannot distinguish a switch to another branch at the very same commit.
async function advance(cwd:string,head:string,sha:string,branch:string,authorize:()=>void) {
  const child=spawn("git",["-c","core.fsmonitor=false","update-ref","--stdin","-m","commit: AMO chat"],
    {cwd,env:environment(),timeout:30000,windowsHide:true,stdio:["pipe","pipe","ignore"]});
  child.stdin.on("error",()=>{ /* Git reports an expired transaction through its exit status. */ });
  const closed=new Promise<boolean>(done=>{
    child.once("error",()=>done(false));
    child.once("close",code=>done(code===0));
  });
  const lines=createInterface({input:child.stdout});
  try {
    child.stdin.write("start\nupdate HEAD "+sha+" "+(head || "0".repeat(sha.length))+"\nprepare\n");
    let approved=false;
    for await (const line of lines) {
      if (line!=="prepare: ok" || approved) continue;
      const ref=(await repository(cwd)()("symbolic-ref","HEAD")).trim();
      if (ref!=="refs/heads/"+branch) throw changed();
      authorize();
      approved=true;
      child.stdin.end("commit\n");
    }
    if (!await closed || !approved) throw changed();
  } finally {
    if (!child.stdin.writableEnded) child.stdin.end("abort\n");
    await closed;
    lines.close();
  }
}

async function commitPolicy(cwd:string,limited:boolean) {
  const run=repository(cwd)();
  const paths=(await run("rev-parse","--path-format=absolute","--absolute-git-dir","--git-common-dir",
    "--git-path","index","--git-path","objects")).trimEnd().split(/\r?\n/);
  if (paths.length!==4) throw changed();
  const [dir,common,index,objects]=paths.map(path=>resolve(path)) as [string,string,string,string];
  if (limited) {
    const denied=()=>new HostError("read_only","此仓库的 Git 数据位于授权项目之外，不能在当前权限下提交。");
    for (const path of [dir,common,index,objects]) {
      if (!withinReviewPath(cwd,path)) throw denied();
      const actual=await realpath(path===index && !(await exists(index)) ? dirname(index) : path);
      if (!withinReviewPath(cwd,actual)) throw denied();
    }
  }
  // Plumbing must never bypass repository policy or let a hook silently stage other files.
  const hooks=(await run("rev-parse","--path-format=absolute","--git-path","hooks")).trimEnd();
  for (const name of ["pre-commit","prepare-commit-msg","commit-msg","post-commit","post-index-change","reference-transaction"]) {
    const path=join(hooks,name);
    const enabled=await access(path,constants.X_OK).then(()=>true,error=>{
      if (error.code==="ENOENT" || error.code==="ENOTDIR" || error.code==="EACCES" && process.platform!=="win32") return false;
      throw error;
    });
    if (enabled) throw conflict("仓库启用了 Git 钩子，请使用原有 Git 提交流程，未提交。");
  }
  const sign=(await run("config","--type=bool","--default=false","--get","commit.gpgSign")).trim()==="true";
  return {dir,common,index,objects,hooks,sign};
}

async function workingFile(cwd:string,name:string) {
  const file=join(cwd,name);
  const info=await lstat(file);
  if (!info.isFile() || info.nlink!==1 || info.size>limit || relative(file,await realpath(file))) return;
  const handle=await open(file,"r");
  try {
    const after=await handle.stat();
    if (after.dev!==info.dev || after.ino!==info.ino || after.nlink!==1 || after.size!==info.size || relative(file,await realpath(file))) throw changed();
    const bytes=await handle.readFile();
    if (bytes.length!==info.size) throw changed();
    const requiresReview=commitNeedsReview(bytes.toString("utf8"));
    return {hash:digest(bytes),size:bytes.length,requiresReview};
  } finally { await handle.close(); }
}

async function snapshot(cwd:string,check:()=>void,limited:boolean) {
  check();
  const root=await checkedRoot(cwd);
  const run=repository(cwd)();
  const policy=await commitPolicy(cwd,limited);
  const {dir,index}=policy;
  if ((await Promise.all(operations.map(name=>exists(join(dir,name))))).some(Boolean))
    throw conflict("仓库有进行中的合并、变基或其他 Git 操作，请先处理。");
  const prefix=(await run("rev-parse","--show-prefix")).trimEnd();
  const status=await run("status","--porcelain=v2","--branch","-z","--no-renames","--untracked-files=all","--ignore-submodules=none");
  const rows=status.split("\0").filter(Boolean);
  const branch=rows.find(r=>r.startsWith("# branch.head "))?.slice(14);
  const ref=rows.find(r=>r.startsWith("# branch.oid "))?.slice(13);
  if (!branch || branch==="(detached)" || !safeText(branch) || !ref || !/^(?:[a-f0-9]{40,64}|\(initial\))$/.test(ref))
    throw conflict("请在可用的本地 Git 分支提交。");
  if (rows.some(r=>r.startsWith("u "))) throw conflict("仓库仍有未解决的冲突。");
  const head=ref==="(initial)" ? "" : ref;
  const files:(Fact & {requiresReview?:boolean})[]=[];
  const excluded:{path:string|undefined;reason:string}[]=[];
  function skip(reason:string,path?:string) {
    hidden++;
    if (excluded.length<160) excluded.push({path,reason});
  }
  const hashes:string[]=[];
  let hidden=0,stagedCount=0,bytes=0;
  for (const row of rows) {
    if (row.startsWith("# ")) continue;
    const newFile=row.startsWith("? ");
    if (!newFile && !row.startsWith("1 ")) throw changed();
    const fields=row.split(" ");
    const name=newFile ? row.slice(2) : fields.slice(8).join(" ");
    const staged=newFile || row[2]==="." ? "" : row[2]!;
    const unstaged=newFile ? "?" : row[3]==="." ? "" : row[3]!;
    if (staged) stagedCount++;
    if (!name.startsWith(prefix)) continue;
    const path=name.slice(prefix.length);
    if (!visibleProjectPath(path) || !safeText(path) || /[\uFFFD]/.test(path)) { skip("路径受保护");continue; }
    if (files.length>=160) { skip("清单达到 160 项",path);continue; }
    if ((!newFile && (fields[2]!=="N..." || fields.slice(3,6).some(mode=>!["100644","100755","000000"].includes(mode)))) ||
        !newFile && !staged && unstaged==="A") { skip("特殊文件模式或索引状态",path);continue; }
    check();
    const missing=unstaged==="D" || staged==="D" && !unstaged;
    const data=missing ? undefined : await workingFile(cwd,path);
    if (!missing && !data) {
      const info=await lstat(join(cwd,path));
      skip(info.nlink!==1?"硬链接":info.size>limit?"超过 16 MB":"文件类型或实际路径异常",path);continue;
    }
    if ((bytes+=data?.size??0)>64*1024*1024) { skip("清单内容累计超过 64 MB",path);continue; }
    let requiresReview=!!data && data.requiresReview;
    if (staged && staged!=="D") {
      const blob=await run("cat-file","blob",fields[7]!);
      if (commitNeedsReview(blob)) requiresReview=true;
    }
    if (requiresReview && limited) { skip("内容检查未通过，受限权限不可选",path);continue; }
    hashes.push(data?.hash??"");
    files.push({id:files.length+1,path,staged,unstaged,selectable:!(staged && unstaged),
      ...(requiresReview ? {requiresReview:true,summary:"内容检查提示，需本人核对后批准"} : newFile && data && {summary:"新增 "+data.size+" 字节"})});
  }
  for (const file of files) if (files.some(other=>other!==file && other.path===file.path)) file.selectable=false;
  const stagedAllowed=stagedCount>0 && stagedCount===files.filter(f=>f.staged).length;
  const stamp=digest(JSON.stringify([root.dev,root.ino,policy,prefix,branch,head,status,hashes,files,stagedAllowed,
    await exists(index) ? digest(await readFile(index)) : ""]));
  check();
  return {stamp,index,prefix,sign:policy.sign,facts:{branch,head,files,hidden,...(hidden>0 && {excluded}),stagedAllowed,empty:!files.length && !hidden}};
}

export async function prepareChatCommit(cwd:string,check:()=>void,limited=false) {
  const before=await snapshot(cwd,check,limited).catch(error=>{
    if (error instanceof HostError) throw error;
    throw conflict("无法核对本地 Git 状态或文件范围，未提交。");
  });
  const {index,stamp}=before;
  const {head,branch,files,stagedAllowed}=before.facts;
  const invoke=repository(cwd),run=invoke();
  // Counts suffice for choosing paths without sharing source, secrets, or untrusted instructions in diffs.
  for (const cached of [true,false]) {
    check();
    const stats=await run("diff","--no-ext-diff","--no-textconv","--no-renames","--relative","--numstat","-z",...(cached?["--cached"]:[]),"--",".")
      .catch(()=>{throw changed();});
    for (const stat of stats.split("\0")) {
      const [plus,minus,path]=stat.split("\t");
      const file=files.find(f=>f.path===path);
      if (!file) continue;
      file.summary=[file.summary,(cached?"已暂存":"未暂存")+(plus==="-"?"二进制":` +${plus} -${minus}`)].filter(Boolean).join("，");
    }
  }
  check();
  async function commit(selection:Selection,guard:()=>void,beforeAttempt?:()=>void) {
    const ids=selection.files??[], message=selection.message?.trim();
    const all=selection.mode==="staged";
    if (!message || message.length>4000 || !safeText(message) || !Array.isArray(ids) ||
        (all ? !stagedAllowed || ids.length>0 : selection.mode!=="files" || !ids.length || new Set(ids).size!==ids.length ||
          ids.some(id=>!Number.isSafeInteger(id) || !files[id-1]?.selectable)))
      throw conflict("提交范围或说明无效，不能整文件提交部分暂存的改动。");
    const selected=all ? files.filter(f=>f.staged) : ids.map(id=>files[id-1]!);
    const paths=selected.map(f=>f.path);
    const expected=new Set(paths.map(path=>before.prefix+path));
    const lock=index+".lock";
    let scratch:string|undefined,locked=false,attempted=false;
    try {
      guard();
      if (limited && (await commitPolicy(cwd,limited)).index!==index) throw changed();
      const handle=await open(lock,"wx").catch(()=>{throw conflict("Git 暂存区正在使用，请稍后再试。");});
      locked=true;
      try {
        if ((await snapshot(cwd,guard,limited)).stamp!==stamp) throw changed();
        scratch=await mkdtemp(join(dirname(index),"amo-chat-"));
        const draft=join(scratch,"draft"), kept=join(scratch,"kept");
        const temporary=invoke(draft);
        if (all) await copyFile(index,draft);
        else {
          await temporary("read-tree",head || "--empty");
          await temporary("add","--",...paths);
        }
        const actual=(await temporary("diff","--cached","--no-relative","--no-renames","--name-only","-z")).split("\0").filter(Boolean);
        if (actual.length!==expected.size || actual.some(name=>!expected.has(name))) throw changed();
        const tree=(await temporary("write-tree")).trim();
        // Build the eventual real index separately. Neither a rejected hook nor a revoked grant can disturb it.
        if (!all) {
          if (await exists(index)) await copyFile(index,kept);
          else await invoke(kept)("read-tree","--empty");
          await invoke(kept)("reset","-q",tree,"--",...paths);
          await handle.writeFile(await readFile(kept));
          await handle.sync();
        }
        const sha=(await temporary("commit-tree",tree,...(head?["-p",head]:[]),...(before.sign?["-S"]:[]),"-m",message)
          .catch(()=>{throw conflict(before.sign?"无法按仓库配置签名，请使用 Git 核对签名设置，未提交。":"无法生成提交，请核对 Git 身份配置，未提交。");})).trim();
        if (!/^[a-f0-9]{40,64}$/.test(sha) || (await snapshot(cwd,guard,limited)).stamp!==stamp) throw changed();
        await handle.close();
        guard();
        await advance(cwd,head,sha,branch,()=>{
          guard();
          beforeAttempt?.();
          attempted=true;
        });
        if ((await run("rev-parse","--verify","refs/heads/"+branch)).trim()!==sha ||
            (await run("symbolic-ref","HEAD")).trim()!=="refs/heads/"+branch) throw changed();
        if (!all) {
          try { await rename(lock,index); locked=false; }
          catch {
            const ref="refs/heads/"+branch;
            await run("update-ref","--no-deref",...(head?[ref,head,sha]:["-d",ref,sha]));
            attempted=false;
            throw conflict("暂存区更新失败，已还原原分支。");
          }
        }
        return {sha,count:paths.length,branch};
      } finally { await handle.close(); }
    } catch(error) {
      if (attempted) throw conflict("Git 未确认提交结果，请先核对本地提交记录和暂存区，勿重复提交。");
      if (error instanceof HostError) throw error;
      throw changed();
    } finally {
      if (locked) await unlink(lock).catch(()=>{});
      if (scratch) await rm(scratch,{recursive:true,force:true}).catch(()=>{});
    }
  }
  return {stamp,facts:{...before.facts,files:files.map(file=>({...file}))},commit};
}
