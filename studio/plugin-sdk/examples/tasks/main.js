function activate(request) {
  const allowed = permission => request.grants.includes(permission);
  if (request.kind === "event") {
    return allowed("notifications.send") ? { notification: "工作区任务有变化" } : {};
  }
  if (request.kind === "command" && request.id === "propose") {
    if (!allowed("tasks.create")) return { text: "请授予创建任务权限。" };
    const title = request.input.trim();
    if (!title || title.length > 160 || /[\t\r\n\u2028\u2029]/.test(title)) return { text: "请输入 1 至 160 个字符的单行任务标题。" };
    return { text: "请确认是否创建任务", task: { title } };
  }
  if (!allowed("tasks.read")) return { text: "请授予读取任务权限。" };
  const tasks = request.tasks || [];
  if (!tasks.length) return { text: "暂无任务" };
  return { view: {
    title: "任务摘要（展示前 " + Math.min(tasks.length, 8) + " 项）",
    rows: tasks.slice(0, 8).map(task => ({
      label: ({ todo: "待办", doing: "进行中", review: "待审阅", done: "完成" })[task.column] || "任务",
      value: task.title.slice(0, 480).replace(/[\ud800-\udbff]$/, "") || "无标题"
    }))
  } };
}
