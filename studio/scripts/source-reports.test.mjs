import { describe, expect, it, vi } from "vitest";
import { activeDesktop } from "./source-reports.mjs";
import { manageReportLinks } from "../packages/reviewer/src/report-routing.ts";

const exe = "D:\\AMO 工作台\\electron.exe";
const entry = "D:\\AMO 工作台\\scripts\\open-report.mjs";
const command = ["amo-review", exe, [entry, "--"]];

function fixture(handler = null) {
  const same = args => JSON.stringify(handler) === JSON.stringify(args);
  return {
    isDefaultProtocolClient: (...args) => same(args),
    getApplicationNameForProtocol: () => handler ? "Electron" : "",
    setAsDefaultProtocolClient: vi.fn((...args) => { handler = args; return true; }),
    removeAsDefaultProtocolClient: vi.fn((...args) => { if (same(args)) handler = null; return true; }),
  };
}

describe("source report links", () => {
  it("stays read only without an explicit operation", () => {
    const app = fixture();
    expect(manageReportLinks(app, exe, entry)).toBe("disabled");
    expect(() => manageReportLinks(app, exe, entry, "amo-review://report/")).toThrow();
    expect(app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
    expect(app.removeAsDefaultProtocolClient).not.toHaveBeenCalled();
  });
  it("pins a single script and terminates options before the URL", () => {
    const app = fixture();
    expect(manageReportLinks(app, exe, entry, "enable")).toBe("enabled");
    expect(manageReportLinks(app, exe, entry, "enable")).toBe("enabled");
    expect(app.setAsDefaultProtocolClient).toHaveBeenCalledExactlyOnceWith(...command);
    expect(manageReportLinks(app, exe, entry, "disable")).toBe("disabled");
    expect(manageReportLinks(app, exe, entry, "disable")).toBe("disabled");
    expect(app.removeAsDefaultProtocolClient).toHaveBeenCalledExactlyOnceWith(...command);
  });
  it("does not take over another checkout, bare Electron or a packaged app", () => {
    for (const other of [["amo-review", exe, ["D:\\other\\open-report.mjs", "--"]], ["amo-review", exe], ["amo-review", "AMO Studio.exe"]]) {
      const app = fixture(other);
      expect(manageReportLinks(app, exe, entry)).toBe("other");
      expect(() => manageReportLinks(app, exe, entry, "enable")).toThrow();
      expect(manageReportLinks(app, exe, entry, "disable")).toBe("other");
      expect(app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
      expect(app.removeAsDefaultProtocolClient).not.toHaveBeenCalled();
    }
  });
  it("checks the result even when the OS reports success", () => {
    const app = fixture();
    app.setAsDefaultProtocolClient.mockReturnValueOnce(true);
    expect(() => manageReportLinks(app, exe, entry, "enable")).toThrow();
    const installed = fixture(command);
    installed.removeAsDefaultProtocolClient.mockReturnValueOnce(true);
    expect(() => manageReportLinks(installed, exe, entry, "disable")).toThrow();
  });
  it("only falls back for a live desktop", () => {
    const alive = vi.fn(pid => pid === 99);
    for (const record of [null, {}, { pid: "99" }, { pid: -1 }, { pid: 0 }]) expect(activeDesktop(record, alive)).toBe(false);
    expect(alive).not.toHaveBeenCalled();
    expect(activeDesktop({ pid: 98 }, alive)).toBe(false);
    expect(activeDesktop({ pid: 99 }, alive)).toBe(true);
  });
});
