import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GITHUB_RELEASES, GITHUB_REPO } from "@amo-studio/updates";
import { removeTempDir } from "@amo-studio/testkit";
import { GithubClient } from "../packages/updates/src/github.ts";
import { ToolUpdater, currentProgram, updateHome } from "../packages/updates/src/updater.ts";
import { branchMismatch, extractReleaseSource, githubAssets, githubPublish, releaseBuildEnv } from "./github-release.mjs";
import { androidAssets, androidCode, androidEnvironment } from "./android-release.mjs";
import { failedAssertions, testFailureSummary } from "./release-test-report.mjs";

const sha = "a".repeat(40);
const request = { id: "studio", version: "1.0.12", sha, notes: "更新提示\n第二行" };
const checkout = (repository) => (command) => command === "remote" ? `https://github.com/${repository}.git` : command === "branch" ? "Lin/BaseBranch" : sha;
const git = checkout(GITHUB_REPO);
const access = (repository) => ({ full_name: repository, visibility: "public", private: false, permissions: { push: true } });
const mockGh = (reply, repository = GITHUB_REPO) => vi.fn((args) => args[3] === `repos/${repository}` ? JSON.stringify(access(repository)) :
  args[3]?.includes("/git/ref/tags/") ? JSON.stringify({ object:{type:"commit",sha} }) : reply(args));
const release = (v, prerelease, tool = "studio") => {
  const tag = `amo-${tool}-v${v}`;
  return { tag_name: tag, prerelease, draft: false, body: "更新提示", assets: ["-standalone-win.zip", "-standalone.json"].map((suffix) => ({ name: tag + suffix, size: 1, state: "uploaded", digest: "sha256:" + sha + "a".repeat(24) })) };
};

