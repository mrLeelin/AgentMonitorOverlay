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

it("finds the implementation before general notes but respects a specific documentation request",async()=>{
  const {path}=fixture();
  for(let n=0;n<5;n++) writeFileSync(join(path,"A"+n+".md"),"卡册设计");
  writeFileSync(join(path,"Z.ts"),"const title='卡册';");
  const result=await inspectFiles(path,["卡册"],true,check);
  expect(result.excerpts?.[0]).toContain("Z.ts");
  const doc=await inspectFiles(path,["A0.md"],true,check);
  expect(doc.excerpts).toHaveLength(1);
  expect(doc.excerpts?.[0]).toContain("A0.md");
});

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
  const selected=await inspectGit(path,{kind:"git",workingFiles:["file.ts","other.txt","untracked.txt"]},check);
  expect(selected.report).toBe("`file.ts` 有未提交改动。\n`other.txt` 有未提交改动。\n`untracked.txt` 未出现在当前项目的改动清单中。");
  expect((await inspectGit(path,{kind:"git",workingFiles:["../outside"]},check)).blocked).toBe(true);
  expect((await inspectGit(path,{kind:"git",workingFiles:["credentials.json"]},check)).blocked).toBe(true);
  const diff=async(revision:string)=>inspectGit(path,{kind:"diff",revision},check);
  expect((await diff("latest")).excerpts?.[0]).toContain("+const a=2;");
  expect((await diff(sha)).excerpts?.[0]).toContain("+const a=1;");
  expect((await diff("working")).excerpts?.[0]).toContain("+const a=3;");
  expect((await diff("00000000")).blocked).toBe(true);
  expect(git("status","--porcelain")).toBe(before);
},20000);

it("only lists project-local, sharable filenames for an explicit per-commit query",async()=>{
  const {root,path,git,commit}=fixture();
  git("init","-q","-b","main");
  writeFileSync(join(root,"outside.txt"),"outside");
  writeFileSync(join(path,"scene.png"),"never include this content");
  writeFileSync(join(path,"credentials.json"),"sensitive");
  writeFileSync(join(path,".ignored"),"internal");
  const a=commit("initial");
  writeFileSync(join(path,"界面.ts"),"body");
  const b=commit("next");
  const status=await inspectGit(path,{kind:"git"},check);
  expect(status.report).not.toMatch(/scene.png|界面.ts/);
  const {report,excerpts}=await inspectGit(path,{kind:"git",files:true,today:true},check);
  expect(excerpts).toBeUndefined();
  for(const part of [a,b,"界面.ts","scene.png"]) expect(report).toContain(part);
  expect(report.indexOf(b)).toBeLessThan(report.indexOf("界面.ts"));
  expect(report.indexOf("界面.ts")).toBeLessThan(report.indexOf(a));
  expect(report.indexOf(a)).toBeLessThan(report.indexOf("scene.png"));
  expect(report).toContain("部分文件未展示");
  expect(report).not.toMatch(/Project\/|outside|credentials|ignored|never include|body/);
});

it("separates the index, working tree and untracked paths without exposing history, file content or siblings",async()=>{
  const {root,path,git,commit}=fixture();
  git("init","-q","-b","main");
  const report=async(changes:"staged"|"unstaged"|"untracked"|"all",workingFiles?:string[]) =>
    (await inspectGit(path,{kind:"git",changes,workingFiles,files:true},check)).report;
  expect(await report("staged")).toBe("已暂存文件共 0 个。");
  for (const name of ["mixed file.ts","local.ts","delete.ts"]) writeFileSync(join(path,name),"old");
  commit("unrelated history");
  writeFileSync(join(root,"sibling.ts"),"outside");
  writeFileSync(join(path,"mixed file.ts"),"staged content");
  writeFileSync(join(path,"credentials.json"),"not for the room");
  writeFileSync(join(path,"新增.ts"),"staged content");
  git("rm","-q","Project/delete.ts");
  git("add",".");
  writeFileSync(join(path,"mixed file.ts"),"another edit");
  writeFileSync(join(path,"local.ts"),"local edit");
  writeFileSync(join(path,"new file.md"),"not tracked");
  const before=git("status","--porcelain");
  expect((await inspectGit(path,{kind:"git",changes:"staged"},check)).report).toBe("已暂存文件共 4 个。");
  const staged=await report("staged");
  expect(staged).toContain("已暂存文件共 4 个");
  for(const name of ["mixed file.ts","新增.ts","delete.ts","部分文件未展示"]) expect(staged).toContain(name);
  expect(staged).not.toMatch(/Project\/|sibling|local\.ts|new file|credentials|content|history/);
  const unstaged=await report("unstaged");
  expect(unstaged).toContain("未暂存文件共 2 个");
  expect(unstaged).toContain("mixed file.ts");
  expect(unstaged).toContain("local.ts");
  expect(unstaged).not.toMatch(/新增|new file|credentials|delete/);
  expect(await report("untracked")).toBe("未跟踪文件共 1 个。\n- `new file.md`");
  expect(await report("all")).toContain("未提交文件共 6 个");
  expect(await report("staged",["local.ts","mixed file.ts"])).toBe("`local.ts` 未出现在已暂存清单中。\n`mixed file.ts` 已暂存。");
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
