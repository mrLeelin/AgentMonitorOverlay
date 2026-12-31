import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { registerReports, studioScheme, type ReportApp } from "./report-routing.js";
import { receiveReport, sendToStudio } from "./report-transfer.js";
import { reportScheme } from "./report.js";

describe("report link ownership", () => {
  it("respects the user's public protocol opt-out on subsequent packaged starts", async () => {
    const registered: string[] = [];
    for (const tool of ["reviewer", "studio"] as const) {
      await registerReports({
        getApplicationNameForProtocol: () => "",
        getApplicationInfoForProtocol: async () => ({ path: "" }),
        setAsDefaultProtocolClient: scheme => { registered.push(scheme); return true; },
      }, tool, undefined, true);
    }
    expect(registered).toEqual([studioScheme]);
  });
  const cases: [ReportApp[], string | undefined, string][] = [
    [["reviewer"], undefined, "reviewer"],
    [["reviewer", "studio"], undefined, "studio"],
    [["studio", "reviewer"], undefined, "studio"],
    [["reviewer", "studio", "reviewer"], undefined, "studio"],
    [["reviewer", "studio"], "other", "other"],
  ];
  it.each(cases)("starts %j with initial handler %s and leaves %s", async (order, initial, expected) => {
    const handlers = new Map<string, string>();
    if (initial) handlers.set(reportScheme, initial);
    const get = (url: string) => handlers.get(new URL(url).protocol.slice(0, -1)) ?? "";
    for (const tool of order) {
      await registerReports({
        getApplicationNameForProtocol: get,
        getApplicationInfoForProtocol: async url => ({ path: get(url) }),
        setAsDefaultProtocolClient: scheme => { handlers.set(scheme, tool); return true; },
      }, tool, path => path === "studio" || path === "reviewer" ? path : null);
    }
    expect(handlers.get(reportScheme)).toBe(expected);
    expect(handlers.get(studioScheme)).toBe(order.includes("studio") ? "studio" : undefined);
  });
});

describe("report transfer", () => {
  const digest = "a".repeat(64);
  const link = "amo-review://report/" + digest + "/4/test.html";
  const path = "C:\\review folder\\test.html";
  it("passes only a one-use id, resolves the selected file, and cleans up on failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "amo-report-"));
    try {
      let arg = "";
      expect(await sendToStudio(dir, link, path, async url => { arg = url; })).toBe(true);
      expect(arg).toMatch(/^amo-studio-review:\/\/open\/[0-9a-f-]{36}$/);
      expect(await receiveReport(dir, arg)).toEqual({ request: { digest, index: 4, name: "test.html" }, path });
      expect(await receiveReport(dir, arg)).toBeNull();
      expect(await sendToStudio(dir, link, null, async () => { throw new Error("not installed"); })).toBe(false);
      expect(readdirSync(dir)).toEqual([]);
      expect(await sendToStudio(dir, link, "\\\\server\\share\\x.html", async () => {})).toBe(false);
      expect(await receiveReport(dir, "amo-studio-review://open/../test")).toBeNull();
      writeFileSync(join(dir, arg.split("/").pop() + ".json"), JSON.stringify({ link, path, at: Date.now() - 61000 }));
      expect(await receiveReport(dir, arg)).toBeNull();
      expect(readdirSync(dir)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
