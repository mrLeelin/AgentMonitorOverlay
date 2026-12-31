// The browser can supply one report URL only. Never accept administrative actions or CLI options here.
import { app } from "electron";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readJsonFile } from "@amo-studio/updates";
import { reportRequest } from "../packages/reviewer/dist/report.js";
import { runningStudio, sendToStudio, transferDirectory } from "../packages/reviewer/dist/report-transfer.js";
import { activeDesktop } from "./source-reports.mjs";

const args = process.argv.slice(2);
if (args[0] === "--") args.shift();
const link = args[0];
const env = process.env;
const test = env.AMO_STUDIO_TEST === "1" || env.AMO_REVIEWER_TEST === "1";
const isolated = env.AMO_STUDIO_TEST === "1" && env.AMO_REVIEWER_TEST === "1" && env.AMO_STUDIO_DATA_DIR && env.AMO_REVIEWER_HOME && env.AMO_LOCAL_HOME && env.AMO_HOME;
if (args.length !== 1 || !reportRequest(link) || (test && !isolated)) {
  app.exit(1);
} else {
  const dir = transferDirectory(test);
  const sent = dir && await sendToStudio(dir, link, null, async url => {
    if (!await runningStudio(dir, url)) throw new Error("Studio unavailable");
  });
  if (sent) {
    app.exit(0);
  } else {
    // An older Studio would consume the single-instance launch without understanding the link.
    const data = resolve(env.AMO_STUDIO_DATA_DIR || fileURLToPath(new URL("../.data", import.meta.url)));
    const desktop = readJsonFile(join(data, "shell.json"));
    const running = activeDesktop(desktop, pid => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    });
    if (running) await import("../packages/reviewer/dist/main.js");
    else await import("../packages/app/dist/main.js");
  }
}
