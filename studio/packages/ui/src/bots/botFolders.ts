import { sanitizeFolders, type BotFolder, type BotFolderChange } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { sharedLive } from "../host/shared.js";
import { readStoredJson, writeStored } from "../lib/stored.js";
import { showToast } from "../lib/toast.js";

export { BOT_FOLDER_COLORS, createBotFolder, folderOfBot, moveBotToFolder, removeBotFolder, sanitizeFolders, updateBotFolder, type BotFolder } from "@amo-studio/protocol";

const BOT_FOLDERS_KEY = "amo.bots.folders";

const useFolderList = sharedLive<BotFolder[]>((link) => ({
  load: async () => {
    const legacy = sanitizeFolders(readStoredJson(BOT_FOLDERS_KEY));
    if (!legacy.length) return call(link, "GET /api/bot-folders");
    // Keep the local copy until Host has acknowledged the import, including after a lost response.
    const folders = await call(link, "POST /api/bot-folders", {}, { action: "import", folders: legacy });
    writeStored(BOT_FOLDERS_KEY, null);
    return folders;
  },
  reloadOn: event => event.type === "bot-folders.changed" || event.type === "bots.changed" || event.type === "data.purged",
  onError: () => showToast({ text: "未能读取机器人文件夹，请检查后台版本或连接。", error: true }),
}));

export function useBotFolders(link: HostLink) {
  const folders = useFolderList(link) ?? [];
  async function commit(change: BotFolderChange, message?: string) {
    try {
      await call(link, "POST /api/bot-folders", {}, change);
      if (message) showToast({ text: message });
    } catch (error) {
      showToast({ text: error instanceof Error ? error.message : "未能保存机器人文件夹。", error: true });
    }
  }
  return {
    folders,
    create: (input: { name: string; color?: string; botIds?: string[] }, message: string) => commit({ action: "create", ...input }, message),
    update: (expected: BotFolder, data: { name: string; color: string; botIds: string[] }, message: string) =>
      commit({ action: "update", id: expected.id, expected, ...data }, message),
    remove: (id: string, message: string) => commit({ action: "remove", id }, message),
    moveBot: (botId: string, folderId: string | null, message: string) => commit({ action: "move", botId, folderId }, message),
    toggleCollapsed: (id: string) => commit({ action: "toggle", id }),
  };
}
