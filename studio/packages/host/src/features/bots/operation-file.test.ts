import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { HostError } from "../../core/shared.js";
import { editTool, planEdit, readTool, runRead } from "./operation-file.js";

const roots:string[]=[];
const check=()=>{};
const signal=new AbortController().signal;
afterEach(()=>{for (const path of roots.splice(0)) removeTempDir(path);});

function fixture(text="before",name="index.ts") {
  const root=mkdtempSync(join(tmpdir(),"amo-chat-file-"));
  roots.push(root);
  const cwd=join(root,"project"),dir=join(cwd,"src"),file=join(dir,name),path="src/"+name;
  mkdirSync(dir,{recursive:true});
  writeFileSync(file,text);
  const read=(from?:number,lines?:number)=>runRead(cwd,{tool:"read",path,from,lines},check,signal);
  const plan=(before="before",after="after")=>planEdit(cwd,{tool:"edit",path,before,after},check,signal);
  const content=()=>readFileSync(file,"utf8");
  return {root,cwd,dir,file,path,read,plan,content};
}

it("returns a bounded numbered range and lets the user approve the exact span without changing surrounding bytes",async()=>{
  const original="\uFEFFheader\r\n一\r\n二\n三\r\nend";
  const {file,read,plan,content,dir}=fixture(original,"菜单.cs");
  const mode=statSync(file).mode;
  const result=await read(2,3);
  expect(result).toMatchObject({detail:"一\n二\n三",summary:expect.stringContaining("第 2 至 4 行")});
  const pending=await plan(result.detail,"四\n五\n六");
  expect(pending.preview).toContain("src/菜单.cs · 第 2 行");
  expect(pending.preview).toContain("四\n五\n六");
  expect(content()).toBe(original);
  const write=vi.fn();
  const receipt=await pending.apply(check,write);
  expect(write).toHaveBeenCalledOnce();
  expect(content()).toBe("\uFEFFheader\r\n四\r\n五\n六\r\nend");
  expect(statSync(file).mode).toBe(mode);
  expect(receipt.summary).toContain("第 2 行");
  expect(receipt.detail).toContain("四\n五\n六");
  await expect(pending.apply(check,write)).rejects.toThrow("变化");
  expect(write).toHaveBeenCalledOnce();
  expect(readdirSync(dir)).toEqual(["菜单.cs"]);
});

it("preserves local CRLF and inserts literal replacement text, including dollar signs and brackets",async()=>{
  const {content,plan}=fixture("<h1>标题</h1>\r\n","home.html");
  const pending=await plan("标题","<span>$& $1</span>\n副标题");
  await pending.apply(check,check);
  expect(content()).toBe("<h1><span>$& $1</span>\r\n副标题</h1>\r\n");
});

it("bounds very long lines, omits the phantom final newline and keeps the original file intact",async()=>{
  const {read,content}=fixture("x".repeat(7999)+"🚀more\nsecond\n");
  const first=await read();
  expect(first.detail).toBe("x".repeat(7999));
  expect(first.summary).toContain("过长");
  expect((await read(2)).detail).toBe("second");
  expect(content()).toContain("🚀more");
  await expect(read(3)).rejects.toThrow("超出文件范围");
  await expect(read(1,201)).rejects.toThrow("行号");
  await expect(read(0)).rejects.toThrow("行号");
});

it("uses a bounded range by default and rejects additional command parameters",async()=>{
  const {path,read}=fixture("abc\n".repeat(300));
  expect((await read()).detail.split("\n")).toHaveLength(80);
  expect(readTool.safeParse({tool:"read",path,command:"ignored"}).success).toBe(false);
  expect(editTool.safeParse({tool:"edit",path,before:"a",after:"b",command:"ignored"}).success).toBe(false);
});

it.each(["../other.ts","src/../other.ts","src/a.ts:another.ts","C:/project/a.ts","/tmp/a.ts","src\\a.ts","src//a.ts",
  "src/.secret.ts","node_modules/a.ts","src/keys/main.ts","src/password.json","src/con.ts","src/Bad. /main.ts",
  "src/a.txt/../../b.ts","src/a.exe","src/t\u202Ex.ts"])("rejects paths outside the shared safe project scope (%s)",path=>{
  expect(readTool.safeParse({tool:"read",path}).success).toBe(false);
  expect(editTool.safeParse({tool:"edit",path,before:"a",after:"b"}).success).toBe(false);
});

