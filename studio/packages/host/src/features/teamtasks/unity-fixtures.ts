import { HostError } from "../../core/shared.js";
import { testDeclarations } from "../../core/unity-declaration.js";
import { UNITY_PLAYMODE_TEST_NAME } from "@amo-studio/protocol";
import { git } from "../repository/git.js";
import { resolveUnityLayout } from "../unityproject/unity-layout.js";
import { fixturePolicy } from "./plane-original-review-git.js";

type Reference = { commit: string; source: "candidate" | "target" | "history" };
type Assembly = Reference & { path: string; name: string };
type History = { commit: string; file?: string; method?: string };
type Recommendation = Reference & { file: string; method: string; assembly: string; name: string };
const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function relevance(context: string) {
  const terms = new Set(context.slice(0, 12000).replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()
    .match(/[a-z][a-z0-9]{2,}|[\p{Script=Han}]{2,}/gu)?.filter(t => !/^(?:assets|scripts|unity|playmode|test|tests|game|editor|client|view|meta|asmdef)$/.test(t)).slice(0, 48));
  return (value: string) => {
    const lower = value.toLowerCase();
    let score = 0;
    for (const term of terms) if (lower.includes(term)) score++;
    return score;
  };
}

// Inspect immutable objects, never an ignored local Tests folder. Historical assemblies
// are hints for the writer, not permission to copy a harness or reuse a test result.
async function assembliesAt(root: string, dirs: string[], ref: Reference, score: (s: string) => number, entry?: History) {
  const tree = await git(root, ["ls-tree", "--full-tree", "-rz", ref.commit, "--", ...dirs], 2 * 1024 * 1024, 8000);
  // Resolve every boundary before budgeting blob reads. Never attach a nested
  // asmref, ambiguous or unreadable scope to the assembly above it.
  const boundaries = new Map<string, string | null>();
  const files: string[] = [];
  for (const line of tree.split("\0")) {
    const path = line.slice(line.indexOf("\t") + 1);
    if (!dirs.some(dir => path.startsWith(dir + "/"))) continue;
    const safe = path.length <= 360 && !/[\x00-\x1f\\]/.test(path);
    if (/\.asm(def|ref)$/i.test(path)) {
      const dir = path.slice(0, path.lastIndexOf("/"));
      const regular = safe && /^100644 blob /.test(line) && /\.asmdef$/i.test(path);
      boundaries.set(dir, regular && !boundaries.has(dir) ? path : null);
    } else if (safe && /^100(?:644|755) blob /.test(line) && /\.cs$/i.test(path)) files.push(path);
  }
  const ranked = files.map(file => ({ file, rank: (file === entry?.file ? 1000 : 0) + 2 * score(file) + Number(/tests?\.cs$/i.test(file)) }))
    .sort((a, b) => b.rank - a.rank);
  const owners = new Map<string, string>();
  for (const { file } of ranked) {
    for (let i = file.lastIndexOf("/"); i > 0; i = file.lastIndexOf("/", i - 1)) {
      const owner = boundaries.get(file.slice(0, i));
      if (owner === undefined) continue;
      if (owner) owners.set(file, owner);
      break;
    }
  }
  const definitions = new Set([...owners.values(), ...boundaries.values()].filter((path): path is string => !!path));
  const assemblies: Assembly[] = [];
  const entries = [...definitions].slice(0, 12);
  let incomplete = entries.length < definitions.size;
  for (const path of entries) {
    try {
      const raw = await git(root, ["cat-file", "blob", ref.commit + ":" + path], 128 * 1024, 4000);
      const definition = JSON.parse(raw.replace(/^\uFEFF/, ""));
      if (typeof definition.name !== "string" || !definition.name.trim() || definition.name.length > 256 ||
          definition.includePlatforms?.length === 1 && definition.includePlatforms[0] === "Editor") continue;
      assemblies.push({ ...ref, path, name: definition.name });
    } catch { incomplete = true; }
  }
  const byPath = new Map(assemblies.map(a => [a.path, a]));
  const sources = [...owners.keys()].filter(p => byPath.has(owners.get(p)!));
  const matches: Array<{ recommendation: Recommendation; rank: number }> = [];
  for (const file of sources.slice(0, 4)) {
    const assembly = byPath.get(owners.get(file)!)!;
    try {
      const code = await git(root, ["cat-file", "blob", ref.commit + ":" + file], 512 * 1024, 4000);
      for (const method of testDeclarations(code, true)) {
        if (method.length > 230 || !UNITY_PLAYMODE_TEST_NAME.test(method) || method.startsWith("UnityTests.PlayMode.")) continue;
        const recorded = file === entry?.file && method === entry.method;
        const related = score(file + " " + method);
        if (!related) continue;
        const rank = 4 * related + 2 * Number(ref.source !== "history") + Number(recorded);
        matches.push({ recommendation: { ...ref, file, method, assembly: assembly.path, name: assembly.name }, rank });
      }
    } catch { incomplete = true; }
  }
  return { assemblies, sources: sources.slice(0, 12), matches, incomplete: incomplete || sources.length > 4 };
}

