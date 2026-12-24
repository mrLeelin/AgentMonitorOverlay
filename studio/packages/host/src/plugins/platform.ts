import { HostError } from "../core/shared.js";

type PlatformHttpPlan = {
  method: "GET" | "POST" | "PATCH";
  headers: Record<string, string>;
  body?: string | Blob;
};

interface PlatformRequest {
  base: string;
  relativePath: string;
  timeoutMs: number;
  signal?: AbortSignal;
  authorize(): void;
  prepare(signal: AbortSignal): PlatformHttpPlan | Promise<PlatformHttpPlan>;
}

function platformUrl(base: string, relativePath: string): URL {
  const root = new URL(base);
  const url = new URL(relativePath, root);
  if (!root.pathname.endsWith("/") || !["https:", "http:"].includes(root.protocol) ||
    url.origin !== root.origin || url.username || url.password || url.hash ||
    url.pathname !== root.pathname + relativePath.split("?")[0]) {
    throw new HostError("bad_request", "平台请求路径不在已登记的接口范围内。");
  }
  return url;
}

// The worker may still finish planning after cancellation. Its result has no access to transport.
async function waitForPlan<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  let cancel!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
  });
  try { return await Promise.race([pending, aborted]); }
  finally { signal.removeEventListener("abort", cancel); }
}

/** Host-only transport. Adapters own the registered target, credentials and reply validation. */
export async function platformRequest(request: PlatformRequest): Promise<Response> {
  const timeout = AbortSignal.timeout(request.timeoutMs);
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
  signal.throwIfAborted();
  request.authorize();
  const url = platformUrl(request.base, request.relativePath);
  const prepared = request.prepare(signal);
  const plan = prepared instanceof Promise ? await waitForPlan(prepared, signal) : prepared;
  signal.throwIfAborted();
  request.authorize();
  const response = await fetch(url, { ...plan, redirect: "error", signal });
  signal.throwIfAborted();
  return response;
}
