import { it, expect, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { git } from "../repository/git.js";
import { rehearse } from "./rehearsal.js";
import { selection } from "./selection.js";
import type { Store } from "../../store/store.js";
import type { HostService } from "../../service.js";

it("commits just one confirmed piece, preserving a staged insertion and two other tasks, rejects stale previews", async () => {
  const shared = fileURLToPath(new URL("../../../../../", import.meta.url));
  const base = join(shared, "test-results");
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, "selection-"));
  const cwd = join(dir, "data"), meta = join(dir, "objects.git");
  await mkdir(cwd);
  const run = (...args: string[]) => git(cwd, args);
  try {
    await run("init", "--bare", "-b", "test", meta);
    for (const [key, value] of Object.entries({ GIT_DIR: meta, GIT_WORK_TREE: shared, GIT_CONFIG_GLOBAL: join(dir,"empty"), GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "test@example.invalid" })) vi.stubEnv(key, value);
    expect((await run("rev-parse", "--absolute-git-dir")).trim().replaceAll("\\", "/")).toBe(meta.replaceAll("\\", "/"));
    const file = join(cwd, "code.txt");
    const source = Array.from({ length: 22 }, (_, i) => "line" + (i + 1) + "\n").join("");
    const stage = source.replace("line2\n", "line2\nhuman\n");
    const work = stage.replace("line6", "A").replace("line9", "B").replace("line14", "C").replace("line17", "D");
    await writeFile(file, source);
    await run("add", "-f", "--", "code.txt");
    const head = (await run("commit-tree", (await run("write-tree")).trim(), "-m", "fixture")).trim();
    await run("update-ref", "HEAD", head);
    await writeFile(file, stage); await run("add", "-f", "--", "code.txt");
    await writeFile(file, work);
    const owners = ["done", "second", "doing", "done"];
    let restricted = false;
    const store = {
      getKv: () => undefined,
      db: { prepare: () => ({ get: () => restricted ? {} : undefined }) },
      getTask: (id: string) => ({ id, title: id, workspaceId: "w" }),
      listSessions: () => owners.map((taskId, i) => ({ id: String(i), cwd, taskId, workspaceId: "w" })),
      listEditItems: (id: string) => {
        const line = [6,9,14,17][Number(id)]!;
        return [{ type: "tool", name: "edit", id, status: "completed", files: [{ path: "code.txt", diff: "@@ -" + line + " +" + line + " @@\n-line" + line + "\n+" + "ABCD"[Number(id)] + "\n" }] }];
      },
    } as unknown as Store;
    const rehearsal = () => rehearse(store, "w", cwd, "done");
    const host = { gitReview: { rehearsal } } as unknown as HostService;
    const r = await rehearsal();
    const picked = r.parts.filter(p => p.selectable && p.status === "mine");
    expect(r.parts.filter(p => p.selectable && p.status === "other").map(p => p.line)).toEqual([9,14]);
    expect(picked.map(p => p.line)).toEqual([6,17]);
    const req = { revision: r.revision, task: "done", selected: [picked[0]!.selectable], message: "选中 A" };
    const preview = await selection(host, "w", req);
    const yes = { ...req, confirm: preview.token };
    await writeFile(file, work + "changed\n");
    await expect(selection(host, "w", yes)).rejects.toThrow("过期");
    await writeFile(file, work);
    const other = (await run("commit-tree", (await run("rev-parse","HEAD^{tree}")).trim(), "-p",head,"-m","changed head")).trim();
    await run("update-ref", "HEAD", other, head);
    await expect(selection(host,"w",yes)).rejects.toThrow("过期");
    await run("update-ref", "HEAD",head,other);
    await expect(selection(host, "w", { ...yes, selected:["unknown"] })).rejects.toThrow("未匹配");
    const done = await selection(host, "w", yes);
    expect(done.verified).toBe(true);
    const prefix = (await run("rev-parse", "--show-prefix")).trim();
    expect(await run("show", "HEAD:" + prefix + "code.txt")).toBe(source.replace("line6", "A"));
    expect(await run("show", ":" + prefix + "code.txt")).toBe(stage.replace("line6", "A"));
    expect(await readFile(file, "utf8")).toBe(work);
    await expect(selection(host, "w", yes)).rejects.toThrow("过期");
    restricted = true;
    expect((await rehearsal()).revision).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);
