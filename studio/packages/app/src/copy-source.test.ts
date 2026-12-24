import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { copySourceFile, sourcePath } from "./copy-source.js";

test("reject non-local, ambiguous and device names before filesystem access", () => {
  for (const path of [null, "//server/share/x", "\\\\?\\C:\\file", "\\\\.\\pipe\\file", "file://host/x", "https://host/x",
    "C:file", "src/file", "C:/../file", "C:/a/./file", "C:/file:stream", "C:/NUL.txt", "C:/a /file", "C:/file\0.txt", "C:/a/*"])
    expect(() => sourcePath(path)).toThrow("Invalid file");
  expect(sourcePath("E:/输出/动图 1.gif")).toBe("E:\\输出\\动图 1.gif");
});

test.runIf(process.platform === "win32")("validate real files without touching the clipboard, reject missing files, folders and junctions", async () => {
  const root = await mkdtemp(join(tmpdir(), "amo-copy-test-"));
  try {
    const dir = join(root, "data");
    await mkdir(dir);
    for (const name of ["动图 1.gif", "video $()&'.mp4"]) {
      const file = join(dir, name);
      await writeFile(file, name);
      await expect(copySourceFile(file, true)).resolves.toBe(file);
    }
    const alias = join(root, "alias");
    await symlink(dir, alias, "junction");
    for (const file of [dir, join(dir, "missing"), join(alias, "动图 1.gif")])
      await expect(copySourceFile(file, true)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
