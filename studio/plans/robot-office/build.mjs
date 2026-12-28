import { build } from "vite";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const destination = resolve(process.argv[2] ?? "screenshots/studio/robot-office");
const life=process.argv.includes("--life"), floor=process.argv.includes("--floor");
const { output } = (await build({
  mode:life?"life":floor?"floor":"production",
  configFile: false, root: here, publicDir: false,
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  esbuild: { jsx: "automatic" },
  build: { write: false, target: "es2022", lib: { entry: resolve(here, life?"life.tsx":"preview.tsx"), name: "OfficeDemo", formats: ["iife"] } },
}))[0];
const css = output.filter(item => item.fileName.endsWith(".css")).map(item => item.source).join("\n");
let js = output.find(item => item.type === "chunk").code;
// Preserve BotAvatar's URL-based mascot lookup when the review file is opened offline.
for(const item of output) {
  if(item.type!=="asset" || !/^(A1|H1|F1|P3)\.svg$/.test(item.fileName))continue;
  const data = JSON.stringify("data:image/svg+xml;base64," + Buffer.from(item.source).toString("base64"));
  for (const quote of ["'", '"', "`"]) js=js.replaceAll(quote+'/'+item.fileName+quote,data);
}
const licenses = await Promise.all(["node_modules/three/LICENSE", "node_modules/react/LICENSE", "node_modules/react-dom/LICENSE", "node_modules/lucide-react/LICENSE", "packages/ui/src/bots/mascots/LICENSE"].map(file => readFile(resolve(here, "../..", file), "utf8")));
await mkdir(destination, { recursive: true });
await writeFile(resolve(destination, life?"life.html":floor?"floor.html":"office.html"), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AMO · 机器人办公室｜交互设计</title><style>${css}</style><body><div id="app"></div><script>${js.replaceAll("</script", "<\\/script")}</script><!--${licenses.join("\n")}--></body></html>`);
