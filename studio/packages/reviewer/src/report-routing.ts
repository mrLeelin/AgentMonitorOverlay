import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { amoLocalHome, readJsonFile } from "@amo-studio/updates";
import { reportScheme } from "./report.js";

export type ReportApp = "studio" | "reviewer";
export const studioScheme = "amo-studio-review";
export const reportOptOut = () => join(amoLocalHome(), "report-links-disabled.json");

// Match the full command, including the script. Other source checkouts can use the same electron.exe.
export function manageReportLinks(app: Pick<import("electron").App, "getApplicationNameForProtocol" | "isDefaultProtocolClient" | "setAsDefaultProtocolClient" | "removeAsDefaultProtocolClient">,
    exe: string, entry: string | null, action: string = "status") {
  const scheme = reportScheme;
  const command: [string, string, string[]?] = entry ? [scheme, exe, [entry, "--"]] : [scheme, exe];
  const ours = () => app.isDefaultProtocolClient(...command);
  const status = (): "enabled" | "disabled" | "other" => ours() ? "enabled" : app.getApplicationNameForProtocol(scheme + "://report/") ? "other" : "disabled";
  if (action === "status") return status();
  if (action === "enable") {
    const current = status();
    if (current === "other") throw new Error("amo-review:// 已关联其他程序或源码目录，未覆盖。");
    if (current === "disabled" && (!app.setAsDefaultProtocolClient(...command) || !ours())) throw new Error("无法确认报告链接已关联当前程序。");
    return "enabled";
  }
  if (action === "disable") {
    if (ours() && (!app.removeAsDefaultProtocolClient(...command) || ours())) throw new Error("未能撤销当前程序的报告链接关联。");
    return status();
  }
  throw new Error("用法为 npm run report-links -- status | enable | disable");
}

export function reportOwner(path: string): ReportApp | null {
  if (!/^[a-z]:[\\/]/i.test(path)) return null;
  const exe = basename(path).toLowerCase();
  if (exe !== "amo studio.exe" && exe !== "amo reviewer.exe") return null;
  const meta = readJsonFile<{ amoBuild?: { tool?: string } }>(join(dirname(path), "resources", "app", "package.json"));
  const tool = exe === "amo studio.exe" ? "studio" : "reviewer";
  return meta?.amoBuild?.tool === tool && existsSync(path) ? tool : null;
}

type Protocols = {
  getApplicationNameForProtocol(url: string): string;
  getApplicationInfoForProtocol(url: string): Promise<{ path: string }>;
  setAsDefaultProtocolClient(scheme: string): boolean;
};

// The Studio-only association lets an already running standalone Viewer find Studio even if Windows
// still routes the public scheme to Reviewer. Only AMO's own Reviewer is eligible for replacement.
export async function registerReports(app: Protocols, tool: ReportApp, owner = reportOwner, disabled = false) {
  for (const scheme of tool === "studio" ? [studioScheme, reportScheme] : [reportScheme]) {
    if (disabled && scheme === reportScheme) continue;
    const url = scheme + "://report/";
    if (app.getApplicationNameForProtocol(url)) {
      if (tool !== "studio" || scheme !== reportScheme) continue;
      const info = await app.getApplicationInfoForProtocol(url);
      if (owner(info.path) !== "reviewer") continue;
    }
    if (!app.setAsDefaultProtocolClient(scheme)) console.warn("AMO: could not register", scheme);
  }
}

export async function registeredStudio(app: Protocols): Promise<boolean> {
  try {
    const info = await app.getApplicationInfoForProtocol(studioScheme + "://report/");
    return reportOwner(info.path) === "studio";
  } catch { return false; }
}
