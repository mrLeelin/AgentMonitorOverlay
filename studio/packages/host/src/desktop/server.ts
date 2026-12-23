import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { readFile } from "node:fs/promises";
import { pipeline } from "node:stream";
import { finished } from "node:stream/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import type { HostErrorBody, HostEvent } from "@amo-studio/protocol";
import { HostError } from "../core/shared.js";
import { listenInStudioRange, listenOnPort } from "../net.js";
import { EncodedJsonReply, FileReply, JsonReply, obj, type Route, type RouteContext } from "../http/route.js";

// No session or database state in this process. The same transport runs inline in Reviewer.
export interface DesktopApi {
  routes: Route[];
  invoke(route: Route, ctx: RouteContext): Promise<unknown>;
  mcp?(req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void>;
  devUiDir(): string | null | undefined | Promise<string | null | undefined>;
  subscribe?(since: number, emit: (event: HostEvent) => void): () => void;
  log(line: string): void;
}

export interface DesktopOptions {
  token: string;
  mcpToken?: string;
  port?: number;
  avoidPort?: number;
  uiDir?: string;
  allowedOrigins?: readonly string[];
  extraRoutes?: RouteHandler[];
}

export type RouteHandler = (ctx: RouteContext) => Promise<unknown | typeof NOT_MATCHED> | unknown | typeof NOT_MATCHED;
export const NOT_MATCHED = Symbol("not matched");

export interface HostServer {
  port: number;
  url: string;
  canDetach(): boolean;
  close(): Promise<void>;
}

export class HostPortInUseError extends Error {
  constructor(port: number, cause: unknown) {
    super(`Studio 后台指定的端口 ${port} 已被占用。请释放该端口或指定其他端口后，再打开 Studio。`, { cause });
    this.name = "HostPortInUseError";
  }
}

const SLOW_REQUEST_MS = 500;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

/** Chromium seeks with one byte range at a time. Ignore unsupported range units and multipart requests. */
function fileRange(header: string | undefined, size: number): { start: number; end: number } | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header ?? "");
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start >= size || start > end ? "unsatisfiable" : { start, end };
}