describe("GitHub 公开发布", () => {
  it("extracts UTF-8 paths and contents from a Git release archive on Windows", () => {
    root = mkdtempSync(join(tmpdir(), "amo-release-source-"));
    const archive = join(root, "source.tar");
    const files = [
      ["studio/docs/tutorial/AMO-Studio-新功能实操手册.html", "<p>操作手册</p>"],
      ["studio/docs/tutorial/AMO-Studio-第一课.gif", "GIF89a"],
      ["studio/docs/机器人模块改动说明.md", "# 改动说明"],
    ];
    // The release test suite itself runs without .git. Add fixture files to Git's empty SHA-1 tree.
    const options = { cwd: root, windowsHide: true, stdio: "inherit" };
    execFileSync("git", ["init", "--quiet", "--bare", "--object-format=sha1"], options);
    execFileSync("git", ["archive", "--format=tar", "--output", archive,
      ...files.map(([path, content]) => `--add-virtual-file=${path}:${content}`), "4b825dc642cb6eb9a060e54bf8d69288fbee4904"], options);
    extractReleaseSource(archive, root, (cmd, args, opts) => execFileSync(cmd, args, { ...options, ...opts }));
    for (const [path, content] of files) expect(readFileSync(join(root, path))).toEqual(Buffer.from(content));
  });

  it("lets archived tests use Git pathspecs without changing the Host's literal file checks", () => {
    const host = { GIT_LITERAL_PATHSPECS: "1", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", Path: "tools" };
    const expected = { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", Path: "tools" };
    expect(releaseBuildEnv(host)).toEqual(expected);
    expect(host.GIT_LITERAL_PATHSPECS).toBe("1");
    expect(releaseBuildEnv({ ...expected, Git_Literal_Pathspecs: "1" })).toEqual(expected);
  });

  it("publishes Android APK and metadata to a fork, without sending the signing key", async () => {
    const fork = "example/mobile";
    const github = mockGh((args) => args[3]?.includes("git/ref/heads/") ? JSON.stringify({ object: { sha } }) : "[]", fork);
    const signing = { key: "keystore", sdk: "SDK", jdk: "JDK" };
    const build = ({ output, version, repository, signing }) => {
      const cwd = join(output, "studio");
      const dir = join(cwd, "android-direct");
      const java = join(dir, "src/dev/amo/studio/direct");
      mkdirSync(java, { recursive: true });
      writeFileSync(join(java, "GithubUpdates.java"), GITHUB_REPO);
      writeFileSync(join(dir, "AndroidManifest.xml"), 'android:versionCode="4" android:versionName="0.3.1"');
      const run = (cmd, args, options) => {
        expect(options).toEqual({ cwd, shell: false });
        expect(args).toContain("keystore");
        expect(readFileSync(join(java, "GithubUpdates.java"), "utf8")).toBe(fork);
        expect(readFileSync(join(dir, "AndroidManifest.xml"), "utf8")).toBe('android:versionCode="3002" android:versionName="0.3.2"');
        const companion = join(cwd, "release/direct/companion");
        mkdirSync(companion, { recursive: true });
        writeFileSync(join(companion, "Studio.apk"), "apk");
        writeFileSync(join(companion, "android.json"), JSON.stringify({ versionCode: 3002, versionName: version, sha256: createHash("sha256").update("apk").digest("hex") }));
      };
      return androidAssets({ cwd, output, version, repository, signing, run });
    };
    const local = (cmd) => cmd === "show" ? 'android:versionCode="4" android:versionName="0.3.1"' : checkout(fork)(cmd);
    const deps = { git: local, github, build, androidEnvironment: () => signing };
    await expect(githubPublish({ ...request, id: "android", version: "0.3.1", dryRun: true }, deps)).rejects.toThrow("源码基准版");
    const url = await githubPublish({ ...request, id: "android", version: "0.3.2" }, deps);
    expect(url).toBe("https://github.com/example/mobile/releases/tag/amo-android-v0.3.2");
    const args = github.mock.calls.at(-1)[0];
    expect(args.slice(3, 5).map((path) => basename(path))).toEqual(["Studio-Remote-0.3.2.apk", "android.json"]);
    expect(args).not.toContain(signing.key);
  });
  it("rejects a missing key and versionCode collisions, promotes only complete Android assets", async () => {
    expect(() => androidEnvironment({ AMO_ANDROID_KEYSTORE: "missing-key" }, "missing-config")).toThrow("请找回原签名文件");
    expect(androidCode("1.0.0")).toBeGreaterThan(androidCode("0.999.999"));
    expect(() => androidCode("0.0.1000")).toThrow("上限");
    const target = { ...request, id: "android", version: "0.3.2", promote: true };
    const info = release(target.version, true, "android");
    const github = mockGh(() => JSON.stringify(info));
    await expect(githubPublish(target, { git, github })).rejects.toThrow("APK");
    info.assets[0].name = "Studio-Remote-0.3.2.apk";
    info.assets[1].name = "android.json";
    await githubPublish(target, { git, github });
    expect(github).toHaveBeenLastCalledWith(["release", "edit", info.tag_name, "--repo", "github.com/" + GITHUB_REPO, "--prerelease=false", "--latest=false"]);
  });
  it("keeps more than eight failures, multiple messages, stacks and suite-level errors", () => {
    const assertionResults = Array.from({ length: 13 }, (_, n) => ({
      status: "failed", fullName: `test ${n}`, failureMessages: [`failure ${n}\n    at ${"a".repeat(250)}`, "second assertion"],
    }));
    const result = failedAssertions({ testResults: [
      { name: join(tmpdir(), "many.test.ts"), assertionResults, status: "failed" },
      { name: join(tmpdir(), "broken.test.ts"), status: "failed", message: "module error\n    at module" },
    ] }, tmpdir());
    expect(result).toHaveLength(14);
    expect(testFailureSummary(result)).toContain("14 项失败，涉及 2 个文件。首个出错文件为 many.test.ts");
    expect(testFailureSummary([])).toContain("测试进程");
    expect(result[12]).toEqual({ label: "many.test.ts › test 12", message: assertionResults[12].failureMessages.join("\n") });
    expect(result[13]).toEqual({ label: "broken.test.ts", message: "module error\n    at module" });
  });
  it("explains ahead, behind, diverged and unknown remote histories without mutating refs", () => {
    const remote = "b".repeat(40);
    const mismatch = (counts) => branchMismatch("Lin/BaseBranch", sha, remote, (...args) => {
      expect(args).toEqual(["rev-list", "--left-right", "--count", `${sha}...${remote}`]);
      return counts;
    });
    expect(mismatch("1\t0")).toContain("还有 1 个本地提交未推送");
    expect(mismatch("0\t3")).toContain("本地落后 3 个提交");
    expect(mismatch("1\t2")).toContain("各有新提交");
    expect(mismatch("")).toContain("请先获取 origin");
    expect(mismatch("1\t0")).toContain("本地 aaaaaaaa · GitHub bbbbbbbb");
  });
  it("pins a pushed feature branch, sends the notes via stdin and publishes the two assets as a prerelease", async () => {
    const github = mockGh((args) => args[3]?.includes("git/ref/heads/") ? JSON.stringify({ object: { sha } }) : "[]");
    const build = vi.fn(async () => ["package.zip", "manifest.json"]);
    const url = await githubPublish(request, { git, github, build });
    expect(url).toBe(`${GITHUB_RELEASES}/tag/amo-studio-v1.0.12`);
    expect(github.mock.calls[1][0][3]).toBe(`repos/${GITHUB_REPO}/git/ref/heads/Lin%2FBaseBranch`);
    expect(github).toHaveBeenLastCalledWith(["release", "create", "amo-studio-v1.0.12", "package.zip", "manifest.json", "--repo", `github.com/${GITHUB_REPO}`, "--target", sha, "--title", "AMO Studio 1.0.12", "--prerelease", "--notes-file", "-"], request.notes);
  });

  it("pins a fork for both upload and promotion, even when upstream would also be writable", async () => {
    const fork = "someone/AgentMonitorOverlay";
    const github = mockGh((args) => {
      if (args[3]?.includes("/git/ref/")) return JSON.stringify({ object: { sha } });
      if (args[3]?.includes("/releases/tags/")) return JSON.stringify(release("1.0.12", true));
      return "[]";
    }, fork);
    const deps = { git: checkout(fork), github, build: async () => ["app.zip", "app.json"] };
    expect(await githubPublish({ ...request, expectedRepo: fork }, deps)).toContain(`github.com/${fork}/releases/`);
    await githubPublish({ ...request, promote: true }, deps);
    for (const [args] of github.mock.calls) {
      expect(args.join(" ")).not.toContain(GITHUB_REPO);
      if (args[0] === "release") expect(args[args.indexOf("--repo") + 1]).toBe("github.com/" + fork);
    }
    await expect(githubPublish({ ...request, expectedRepo: GITHUB_REPO }, deps)).rejects.toThrow("origin 已变化");
  });

  it("rejects denied writes, private, transferred and changed origins before publishing", async () => {
    for (const change of [{ permissions: { push: false } }, { private: true }, { full_name: "other/target" }, { archived: true }]) {
      const github = vi.fn(() => JSON.stringify({ ...access(GITHUB_REPO), ...change }));
      const build = vi.fn();
      await expect(githubPublish(request, { git, github, build })).rejects.toThrow();
      await expect(githubPublish({ ...request, promote: true }, { git, github, build })).rejects.toThrow();
      expect(build).not.toHaveBeenCalled();
      expect(github.mock.calls.every(([args]) => args[0] === "api")).toBe(true);
    }
    let repo = GITHUB_REPO;
    const github = mockGh((args) => args[3]?.includes("git/ref/heads") ? JSON.stringify({ object: { sha } }) : "[]");
    const deps = { git: (...args) => checkout(repo)(...args), github, build: async () => { repo = "other/fork"; return []; } };
    await expect(githubPublish(request, deps)).rejects.toThrow("origin 已变化");
    expect(github.mock.calls.every(([args]) => args[0] === "api")).toBe(true);
  });

  it("never builds or publishes unpushed, changed, duplicate, invalid or dry-run inputs", async () => {
    const head = JSON.stringify({ object: { sha } });
    const github = mockGh(vi.fn().mockReturnValueOnce('{"object":{"sha":"other"}}').mockReturnValueOnce(head).mockReturnValueOnce('[{"ref":"refs/tags/amo-studio-v1.0.12"}]').mockReturnValueOnce(head).mockReturnValueOnce("[]"));
    const build = vi.fn();
    const deps = { git, github, build };
    await expect(githubPublish(request, deps)).rejects.toThrow("同步分支");
    await expect(githubPublish({ ...request, sha: "9".repeat(40) }, deps)).rejects.toThrow("已改变");
    await expect(githubPublish(request, deps)).rejects.toThrow("已有标签");
    await expect(githubPublish({ ...request, id: "relay-service" }, deps)).rejects.toThrow();
    await githubPublish({ ...request, dryRun: true }, deps);
    expect(build).not.toHaveBeenCalled();
    expect(github.mock.calls.every(([args]) => args[0] === "api")).toBe(true);
  });

  it("checks the upload proof and reads back the final state with a fake GitHub transport", async () => {
    root=mkdtempSync(join(tmpdir(),"amo-release-proof-"));
    const row=release(request.version,true);
    const assets=row.assets.map(a=>{
      const path=join(root,a.name);
      writeFileSync(path,"x");
      a.digest="sha256:"+createHash("sha256").update("x").digest("hex");
      return path;
    });
    let state="new";
    const stages=[];
    const control={branch:"Lin/BaseBranch",async record(proof){stages.push(proof.status);control.proof=proof;}};
    const github=mockGh(args=>{
      if(args[0]==="release"){
        if(args[1]==="create"){expect(state).toBe("new");state="preview";}
        else {expect(state).toBe("preview");state="published";}
        return "";
      }
      if (args[3].includes("git/ref/heads")) return JSON.stringify({object:{sha}});
      if (args[3].includes("git/matching-refs/")) return "[]";
      if (args[3].includes("/releases/tags/")) return JSON.stringify({...row,id:49,prerelease:state==="preview"});
      throw Error("unknown endpoint");
    });
    const target={...request,notes:row.body,control};
    const deps={github,git:(cmd,...args)=>cmd==="show"?JSON.stringify({version:"1.0.11"}):git(cmd,...args),build:async()=>assets};
    await githubPublish({...target,dryRun:true},deps);
    await githubPublish(target,deps);
    await githubPublish({...target,promote:true},deps);
    await githubPublish({...target,promote:true},deps);
    expect(state).toBe("published");
    expect(stages).toEqual(["uploading","preview","preview","promoting","published","published"]);
    expect(github.mock.calls.filter(([args])=>args[0]==="release")).toHaveLength(2);
  });

  it("refuses a different final tag commit and reconciles an already promoted record without a second write", async () => {
    const record = { ...release(request.version, false), id:77 };
    const proof = { assets:record.assets, releaseId:77, status:"promoting" };
    const control = { branch:"Lin/BaseBranch", proof, record:vi.fn() };
    const target = { ...request, notes:record.body, promote:true, control };
    let final = "d".repeat(40);
    const github = vi.fn(args => {
      const path=args[3];
      if (path === "repos/"+GITHUB_REPO) return JSON.stringify(access(GITHUB_REPO));
      if (path.includes("releases/tags")) return JSON.stringify(record);
      if (path.includes("git/ref/heads")) return JSON.stringify({object:{sha}});
      if (path.includes("git/ref/tags")) return JSON.stringify({object:{type:"tag",sha:"f".repeat(40)}});
      if (path.includes("git/tags")) return JSON.stringify({object:{type:"commit",sha:final}});
      throw Error("unexpected write");
    });
    await expect(githubPublish(target,{git,github})).rejects.toThrow("验收提交");
    final=sha;
    await githubPublish(target,{git,github});
    expect(control.record).toHaveBeenCalledWith(expect.objectContaining({status:"published",releaseId:77}));
    await expect(githubPublish({...target,control:{...control,proof:{...proof,assets:[]}}},{git,github})).rejects.toThrow("附件");
    expect(github.mock.calls.every(([args])=>args[0]==="api")).toBe(true);
  });

  it("promotes only a complete prerelease, without replacing assets or rebuilding", async () => {
    const github = mockGh(vi.fn().mockReturnValueOnce(JSON.stringify(release("1.0.12", false))).mockReturnValueOnce(JSON.stringify(release("1.0.12", true))));
    const build = vi.fn();
    const phases = [];
    const input = { ...request, promote: true, stage: (id) => phases.push(id) };
    await expect(githubPublish(input, { git, github, build })).rejects.toThrow("预发布版");
    expect(phases.splice(0)).toEqual(["verify", "assets"]);
    await githubPublish(input, { git, github, build });
    expect(phases).toEqual(["verify", "assets", "promote"]);
    expect(build).not.toHaveBeenCalled();
    expect(github).toHaveBeenLastCalledWith(["release", "edit", "amo-studio-v1.0.12", "--repo", `github.com/${GITHUB_REPO}`, "--prerelease=false"]);
  });
});

let root;
afterEach(() => { if (root) removeTempDir(root); root = undefined; });

describe("GitHub 版本检查与安装", () => {
  it("reads paginated releases without credentials and ignores unrelated, draft or incomplete assets", async () => {
    const get = vi.fn(async (url, init) => {
      expect(init.credentials).toBe("omit");
      expect(new Headers(init.headers).has("authorization")).toBe(false);
      if (url.endsWith("page=1")) return Response.json([release("1.0.9", true), { ...release("2.0.0", false), draft: true }, { ...release("3.0.0", false), assets: [] }, { tag_name: "something-else" }], { headers: { link: '<https://example.invalid/>; rel="next"' } });
      expect(url).toBe(`https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=100&page=2`);
      return Response.json([release("1.0.12", true), release("1.0.10", false), release("0.9.1", false, "notes")]);
    });
    expect(await new GithubClient(get).channels()).toEqual({ test: { studio: "1.0.12" }, stable: { studio: "1.0.10", "notes": "0.9.1" } });
  });

  it("installs actual release zips without login, rejects changed bytes, and keeps rollback available", async () => {
    root = mkdtempSync(join(tmpdir(), "amo-studio-test-gh-"));
    const fork = "fork-owner/AgentMonitorOverlay";
    const assets = new Map();
    const releases = [];
    const add = async (version, prerelease) => {
      const dir = join(root, "AMO Studio");
      mkdirSync(join(dir, "resources", "app"), { recursive: true });
      writeFileSync(join(dir, "resources", "app", "package.json"), JSON.stringify({ version, amoBuild: { mode: "standalone" } }));
      writeFileSync(join(dir, "AMO Studio.exe"), "mock exe " + version);
      const files = await githubAssets("studio", version, "更新提示", dir, root, fork);
      const row = release(version, prerelease);
      row.assets = files.map((file) => {
        const bytes = readFileSync(file);
        assets.set(`https://github.com/${fork}/releases/download/${row.tag_name}/${basename(file)}`, bytes);
        return { name: basename(file), size: bytes.length, state: "uploaded", digest: "sha256:" + createHash("sha256").update(bytes).digest("hex") };
      });
      releases.push(row);
    };
    await add("1.0.9", false);
    let corrupt = false;
    const request = async (url) => {
      if (url.startsWith(`https://api.github.com/repos/${fork}/releases?`)) return Response.json(releases);
      const bytes = assets.get(url);
      if (!bytes) throw new Error("unexpected asset " + url);
      return new Response(corrupt && url.endsWith(".zip") ? Buffer.alloc(bytes.length) : bytes);
    };
    const env = { AMO_HOME: join(root, "empty"), AMO_LOCAL_HOME: join(root, "local") };
    const launched = vi.fn();
    const options = { id: "studio", mode: "source", repository: fork, version: "1.0.8", env, request, launch: launched };
    const source = new ToolUpdater(options);
    await source.run({ action: "check" });
    expect(source.view()).toMatchObject({ state: "online", channel: "stable", available: "1.0.9" });
    await source.run({ action: "install", version: "1.0.9" });
    expect(source.view()).toMatchObject({ installed: "1.0.9", restart: false });
    const programs = join(updateHome("studio", fork, env), "versions", "studio");
    const path = currentProgram("studio", "1.0.9", fork, env);
    expect(path).toBe(join(programs, "1.0.9", "AMO Studio.exe"));
    expect(currentProgram("studio", "1.0.9", GITHUB_REPO, env)).toBeNull();
    await source.run({ action: "open", version: "1.0.9" });
    expect(launched).toHaveBeenCalledWith(path, false);
    await add("1.0.12", true);
    const current = new ToolUpdater({ ...options, mode: "standalone", version: "1.0.9", programDir: join(programs, "1.0.9") });
    const phases = [];
    current.subscribe(() => { const p = current.view().progress; if (p) phases.push(p); });
    await current.run({ action: "check" });
    expect(current.view().available).toBe("1.0.9");
    await expect(current.run({ action: "install", version: "1.0.12" })).rejects.toThrow("版本已变化");
    await current.run({ action: "channel", channel: "test" });
    await current.run({ action: "dismiss", channel: "test", version: "1.0.12" });
    const reopened = new ToolUpdater({ ...options, mode: "standalone", version: "1.0.9" });
    expect(reopened.view().dismissed).toBe("1.0.12");
    await reopened.run({ action: "channel", channel: "stable" });
    expect(reopened.view().dismissed).toBeUndefined();
    await current.run({ action: "channel", channel: "test" });
    corrupt = true;
    await expect(current.run({ action: "install", version: "1.0.12" })).rejects.toThrow("SHA-256");
    expect(current.view()).toMatchObject({ installed: "1.0.9", progress: null, restart: false });
    corrupt = false;
    await current.run({ action: "install", version: "1.0.12" });
    expect(current.view()).toMatchObject({ installed: "1.0.12", progress: null, restart: true, rollback: "1.0.9" });
    expect(new Set(phases.map(p => p.phase))).toEqual(new Set(["manifest", "package", "unpacking", "verifying", "switching"]));
    expect(phases.some(p => p.phase === "package" && p.done > 0 && p.total === p.done)).toBe(true);
    expect(phases.some(p => p.phase === "verifying" && p.total > 0 && p.total === p.done)).toBe(true);
    expect(readdirSync(join(programs, "..", ".downloads"))).toEqual([]);
    expect(launched).toHaveBeenCalledTimes(1);
    await current.run({ action: "restart", version: "1.0.12" });
    expect(launched).toHaveBeenLastCalledWith(join(programs, "1.0.12", "AMO Studio.exe"), true);
    await current.run({ action: "rollback", version: "1.0.9" });
    expect(current.view()).toMatchObject({ installed: "1.0.9", restart: false });
    expect(currentProgram("studio", "1.0.12", fork, env)).toBe(path);
  });

  it("stages stable Studio only, verifies cached assets on click and retries a blocked restart without downloading again", async () => {
    root = mkdtempSync(join(tmpdir(), "amo-studio-test-ready-"));
    const dir = join(root, "AMO Studio");
    const version = "1.0.11";
    mkdirSync(join(dir, "resources", "app"), { recursive: true });
    writeFileSync(join(dir, "resources", "app", "package.json"), JSON.stringify({ version, amoBuild: { mode: "standalone" } }));
    writeFileSync(join(dir, "AMO Studio.exe"), "mock exe");
    const files = await githubAssets("studio", version, "更新", dir, root, GITHUB_REPO);
    const row = release(version, false);
    row.assets = files.map(file => {
      const bytes = readFileSync(file);
      return { name: basename(file), state: "uploaded", size: bytes.length, digest: "sha256:" + createHash("sha256").update(bytes).digest("hex") };
    });
    let downloads = 0;
    let rows = [row];
    const env = { AMO_HOME: join(root, "home"), AMO_LOCAL_HOME: join(root, "local") };
    const launch = vi.fn().mockRejectedValueOnce(new Error("还有会话正在运行，暂不重启。")).mockResolvedValue(undefined);
    const request = async url => {
      if (url.startsWith("https://api.github.com/")) return Response.json(rows);
      if (url.endsWith(".zip")) downloads++;
      return new Response(readFileSync(files.find(file => url.endsWith(basename(file)))));
    };
    const options = { id: "studio", mode: "standalone", version: "1.0.10", repository: GITHUB_REPO, env, request, launch };
    const check = { action: "check" }, apply = { action: "apply", version };
    for (const mode of ["source", "portable"]) {
      const other = new ToolUpdater({ ...options, mode });
      await other.run(check);
      expect(other.view().downloaded).toBeUndefined();
      await expect(other.run(apply)).rejects.toThrow("尚未就绪");
    }
    const updater = new ToolUpdater(options);
    await updater.run({ action: "channel", channel: "test" });
    expect(downloads).toBe(0);
    await updater.run({ action: "channel", channel: "stable" });
    expect(updater.view()).toMatchObject({ installed: "1.0.10", downloaded: version, restart: false, progress: null });
    expect(currentProgram("studio", options.version, GITHUB_REPO, env)).toBeNull();
    expect(launch).not.toHaveBeenCalled();
    const reopened = new ToolUpdater(options);
    await reopened.run(check);
    expect(reopened.view().downloaded).toBe(version);
    expect(downloads).toBe(1);
    rows = [release("1.0.12", false)];
    await expect(reopened.run(apply)).rejects.toThrow("通道中的版本已变化");
    expect(reopened.view().downloaded).toBeUndefined();
    rows = [row];
    await reopened.run(check);
    const cache = join(updateHome("studio", GITHUB_REPO, env), "versions", ".downloads", "ready");
    const zip = row.assets.find(asset => asset.name.endsWith(".zip"));
    writeFileSync(join(cache, zip.name), Buffer.alloc(zip.size));
    await expect(reopened.run(apply)).rejects.toThrow("更新包已变化");
    expect(reopened.view().downloaded).toBeUndefined();
    expect(launch).not.toHaveBeenCalled();
    await reopened.run(check);
    expect(downloads).toBe(2);
    await expect(reopened.run(apply)).rejects.toThrow("会话正在运行");
    expect(reopened.view()).toMatchObject({ installed: version, restart: true, progress: null });
    await reopened.run(check);
    expect(launch).toHaveBeenCalledTimes(1);
    await reopened.run({ action: "restart", version });
    expect(launch).toHaveBeenCalledTimes(2);
    expect(launch).toHaveBeenLastCalledWith(currentProgram("studio", version, GITHUB_REPO, env), true);
    expect(downloads).toBe(2);
  });

  it("reports quota reset times and does not retry until the reset", async () => {
    const get = vi.fn(async () => new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now()/1000) + 60) } }));
    const client = new GithubClient(get);
    await expect(client.channels()).rejects.toThrow(/GitHub.*限制.*重试/);
    await expect(client.channels()).rejects.toThrow(/限制/);
    expect(get).toHaveBeenCalledTimes(1);
  });
});