it("does not create an absent file, empty a file, or accept ambiguous and overlapping matches",async()=>{
  const {file,plan,content}=fixture("aaa");
  for (const [before,after] of [["a","b"],["aa","bb"],["aaa","aaa"],["missing","b"],["aaa",""],["","x"]] as const)
    await expect(plan(before,after)).rejects.toThrow();
  expect(content()).toBe("aaa");
  unlinkSync(file);
  await expect(plan()).rejects.toThrow();
  expect(existsSync(file)).toBe(false);
});

it("rejects secret content anywhere in the file and in the assembled replacement",async()=>{
  const {file,plan,read}=fixture("before\npassword = 'dummy-test-value'");
  await expect(read(1,1)).rejects.toThrow("敏感内容");
  await expect(plan()).rejects.toThrow("敏感内容");
  writeFileSync(file,"password = x");
  await expect(plan("x","dummy-test-value")).rejects.toThrow("敏感内容");
});

it("rejects binary or over-limit files, malformed UTF-8 and invalid replacement characters",async()=>{
  const {file,plan,read}=fixture();
  await expect(plan("before","x\uD800")).rejects.toThrow();
  await expect(plan("before","x\0")).rejects.toThrow();
  for (const bytes of [Buffer.from([0xff]),Buffer.from("before\0test"),Buffer.alloc(1024*1024+1,65)]) {
    writeFileSync(file,bytes);
    await expect(read()).rejects.toThrow();
    await expect(plan()).rejects.toThrow();
  }
});

it("detects a replace-with-identical race, changed parent tree and unrelated edits after preview",async()=>{
  const {cwd,dir,file,plan,content}=fixture();
  const write=vi.fn();
  const one=await plan();
  renameSync(file,file+".old");
  writeFileSync(file,"before");
  await expect(one.apply(check,write)).rejects.toThrow("变化");
  const two=await plan();
  renameSync(dir,join(cwd,"previous"));
  mkdirSync(dir);
  writeFileSync(file,"before");
  await expect(two.apply(check,write)).rejects.toThrow("变化");
  const three=await plan();
  writeFileSync(file,"before and someone else's changes");
  await expect(three.apply(check,write)).rejects.toThrow("变化");
  expect(content()).toBe("before and someone else's changes");
  expect(write).not.toHaveBeenCalled();
});

it("blocks directory junctions and hard links, both before and after preview",async()=>{
  const {cwd,dir,file,plan,read,root}=fixture();
  const copy=join(root,"copy.ts");
  const one=await plan();
  linkSync(file,copy);
  await expect(one.apply(check,check)).rejects.toThrow();
  await expect(read()).rejects.toThrow();
  unlinkSync(copy);
  const two=await plan();
  const outside=join(root,"outside");
  renameSync(dir,outside);
  symlinkSync(outside,dir,"junction");
  try {
    await expect(two.apply(check,check)).rejects.toThrow();
    await expect(plan()).rejects.toThrow();
    await expect(read()).rejects.toThrow();
    expect(readFileSync(join(outside,"index.ts"),"utf8")).toBe("before");
    expect(readdirSync(cwd)).toHaveLength(1);
  } finally { unlinkSync(dir); }
});

it("keeps a read-only file intact and does not replace a revoked or cancelled proposal",async()=>{
  const {file,cwd,path,content,plan,dir}=fixture();
  const stopped=AbortSignal.abort();
  await expect(runRead(cwd,{tool:"read",path},check,stopped)).rejects.toMatchObject({name:"AbortError"});
  await expect(planEdit(cwd,{tool:"edit",path,before:"before",after:"after"},check,stopped)).rejects.toMatchObject({name:"AbortError"});
  const pending=await plan();
  const write=vi.fn(),guard=vi.fn().mockImplementationOnce(check).mockImplementation(()=>{throw new HostError("read_only","权限撤销");});
  await expect(pending.apply(guard,write)).rejects.toThrow("权限撤销");
  expect(write).not.toHaveBeenCalled();
  await expect(pending.apply(check,()=>{throw Error("cannot record");})).rejects.toThrow();
  expect(content()).toBe("before");
  expect(readdirSync(dir)).toEqual(["index.ts"]);
  chmodSync(file,0o444);
  try { await expect(plan()).rejects.toThrow(); }
  finally { chmodSync(file,0o644); }
});

it("checks the original after preparing the replacement and after the durable receipt callback",async()=>{
  const {file,content,plan,dir}=fixture();
  const pending=await plan();
  await expect(pending.apply(check,()=>writeFileSync(file,"a parallel update"))).rejects.toThrow("变化");
  expect(content()).toBe("a parallel update");
  expect(readdirSync(dir)).toEqual(["index.ts"]);
});
