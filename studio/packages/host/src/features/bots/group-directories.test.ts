import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, beforeEach, expect, it } from "vitest";
import { projectDirectories } from "./group-directories.js";

let temp: string, root: string;
const scan = () => projectDirectories(root, new AbortController().signal);
beforeEach(() => {
  temp = mkdtempSync(join(realpathSync(tmpdir()), "amo-group-directories-"));
  root = join(temp, "game");
  mkdirSync(root);
});
afterEach(() => removeTempDir(temp));

it("lists relative project directories root-first without files, deeper entries, caches, secrets or links", async () => {
  for (const name of ["Assets/Scripts/TooDeep", "Docs", ".git/refs", "Library/Cache", "Secrets/private", "Assets/node_modules"]) {
    mkdirSync(join(root, name), { recursive: true });
  }
  writeFileSync(join(root, "Assets/game.cs"), "do not read");
  const outside = join(temp, "outside");
  mkdirSync(join(outside, "private-data"), { recursive: true });
  symlinkSync(outside, join(root, "link"), "junction");
  symlinkSync(outside, join(root, "Assets/link"), "junction");
  await expect(scan()).resolves.toEqual({ paths: ["Assets", "Docs", "Assets/Scripts"], truncated: false });
  await expect(projectDirectories(join(root, "link"), new AbortController().signal)).rejects.toThrow();
});

it("bounds returned paths while prioritizing major directories", async () => {
  for (let i = 0; i < 80; i++) mkdirSync(join(root, "000" + i));
  mkdirSync(join(root, "Assets"));
  const result = await scan();
  expect(result.truncated).toBe(true);
  expect(result.paths).toHaveLength(64);
  expect(result.paths[0]).toBe("Assets");
});

it("distinguishes an empty project from a missing or cancelled scan", async () => {
  await expect(scan()).resolves.toEqual({ paths: [], truncated: false });
  await expect(projectDirectories(join(root, "missing"), new AbortController().signal)).rejects.toThrow();
  await expect(projectDirectories(root, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
});
