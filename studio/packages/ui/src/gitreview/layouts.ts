export const DIFF_LAYOUTS = [
  { id: "unified", label: "单栏", hint: "新旧行上下排在一栏里" },
  { id: "split", label: "左右对照", hint: "左边旧版，右边新版，两边一起滚动" },
  { id: "rider", label: "Rider 对比", hint: "用中央色带连接改动，标出行内增删" },
] as const;

export type DiffLayout = (typeof DIFF_LAYOUTS)[number]["id"];

export function nextDiffLayout(current: DiffLayout): DiffLayout {
  return DIFF_LAYOUTS[(DIFF_LAYOUTS.findIndex(({ id }) => id === current) + 1) % DIFF_LAYOUTS.length]!.id;
}
