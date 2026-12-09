import Anthropic from "@anthropic-ai/sdk";

export const DEEPSEEK_API = "https://api.deepseek.com/anthropic";

export function deepSeekFailure(error: unknown, key: string): string {
  const message = error instanceof Error ? error.message : "DeepSeek 请求失败";
  const safe = key ? message.replaceAll(key, "[Key]") : message;
  const status = error instanceof Anthropic.APIError ? error.status : undefined;
  if (status === 429) return `DeepSeek 请求限流（HTTP 429）：${safe}`;
  if (status === 529) return `DeepSeek 服务过载（HTTP 529）：${safe}`;
  if (status && status >= 500) return `DeepSeek 服务异常（HTTP ${status}）：${safe}`;
  if (/stream ended without producing a Message|request ended without sending any chunks|terminated|ECONNRESET/i.test(safe)) return `DeepSeek 响应流意外中断：${safe}`;
  return safe || "DeepSeek 请求失败";
}

/** SDK only: no CLI, desktop app, environment credential or on-disk key. No automatic retries of billed requests. */
export function deepSeekClient(key: string, baseURL = DEEPSEEK_API): Anthropic {
  return new Anthropic({ apiKey: key, authToken: null, baseURL, maxRetries: 0, timeout: 120_000, fetch: async (url, init) => {
    const response = await fetch(url, { ...init, redirect: "error" });
    if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) return response;
    return new Response(response.body.pipeThrough(new TextDecoderStream()).pipeThrough(deepSeekEvents()).pipeThrough(new TextEncoderStream()), response);
  } });
}

function deepSeekEvents(): TransformStream<string, string> {
  let pending = "";
  return new TransformStream({
    transform(chunk, controller) {
      pending += chunk;
      // Match whole SSE frames since a fetch chunk can end anywhere, including inside a CRLF.
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(pending))) {
        const frame = pending.slice(0, boundary.index);
        pending = pending.slice(boundary.index + boundary[0].length);
        controller.enqueue(deepSeekEvent(frame) + boundary[0]);
      }
    },
    flush(controller) { if (pending) controller.enqueue(pending); },
  });
}

function deepSeekEvent(frame: string): string {
  if (/^event:/m.test(frame)) return frame;
  const data = Array.from(frame.matchAll(/^data: ?(.*)$/gm), (match) => match[1]).join("\n");
  if (!data) return frame;
  let body: { error?: { message?: unknown } } | null;
  try { body = JSON.parse(data); } catch { return frame; }
  const message = body?.error?.message;
  if (typeof message !== "string" || !message) return frame;
  // The SDK only surfaces named SSE errors. DeepSeek sends generation-start timeouts without an event name.
  return `event: error\ndata: ${JSON.stringify({ type: "error", error: { message }, message: `DeepSeek 等待生成超时：${message}` })}`;
}

export async function checkDeepSeekKey(key: string): Promise<void> {
  const response = await fetch("https://api.deepseek.com/models", { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000), redirect: "error" });
  if (!response.ok) throw new Error(`DeepSeek 连接失败（HTTP ${response.status}），请检查 Key、余额和网络。`);
  const body = await response.json() as { data?: unknown };
  if (!Array.isArray(body.data) || !body.data.length) throw new Error("DeepSeek 没有返回可用型号，请检查账号权限。");
}
