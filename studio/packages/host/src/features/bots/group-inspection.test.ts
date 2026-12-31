import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { inspectGit } from "./group-git.js";
import { inspectFiles } from "./group-files.js";

const roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0)) await removeTempDir(root);});
const check=()=>{};
function fixture() {
  const root=mkdtempSync(join(tmpdir(),"amo-group-read-"));
  roots.push(root);
  const path=join(root,"Project");
  mkdirSync(path);
  const git=(...args:string[])=>execFileSync("git",["-c","user.name=Local Test","-c","user.email=test@example.invalid","-c","commit.gpgSign=false",...args],
    {cwd:root,windowsHide:true,encoding:"utf8"}).trim();
  const commit=(name:string)=>{git("add",".");git("commit","-qm",name);return git("rev-parse","HEAD").slice(0,8);};
  return {root,path,git,commit};
}

it("distinguishes no repository, unavailable, unborn, subproject history and local tracking counts",async()=>{
  const {root,path,git,commit}=fixture();
  const status=()=>inspectGit(path,{kind:"git"},check).then(r=>r.report);
  expect(await status()).toContain("不在 Git");
  expect((await inspectGit(join(path,"missing"),{kind:"git"},check)).report).toContain("无法读取");
  git("init","-q","-b","main");
  expect(await status()).toContain("尚无提交");
  writeFileSync(join(root,"outer.ts"),"do not share");
  commit("private sibling");
  expect(await status()).toContain("没有涉及本项目");
  writeFileSync(join(path,"file.ts"),"const a=1;\n");
  const sha=commit("检查项目");
  git("branch","base");
  git("branch","--set-upstream-to=base","main");
  writeFileSync(join(path,"file.ts"),"const a=2;\n");
  const current=commit("修改数值");
  writeFileSync(join(path,"file.ts"),"const a=3;\n");
  writeFileSync(join(path,"other.txt"),"new");
  writeFileSync(join(root,"untracked.txt"),"outside");
  const before=git("status","--porcelain");
  const result=await status();
  for(const part of ["main","领先 1、落后 0","2 个未提交文件","1 个未跟踪文件",current,sha,"检查项目","Local Test"])
    expect(result).toContain(part);
  expect(result).not.toContain("private sibling");
  const short=await inspectGit(path,{kind:"git",today:true,limit:1},check);
  expect(short.report).toContain(current);
  expect(short.report).not.toContain(sha);
  const diff=async(revision:string)=>inspectGit(path,{kind:"diff",revision},check);
  expect((await diff("latest")).excerpts?.[0]).toContain("+const a=2;");
  expect((await diff(sha)).excerpts?.[0]).toContain("+const a=1;");
  expect((await diff("working")).excerpts?.[0]).toContain("+const a=3;");
  expect((await diff("00000000")).blocked).toBe(true);
  expect(git("status","--porcelain")).toBe(before);
},20000);

it("only shares regular text and omits hidden, linked, binary, private and generated evidence",async()=>{
  const {root,path}=fixture();
  const outside=join(root,"outside");
  mkdirSync(outside);
  const file=join(outside,"remote.ts");
  writeFileSync(file,"needle-outside");
  linkSync(file,join(path,"hard.ts"));
  symlinkSync(outside,join(path,"linked"),"junction");
  for(const folder of ["secrets",".data","dist","node_modules"]) {
    mkdirSync(join(path,folder));
    writeFileSync(join(path,folder,"needle.ts"),"needle-ignored");
  }
  writeFileSync(join(path,".env"),"needle-env");
  writeFileSync(join(path,"credentials.json"),"needle-secret");
  writeFileSync(join(path,"binary.txt"),"needle\0");
  writeFileSync(join(path,"config.ts"),'const password = "needle-secret"');
  writeFileSync(join(path,"ordinary.ts"),"export const needle = 123;");
  const result=await inspectFiles(path,["needle"],true,check);
  expect(result.excerpts).toEqual(["ordinary.ts L1\n1 export const needle = 123;"]);
  expect((await inspectFiles(path,["needle"],false,check)).report).toContain("未找到");
  expect((await inspectFiles(path,[".ts"],false,check)).report).not.toMatch(/remote|needle/);
});