export async function startDesktopServer(options: DesktopOptions, api: DesktopApi): Promise<HostServer> {
  const { routes } = api;
  let shuttingDown = false;
  let writes = 0;
  let shutdownRequests = 0;
  const match = (method: string, path: string): { route: Route; params: Record<string, string> } | undefined => {
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = r.pattern.exec(path);
      if (!m) continue;
      return { route: r, params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1]!)])) };
    }
    return undefined;
  };

  const same = (given: string, expected: string) => {
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const tokenOk = (given: string | null | undefined) => !!given && same(given, options.token);
  const mcpTokenOk = (given: string | null | undefined) => !!given && (same(given, options.token) || (!!options.mcpToken && same(given, options.mcpToken)));

  const allowed = new Set(options.allowedOrigins ?? []);
  const cors = (req: IncomingMessage, res: ServerResponse) => {
    const origin = req.headers.origin;
    if (origin && allowed.has(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Headers", "authorization, content-type");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      res.setHeader("Vary", "Origin");
    }
  };

  const diagnostics = new WeakMap<ServerResponse, { body?: string | Uint8Array | undefined }>();
  const send = (res: ServerResponse, status: number, payload: unknown) => {
    const body = payload instanceof EncodedJsonReply ? payload.body : JSON.stringify(payload);
    const diagnostic = diagnostics.get(res);
    if (diagnostic) diagnostic.body = body;
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(body);
  };
  const fail = (res: ServerResponse, status: number, code: HostErrorBody["error"]["code"], message: string, details?: HostErrorBody["error"]["details"]) =>
    send(res, status, { error: { code, message, ...(details ? { details } : {}) } } satisfies HostErrorBody);
  const statusOf: Record<HostErrorBody["error"]["code"], number> = {
    bad_request: 400,
    not_found: 404,
    conflict: 409,
    read_only: 409,
    runtime_error: 502,
    internal: 500,
  };

  const readBody = (req: IncomingMessage) =>
    new Promise<unknown>((resolveBody, reject) => {
      let data = "";
      req.setEncoding("utf8");
      req.on("data", (c: string) => {
        data += c;
        if (data.length > 1_000_000) reject(new HostError("bad_request", "body too large"));
      });
      req.on("end", () => {
        if (!data) return resolveBody(undefined);
        try {
          resolveBody(JSON.parse(data));
        } catch {
          reject(new HostError("bad_request", "invalid JSON"));
        }
      });
      req.on("error", reject);
    });

  const readRaw = (req: IncomingMessage, max: number) =>
    new Promise<Buffer>((resolveBody, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > max) {
          reject(new HostError("bad_request", `file too large (at most ${Math.round(max / 1024 / 1024)} MB)`));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => resolveBody(Buffer.concat(chunks)));
      req.on("error", reject);
    });

  const sendFile = (req: IncomingMessage, res: ServerResponse, file: FileReply) => {
    if (!existsSync(file.path)) return fail(res, 404, "not_found", "file not found");
    const headers = { "content-type": file.mime, "cache-control": file.options.fresh ? "no-store" : "private, max-age=31536000, immutable", ...(file.options.cors ? { "access-control-allow-origin": "*" } : {}) };
    const size = file.options.rangeSize;
    if (file.options.data) return res.writeHead(200, headers).end(file.options.data);
    if (size !== undefined) {
      // No validator is provided for live previews, so a conditional range gets a fresh full response.
      const range = fileRange(req.headers["if-range"] ? undefined : req.headers.range, size);
      res.setHeader("Accept-Ranges", "bytes");
      if (range === "unsatisfiable") return res.writeHead(416, { "Content-Range": `bytes */${size}`, "cache-control": headers["cache-control"] }).end();
      if (range) res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
      res.setHeader("Content-Length", range ? range.end - range.start + 1 : size);
      res.writeHead(range ? 206 : 200, headers);
      // Closing or seeking in the player can cancel a request while its stream is open.
      if (size === 0) return res.end();
      pipeline(createReadStream(file.path, range ?? { end: size - 1 }), res, () => undefined);
      return;
    }
    res.writeHead(200, headers);
    // A remote task's copy (at most 20 MB) is read whole: a stream to a picture the page no longer shows was seen to
    // stay open, holding the file, so archiving the copy could not delete its folder (2026-10-29).
    if (file.options.whole) {
      readFile(file.path).then(
        (data) => {
          const diagnostic = diagnostics.get(res);
          if (diagnostic) diagnostic.body = data;
          res.end(data);
        },
        () => res.destroy(),
      );
      return;
    }
    // pipeline, not pipe: a request given up halfway (a picture replaced before it loaded) closes the file too, so a
    // folder of fetched files can be removed (远程 step 3, 2026-10-29).
    pipeline(createReadStream(file.path), res, () => undefined);
  };

  const serveUi = async (req: IncomingMessage, res: ServerResponse, path: string) => {
    // 设置 → 测试功能 → 开发界面目录 (2026-11-05): a UI build from a worktree instead of the installed one, while it is set.
    const dev = await api.devUiDir();
    const dir = dev ?? options.uiDir;
    if (!dir || (req.method !== "GET" && req.method !== "HEAD")) return false;
    const root = resolve(dir);
    let decoded: string;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      return false; // malformed escape: answer 404 instead of throwing inside the request handler
    }
    let file = normalize(join(root, decoded));
    if (!file.startsWith(root + sep) && file !== root) return false;
    if (!existsSync(file) || statSync(file).isDirectory()) file = join(root, "index.html");
    if (!existsSync(file)) return false;
    // The person may name any folder there: only the kinds of file a UI build is made of are served from it.
    if (dev && !MIME[extname(file)]) return false;
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
    pipeline(createReadStream(file), res, () => undefined);
    return true;
  };

  const server: Server = createServer(async (req, res) => {
    const startedAt = performance.now();
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    cors(req, res);
    if (req.method === "OPTIONS") return res.writeHead(204).end();
    const isMcp = url.pathname === "/mcp";
    if (isMcp && !api.mcp) return fail(res, 404, "not_found", "not found");
    if (!url.pathname.startsWith("/api/") && !isMcp) {
      try { if (await serveUi(req, res, url.pathname)) return; }
      catch { return fail(res, 503, "internal", "界面资源暂不可用"); }
      return fail(res, 404, "not_found", "not found");
    }
    const auth = req.headers.authorization;
    const matched = isMcp ? undefined : match(req.method ?? "GET", url.pathname);
    if (matched) {
      const { method, path } = matched.route;
      const diagnostic: { body?: string | Uint8Array | undefined } = {};
      diagnostics.set(res, diagnostic);
      res.once("finish", () => {
        diagnostics.delete(res);
        const elapsed = performance.now() - startedAt;
        if (elapsed < SLOW_REQUEST_MS) return;
        const { body } = diagnostic;
        const length = res.getHeader("Content-Length");
        // Use the bytes already available to the sender. Leave streamed bodies without a length unmeasured.
        const responseBytes = method === "HEAD" || res.statusCode === 204 || res.statusCode === 304 ? 0
          : typeof body === "string" ? Buffer.byteLength(body) : body?.byteLength ?? length;
        api.log(`Slow HTTP request: ${method} ${path} status=${res.statusCode} elapsedMs=${Math.round(elapsed)} responseBytes=${responseBytes ?? "unknown"}`);
      });
    }
    // A media element cannot send an auth header: routes that allow it take the token from the query (GET only).
    const given = auth?.startsWith("Bearer ") ? auth.slice(7) : matched?.route.queryToken && req.method === "GET" ? url.searchParams.get("token") : null;
    const open = !!matched?.route.open && req.method === "GET";
    if (!open && !(isMcp ? mcpTokenOk(given) : tokenOk(given))) return fail(res, 401, "bad_request", "missing or invalid host token");
    // Reserve before reading the body. Once shutdown wins, no new REST or MCP write can slip
    // through while we flush the response. Already admitted writes prevent an ordinary restart.
    const shutdown = req.method === "POST" && url.pathname === "/api/shutdown";
    const write = req.method !== "GET" && req.method !== "HEAD" && !shutdown;
    if (shuttingDown && (write || isMcp)) return fail(res, 409, "conflict", "后台正在关闭，请在重启完成后重试。");
    if (write) writes++;
    if (shutdown) shutdownRequests++;
    try {
      if (isMcp && api.mcp) {
        await api.mcp(req, res, req.method === "POST" ? await readBody(req) : undefined);
        // The SDK can return after dispatching a tool, before the handler writes its response.
        if (write && !res.writableFinished && !res.destroyed) await finished(res, { cleanup: true });
        return;
      }
      const body =
        req.method === "GET" || req.method === "DELETE" ? undefined : matched?.route.rawBody ? await readRaw(req, matched.route.rawBody) : await readBody(req);
      if (matched) {
        if (shutdown && writes && obj(body).interrupt !== true) return fail(res, 409, "conflict", "后台还有请求正在处理，没有关闭后台。");
        const out = await api.invoke(matched.route, { method: req.method!, path: url.pathname, params: matched.params, query: url.searchParams, body });
        if (shutdown && obj(out).ok === true) shuttingDown = true;
        return out instanceof FileReply ? sendFile(req, res, out) : out instanceof JsonReply ? send(res, out.status, out.body) : send(res, 200, out);
      }
      for (const extra of options.extraRoutes ?? []) {
        const out = await extra({ method: req.method ?? "GET", path: url.pathname, params: {}, query: url.searchParams, body });
        if (out !== NOT_MATCHED) return send(res, 200, out);
      }
      return fail(res, 404, "not_found", `no route for ${req.method} ${url.pathname}`);
    } catch (err) {
      if (res.headersSent) return;
      if (err instanceof HostError) return fail(res, statusOf[err.code], err.code, err.message, err.details);
      return fail(res, 500, "internal", (err as Error).message ?? String(err));
    } finally {
      if (write) writes--;
      if (shutdown) shutdownRequests--;
    }
  });

  // Bind before registering the event stream so a bind failure leaves no subscription behind.
  // Port 0 (tests, e2e): a free port in Studio's range, never an arbitrary one (red line 6).
  if (options.port) {
    try {
      await listenOnPort(server, options.port);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") throw new HostPortInUseError(options.port, err);
      throw err;
    }
  } else await listenInStudioRange(server, undefined, undefined, options.avoidPort);

  // Event stream: backlog after ?since=, then live events.
  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Set<WebSocket>();
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const origin = req.headers.origin;
    const originOk = !origin || allowed.has(origin) || origin === `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    if (!api.subscribe || url.pathname !== "/api/events" || !tokenOk(url.searchParams.get("token")) || !originOk) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.add(ws);
      const since = Number(url.searchParams.get("since") ?? 0) || 0;
      const unsubscribe = api.subscribe!(since, (event) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event));
      });
      ws.on("close", () => {
        sockets.delete(ws);
        unsubscribe();
      });
    });
  });

  const port = (server.address() as AddressInfo).port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    canDetach: () => !writes && !shutdownRequests && !shuttingDown,
    close: () =>
      new Promise<void>((r) => {
        for (const ws of sockets) ws.terminate();
        wss.close();
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
