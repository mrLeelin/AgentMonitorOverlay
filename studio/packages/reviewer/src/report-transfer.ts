import { createHash, randomUUID } from "node:crypto";
import { connect, createServer } from "node:net";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { amoLocalHome } from "@amo-studio/updates";
import { reportRequest, type ReportRequest } from "./report.js";
import { studioScheme } from "./report-routing.js";

// Only the report identity and original file location cross processes. No HTML, diff, or host credentials.
export function transferDirectory(testMode: boolean) {
  if (testMode && !process.env.AMO_LOCAL_HOME) return null;
  return join(amoLocalHome(), testMode ? "test-report-links" : "report-links");
}

// The active Studio also works in source builds without registering Electron as a Windows handler.
const pipe = (dir: string) => "\\\\.\\pipe\\amo-studio-review-" + createHash("sha256").update(dir.toLowerCase()).digest("hex");

export function listenForReports(dir: string, accept: (url: string) => void) {
  const server = createServer(socket => {
    socket.setTimeout(2000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    let message = "";
    socket.on("data", chunk => {
      message += chunk.toString();
      if (message.length > 100) socket.destroy();
      else if (message.endsWith("\n")) {
        if (message.startsWith(studioScheme + "://open/")) accept(message.trim());
        socket.end("ok");
      }
    });
  });
  server.on("error", () => { /* Another Studio may already be handling reports. */ });
  server.listen(pipe(dir)).unref();
  return () => server.close();
}

export function runningStudio(dir: string, url: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect(pipe(dir));
    const finish = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(700, () => finish(false));
    socket.once("error", () => finish(false));
    socket.once("close", () => resolve(false));
    socket.once("connect", () => socket.write(url + "\n"));
    socket.once("data", data => finish(data.toString() === "ok"));
  });
}

export function localReportPath(path: unknown): path is string {
  return typeof path === "string" && /^[A-Za-z]:[\\/][^:\0\r\n]*\.html?$/i.test(path) && path.length <= 4096;
}

export async function sendToStudio(dir: string, link: string, path: string | null, launch: (url: string) => Promise<void>) {
  if (!reportRequest(link) || (path !== null && !localReportPath(path))) return false;
  const id = randomUUID();
  const file = join(dir, id + ".json");
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(file, JSON.stringify({ link, path, at: Date.now() }), { flag: "wx", mode: 0o600 });
    try {
      await launch(studioScheme + "://open/" + id);
      setTimeout(() => void unlink(file).catch(() => {}), 60000).unref();
      return true;
    } catch {
      await unlink(file).catch(() => {});
    }
  } catch { /* The standalone Reviewer can still open it locally. */ }
  return false;
}

export async function receiveReport(dir: string, arg: string): Promise<{ request: ReportRequest; path: string | null } | null> {
  const match = /^amo-studio-review:\/\/open\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.exec(arg);
  if (!match) return null;
  const file = join(dir, match[1] + ".json");
  try {
    const raw = await readFile(file, "utf8");
    await unlink(file);
    const { link, path, at } = JSON.parse(raw);
    const request = typeof link === "string" ? reportRequest(link) : null;
    if (!request || !Number.isSafeInteger(at) || Math.abs(Date.now() - at) > 60000 || (path !== null && !localReportPath(path))) return null;
    return { request, path };
  } catch { return null; }
}
