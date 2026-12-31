import { describe, expect, it } from "vitest";
import { readReport, reportMarker, reportRequest } from "./report.js";

const css = { file: "ui/theme.css", patch: "@@ -1 +1,2 @@\n-a\n+b\n+c\n" };
const js = { file: "main.js", patch: "@@ -2 +2 @@\n---a\n+++b\n@@ -7 +7 @@\n-x\n+y\n" };
const html = (changes: unknown) => reportMarker + JSON.stringify(changes) + "</script>";
const source = html([css, js]);
const digest = readReport(source, 0)!.digest;

describe("HTML delivery Review", () => {
  it("binds selection and counts to the actual hunks", () => {
    const report = readReport(source, 1, digest);
    expect(report).toMatchObject({ index: 1, files: [
      { path: css.file, added: 2, removed: 1 }, { path: js.file, added: 2, removed: 2 },
    ] });
    expect(readReport(html([js, css]), 1, digest)).toBeNull();
    for (const i of [-1, 2, 1.5]) expect(readReport(source, i)).toBeNull();
  });
  it("rejects malformed snapshots and unsafe paths", () => {
    for (const bad of [source + source, html([]), html([js, js]), html({}), "{}", html([{ ...js, patch: "@@ -1 +1 @@\n+x" }])]) {
      expect(readReport(bad, 0)).toBeNull();
    }
    for (const file of ["../file", "/absolute", "C:/a", "a\\b", "a/./b", "a\0b"]) {
      expect(readReport(html([{ ...js, file }]), 0)).toBeNull();
    }
  });
  it("accepts only one download name and an exact digest", () => {
    const url = "amo-review://report/" + digest + "/1/";
    const name = "交付 报告 (1).html";
    expect(reportRequest(url + encodeURIComponent(name))).toEqual({ name, digest, index: 1 });
    for (const bad of ["..%2Fe.html", "%5cfile.html", "c%3Af.html", "a.html?file=x", "a.html#hash", "%zz.html", "a.exe", "nul.html", "COM1.html", "a%00.html"]) {
      expect(reportRequest(url + bad)).toBeNull();
    }
  });
});