export async function unityFixturePlan(path: string, base: string, target: string, candidate?: string, history: readonly (History | string)[] = [], context = "") {
  try {
    const project = resolveUnityLayout(path, base, target);
    if (!project) throw new HostError("conflict", "批准的版本没有可识别的 Unity 工程。");
    const { fixturePaths, ownership, source } = fixturePolicy(path, target, project.directory);
    if (target !== base && JSON.stringify(fixturePaths) !== JSON.stringify(fixturePolicy(path, base, project.directory).fixturePaths))
      throw new HostError("conflict", "远端验收专用目录已变化，请先核实本单的隔离范围。");
    const current: Reference = candidate ? { commit: candidate, source: "candidate" } : { commit: target, source: "target" };
    const refs: Array<Reference & { entry?: History }> = [current, ...history.slice(0, 3).map(row => ({ source: "history" as const, commit: typeof row === "string" ? row : row.commit,
      entry: typeof row === "string" ? undefined : row }))];
    const score = relevance(context);
    const scans: Awaited<ReturnType<typeof assembliesAt>>[] = [];
    const unavailable: string[] = [];
    const seen = new Set<string>();
    for (const ref of refs) {
      if (seen.has(ref.commit) || !fixturePaths.length) continue;
      seen.add(ref.commit);
      if (!sha.test(ref.commit)) continue;
      try { scans.push(await assembliesAt(project.root, fixturePaths, { commit: ref.commit, source: ref.source }, score, ref.entry)); }
      catch { unavailable.push(ref.commit); }
    }
    const recommendations: Recommendation[] = [];
    for (const { recommendation } of scans.flatMap(s => s.matches).sort((a, b) => b.rank - a.rank)) {
      if (!recommendations.some(r => r.file === recommendation.file && r.method === recommendation.method)) recommendations.push(recommendation);
      if (recommendations.length === 2) break;
    }
    // Keep legacy paths paired with assemblies from one commit. Cross-version
    // recommendations always carry their own commit, assembly and entry.
    const hints = scans.find(s => s.sources.length) ?? scans.find(s => s.assemblies.length);
    return { target, projectDirectory: project.directory, source, fixturePaths, assemblies: hints?.assemblies ?? [], sources: hints?.sources ?? [], recommendations,
      ...(scans.some(s => s.incomplete) && { partial: true }),
      ownedPaths: ownership.flatMap(({ path, meta }) => meta ? [path, meta] : [path]),
      ...(unavailable.length ? { unreadableCommits: unavailable } : {}),
      guidance: "ownedPaths 相对登记项目目录，其余相对 Git 根。recommendations 仅核实同提交程序集归属与测试声明，未验证可运行。空列表表示未核实入口，partial 表示仅核对部分文件。按来源提交定向读取，history 仅供参考。核对当前依赖与 GUID，缺什么补什么。交付隔离目录、文件及配套 .meta，不改忽略规则、框架或正式业务目录。" };
  } catch (error) {
    return { target, fixturePaths: [], assemblies: [], sources: [], recommendations: [], blocked: error instanceof HostError ? error.message : "无法核对固定提交的隔离范围，禁止猜测目录。请先核对 Git 和登记路径。" };
  }
}
