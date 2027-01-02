import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { prepareChatCommit } from "./chat-git.js";

const roots:string[]=[];
afterEach(()=>{for(const root of roots.splice(0)) removeTempDir(root);});
const check=()=>{};
const staged={mode:"staged" as const,message:"完成暂存的部分"};
function fixture(initial=true) {
  const cwd=mkdtempSync(join(tmpdir(),"amo-chat-commit-"));
  roots.push(cwd);
  const git=(...args:string[])=>execFileSync("git",args,{cwd,windowsHide:true,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trimEnd();
  const write=(file:string,text:string)=>writeFileSync(join(cwd,file),text+"\n");
  git("init","-q","-b","main");
  git("config","user.name","Test");
  git("config","user.email","test@example.invalid");
  git("config","commit.gpgSign","false");
  git("config","core.hooksPath",".git/hooks");
  if (initial) {
    mkdirSync(join(cwd,"src"));
    write("src/a.txt","base");
    write("b.txt","other");
    git("add",".");
    git("commit","-qm","baseline");
  }
  const prepare=async(dir=cwd,limited=false)=>{
    const {facts,commit}=await prepareChatCommit(dir,check,limited);
    const files=(...paths:string[])=>commit({mode:"files",message:"本地提交",files:paths.map(p=>facts.files.find(f=>f.path===p)!.id)},check);
    return {facts,commit,files};
  };
  return {cwd,git,write,prepare};
}

it("commits exact tracked, new and deleted paths and leaves another staged path intact",async()=>{
  const {cwd,git,write,prepare}=fixture();
  write("b.txt","staged");
  git("add","b.txt");
  write("b.txt","working");
  unlinkSync(join(cwd,"src/a.txt"));
  write("src/新 文件.txt","new");
  const {files,facts}=await prepare();
  expect(facts).toMatchObject({branch:"main",empty:false,stagedAllowed:true});
  expect(facts.files.find(f=>f.path==="b.txt")).toMatchObject({selectable:false,staged:"M",unstaged:"M"});
  await expect(files("b.txt")).rejects.toThrow("部分暂存");
  const result=await files("src/a.txt","src/新 文件.txt");
  expect(result).toEqual({sha:git("rev-parse","HEAD"),count:2,branch:"main"});
  expect(git("show","HEAD:src/新 文件.txt")).toBe("new");
  expect(git("show","HEAD:b.txt")).toBe("other");
  expect(git("show",":b.txt")).toBe("staged");
  expect(git("status","--porcelain")).toBe("MM b.txt");
  await expect(files("src/a.txt")).rejects.toThrow("变化");
});

it("commits a partial staged snapshot without pulling in the working copy",async()=>{
  const {git,write,prepare}=fixture();
  write("src/a.txt","stage");
  git("add","src/a.txt");
  write("src/a.txt","more");
  const {commit}=await prepare();
  await commit(staged,check);
  expect(git("show","HEAD:src/a.txt")).toBe("stage");
  expect(git("status","--porcelain")).toBe(" M src/a.txt");
});

it("restricts nested projects to project-relative paths and keeps outside staging private",async()=>{
  const {git,cwd,write,prepare}=fixture();
  write("b.txt","staged");
  git("add","b.txt");
  write("src/a.txt","working");
  const {facts,files,commit}=await prepare(join(cwd,"src"));
  expect(facts.files).toMatchObject([{path:"a.txt",selectable:true}]);
  expect(facts.stagedAllowed).toBe(false);
  await expect(commit(staged,check)).rejects.toThrow();
  await files("a.txt");
  expect(git("status","--porcelain")).toBe("M  b.txt");
});

it("keeps hidden and sensitive files, blob contents and secrets out of the model and commit",async()=>{
  const {git,write,prepare}=fixture();
  write(".env","private");
  const sensitive="ghp_"+"Z7c9".repeat(9);
  write("src/a.txt","token="+sensitive);
  git("add",".");
  write("src/a.txt","sanitized");
  write("b.txt","new release text");
  const normal=await prepare();
  expect(normal.facts.files).toMatchObject([{path:"b.txt"},{path:"src/a.txt",requiresReview:true,selectable:false}]);
  expect(JSON.stringify(normal.facts)).not.toMatch(/env|private|Z7c9|sanitized|release text/);
  const {facts,files,commit}=await prepare(undefined,true);
  expect(facts.files).toMatchObject([{path:"b.txt"}]);
  expect(JSON.stringify(facts)).not.toMatch(/env|private|Z7c9|sanitized|release text/);
  expect(facts.hidden).toBe(2);
  await expect(commit(staged,check)).rejects.toThrow();
  await files("b.txt");
  expect(git("show","HEAD:b.txt")).toBe("new release text");
  expect(git("show","HEAD:src/a.txt")).toBe("base");
});

it.each(["file","stage","branch","occupied","merge","permission","hook"])("does not consume the original index on %s change",async reason=>{
  const {git,cwd,write,prepare}=fixture();
  write("src/a.txt","new");
  const {commit,facts}=await prepare();
  if(reason==="file") write("src/a.txt","later");
  if(reason==="stage") git("add","src/a.txt");
  if(reason==="branch") git("switch","-c","other");
  if(reason==="occupied") write(".git/index.lock","another process");
  if(reason==="merge") write(".git/MERGE_HEAD",git("rev-parse","HEAD"));
  if(reason==="hook") writeFileSync(join(cwd,".git/hooks/pre-commit"),"#!/bin/sh\necho hidden-hook-output >&2\nexit 1\n",{mode:0o755});
  const before=git("rev-parse","HEAD");
  const index=()=>readFileSync(join(cwd,".git/index"));
  const saved=index();
  let checks=0;
  await expect(commit({mode:"files",files:[facts.files[0]!.id],message:"这样提交"},()=>{
    if(reason==="permission" && ++checks===5) throw Error("lost permission");
  })).rejects.toThrow(/变化|未确认|正在使用|进行中|Git 钩子/);
  expect(git("rev-parse","HEAD")).toBe(before);
  expect(index()).toEqual(saved);
  expect(existsSync(join(cwd,".git/index.lock"))).toBe(reason==="occupied");
});

it("supports an empty repository and the first local commit",async()=>{
  const {prepare,write,git}=fixture(false);
  expect((await prepare()).facts.empty).toBe(true);
  write("hello.txt","hello");
  const {files}=await prepare();
  await files("hello.txt");
  expect(git("show","HEAD:hello.txt")).toBe("hello");
  expect(git("status","--porcelain")).toBe("");
});

it("commits only a staged deletion when the user has already recreated the file",async()=>{
  const {prepare,write,git}=fixture();
  git("rm","-q","b.txt");
  write("b.txt","new text");
  const {facts,commit}=await prepare();
  expect(facts.files.every(f=>!f.selectable)).toBe(true);
  await commit(staged,check);
  expect(git("status","--porcelain")).toBe("?? b.txt");
});

it("does not accept a changed model-facing file map or duplicate IDs as a wider grant",async()=>{
  const {prepare,write,git}=fixture();
  write("src/a.txt","chosen");
  write("b.txt","not chosen");
  const {facts,commit}=await prepare();
  const file=facts.files.find(f=>f.path==="src/a.txt")!;
  file.path="b.txt";
  const input={mode:"files" as const,message:"目标文件",files:[file.id]};
  await expect(commit({...input,files:[file.id,file.id]},check)).rejects.toThrow();
  await expect(commit({...input,files:[-1]},check)).rejects.toThrow();
  await expect(commit({...input,files:[100]},check)).rejects.toThrow();
  await commit(input,check);
  expect(git("show","HEAD:b.txt")).toBe("other");
  expect(git("show","HEAD:src/a.txt")).toBe("chosen");
});

it("preserves local policy instead of committing extra files from a custom hook",async()=>{
  const {prepare,cwd,write,git}=fixture();
  write("src/a.txt","chosen");
  write("b.txt","someone else");
  const {files}=await prepare(join(cwd,"src"));
  const head=git("rev-parse","HEAD");
  mkdirSync(join(cwd,"scripts"));
  git("config","core.hooksPath","scripts");
  writeFileSync(join(cwd,"scripts/pre-commit"),"#!/bin/sh\ngit add b.txt\n",{mode:0o755});
  await expect(files("a.txt")).rejects.toThrow("Git 钩子");
  await expect(prepare(join(cwd,"src"))).rejects.toThrow("Git 钩子");
  expect(git("rev-parse","HEAD")).toBe(head);
  expect(git("diff","--cached","--name-only")).toBe("");
});

it("honors configured commit signing and makes no durable attempt on signing failure",async()=>{
  const {prepare,write,git,cwd}=fixture();
  const head=git("rev-parse","HEAD");
  git("config","commit.gpgSign","true");
  git("config","gpg.format","openpgp");
  git("config","gpg.program",join(cwd,"missing-signing-tool"));
  write("src/a.txt","chosen");
  const {commit}=await prepare();
  let recorded=false;
  await expect(commit({mode:"files",files:[1],message:"签名"},check,()=>{recorded=true;})).rejects.toThrow("签名");
  expect(recorded).toBe(false);
  expect(git("rev-parse","HEAD")).toBe(head);
});

it("checks the symbolic branch while holding both locks, even after a same-SHA switch",async()=>{
  const {prepare,write,git,cwd}=fixture();
  const head=git("rev-parse","HEAD");
  git("branch","elsewhere");
  write("b.txt","chosen");
  const {commit}=await prepare();
  const action={mode:"files" as const,files:[1],message:"核对分支"};
  let calls=0,recorded=0;
  // Both snapshots have finished. The normal index lock is still held.
  await expect(commit(action,()=>{
    if (++calls===8) git("symbolic-ref","HEAD","refs/heads/elsewhere");
  },()=>{recorded++;})).rejects.toThrow("变化");
  expect(git("rev-parse","elsewhere")).toBe(head);
  expect(git("rev-parse","main")).toBe(head);
  expect(recorded).toBe(0);
  git("symbolic-ref","HEAD","refs/heads/main");
  const {sha}=await commit(action,check,()=>{
    recorded++;
    expect(git("rev-parse","HEAD")).toBe(head);
    expect(existsSync(join(cwd,".git/HEAD.lock"))).toBe(true);
    expect(existsSync(join(cwd,".git/refs/heads/main.lock"))).toBe(true);
  });
  expect(recorded).toBe(1);
  expect(git("rev-parse","main")).toBe(sha);
  expect(git("rev-parse","elsewhere")).toBe(head);
});

it("keeps Git metadata inside a limited project, including linked trees and nested projects",async()=>{
  const {cwd,write,git}=fixture();
  write("src/a.txt","change");
  const linked=mkdtempSync(join(tmpdir(),"amo-chat-linked-"));
  roots.push(linked);
  git("worktree","add","-q","-b","linked",linked);
  await expect(prepareChatCommit(linked,check,true)).rejects.toThrow("授权项目之外");
  await expect(prepareChatCommit(join(cwd,"src"),check,true)).rejects.toThrow("授权项目之外");
  const {commit}=await prepareChatCommit(cwd,check,true);
  const {sha}=await commit({mode:"files",files:[1],message:"仅项目内"},check);
  expect(git("rev-parse","HEAD")).toBe(sha);
});

it("rejects a redirected object store before an attempted limited write",async()=>{
  const {cwd,write,git}=fixture();
  write("b.txt","change");
  const {commit}=await prepareChatCommit(cwd,check,true);
  const outside=mkdtempSync(join(tmpdir(),"amo-chat-objects-"));
  roots.push(outside);
  const objects=join(cwd,".git/objects");
  renameSync(objects,join(outside,"objects"));
  symlinkSync(join(outside,"objects"),objects,process.platform==="win32"?"junction":"dir");
  const head=git("rev-parse","HEAD");
  try {
    await expect(commit({mode:"files",files:[1],message:"授权检查"},check)).rejects.toThrow("授权项目之外");
    expect(git("rev-parse","HEAD")).toBe(head);
    expect(existsSync(join(cwd,".git/index.lock"))).toBe(false);
  } finally { unlinkSync(objects); }
});

it("aborts the locked transaction if the caller cannot persist the receipt",async()=>{
  const {cwd,prepare,write,git}=fixture();
  const head=git("rev-parse","HEAD");
  write("b.txt","change");
  const {commit}=await prepare();
  let attempted=false;
  await expect(commit({mode:"files",files:[1],message:"放弃提交"},check,()=>{
    attempted=true;
    throw Error("save failed");
  })).rejects.toThrow();
  expect(attempted).toBe(true);
  expect(git("rev-parse","HEAD")).toBe(head);
  expect(git("status","--porcelain")).toBe(" M b.txt");
  expect(existsSync(join(cwd,".git/index.lock"))).toBe(false);
  expect(existsSync(join(cwd,".git/HEAD.lock"))).toBe(false);
});
