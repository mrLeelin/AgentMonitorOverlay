import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { planRun, runScripts, runTool, scriptsTool } from "./operation-script.js";

const folders:string[]=[];
const checked=()=>{};
const signal=()=>new AbortController().signal;
function fixture(scripts:Record<string,string>={verify:"node check.cjs"},folder=".") {
  const root=mkdtempSync(join(tmpdir(),"amo-scripts-"));
  folders.push(root);
  const cwd=join(root,folder);
  mkdirSync(cwd,{recursive:true});
  const write=(name:string,body:string)=>writeFileSync(join(cwd,name),body);
  const manifest=(scripts:Record<string,string>)=>write("package.json",JSON.stringify({name:"script-test",version:"1.0.0",scripts}));
  manifest(scripts);
  write("check.cjs",'require("node:fs").appendFileSync("ran.txt", process.env.npm_lifecycle_event+"\\n"); console.log("tested")');
  const plan=(script="verify")=>planRun(root,{tool:"run",script,directory:folder},checked,signal());
  const list=()=>runScripts(root,{tool:"scripts",directory:folder},checked,signal());
  const reads=()=>readFileSync(join(cwd,"ran.txt"),"utf8");
  const ran=()=>existsSync(join(cwd,"ran.txt"));
  return {root,cwd,write,manifest,plan,list,ran,reads};
}

afterEach(async()=>{
  vi.unstubAllEnvs();
  vi.useRealTimers();
  for (const root of folders.splice(0)) await removeTempDir(root);
});

it("shows the exact lifecycle before approval, then runs once in the selected package",async()=>{
  const {root,plan,list,ran,reads}=fixture({preverify:"node check.cjs",verify:"node check.cjs",postverify:"node check.cjs"},"项目 A/nested");
  expect((await list()).detail).toContain("verify  node check.cjs");
  expect(await runScripts(root,{tool:"scripts",directory:".\\项目 A\\nested\\"},checked,signal())).toEqual(await list());
  const {preview,apply}=await plan();
  expect(preview).toContain("项目 A/nested");
  expect(preview).toContain("访问网络");
  expect(preview.indexOf("preverify")).toBeLessThan(preview.indexOf("postverify"));
  expect(ran()).toBe(false);
  const start=vi.fn(()=>expect(ran()).toBe(false));
  const result=await apply(checked,start,signal());
  expect(start).toHaveBeenCalledOnce();
  expect(result.summary).toContain("退出码 0");
  expect(result.detail).toContain("tested");
  expect(reads()).toBe("preverify\nverify\npostverify\n");
  await expect(apply(checked,start,signal())).rejects.toThrow("已执行");
  expect(start).toHaveBeenCalledOnce();
},20000);

it("declines shell text, extra arguments, traversal, implicit commands and model launches",async()=>{
  const {root,plan,list,ran}=fixture({verify:"node check.cjs",send:"codex exec example","bad":"node check.cjs --token=private-sample-value"});
  for (const script of ["verify && echo no","--silent","x;y","verify\n", "verify/other", "verify > out"]) {
    expect(runTool.safeParse({tool:"run",script}).success).toBe(false);
    await expect(plan(script)).rejects.toThrow();
  }
  for (const directory of ["../","dir/../sub","/root","C:\\fake","\\\\server\\share",".git","node_modules","name.","dir//","sub/.. ","dir:other","nul"]) {
    await expect(runScripts(root,{tool:"scripts",directory},checked,signal())).rejects.toThrow();
    await expect(planRun(root,{tool:"run",script:"verify",directory},checked,signal())).rejects.toThrow();
  }
  expect(scriptsTool.safeParse({tool:"scripts",command:"echo"}).success).toBe(false);
  expect(runTool.safeParse({tool:"run",script:"verify",args:["example"]}).success).toBe(false);
  for (const script of ["env","start","bad","send"]) await expect(plan(script)).rejects.toThrow();
  expect((await list()).detail).not.toMatch(/private-sample|codex/);
  expect(ran()).toBe(false);
});

it("never executes a secret-bearing pre/post script or an absent script in a parent package",async()=>{
  const {root,plan,list,ran}=fixture({verify:"node check.cjs",postverify:"echo npm_token=private-sample-value"},"module");
  writeFileSync(join(root,"package.json"),JSON.stringify({scripts:{other:"node check.cjs"}}));
  await expect(plan()).rejects.toThrow();
  await expect(plan("other")).rejects.toThrow("没有声明");
  expect((await list()).detail).not.toContain("verify");
  expect(ran()).toBe(false);
});

it("rejects changed package, replaced project directory and changed npm configuration",async()=>{
  const start=vi.fn();
  for (const reason of ["package","folder","config"]) {
    const {cwd,plan,write,manifest,ran}=fixture(undefined,"sub");
    const {apply}=await plan();
    if (reason==="package") manifest({verify:"node check.cjs",preverify:"node check.cjs"});
    if (reason==="folder") {
      renameSync(cwd,cwd+"-old");
      mkdirSync(cwd);
      manifest({verify:"node check.cjs"});
    }
    if (reason==="config") write(".npmrc","save-exact=true");
    await expect(apply(checked,start,signal())).rejects.toThrow("变化");
    expect(ran()).toBe(false);
  }
  expect(start).not.toHaveBeenCalled();
},20000);

