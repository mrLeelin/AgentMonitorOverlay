import { HostError } from "../../core/shared.js";
import { git } from "../repository/git.js";
import { resolveUnityLayout } from "../unityproject/unity-layout.js";
import { fixturePolicy } from "./plane-original-review-git.js";

type Reference = { commit: string; source: "candidate" | "target" | "history" };
type Assembly = Reference & { path: string; name: string };
const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// Inspect immutable objects, never an ignored local Tests folder. Historical assemblies
// are hints for the writer, not permission to copy a harness or reuse a test result.
async function assembliesAt(root: string, dirs: string[], ref: Reference): Promise<Assembly[]> {
  if (!sha.test(ref.commit)) return [];
  const tree = await git(root, ["ls-tree", "--full-tree", "-rz", ref.commit, "--", ...dirs], 2 * 1024 * 1024, 8000);
  const found: Assembly[] = [];
  const entries = tree.split("\0").filter(line => /^100644 blob [a-f0-9]+\t.+\.asmdef$/i.test(line)).slice(0, 12);
  for (const entry of entries) {
    const path = entry.slice(entry.indexOf("\t") + 1);
    if (!dirs.some(dir => path.startsWith(dir + "/"))) continue;
    try {
      const raw = await git(root, ["cat-file", "blob", ref.commit + ":" + path], 128 * 1024, 4000);
      const definition = JSON.parse(raw.replace(/^\uFEFF/, ""));
      if (typeof definition.name !== "string" || !definition.name.trim() || definition.name.length > 256 ||
          definition.includePlatforms?.length === 1 && definition.includePlatforms[0] === "Editor") continue;
      found.push({ ...ref, path, name: definition.name });
    } catch { /* A missing or malformed assembly is never suggested as an entry. */ }
  }
  return found;
}

export async function unityFixturePlan(path: string, base: string, target: string, candidate?: string, history: readonly string[] = []) {
  try {
    const project = resolveUnityLayout(path, base, target);
    if (!project) throw new HostError("conflict", "批准的版本没有可识别的 Unity 工程。");
    const { fixturePaths, ownership, source } = fixturePolicy(path, target, project.directory);
    if (target !== base && JSON.stringify(fixturePaths) !== JSON.stringify(fixturePolicy(path, base, project.directory).fixturePaths))
      throw new HostError("conflict", "远端验收专用目录已变化，请先核实本单的隔离范围。");
    const current: Reference = candidate ? { commit: candidate, source: "candidate" } : { commit: target, source: "target" };
    const refs: Reference[] = [current, ...history.slice(0, 3).map(commit => ({ commit, source: "history" as const }))];
    let assemblies: Assembly[] = [];
    const unavailable: string[] = [];
    for (const ref of refs) {
      try { assemblies = await assembliesAt(project.root, fixturePaths, ref); }
      catch { unavailable.push(ref.commit); }
      if (assemblies.length) break;
    }
    return { target, projectDirectory: project.directory, source, fixturePaths, assemblies,
      ownedPaths: ownership.flatMap(({ path, meta }) => meta ? [path, meta] : [path]),
      ...(unavailable.length ? { unreadableCommits: unavailable } : {}),
      guidance: "ownedPaths 相对登记项目目录，其余路径相对 Git 根目录。将隔离目录和程序集线索交给原实现卡，按当前版本核对依赖、GUID 和预编译。Assets 下的验收专用目录本身、子目录和文件都要交付配套 .meta，被忽略的文件也须逐项纳入交付清单。history 仅供 git show 只读参考，不能代替本单入口或实测。没有合适入口时在批准目录内补齐本单离线用例及测试程序集。禁止改忽略规则、添加框架或写入正式业务目录。" };
  } catch (error) {
    return { target, fixturePaths: [], assemblies: [], blocked: error instanceof HostError ? error.message : "无法核对固定提交的隔离范围，禁止猜测目录。请先核对 Git 和登记路径。" };
  }
}
