import { createHash, X509Certificate } from "node:crypto";
import { createServer, request, type Server } from "node:https";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import type { TLSSocket } from "node:tls";
import { HostError } from "../../core/shared.js";

export const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export const pinOf = (cert: string | Buffer) => new X509Certificate(cert).fingerprint256.replaceAll(":", "").toLowerCase();
export const checkCode = (pin: string, digest: string) => hash(pin + ":" + digest).slice(0, 8).toUpperCase();
export const fail = (message: string): never => { throw new HostError("bad_request", message); };
export function privateIP(ip: string) {
  return isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip);
}
export function addresses() {
  const all = Object.values(networkInterfaces()).flatMap(list => (list ?? []).filter(x => !x.internal && privateIP(x.address)).map(x => x.address));
  return [...new Set(all)];
}

export async function listen(ip: string, port: number, cert: string, key: string, handle: (pair: boolean, remote: string, token: string, body: unknown) => Promise<unknown>): Promise<Server> {
  const server = createServer({ cert, key, minVersion: "TLSv1.2", handshakeTimeout: 5000, requestTimeout: 10000, headersTimeout: 8000, maxHeaderSize: 4096 }, async (req, res) => {
    const reply = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
      res.end(JSON.stringify(value));
    };
    const ip = req.socket.remoteAddress ?? "";
    if (req.method !== "POST" || req.headers.origin || (req.url !== "/v1/pair" && req.url !== "/v1/command") ||
        req.headers["content-type"] !== "application/json" || !(privateIP(ip) || ip === "127.0.0.1")) return reply(403, { error: "未授权" });
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > 65536) return reply(413, { error: "消息太长" });
        chunks.push(chunk);
      }
      const payload: unknown = JSON.parse(Buffer.concat(chunks).toString());
      const result = await handle(req.url === "/v1/pair", ip, /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? "")?.[1] ?? "", payload);
      reply(200, result);
    } catch (error) {
      // Do not forward framework errors, runtime output or local paths.
      reply(400, { error: error instanceof DeviceError ? error.message : "请求未完成，请在电脑上检查会话" });
    }
  });
  server.maxConnections = 12;
  server.setTimeout(30000, socket => socket.destroy());
  await new Promise<void>((ok, reject) => {
    server.once("error", reject);
    server.listen(port, ip, () => { server.removeListener("error", reject); ok(); });
  });
  return server;
}
export class DeviceError extends Error {}

/** The first request contains only a single-use code and a digest. No request bytes leave the
 * client on subsequent connections until secureConnect verifies the saved certificate. */
export function exchange(address: string, pin: string | undefined, data: unknown, secret?: string, testing = false, signal?: AbortSignal) {
  const [ip, port] = address.split(":");
  if (!ip || !port || !((privateIP(ip) && port === "47862") || (testing && ip === "127.0.0.1" && /^\d{1,5}$/.test(port))) || address !== ip + ":" + port || (secret && !pin)) return fail("请输入电脑上显示的内网地址和端口");
  return new Promise<{ pin: string; value: unknown }>((resolve, reject) => {
    let actual = "";
    const req = request({ host: ip, port, method: "POST", path: secret ? "/v1/command" : "/v1/pair", agent: false,
      minVersion: "TLSv1.2", rejectUnauthorized: false, signal: AbortSignal.any([AbortSignal.timeout(20000), ...(signal ? [signal] : [])]) }, res => {
      const parts: Buffer[] = [];
      let size = 0;
      res.on("data", part => {
        if ((size += part.length) > 4_000_000) req.destroy(new Error("too large"));
        else parts.push(part);
      });
      res.on("error", () => reject(new HostError("conflict", "连接中断，请检查电脑是否在线")));
      res.on("end", () => {
        try {
          const value = JSON.parse(Buffer.concat(parts).toString());
          if (res.statusCode !== 200 || !value || typeof value !== "object") return reject(new HostError("conflict", typeof value?.error === "string" ? value.error.slice(0, 100) : "连接失败"));
          resolve({ pin: actual, value });
        } catch { reject(new HostError("bad_request", "无法识别电脑返回的数据")); }
      });
    });
    req.on("socket", socket => socket.once("secureConnect", () => {
      if (signal?.aborted) return;
      const cert = (socket as TLSSocket).getPeerCertificate();
      if (!cert?.raw || Date.parse(cert.valid_to) <= Date.now() || Date.parse(cert.valid_from) > Date.now() || (pin && pinOf(cert.raw) !== pin)) {
        reject(new HostError("conflict", "电脑证书已改变，已阻止连接。请重新配对。"));
        req.destroy();
        return;
      }
      actual = pinOf(cert.raw);
      req.setHeader("content-type", "application/json");
      if (secret) req.setHeader("authorization", "Bearer " + secret);
      req.end(JSON.stringify(data));
    }));
    req.on("error", () => reject(new HostError("conflict", "未能连接电脑，请检查网络和设备连接开关")));
  });
}
