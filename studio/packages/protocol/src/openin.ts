import type { Id } from "./entities.js";

// Files outside Studio (stage 12, S12-0): open one in an editor or the file manager, and read one for a quick look.
// Paths are absolute, or relative to a project when `workspaceId` is given.

/** Where a file opens: VS Code (at a line), the file manager with it selected, or its default program. */
export type OpenInApp = "vscode" | "explorer" | "default";

export interface OpenInApps {
  /** VS Code was found on this machine (registry App Paths, its usual install folders, or `code` on PATH). */
  vscode: boolean;
}

export interface OpenInRequest {
  path: string;
  workspaceId?: Id;
  app: OpenInApp;
  /** 1-based; VS Code only. */
  line?: number;
  column?: number;
}

export interface OpenInResult {
  app: OpenInApp;
  /** The absolute path that was opened. */
  path: string;
  /** Test runs record the launch instead of starting a program. */
  dryRun: boolean;
}

export interface GitEditor {
  name: string;
  path: string;
}

/** Installed clients are candidates, not proof of which client the person normally uses. */
export interface GitEditorState {
  /** null selects the first detected client. */
  configuredPath: string | null;
  detected: GitEditor[];
  selected: GitEditor | null;
}

export interface GitEditorOpenResult {
  /** The repository or worktree root, including when the project is a subfolder. */
  path: string;
  editor: string;
  dryRun: boolean;
}

/** Largest file a quick look reads. */
export const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;

/** Local HTML rendering can load larger pages with embedded assets. */
export const MAX_HTML_PREVIEW_BYTES = 10 * 1024 * 1024;

/** A file read for a quick look. `text` is absent when the file is binary or too large. */
export interface TextFile {
  /** The absolute path. */
  path: string;
  size: number;
  modifiedAt: string;
  text?: string;
  binary?: boolean;
  tooLarge?: boolean;
}

/** Image types `GET /api/fs/raw` serves (for previews), by lowercase extension. */
export const PREVIEW_IMAGE_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

/** Video containers the file preview hands to Electron's media player. */
export const PREVIEW_VIDEO_TYPES: Readonly<Record<string, string>> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
};

/**
 * 页面旁边的文件 (2026-11-06): what an HTML page shown in the viewer may load from beside it — its stylesheets, scripts,
 * pictures and fonts (the user: DSH's pages keep their CSS next to them) — by lowercase extension. Served by
 * `GET /api/fs/page/<key>/<rel>` here, and for a remote task's page by `/api/remote/files/<key>/<rel>`.
 */
export const PAGE_ASSET_TYPES: Readonly<Record<string, string>> = {
  ...PREVIEW_IMAGE_TYPES,
  ".avif": "image/avif",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

/**
 * Where a page's neighbours are served (POST /api/fs/page): `/api/fs/page/<key>/` stands for `root` — the project the
 * page is in, else its own folder — and `dir` is the page's folder under it ("" or "a/b/"), so `<base href>` is
 * `<Host>/api/fs/page/<key>/<dir>` with each part of `dir` escaped.
 */
export interface PageBase {
  key: string;
  dir: string;
}

// ---- Host routes (declared here, part of api.ts's HostRoutes) --------------------------------------------------

/** Files outside Studio (stage 12, S12-0): open in an editor or the file manager, quick looks. */
export interface OpenInRoutes {
  "GET /api/git-editor": { req: void; res: GitEditorState };
  "PUT /api/git-editor": { req: { path: string | null }; res: GitEditorState };
  "POST /api/workspaces/:id/git/open": { req: void; res: GitEditorOpenResult };
  /** Which editors this machine has. */
  "GET /api/open-in/apps": { req: void; res: OpenInApps };
  /** Opens an existing file or folder (404 when it does not exist). */
  "POST /api/open-in": { req: OpenInRequest; res: OpenInResult };
  /** Reads a text file for a quick look: `?path=` (absolute, or relative with `?workspaceId=`). Local HTML rendering opts in with `?preview=html`. */
  "GET /api/fs/text": { req: void; res: TextFile };
  /** An image or video file for previews; videos support byte ranges. Also takes `?token=`. */
  "GET /api/fs/raw": { req: void; res: Blob };
  /**
   * 页面旁边的文件 (2026-11-06): the key an HTML page's stylesheets, scripts, pictures and fonts are served under
   * (`GET /api/fs/page/<key>/<rel>`, open: a <link> or <img> sends no token, and <base> drops a query). Per Host run.
   */
  "POST /api/fs/page": { req: { path: string; workspaceId?: Id }; res: PageBase };
}
