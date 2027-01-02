import { workbenchEntries, type EntrySettings, type WorkbenchEntry } from "../shell/entries.js";
import { IconAgent, IconEnvironment, IconPlan, IconShield, IconTerminal } from "../chat/icons.js";
import { moduleEntries } from "../modules/index.js";
import { internalPluginPages } from "../modules/internalPlugins.js";
import { uniqueEntries } from "../modules/registry.js";
import type { StudioSettings } from "@amo-studio/protocol";

export type SettingsAvailability = EntrySettings & Pick<StudioSettings, "internalPlugins">;

export function isPluginSettingsPage(page: SettingsTargetPage) {
  return page !== "internal-plugins" && page !== "external-plugins" && "availableWhen" in pageMeta(page);
}

export const GROUPS = [
  { id: "general", label: "使用偏好", icon: IconPlan },
  { id: "models", label: "模型与会话", icon: IconAgent },
  { id: "advanced", label: "项目与权限", icon: IconShield },
  { id: "tools", label: "工具与自动化", icon: IconTerminal },
  { id: "maintenance", label: "系统与数据", icon: IconEnvironment },
] as const;
export type SettingsGroup = (typeof GROUPS)[number]["id"];
export type SettingsLayout = "form" | "wide" | "split" | "stats" | "editor";

/** Stable page ids keep links from the rest of Studio opening the right group. */
export const PAGES = uniqueEntries([
  { id: "ui", group: "general", layout: "form", label: "通知与侧边栏", keywords: "界面 通用 消息 声音 铃声 收件箱 运行中 分组" },
  { id: "chat", group: "general", layout: "form", label: "对话与快捷键", keywords: "默认执行权限 自动放宽 主控读写权限 只读 需要审批 完全访问 执行清单 计划 规划 不使用 智能规划 强制规划 进度 多步任务 plan update_plan todo 界面 输入 发送 工作步骤 建议 Enter 回车 换行 排队 插话 待办" },
  { id: "appearance", group: "general", layout: "editor", label: "外观皮肤", keywords: "HDR 亮度 scRGB 皮肤 Focus 桌宠 工作状态 小人 动画 主题 深色 浅色 外观 配色 颜色 主色 底色 侧栏 画布 状态色 机器人状态 分段环 壁纸 背景 光晕 点阵 毛玻璃 投影 边框 字体 字号 行距 对比度 链接 气泡 代码块 圆角 密度 动效 CSS 导入 导出" },
  { id: "scratchpad", group: "general", layout: "form", label: "便签", keywords: "随手记 快捷键" },
  { id: "models", group: "models", layout: "split", label: "模型与渠道", keywords: "渠道 Claude GPT Codex DeepSeek Pi Antigravity 登录 账号 密钥 API Key 常用预设 型号 排序 隐藏 压缩 Fast 持续模式 Goal 目标" },
  { id: "routing", group: "models", layout: "wide", label: "模型分工", keywords: "分配模型 主控派工组 子会话 子对话 默认 Fast 思考强度 主控 派工 分组 行为池 模型 路由 合作 精密思考 codex AI生成" },
  { id: "topic-memory", group: "models", layout: "form", label: "专题记忆", keywords: "增量 记忆 整理 自动 间隔 频率 分钟 型号 渠道 模型 本机保留原文 待分类 Codex Claude" },
  { id: "prompt-templates", group: "models", layout: "wide", label: "提示词模板", keywords: "提示词 模板 prompt template 常用 新建 编辑 全局 项目" },
  { id: "quota", group: "models", layout: "wide", label: "额度", keywords: "用量 余额 订阅 GPT Claude DeepSeek 左下角" },
  ...internalPluginPages,
  { id: "common", group: "advanced", layout: "form", label: "项目与目录", keywords: "默认 公共 工作 文件夹 访问 权限 沙箱" },
  { id: "worktrees", group: "advanced", layout: "wide", label: "工作树管理", keywords: "Git worktree sparse ReFS 工作树设置 位置 远程分支 子模块 分支命名 前缀 按需检出 完整检出 稀疏工作树 文件组 检出上限 自动清理 释放时间 目录 占用 删除 工单 回收" },
  { id: "safety", group: "advanced", layout: "form", label: "操作确认", keywords: "界面 归档 清理 删除 独立工作树" },
  { id: "git-editor", group: "advanced", layout: "form", label: "Git 编辑器", keywords: "程序 路径 自动 检测 打开方式 Fork Sourcetree" },
  { id: "bots", group: "tools", layout: "split", label: "Bots", keywords: "Bot 机器人 审核员 主聊天 记忆 技能 共有技能 专用技能 插件 启用 团队 模板 链接" },
  { id: "skills", group: "tools", layout: "wide", label: "技能展览", keywords: "技能 Skills Agent 全局 项目 发现 来源 目录 Codex Claude ClawHub skills.sh" },
  { id: "mcp", group: "tools", layout: "wide", label: "MCP", keywords: "服务 工具 stdio HTTP 本机配置" },
  { id: "duty", group: "tools", layout: "wide", label: "值守", keywords: "调度 定时 任务 自动" },
  { id: "devices", group: "tools", layout: "wide", label: "设备连接", keywords: "手机 远程 配对 Android 局域网 电脑" },
  { id: "network", group: "maintenance", layout: "form", label: "网络", keywords: "连接 代理 proxy HTTP SOCKS 连通性" },
  { id: "features", group: "maintenance", layout: "form", label: "功能开关", keywords: "开关 命令行 Windows 适配 确认 自动发送" },
  { id: "experimental", group: "maintenance", layout: "form", label: "测试功能", keywords: "实验 开关 开发 界面 dev UI" },
  { id: "data", group: "maintenance", layout: "wide", label: "数据管理", keywords: "归档 恢复 删除 清理 自动删除 保留天数" },
  { id: "plugins", group: null, layout: "wide", label: "插件管理", keywords: "内部插件 外部插件 本地 JSON 插件包 安装 卸载 启用 停用 授权 权限 自动刷新 会话用量工具 升级 回退 命令 侧栏 面板" },
  ...moduleEntries.settings,
  { id: "maintenance", group: null, layout: "wide", label: "环境与维护", keywords: "环境与维护 运行环境 运行方式 终端 CLI 安装 Claude Codex Pi 工具版本 工具检查 更新 检查更新 版本号 便携版 AMO Studio 平台 打包 分发 一键发布 版本发布 发布记录 发布进度 发布日志 失败日志 ZIP 稳定 测试 通道 GitHub Releases" },
] as const satisfies readonly { id: string; enabledBy?: WorkbenchEntry; availableWhen?(settings: SettingsAvailability | null): boolean; group: SettingsGroup | null; layout: SettingsLayout; label: string; keywords: string }[], page => page.id);
export type SettingsPage = (typeof PAGES)[number]["id"];

