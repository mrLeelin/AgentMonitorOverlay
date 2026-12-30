import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { createBotFolder, folderOfBot, moveBotToFolder, removeBotFolder, sanitizeFolders, updateBotFolder, type BotFolder } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { FeatureHost } from "../../core/feature.js";
import { assertBotsEnabled } from "../botdata/data.js";

const KEY = "bots.folders";
type FolderHost = FeatureHost<"bots">;
const id = z.string().trim().min(1).max(200);
const name = z.string().trim().min(1).max(24);
const color = z.string().regex(/^#[a-f\d]{6}$/iu);
const members = z.array(id);
const folder = z.object({ id, name: z.string().trim().min(1).max(100), color, botIds: members, collapsed: z.boolean().optional() });
const command = z.discriminatedUnion("action", [
  z.object({ action: z.literal("import"), folders: z.array(folder) }),
  z.object({ action: z.literal("create"), name: z.string().trim().min(1).max(100), color: color.optional(), botIds: members.optional() }),
  z.object({ action: z.literal("update"), id, name, color, botIds: members, expected: folder }),
  z.object({ action: z.literal("remove"), id }),
  z.object({ action: z.literal("toggle"), id }),
  z.object({ action: z.literal("move"), botId: id, folderId: id.nullable() }),
]);

export function readFolders(host: FolderHost): { folders: BotFolder[]; imported: boolean } {
  const row = host.store.getKv(KEY);
  if (!row) return { folders: [], imported: false };
  const data = JSON.parse(row.value);
  const known = new Set(host.bots.folderRoster().map(bot => bot.id));
  const folders = sanitizeFolders(data.folders);
  for (const entry of folders) entry.botIds = entry.botIds.filter(id => known.has(id));
  return { folders, imported: data.imported === true };
}

// Apply one operation to the latest Host state. A stale window must never rewrite the entire roster.
export function changeFolders(host: FolderHost, raw: unknown): BotFolder[] {
  const parsed = command.safeParse(raw);
  if (!parsed.success) throw new HostError("bad_request", "请核对机器人文件夹的名称、色标和成员。");
  const input = parsed.data;
  const state = readFolders(host);
  let folders = state.folders;
  const requireFolder = (id: string) => {
    const found = folders.find(f => f.id === id);
    if (!found) throw new HostError("not_found", "文件夹不存在，请刷新后重试。");
    return found;
  };
  if (input.action === "import") {
    if (state.imported) return folders;
    // MCP can run before the first Studio window. Preserve its assignments and merge the old sidebar once.
    const known = new Set(host.bots.folderRoster().map(bot => bot.id));
    const legacy = sanitizeFolders(input.folders);
    for (const entry of legacy) {
      const previous = folders.find(f => f.id === entry.id || f.name === entry.name && !legacy.some(other => other !== entry && other.name === entry.name));
      const extra = entry.botIds.filter(botId => known.has(botId) && !folderOfBot(folders, botId));
      if (previous) previous.botIds.push(...extra);
      else folders.push({ ...entry, botIds: extra });
    }
    state.imported = true;
  } else if (input.action === "move") {
    if (!host.bots.folderRoster().some(bot => bot.id === input.botId)) throw new HostError("not_found", "找不到指定机器人。");
    if (input.folderId !== null) requireFolder(input.folderId);
    if ((folderOfBot(folders, input.botId)?.id ?? null) === input.folderId) return folders;
    folders = moveBotToFolder(folders, input.botId, input.folderId);
  } else if (input.action === "create" || input.action === "update") {
    if (input.botIds?.length) {
      const known = new Set(host.bots.folderRoster().map(bot => bot.id));
      if (input.botIds.some(bot => !known.has(bot))) throw new HostError("bad_request", "成员已变化，请重新选择机器人。");
    }
    if (input.action === "create") folders = createBotFolder(folders, input);
    else {
      if (!isDeepStrictEqual(requireFolder(input.id), input.expected)) throw new HostError("conflict", "文件夹已变化，请重新打开后编辑。");
      folders = updateBotFolder(folders, input.id, input);
    }
  } else {
    const current = requireFolder(input.id);
    folders = input.action === "remove" ? removeBotFolder(folders, input.id) : updateBotFolder(folders, input.id, { collapsed: !current.collapsed });
  }
  host.store.setKv(KEY, JSON.stringify({ ...state, folders }));
  host.publish({ type: "bot-folders.changed" });
  return folders;
}

const key = (value: string) => value.normalize("NFKC").toLowerCase();
function resolve<T extends { id: string; name: string }>(items: T[], ref: string, label: string) {
  const exact = items.find(item => item.id === ref);
  if (exact) return exact;
  const matches = items.filter(item => key(item.name) === key(ref));
  if (matches.length > 1) throw new HostError("conflict", label + "重名，请从 bot_folder_list 选择完整 ID。");
  return matches[0];
}

export function folderTool(host: FolderHost, sessionId: string, action: "list" | "create" | "move", args: Record<string, unknown>) {
  if (!host.bots.canCreateFromSession(sessionId)) throw new HostError("read_only", "只能在本机独立任务的主会话里管理机器人文件夹。");
  assertBotsEnabled(host.store);
  const { folders } = readFolders(host);
  if (action === "create") {
    const existing = resolve(folders, String(args.name), "文件夹");
    if (existing) return { status: "existing", folder: existing };
    return { status: "created", folder: changeFolders(host, { action, name: args.name }).at(-1) };
  }
  const bots = host.bots.folderRoster();
  if (action === "list") return { folders, bots };
  const bot = resolve(bots, String(args.bot), "机器人");
  if (!bot) throw new HostError("not_found", "找不到指定机器人。");
  const target = args.folder === null ? null : resolve(folders, String(args.folder), "文件夹");
  if (target === undefined) throw new HostError("not_found", "找不到指定文件夹，请先创建。");
  const previous = folderOfBot(folders, bot.id)?.id ?? null;
  const folderId = target?.id ?? null;
  changeFolders(host, { action, botId: bot.id, folderId });
  return { status: previous === folderId ? "unchanged" : "moved", bot, folderId, folderName: target?.name ?? null };
}
