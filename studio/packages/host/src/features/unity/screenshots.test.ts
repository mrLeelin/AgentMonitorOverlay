import { linkSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { removeTempDir, TINY_PNG_BASE64 } from "@amo-studio/testkit";
import { frameName, testScreenshotPaths } from "./screenshots.js";

let dir: string, frames: string;
const png = Buffer.from(TINY_PNG_BASE64, "base64");
const frame = (i: number) => join(frames, frameName(i));
const labels = (n: number) => writeFileSync(join(dir, "screenshots.json"), JSON.stringify(Array.from({ length: n }, (_, i) => "步骤" + i)));
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "amo-test-renders-")));
  frames = join(dir, "frames");
});
afterEach(() => removeTempDir(dir));

it("returns ordered diagnostic PNGs only for a complete static group", async () => {
  expect(await testScreenshotPaths(dir, "ready")).toBeUndefined();
  mkdirSync(frames);
  writeFileSync(frame(0), png);
  expect(await testScreenshotPaths(dir, "ready")).toEqual([frame(0)]);
  writeFileSync(frame(2), png);
  labels(2);
  expect(await testScreenshotPaths(dir, "ready")).toBeUndefined();
  writeFileSync(frame(1), png);
  expect(await testScreenshotPaths(dir, "ready")).toBeUndefined();
  labels(3);
  expect(await testScreenshotPaths(dir, "ready")).toEqual([frame(0), frame(1), frame(2)]);
  labels(33);
  expect(await testScreenshotPaths(dir, "ready")).toBeUndefined();
  labels(3);
  writeFileSync(join(dir, "frame-index.tsv"), "broken");
  expect(await testScreenshotPaths(dir, "ready")).toBeUndefined();
});

it("rejects oversized files and hard links", async () => {
  mkdirSync(frames);
  writeFileSync(frame(0), png);
  truncateSync(frame(0), 32 * 1024 * 1024 + 1);
  expect(await testScreenshotPaths(dir, "ready")).toBeUndefined();
  writeFileSync(frame(0), png);
  linkSync(frame(0), join(dir, "other.png"));
  expect(await testScreenshotPaths(dir, "ready")).toBeUndefined();
});

it("rejects a redirected frame directory", async () => {
  const other = join(dir, "elsewhere");
  mkdirSync(other);
  writeFileSync(join(other, frameName(0)), png);
  symlinkSync(other, frames, "junction");
  expect(await testScreenshotPaths(dir, "ready")).toBeUndefined();
});

it("allows a failed test to stop before publishing labels, but still requires a bounded contiguous PNG group", async () => {
  mkdirSync(frames);
  expect(await testScreenshotPaths(dir, "failed")).toBeUndefined();
  writeFileSync(frame(0), png);
  writeFileSync(frame(1), png);
  expect(await testScreenshotPaths(dir, "ready")).toBeUndefined();
  expect(await testScreenshotPaths(dir, "failed")).toEqual([frame(0), frame(1)]);
  writeFileSync(frame(3), png);
  expect(await testScreenshotPaths(dir, "failed")).toBeUndefined();
  for (let i = 2; i < 32; i++) writeFileSync(frame(i), png);
  expect(await testScreenshotPaths(dir, "failed")).toHaveLength(32);
  writeFileSync(frame(32), png);
  expect(await testScreenshotPaths(dir, "failed")).toBeUndefined();
});

it("does not reinterpret broken labels or a timeline as unlabeled diagnostic screenshots", async () => {
  mkdirSync(frames);
  writeFileSync(frame(0), png);
  writeFileSync(frame(1), png);
  writeFileSync(join(dir, "screenshots.json"), "[");
  expect(await testScreenshotPaths(dir, "failed")).toBeUndefined();
  labels(3);
  expect(await testScreenshotPaths(dir, "failed")).toBeUndefined();
  labels(2);
  writeFileSync(join(dir, "frame-index.tsv"), "broken");
  expect(await testScreenshotPaths(dir, "failed")).toBeUndefined();
});
