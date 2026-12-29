import { useCallback, useEffect, useState } from "react";
import { readStoredJson, writeStoredJson } from "../lib/stored.js";

export const BOT_FOLDERS_KEY = "amo.bots.folders";
const SYNC_EVENT = "amo:bot-folders-changed";

export const BOT_FOLDER_COLORS = [
  { id: "indigo", hex: "#6366f1", label: "靛蓝" },
  { id: "sky", hex: "#0ea5e9", label: "天蓝" },
  { id: "violet", hex: "#8b5cf6", label: "紫罗兰" },
  { id: "emerald", hex: "#10b981", label: "翠绿" },
  { id: "amber", hex: "#f59e0b", label: "琥珀" },
  { id: "pink", hex: "#ec4899", label: "玫粉" },
  { id: "teal", hex: "#14b8a6", label: "青碧" },
  { id: "orange", hex: "#f97316", label: "暖橙" },
] as const;

export interface BotFolder {
  id: string;
  name: string;
  color: string;
  botIds: string[];
  collapsed?: boolean;
}

function normalizeFolder(raw: unknown): BotFolder | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : "";
  const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : "";
  if (!id || !name) return null;
  const color = typeof item.color === "string" && item.color.trim() ? item.color.trim() : BOT_FOLDER_COLORS[0].hex;
  const botIds = Array.isArray(item.botIds)
    ? [...new Set(item.botIds.filter((value): value is string => typeof value === "string" && value.length > 0))]
    : [];
  return { id, name, color, botIds, ...(item.collapsed === true ? { collapsed: true } : {}) };
}

export function sanitizeFolders(raw: unknown): BotFolder[] {
  if (!Array.isArray(raw)) return [];
  const seenFolders = new Set<string>();
  const assignedBots = new Set<string>();
  const out: BotFolder[] = [];
  for (const entry of raw) {
    const folder = normalizeFolder(entry);
    if (!folder || seenFolders.has(folder.id)) continue;
    seenFolders.add(folder.id);
    const botIds = folder.botIds.filter((id) => {
      if (assignedBots.has(id)) return false;
      assignedBots.add(id);
      return true;
    });
    out.push({ ...folder, botIds });
  }
  return out;
}

export function readBotFolders(): BotFolder[] {
  return sanitizeFolders(readStoredJson(BOT_FOLDERS_KEY));
}

export function writeBotFolders(folders: readonly BotFolder[]): BotFolder[] {
  const next = sanitizeFolders(folders);
  writeStoredJson(BOT_FOLDERS_KEY, next);
  try {
    window.dispatchEvent(new CustomEvent(SYNC_EVENT));
  } catch { /* non-browser test env */ }
  return next;
}

export function createBotFolder(
  folders: readonly BotFolder[],
  input: { name: string; color?: string; botIds?: readonly string[]; id?: string },
): BotFolder[] {
  const name = input.name.trim();
  if (!name) return [...folders];
  const color = input.color?.trim() || BOT_FOLDER_COLORS[folders.length % BOT_FOLDER_COLORS.length]!.hex;
  const id = input.id?.trim() || `bf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const incoming = new Set((input.botIds ?? []).filter(Boolean));
  const cleaned = folders.map((folder) => ({
    ...folder,
    botIds: folder.botIds.filter((botId) => !incoming.has(botId)),
  }));
  return sanitizeFolders([...cleaned, { id, name, color, botIds: [...incoming] }]);
}

export function updateBotFolder(
  folders: readonly BotFolder[],
  id: string,
  patch: { name?: string; color?: string; botIds?: readonly string[]; collapsed?: boolean },
): BotFolder[] {
  const hasBotPatch = patch.botIds !== undefined;
  const incoming = hasBotPatch ? new Set(patch.botIds!.filter(Boolean)) : null;
  return sanitizeFolders(folders.map((folder) => {
    if (folder.id === id) {
      const nextName = patch.name !== undefined ? patch.name.trim() || folder.name : folder.name;
      return {
        ...folder,
        name: nextName,
        color: patch.color !== undefined ? patch.color : folder.color,
        botIds: incoming ? [...incoming] : folder.botIds,
        collapsed: patch.collapsed !== undefined ? patch.collapsed : folder.collapsed,
      };
    }
    if (!incoming) return folder;
    return { ...folder, botIds: folder.botIds.filter((botId) => !incoming.has(botId)) };
  }));
}

export function removeBotFolder(folders: readonly BotFolder[], id: string): BotFolder[] {
  return folders.filter((folder) => folder.id !== id);
}

/** Move a bot into a folder (or back to top level when targetFolderId is null). */
export function moveBotToFolder(
  folders: readonly BotFolder[],
  botId: string,
  targetFolderId: string | null,
): BotFolder[] {
  return folders.map((folder) => {
    const rest = folder.botIds.filter((id) => id !== botId);
    if (targetFolderId && folder.id === targetFolderId) {
      return { ...folder, botIds: [...rest, botId] };
    }
    return rest.length === folder.botIds.length ? folder : { ...folder, botIds: rest };
  });
}

export function folderOfBot(folders: readonly BotFolder[], botId: string): BotFolder | undefined {
  return folders.find((folder) => folder.botIds.includes(botId));
}

export function useBotFolders() {
  const [folders, setFolders] = useState<BotFolder[]>(readBotFolders);

  useEffect(() => {
    const refresh = () => setFolders(readBotFolders());
    const onStorage = (event: StorageEvent) => {
      if (event.key === BOT_FOLDERS_KEY || event.key === null) refresh();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(SYNC_EVENT, refresh);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(SYNC_EVENT, refresh);
    };
  }, []);

  const commit = useCallback((updater: (current: readonly BotFolder[]) => BotFolder[]) => {
    setFolders((current) => writeBotFolders(updater(current)));
  }, []);

  return {
    folders,
    create: useCallback((input: { name: string; color?: string; botIds?: readonly string[] }) => {
      commit((current) => createBotFolder(current, input));
    }, [commit]),
    update: useCallback((id: string, patch: { name?: string; color?: string; botIds?: readonly string[]; collapsed?: boolean }) => {
      commit((current) => updateBotFolder(current, id, patch));
    }, [commit]),
    remove: useCallback((id: string) => {
      commit((current) => removeBotFolder(current, id));
    }, [commit]),
    moveBot: useCallback((botId: string, targetFolderId: string | null) => {
      commit((current) => moveBotToFolder(current, botId, targetFolderId));
    }, [commit]),
    toggleCollapsed: useCallback((id: string) => {
      commit((current) => current.map((folder) => folder.id === id ? { ...folder, collapsed: !folder.collapsed } : folder));
    }, [commit]),
  };
}