it("rejects linked package files and folders outside the project",async()=>{
  const {root,plan,list,cwd}=fixture();
  const other=fixture();
  const manifest=join(cwd,"package.json");
  renameSync(manifest,manifest+".old");
  linkSync(join(other.cwd,"package.json"),manifest);
  await expect(plan()).rejects.toThrow();
  await expect(list()).rejects.toThrow();
  const dir=join(root,"outside");
  symlinkSync(other.cwd,dir,process.platform==="win32"?"junction":"dir");
  try {
    await expect(planRun(root,{tool:"run",directory:"outside",script:"verify"},checked,signal())).rejects.toThrow();
    await expect(runScripts(dir,{tool:"scripts"},checked,signal())).rejects.toThrow();
  } finally { unlinkSync(dir); }
});

it("does not start an aborted request or a request revoked immediately before dispatch",async()=>{
  const {root,ran,plan,manifest}=fixture();
  const start=vi.fn();
  await expect(runScripts(root,{tool:"scripts"},checked,AbortSignal.abort())).rejects.toThrow();
  await expect(planRun(root,{tool:"run",script:"verify"},checked,AbortSignal.abort())).rejects.toThrow();
  const {apply}=await plan();
  await expect(apply(checked,start,AbortSignal.abort())).rejects.toThrow();
  await expect(apply(vi.fn().mockReturnValueOnce(undefined).mockImplementation(()=>{throw Error("revoked");}),start,signal())).rejects.toThrow("revoked");
  expect(start).not.toHaveBeenCalled();
  await expect(apply(checked,()=>manifest({verify:"node check.cjs",postverify:"node check.cjs"}),signal())).rejects.toThrow("未启动脚本");
  expect(ran()).toBe(false);
},10000);

it("runs without user secrets, reports the real exit status and withholds sensitive output",async()=>{
  const {write,plan,cwd}=fixture();
  for (const key of ["AMO_STUDIO_CODEX_TOKEN","NPM_TOKEN","GITHUB_TOKEN","CLAUDE_CODE_OAUTH_TOKEN","OPENAI_API_KEY","SOME_CUSTOM_API_VALUE"])
    vi.stubEnv(key,"fixture-hidden-value");
  write("check.cjs",[
    'const leaked=Object.values(process.env).includes("fixture-hidden-value");',
    'require("node:fs").writeFileSync("report.txt",leaked?"exposed":"clear");',
    'console.error("Authorization: Be"+"arer example-secret-value");',
    'process.exitCode=7;',
  ].join("\n"));
  const {apply}=await plan();
  const result=await apply(checked,checked,signal());
  expect(readFileSync(join(cwd,"report.txt"),"utf8")).toBe("clear");
  expect(result.summary).toContain("退出码 7");
  expect(result.detail).not.toContain("example-secret-value");
  expect(result.detail).toContain("已隐藏");
},20000);

it.each([12000,200000])("keeps labelled head and tail excerpts from %i characters in both pipes",async size=>{
  const {write,plan}=fixture();
  write("check.cjs",[
    'console.log("begin-output"); console.error("begin-error");',
    'console.error("警告🍊".repeat('+size+')); console.error("重要错误：最后一行");',
    'console.log("x".repeat('+size+')); console.log("end-output");',
    'process.exitCode=4;',
  ].join("\n"));
  const result=await (await plan()).apply(checked,checked,signal());
  expect(result.summary).toContain("退出码 4");
  expect(result.detail.length).toBeLessThan(8000);
  expect(result.detail).toMatch(/标准输出.*begin-output.*截断.*end-output.*标准错误.*begin-error.*截断.*重要错误：最后一行/s);
  expect(result.detail).not.toMatch(/[\uFFFD\uD800-\uDFFF]/u);
},20000);

it("checks omitted text after 64 KiB and masks split credentials without exposing either stream",async()=>{
  const {write,plan}=fixture();
  write("check.cjs",[
    'const fs=require("node:fs");',
    'fs.writeSync(1,"first-line\\n"+"a".repeat(120000)+"\\nAz_Access_To");',
    'fs.writeSync(2,"other-stream\\n");',
    'setTimeout(()=>{fs.writeSync(1,"ken="+ "hide-this-demo\\n"+"b".repeat(120000)+"last-line");},40);',
  ].join("\n"));
  const result=await (await plan()).apply(checked,checked,signal());
  expect(result.summary).toContain("退出码 0");
  expect(result.detail).toContain("已隐藏");
  expect(result.detail).not.toMatch(/first-line|hide-this-demo|last-line|other-stream/);
},20000);

it.each(["cancel","timeout"])("stops the whole running process tree on %s",async reason=>{
  const {write,plan,cwd}=fixture();
  write("child.cjs",'const fs=require("node:fs"); fs.writeFileSync("child.txt",String(process.pid)); setTimeout(()=>{},15000)');
  write("check.cjs",'require("node:child_process").spawn(process.execPath,["child.cjs"],{stdio:"inherit",windowsHide:true});');
  const controller=new AbortController();
  if (reason==="timeout") vi.useFakeTimers({toFake:["setTimeout","clearTimeout"]});
  const running=(await plan()).apply(checked,checked,controller.signal);
  const marker=join(cwd,"child.txt");
  try {
    const delay=await import("node:timers/promises");
    const until=Date.now()+8000;
    while (!existsSync(marker) && Date.now()<until) await delay.setTimeout(25);
    expect(existsSync(marker)).toBe(true);
    if (reason==="timeout") vi.advanceTimersByTime(90000);
  } finally { vi.useRealTimers(); controller.abort(); }
  const result=await running;
  expect(result.summary).toContain(reason==="cancel"?"已取消":"超过 90 秒");
  const pid=Number(readFileSync(marker,"utf8"));
  await vi.waitFor(()=>expect(()=>process.kill(pid,0)).toThrow(),{timeout:4000});
},25000);