export const pageMeta = (page: SettingsPage) => PAGES.find((p) => p.id === page)!;

/** Find a matching keyword badge when a search hits a page's keywords rather than its title. */
export function matchedKeyword(page: (typeof PAGES)[number], terms: readonly string[]): string | null {
  if (!terms.length) return null;
  const titleLower = page.label.toLowerCase();
  if (terms.every((t) => titleLower.includes(t))) return null;
  const tokens = page.keywords.split(/\s+/);
  return tokens.find((k) => terms.some((t) => k.toLowerCase().includes(t))) ?? null;
}

export function pageAvailable(page: SettingsTargetPage, settings: SettingsAvailability | null) {
  if (page === "internal-plugins" || page === "external-plugins") return true;
  const meta = pageMeta(page);
  if ("availableWhen" in meta) return meta.availableWhen(settings);
  return !("enabledBy" in meta) || workbenchEntries(settings)[meta.enabledBy];
}

// Labels match SettingField, so results can focus the associated control after navigation.
const fields: Partial<Record<SettingsPage, Record<string, string>>> = {
  ui: { 应用内通知: "消息 提醒", 提示音: "声音 铃声", "顶栏「进行中」与折叠栏动态": "顶栏 侧边栏 进行中 收件箱" },
  chat: { 发送与开始快捷键: "输入 回车 Enter 换行", 后续消息处理方式: "排队 插话", 放进待办快捷键: "待办", 工作步骤展示: "简洁 详细", 发送后跳到最新: "滚动", 建议的下一句: "预测", 执行清单: "计划 规划 不使用 智能规划 强制规划 进度 多步任务 plan update_plan todo", 子代理协作: "仅按要求 主动协作 子会话 只读助手上限 助手数量 自动派工 并行 并发 分工 subagent sub-agent session_start" },
  safety: { 归档确认: "", 清理与删除确认: "" },
  appearance: { "HDR 显示（scRGB）": "亮度" },
  network: { 连接方式: "代理 proxy" },
  common: { 公共工作目录: "", 选择项目起始目录: "默认路径" },
};

export function matchingFields(id: SettingsPage, terms: readonly string[]) {
  if (!terms.length) return [];
  const meta = pageMeta(id);
  const context = (GROUPS.find(g => g.id === meta.group)?.label + " " + meta.label).toLowerCase();
  return Object.entries(fields[id] ?? {}).filter(([label, aliases]) => {
    // Keep the existing single-word shortcut to the network proxy.
    if (label === "子代理协作" && terms.length === 1 && terms[0] === "代理") return false;
    const text = (label + " " + aliases).toLowerCase();
    return terms.some(t => text.includes(t)) && terms.every(t => text.includes(t) || context.includes(t));
  }).map(([label]) => label);
}

export function settingsPages(terms: readonly string[], settings: SettingsAvailability | null = {}) {
  return PAGES.filter(p => {
    if (!pageAvailable(p.id, settings)) return false;
    const hidden = p.id === "plugins" ? settings?.internalPlugins?.filter(plugin => !plugin.enabled || !plugin.installed).map(plugin => plugin.name).join(" ") : "";
    const text = [GROUPS.find(g => g.id === p.group)?.label, p.label, p.keywords, hidden].join(" ").toLowerCase();
    return terms.every(term => text.includes(term)) || matchingFields(p.id, terms).length > 0;
  });
}

export type PluginFilter = "all" | "internal-plugins" | "external-plugins";
export type SettingsTargetPage = SettingsPage | Exclude<PluginFilter, "all">;

export const pinnedPages = PAGES.filter(p => p.group === null);
