// API 直连自己的设置（设置 → 模型 → DeepSeek 的「API 直连」那一块）。DSH 那套设置在同目录旁边的
// runtime/dsh/install.ts；这里只放会话请求要用的。

/**
 * kv: 一轮回复最多输出多少 token（2026-11-30，人：撞上上限就只能发消息接着写，这个数要能自己调）。
 * 空值 = 默认值。
 */
export const DEEPSEEK_MAX_OUTPUT_KEY = "settings:deepseek-max-output";
/** 没设置时的上限：2026-11-29 直连上线时写死的值，保持原样。 */
export const DEEPSEEK_MAX_OUTPUT_DEFAULT = 16384;
/** 能填的范围；型号真正能写多长由接口决定，太大它会自己报错，这里只挡住明显填错的。 */
export const DEEPSEEK_MAX_OUTPUT_MIN = 1024;
export const DEEPSEEK_MAX_OUTPUT_MAX = 131072;

/** The kv table as these settings need it (the Store, or a test's stand-in). */
type Kv = { getKv(key: string): { value: string } | undefined; setKv(key: string, value: string): unknown };

/** 发给接口的 `max_tokens`：设置里的值，没设置或填坏过就用默认值。 */
export function readDeepSeekMaxOutput(kv: Kv): number {
  const saved = Number(kv.getKv(DEEPSEEK_MAX_OUTPUT_KEY)?.value);
  return Number.isInteger(saved) && saved >= DEEPSEEK_MAX_OUTPUT_MIN && saved <= DEEPSEEK_MAX_OUTPUT_MAX ? saved : DEEPSEEK_MAX_OUTPUT_DEFAULT;
}

/** 存进设置；调用方先检查范围（Host 的 设置 接口用 DEEPSEEK_MAX_OUTPUT_MIN / MAX 给出提示）。null：改回默认值。 */
export function setDeepSeekMaxOutput(kv: Kv, value: number | null): void {
  kv.setKv(DEEPSEEK_MAX_OUTPUT_KEY, value === null ? "" : String(value));
}
