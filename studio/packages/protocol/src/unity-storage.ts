/** A desktop-only inventory. Directory totals are logical bytes, excluding symbolic links and other listed children. */
export type UnityStorageEntry = {
  kind: "plugin" | "runner" | "root" | "framework" | "editor" | "checkout" | "project" | "library" | "evidence" | "assemblies" | "recovery" | "baseline";
  path: string;
  /** Directory opened by the desktop bridge. For a file this is its parent. Missing or unsafe paths cannot be opened. */
  directory?: string;
  projectKey?: string;
  projectName?: string;
  bytes?: number;
  partial?: boolean;
  message?: string;
};

export type UnityStorage = {
  refs?: { volumes: (import("./unity-console.js").UnityRefsVolume & { freeBytes: number })[]; error?: string };
  root: string;
  legacy: boolean;
  entries: UnityStorageEntry[];
  /** Unix milliseconds. */
  checkedAt: number;
  freeBytes?: number;
  scanning?: boolean;
};
