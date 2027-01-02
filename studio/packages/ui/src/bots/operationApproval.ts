// The same one-time authorization must describe the same effect in both chat entry points.
export const operationApproval = {
  commit: { action: "提交", title: "确认本地 Git 提交", context: "提交范围和说明", scope: "只在项目原目录提交指定改动，不推送。" },
  edit: { action: "修改", title: "确认本次修改", context: "文件和修改内容", scope: "仅授权上面列出的修改。" },
  run: { action: "运行", title: "确认本次运行", context: "运行内容和范围", scope: "仅授权本次运行。" },
} as const;
