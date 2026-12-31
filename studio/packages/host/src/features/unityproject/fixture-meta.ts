import { git } from "../repository/git.js";
import { HostError } from "../../core/shared.js";
import { gitConfig } from "../repository/review-repository.js";
import { FrozenInputs } from "./frozen-inputs.js";
import { unityAssetFixture } from "./fixture-policy.js";
import { literalDirectory } from "./unity-project.js";

// Only proven metadata defects should return an implementation. Git I/O failures are not evidence of a defect.
export class FixtureMetaError extends HostError {
  constructor(message: string) { super("conflict", message); }
}

// Validate the actual merged objects, including ignored folders. A missing folder meta cannot
// be reconstructed from the files below it without inventing a GUID outside the delivery.
export async function verifyFixtureMetas(root: string, commit: string, dirs: readonly string[], unityDirectory?: string) {
  try { await inspectFixtureMetas(root, commit, dirs, unityDirectory); }
  catch (error) {
    if (error instanceof FixtureMetaError) throw error;
    throw new HostError("conflict", error instanceof Error ? error.message : "无法核实验收专用目录。");
  }
}

async function inspectFixtureMetas(root: string, commit: string, dirs: readonly string[], unityDirectory?: string) {
  const projects = new Map<string, string[]>();
  for (const dir of dirs) {
    const match = /^(?:(.+)\/)?Assets\/.+$/.exec(dir);
    if (!match) continue;
    if (!literalDirectory(dir)) throw new Error("验收专用目录不合法。");
    // A Tools/Assets folder is not imported. Keep the legacy check when no Unity project was identified.
    if (unityDirectory !== undefined && !unityAssetFixture(dir, unityDirectory)) continue;
    const project = unityDirectory ?? match[1] ?? "";
    const group = projects.get(project) ?? [];
    group.push(dir);
    projects.set(project, group);
  }
  for (const [directory, folders] of projects) {
    const inputs = new FrozenInputs({ root, directory, commit, cacheRoot: "" });
    const list = await git(root, [...gitConfig, "ls-tree", "-rz", "--full-tree", commit, "--", ...folders.flatMap(dir => [dir, dir + ".meta"])]);
    const expected = new Map<string, boolean>(), metas = new Map<string, string>();
    for (const row of list.split("\0").filter(Boolean)) {
      const path = row.slice(row.indexOf("\t") + 1);
      const dir = folders.find(d => path === d || path === d + ".meta" || path.startsWith(d + "/"));
      if (!dir) continue;
      const id = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(row)?.[1];
      if (!id || path === dir) throw new FixtureMetaError("验收目录内只能包含普通文件：" + path);
      if (path.slice(dir.length + 1).split("/").some(part => part.startsWith(".") || part.endsWith("~"))) continue;
      if (path.endsWith(".meta")) { metas.set(path, id); continue; }
      expected.set(path + ".meta", false);
      for (let i = path.lastIndexOf("/"); i >= dir.length; i = path.lastIndexOf("/", i - 1)) expected.set(path.slice(0, i) + ".meta", true);
    }
    const missing = [...expected.keys()].filter(file => !metas.has(file)).sort();
    if (missing.length) throw new FixtureMetaError("验收专用文件或目录缺少 .meta，请将配套文件一并纳入交付清单后重新提交：" + missing.slice(0, 6).join("、"));
    const ids = new Map<string, string>();
    for (const [file, text] of await inputs.blobs(metas)) {
      if (!expected.has(file)) throw new FixtureMetaError("验收专用 .meta 没有对应的文件或目录：" + file);
      const matches = [...text.matchAll(/^guid:[ \t]*([0-9a-f]{32})[ \t]*\r?$/gmi)];
      const id = matches[0]?.[1]?.toLowerCase();
      if (!id || matches.length !== 1 || /^0+$/.test(id) || expected.get(file) !== /^folderAsset: yes[ \t]*\r?$/m.test(text))
        throw new FixtureMetaError("验收专用 .meta 的 GUID 或目录标记不正确：" + file);
      if (ids.has(id)) throw new FixtureMetaError("验收专用 GUID 重复：" + ids.get(id) + "、" + file);
      ids.set(id, file);
    }
    const guids = [...ids.keys()];
    for (let i = 0; i < guids.length; i += 128) {
      const batch = guids.slice(i, i + 128);
      const hits = new Set(await inputs.guidMatches(batch, false, true));
      for (const id of batch) if (!hits.delete(ids.get(id)!)) throw new Error("无法核实验收专用 GUID：" + ids.get(id));
      if (hits.size) throw new FixtureMetaError("验收专用 GUID 与工程资源重复：" + [...hits].slice(0, 4).join("、"));
    }
  }
}
