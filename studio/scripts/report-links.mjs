// Explicit opt-in only. Never run this from dev, build, desktop startup or the URL handler.
import { app } from "electron";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { manageReportLinks } from "../packages/reviewer/dist/report-routing.js";

const entry = fileURLToPath(new URL("./open-report.mjs", import.meta.url));
const args = process.argv.slice(2);
app.whenReady().then(() => {
  if (process.platform !== "win32" || app.isPackaged) throw new Error("仅支持 Windows 源码版。");
  if (args.length > 1) throw new Error("只接受一个操作。");
  if (args[0] && args[0] !== "status" && (process.env.AMO_STUDIO_TEST === "1" || process.env.AMO_REVIEWER_TEST === "1")) throw new Error("测试模式不能修改报告链接关联。");
  if (args[0] === "enable") {
    const builds = ["app/dist/main.js", "reviewer/dist/main.js", "reviewer/dist/report.js", "reviewer/dist/report-transfer.js", "ui/dist/index.html", "ui/dist/reviewer.html"];
    if (!existsSync(entry) || builds.some(file => !existsSync(new URL("../packages/" + file, import.meta.url)))) {
      throw new Error("缺少源码版程序文件，请先运行 npm run build。");
    }
  }
  const state = manageReportLinks(app, process.execPath, entry, args[0]);
  console.log({ enabled: "当前源码版已关联 amo-review://", disabled: "amo-review:// 尚未关联", other: "amo-review:// 已关联其他程序或源码目录，保持原样" }[state]);
  app.exit(0);
}).catch(error => {
  console.error(error.message);
  app.exit(1);
});
