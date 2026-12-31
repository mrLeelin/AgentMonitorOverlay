import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, expect, it } from "vitest";
import { Store } from "../../store/store.js";
import { git } from "../repository/git.js";
import { ArchiveChangedError, archiveBotTree, archivedChatLink, archivedDeliveryLinks, botArchiveDirectory, botArchivedPath, botTreeArchiveDigest, verifyBotTreeArchive } from "../checkout/bot-archive.js";

const roots: { root: string; store: Store }[] = [];
afterEach(() => {
  for (const row of roots.splice(0)) { row.store.close(); removeTempDir(row.root); }
});
const commit = (dir: string) => git(dir, ["-c", "user.name=AMO test", "-c", "user.email=amo@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "test"]);
function write(dir: string, path: string, text: string | Buffer) {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}
async function sample(sub = "") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-bot-archive-")));
  const store = new Store(join(root, "studio.db"));
  roots.push({ root, store });
  const repo = join(root, "project"), tree = join(root, "checkout");
  const project = join(repo, sub), cwd = join(tree, sub);
  write(project, ".gitignore", "/output/\n*.bin\n*.trace\n.env*\n/ignored/\n/node_modules/\n/Library/\n");
  write(project, "release/old.js", "unchanged dependency");
  write(project, "ProjectSettings/ProjectVersion.txt", "fixture");
  write(project, "source.txt", "original");
  write(project, "obsolete", "removed");
  await git(repo, ["init", "-qb", "main"]);
  await git(project, ["config", "core.autocrlf", "false"]);
  await git(project, ["add", "."]);
  await commit(project);
  const base = (await git(project, ["rev-parse", "HEAD"])).trim();
  await git(repo, ["worktree", "add", "--detach", tree, base]);
  return { root, project, cwd, store, base, archive: () => archiveBotTree(store, cwd, "task", "version", project, base) };
}

it("keeps the original checkout if the delivery links to a file excluded from the archive", async () => {
  const {store, cwd, archive} = await sample();
  write(cwd, "Library/screens/scene.png", "temporary");
  write(cwd, "output/screens/scene.png", "permanent");
  await archive();
  expect(archivedDeliveryLinks(store, cwd, { summary:"[画面](output/screens/scene.png)",verification:"" })).toBe(true);
  expect(archivedDeliveryLinks(store, cwd, { summary:"",verification:"[画面](Library/screens/scene.png)" })).toBe(false);
});

it("archives only the delivery delta and complete bundles, then resolves original links after checkout removal and host restart", async () => {
  const { cwd, project, store, archive, root, base } = await sample();
  write(cwd, "source.txt", "commit");
  await git(cwd, ["add", "source.txt"]);
  await commit(cwd);
  rmSync(join(cwd, "obsolete"));
  write(cwd, "release/index.html", "open");
  write(cwd, "release/data.bin", Buffer.from([0, 254, 255]));
  write(cwd, "output/实测/frame.png", Buffer.alloc(130000, 253));
  write(cwd, "note.txt", "pending");
  write(cwd, "ignored/capture/log", "evidence");
  write(cwd, "ignored/.cache/build", "cache");
  write(cwd, "Library/Cache/blob", "cache");
  write(cwd, "node_modules/thirdparty/index.js", "cache");
  write(cwd, "view/other.trace", "trace");
  write(cwd, "view/other.txt", "untracked");
  await archive();
  const dir = botArchiveDirectory(store, cwd)!;
  expect(await verifyBotTreeArchive(store, cwd, "task", "version")).toBe(true);
  expect(await verifyBotTreeArchive(store, cwd, "other")).toBe(false);
  expect(await verifyBotTreeArchive(store, cwd, "task", "other")).toBe(false);
  const manifest = JSON.parse(readFileSync(join(dir, "..", "manifest.json"), "utf8"));
  expect(manifest.baseCommit).toBe(base);
  expect(await verifyBotTreeArchive(store, cwd, "task", "version", "bad")).toBe(false);
  expect(manifest.entries).toContainEqual({ path: "obsolete", kind: "removed" });
  for (const name of ["note.txt", "source.txt", "release/old.js", "release/index.html", "release/data.bin", "output/实测/frame.png",
    "ignored/capture/log", "view/other.trace", "view/other.txt"]) {
    expect(readFileSync(join(dir, name))).toEqual(readFileSync(join(cwd, name)));
  }
  for (const excluded of ["node_modules", "Library", "ignored/.cache", ".git", ".gitignore", "ProjectSettings", "obsolete"]) expect(existsSync(join(dir, excluded))).toBe(false);
  expect(botArchivedPath(store, cwd, "../manifest.json")).toBeUndefined();
  expect(botArchivedPath(store, cwd, join(project, "source.txt"))).toBeUndefined();
  await git(project, ["worktree", "remove", "--force", cwd]);
  const restarted = new Store(join(root, "studio.db"));
  try {
    expect(botArchivedPath(restarted, cwd, join(cwd, "release", "index.html"))).toBe(join(dir, "release", "index.html"));
    expect(archivedChatLink(restarted, dir, join(cwd, "release", "index.html"))).toBe(join(dir, "release", "index.html"));
    expect(botArchivedPath(restarted, cwd, "release")).toBe(join(dir, "release"));
    expect(botArchivedPath(restarted, cwd, "unknown")).toBeUndefined();
  } finally { restarted.close(); }
}, 30000);

it("reuses a verified delivery after a write-back conflict but never trusts a damaged archive or a stale version", async () => {
  const { store, project, cwd, base } = await sample();
  write(cwd, "output/report.html", "accepted");
  const version = await botTreeArchiveDigest(cwd, project, base);
  const accept = () => archiveBotTree(store, cwd, "task", "version", project, base, version);
  await accept();
  const first = botArchiveDirectory(store, cwd)!;
  await accept();
  expect(botArchiveDirectory(store, cwd)).toBe(first);
  write(first, "output/report.html", "tampered");
  await accept();
  const repaired = botArchiveDirectory(store, cwd)!;
  expect(repaired).not.toBe(first);
  expect(readFileSync(join(repaired, "output/report.html"), "utf8")).toBe("accepted");
  write(cwd, "output/report.html", "new revision");
  await expect(accept()).rejects.toBeInstanceOf(ArchiveChangedError);
  expect(botArchiveDirectory(store, cwd)).toBe(repaired);
}, 30000);

it("looks up chat links by the exact saved directory, across retries and different versions from one tree", async () => {
  const { store, project, cwd, archive, base } = await sample();
  const original = join(cwd, "output", "report.html");
  write(cwd, "output/report.html", "old");
  await archive();
  const first = botArchiveDirectory(store, cwd)!;
  write(cwd, "output/report.html", "retried");
  await archive();
  const second = botArchiveDirectory(store, cwd)!;
  write(cwd, "output/report.html", "latest");
  await archiveBotTree(store, cwd, "task", "another-version", project, base);
  const third = botArchiveDirectory(store, cwd)!;
  expect([first, second, third].map(dir => readFileSync(archivedChatLink(store, dir, original)!, "utf8"))).toEqual(["old", "retried", "latest"]);
  expect(archivedChatLink(store, second, join(project, "output", "report.html"))).toBeUndefined();
  expect(archivedChatLink(store, first, join(cwd, "..", "manifest.json"))).toBeUndefined();
  expect(archivedChatLink(store, first, "../report.html")).toBeUndefined();
  expect(archivedChatLink(store, join(first, "output"), original)).toBeUndefined();
  expect(archivedChatLink(store, project, original)).toBeUndefined();
}, 30000);

it("pins ignored files in a nested project at review time, including changes that Git cannot see", async () => {
  const { store, project, cwd, base } = await sample("app");
  write(cwd, "ignored/foo.html", "v1");
  const version = await botTreeArchiveDigest(cwd, project, base);
  const accept = () => archiveBotTree(store, cwd, "task", "version", project, base, version);
  write(cwd, "ignored/foo.html", "v2");
  await expect(accept()).rejects.toBeInstanceOf(ArchiveChangedError);
  expect(botArchiveDirectory(store, cwd)).toBeUndefined();
  write(cwd, "ignored/foo.html", "v1");
  await accept();
  expect(readFileSync(botArchivedPath(store, cwd, "ignored/foo.html")!, "utf8")).toBe("v1");
  expect(await verifyBotTreeArchive(store, cwd)).toBe(true);
  write(cwd, "ignored/.env", "private");
  await expect(accept()).rejects.toBeInstanceOf(ArchiveChangedError);
  expect(await verifyBotTreeArchive(store, cwd)).toBe(false);
}, 30000);

it("retains the tree when an ignored package, a new untracked file or the archive itself drifts", async () => {
  const { store, cwd, archive } = await sample();
  write(cwd, "output/new", "v1");
  await archive();
  const dir = botArchiveDirectory(store, cwd)!;
  write(cwd, "output/new", "v2");
  expect(await verifyBotTreeArchive(store, cwd)).toBe(false);
  write(cwd, "output/new", "v1");
  write(cwd, "x", "later");
  expect(await verifyBotTreeArchive(store, cwd)).toBe(false);
  rmSync(join(cwd, "x"));
  write(cwd, "debug.trace", "later ignored");
  expect(await verifyBotTreeArchive(store, cwd)).toBe(false);
  rmSync(join(cwd, "debug.trace"));
  expect(await verifyBotTreeArchive(store, cwd)).toBe(true);
  write(dir, "output/new", "v3");
  expect(await verifyBotTreeArchive(store, cwd)).toBe(false);
  expect(existsSync(cwd)).toBe(true);
}, 30000);

it("keeps the checkout and publishes no incomplete receipt for private files", async () => {
  const { cwd, store, archive } = await sample();
  write(cwd, ".env.local", "fixture");
  await expect(archive()).rejects.toThrow();
  expect(existsSync(join(cwd, ".env.local"))).toBe(true);
  expect(botArchiveDirectory(store, cwd)).toBeUndefined();
  expect(await verifyBotTreeArchive(store, cwd)).toBe(false);
}, 30000);

it("refuses an ignored directory linked to the original project", async context => {
  const { project, cwd, store, archive } = await sample();
  mkdirSync(join(cwd, "output"));
  try { symlinkSync(project, join(cwd, "output", "link"), process.platform === "win32" ? "junction" : "dir"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return context.skip("此环境不允许创建测试目录联接");
    throw error;
  }
  await expect(archive()).rejects.toThrow();
  expect(botArchiveDirectory(store, cwd)).toBeUndefined();
  expect(await verifyBotTreeArchive(store, cwd)).toBe(false);
  expect(readFileSync(join(project, "source.txt"), "utf8")).toBe("original");
}, 30000);
