import { isUtf8 } from "node:buffer";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { stripVTControlCharacters } from "node:util";
import { firstOnPath } from "@amo-studio/locate";
import { z } from "zod";
import { HostError } from "../../core/shared.js";
import { guardModelEnv, modelCommandProblem } from "../../runtime/agent-shell.js";
import { lowerAgentPriority } from "../../runtime/priority.js";
import { safeEvidence, visibleProjectPath } from "./group-files.js";

const directory=z.string().min(1).max(240).optional();
const name=z.string().regex(/^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,99}$/u);
export const scriptsTool=z.object({tool:z.literal("scripts"),directory}).strict();
export const runTool=z.object({tool:z.literal("run"),directory,script:name}).strict();

const fail=(message:string)=>new HostError("conflict",message);
const changed=()=>fail("项目目录、脚本或运行环境已变化，未启动脚本。请重新核对。");
const windows=process.platform==="win32";
const system=join(process.env.SystemRoot??"C:\\Windows","System32");
const risk="脚本会以本机用户权限执行项目代码，可能修改文件、启动其他程序或访问网络。请只运行信任的项目。";
const allowed=(value:string)=>safeEvidence(value) &&
  !/(?:token|secret|password|passwd|api[_-]?key|session[_-]?id|cookie|authorization|凭据|私钥|密码|令牌)["']?\s*(?::|=|\s+\S)|\bnpm_[\w-]{20,}|-----BEGIN /iu.test(value);
const displayable=(value:string)=>!!value.trim() && value.length<=2000 && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(value) &&
  allowed(value) && !modelCommandProblem(value);

function inputDirectory(value:string|undefined) {
  if (!value || value===".") return ".";
  const normalized=value.replaceAll("\\","/");
  if (normalized==="./") return ".";
  const path=normalized.replace(/^\.\//,"").replace(/\/$/,"");
  if (!visibleProjectPath(path) || !allowed(path) || path.split("/").some(p=>p!==p.trim() || p.endsWith(".") || /^(?:CON|PRN|AUX|NUL|COM\d|LPT\d)(?:\.|$)/i.test(p)))
    throw fail("请选择可见项目内的普通相对目录。");
  return path;
}

// The script itself runs with user authority. Only the manifest in the approved folder may choose its command.
function manifest(cwd:string,directory:string) {
  try {
    if (!isAbsolute(cwd)) throw changed();
    const version=createHash("sha256");
    let root=resolve(cwd);
    for (const part of ["",...(directory==="."?[]:directory.split("/"))]) {
      root=join(root,part);
      const info=lstatSync(root);
      if (!info.isDirectory() || info.isSymbolicLink() || relative(root,realpathSync.native(root))) throw changed();
      version.update(JSON.stringify([root,info.dev,info.ino]));
    }
    const read=(file:string)=>{
      const path=join(root,file);
      const info=lstatSync(path);
      if (!info.isFile() || info.nlink!==1 || info.size>512*1024 || relative(path,realpathSync.native(path))) throw changed();
      const fd=openSync(path,"r");
      try {
        const stat=fstatSync(fd),data=Buffer.alloc(info.size);
        if (stat.ino!==info.ino || stat.dev!==info.dev || stat.nlink!==1 || stat.size!==data.length ||
            readSync(fd,data,0,data.length,0)!==data.length || !isUtf8(data)) throw changed();
        version.update(JSON.stringify([file,stat.dev,stat.ino,stat.mtimeMs,stat.size])).update(data);
        return data.toString("utf8");
      } finally { closeSync(fd); }
    };
    const pkg=JSON.parse(read("package.json").replace(/^\uFEFF/u,""));
    if (lstatSync(join(root,".npmrc"),{throwIfNoEntry:false})) read(".npmrc");
    const scripts=new Map<string,string>();
    if (pkg.scripts && typeof pkg.scripts==="object" && !Array.isArray(pkg.scripts))
      for (const [key,value] of Object.entries(pkg.scripts)) if (typeof value==="string") scripts.set(key,value);
    return {root,scripts,stamp:version.digest("hex")};
  } catch (e) {
    if (e instanceof HostError) throw e;
    throw fail("无法读取所选目录的 package.json，请检查文件与项目路径。");
  }
}

function chain(scripts:Map<string,string>,script:string) {
  return ["pre"+script,script,"post"+script].flatMap(key=>scripts.has(key)?[{key,command:scripts.get(key)!}]:[]);
}

export async function runScripts(cwd:string,input:z.infer<typeof scriptsTool>,check:()=>void,signal:AbortSignal) {
  const validated=scriptsTool.safeParse(input);
  if (!validated.success) throw fail("请核对脚本目录。");
  signal.throwIfAborted();
  check();
  const {scripts}=manifest(cwd,inputDirectory(validated.data.directory));
  const list:string[]=[];
  let length=0;
  for (const [key,command] of scripts) {
    if (!name.safeParse(key).success || !allowed(key) || !chain(scripts,key).every(row=>displayable(row.command))) continue;
    const text=key+"  "+command;
    if (length+text.length>7600 || list.length===60) break;
    length+=text.length+1;
    list.push(text);
  }
  signal.throwIfAborted();
  check();
  const summary="可查看 "+list.length+" 个 npm 脚本，未执行。"+(scripts.size>list.length?"部分脚本未展示。":"");
  return {summary,detail:[summary,...list].join("\n")};
}

// npm.cmd needs a shell on Windows. Invoke npm's JS entry with the actual Node executable instead.
function installation() {
  try {
    const path=(process.env.PATH??process.env.Path??"").split(delimiter).filter(p=>isAbsolute(p)).join(delimiter);
    const node=process.versions.electron?firstOnPath([windows?"node.exe":"node"],{PATH:path}):process.execPath;
    if (!node || !isAbsolute(node)) throw changed();
    const exe=realpathSync.native(node);
    const npm=firstOnPath([windows?"npm.cmd":"npm"],{PATH:path});
    const paths=[join(dirname(exe),"node_modules/npm/bin/npm-cli.js"),join(dirname(dirname(exe)),"lib/node_modules/npm/bin/npm-cli.js")];
    if (npm) paths.push(join(dirname(npm),"node_modules/npm/bin/npm-cli.js"),realpathSync.native(npm));
    const cli=paths.find(p=>basename(p)==="npm-cli.js" && existsSync(p));
    if (!cli) throw changed();
    const stamp=JSON.stringify([exe,cli].map(file=>{
      const s=statSync(file);
      if (!s.isFile()) throw changed();
      return [realpathSync.native(file),s.dev,s.ino,s.size,s.mtimeMs];
    }));
    return {exe,cli,stamp,path:dirname(exe)+delimiter+path};
  } catch { throw fail("没有找到可用的本机 Node.js 和 npm，请检查安装。"); }
}

function runEnvironment(home:string,path:string) {
  // No inherited Studio tokens, provider credentials, NODE_OPTIONS, registry credentials or personal npmrc.
  const env:NodeJS.ProcessEnv={
    PATH:path,HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,TMP:home,TEMP:home,TMPDIR:home,
    CI:"true",NO_COLOR:"1",GIT_TERMINAL_PROMPT:"0",GCM_INTERACTIVE:"never",
    npm_config_cache:join(home,"cache"),npm_config_userconfig:join(home,"user.npmrc"),npm_config_globalconfig:join(home,"global.npmrc"),
    npm_config_update_notifier:"false",npm_config_audit:"false",npm_config_fund:"false",npm_config_logs_max:"0",
    npm_config_script_shell:windows?join(system,"cmd.exe"):"/bin/sh",
  };
  for (const key of ["SystemRoot","WINDIR","PATHEXT","ProgramFiles","ProgramFiles(x86)","ProgramW6432","LANG","LC_ALL"])
    if (process.env[key]) env[key]=process.env[key];
  if (windows) env.ComSpec=join(system,"cmd.exe");
  guardModelEnv({path:join(home,"run")},env);
  return env;
}

const plain=(s:string)=>stripVTControlCharacters(s).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/gu,"");

// Keep the two pipes separate: a delayed progress burst must not evict the failure from stderr.
// Each gets an 8 KiB prefix and a 24 KiB rolling tail. Scan even the bytes we will not retain.
function scriptOutput(root:string,home:string) {
  let sensitive=false;
  const clean=(s:string)=>plain(s).replaceAll(root,".").replaceAll(home,"[临时目录]").trim();
  function channel() {
    const data=Buffer.alloc(32768),prefix=8192,decoder=new StringDecoder("utf8");
    let cursor=0,wrapped=false,overlap="";
    function write(chunk:Buffer) {
      if (sensitive) return;
      const text=plain(overlap+decoder.write(chunk));
      if (!allowed(text)) { sensitive=true; return; }
      overlap=text.slice(-512);
      let offset=0;
      while (offset<chunk.length) {
        if (cursor===data.length) { cursor=prefix; wrapped=true; }
        const n=chunk.copy(data,cursor,offset);
        cursor+=n;
        offset+=n;
      }
    }
    function read() {
      const first=clean(new StringDecoder("utf8").write(data.subarray(0,wrapped?prefix:cursor)));
      const last=wrapped?clean(Buffer.concat([data.subarray(cursor),data.subarray(prefix,cursor)]).toString("utf8").replace(/^\uFFFD+/u,"")):first;
      if (!allowed(first) || !allowed(last)) sensitive=true;
      return {length:wrapped?Infinity:first.length,excerpt:(limit:number)=>{
        if (!wrapped && first.length<=limit) return first;
        const start=Math.floor(limit/3);
        return first.slice(0,start).replace(/[\uD800-\uDBFF]$/u,"")+"\n（中间输出已截断，以下为末尾记录）\n"+
          last.slice(start-limit).replace(/^[\uDC00-\uDFFF]/u,"");
      }};
    }
    return {write,read};
  }
  const stdout=channel(),stderr=channel();
  return {stdout:stdout.write,stderr:stderr.write,detail:()=>{
    const out=stdout.read(),err=stderr.read();
    if (sensitive) return "输出可能包含敏感信息，已隐藏。";
    const outLimit=Math.min(out.length,Math.max(2500,7400-err.length));
    return [out.length?"标准输出\n"+out.excerpt(outLimit):"",err.length?"标准错误\n"+err.excerpt(7400-outLimit):""].filter(Boolean).join("\n\n");
  }};
}

function execute(root:string,script:string,installed:ReturnType<typeof installation>,env:NodeJS.ProcessEnv,home:string,signal:AbortSignal) {
  return new Promise<{summary:string;detail:string}>((done,reject)=>{
    const child=spawn(installed.exe,[installed.cli,"--prefix",root,"--workspaces=false","run-script",script],
      {cwd:root,env,windowsHide:true,shell:false,detached:!windows,stdio:["ignore","pipe","pipe"]});
    lowerAgentPriority(child.pid,env);
    const output=scriptOutput(root,home);
    child.stdout.on("data",output.stdout);
    child.stderr.on("data",output.stderr);
    let reason="",settled=false,unconfirmed=false;
    let cleanup:NodeJS.Timeout|undefined;
    const stop=()=>{
      if (reason || settled) return;
      reason=signal.aborted?"已取消":"超过 90 秒";
      const pid=child.pid;
      if (!pid || child.exitCode!==null || child.signalCode!==null) unconfirmed=true;
      else if (windows) execFile(join(system,"taskkill.exe"),["/PID",String(pid),"/T","/F"],{windowsHide:true,timeout:8000,env},error=>{
        if (error && !settled) { unconfirmed=true; child.kill("SIGKILL"); }
      });
      else try { process.kill(-pid,"SIGKILL"); } catch { unconfirmed=true; child.kill("SIGKILL"); }
      cleanup=setTimeout(()=>{
        unconfirmed=true;
        child.stdout.destroy();
        child.stderr.destroy();
        finish(null);
      },10000);
      cleanup.unref();
    };
    const timer=setTimeout(stop,90000);
    timer.unref();
    function finish(code:number|null,error?:Error) {
      if (settled) return;
      settled=true;
      clearTimeout(timer);
      clearTimeout(cleanup);
      signal.removeEventListener("abort",stop);
      if (error) return reject(fail("无法启动本机 npm 脚本，请核对运行环境。"));
      const status=reason ? reason+(unconfirmed?"，无法确认全部子进程已停止，请先核对":"，已停止运行")
        : code===0?"已完成，退出码 0":code===null?"意外中断":"运行失败，退出码 "+code;
      const summary="npm run "+script+" "+status+"。";
      done({summary,detail:[summary,output.detail()].filter(Boolean).join("\n")});
    }
    child.once("error",error=>finish(null,error));
    child.once("close",code=>finish(code));
    signal.addEventListener("abort",stop,{once:true});
    if (signal.aborted) stop();
  });
}

export async function planRun(cwd:string,input:z.infer<typeof runTool>,check:()=>void,signal:AbortSignal) {
  const validated=runTool.safeParse(input);
  if (!validated.success || !allowed(validated.data.script)) throw fail("请指定项目已声明的脚本名称，不要传入命令或额外参数。");
  signal.throwIfAborted();
  check();
  const {script}=validated.data;
  const directory=inputDirectory(validated.data.directory);
  const {scripts,root,stamp}=manifest(cwd,directory);
  if (!scripts.has(script)) throw fail("这个目录没有声明指定的 npm 脚本。");
  const sequence=chain(scripts,script);
  if (!sequence.every(row=>displayable(row.command))) throw fail("这组脚本包含无法安全展示或执行的内容，请在项目内核对。");
  const installed=installation();
  signal.throwIfAborted();
  check();
  const verify=()=>{
    if (manifest(cwd,directory).stamp!==stamp || installation().stamp!==installed.stamp) throw changed();
  };
  const preview=[risk,"运行目录  "+directory,...sequence.map(row=>row.key+"  "+row.command)].join("\n");
  let used=false;
  return {preview,async apply(guard:()=>void,beforeWrite:()=>void,active:AbortSignal) {
    active.throwIfAborted();
    guard();
    if (used) throw fail("本次脚本已执行，请核对原回执。");
    const home=mkdtempSync(join(tmpdir(),"amo-chat-run-"));
    const original=lstatSync(home);
    try {
      const env=runEnvironment(home,installed.path);
      guard();
      active.throwIfAborted();
      verify();
      used=true;
      try { beforeWrite(); } catch (error) { used=false; throw error; }
      active.throwIfAborted();
      // The approval receipt can trigger local observers. Never run a changed command on that receipt.
      verify();
      return await execute(root,script,installed,env,home,active);
    } finally {
      try {
        const now=lstatSync(home);
        if (original.ino===now.ino && original.dev===now.dev && !now.isSymbolicLink() && !relative(home,realpathSync.native(home))) rmSync(home,{force:true,recursive:true});
      } catch { /* A locked tool cache must not suppress the actual exit status. */ }
    }
  }};
}
