function activate(request) {
  if (!request.grants.includes("storage")) return { text: "请授予存储权限。" };
  const title = (request.settings.heading || "").replace(/\s+/g, " ").trim().slice(0, 80).replace(/[\ud800-\udbff]$/, "") || "我的笔记";
  const count = request.data?.count || 0;
  if (request.kind === "command" && request.id === "save") {
    const note = request.input.trim();
    if (!note || note.length > 1024) return { text: "请输入 1 至 1024 个字符。" };
    return { text: "已保存第 " + (count + 1) + " 条笔记", data: { note, count: count + 1 } };
  }
  const note = request.data?.note || "暂无笔记";
  if (request.kind === "tool") return { text: title + "（保存 " + count + " 次）：" + note };
  return { view: { title, rows: [
    { label: "内容", value: note },
    { label: "保存次数", value: String(count) }
  ] } };
}
