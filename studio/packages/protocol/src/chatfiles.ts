import type { Id } from "./entities.js";

// Files named in a conversation (stage 12, S12-C): a reply's inline code and links, tool rows, file chips. The UI only
// turns a name into a link when the file exists, so it asks the Host which of the names do, in batches.

/** Most paths one `POST /api/fs/exists` checks. */
export const MAX_EXISTS_PATHS = 200;

export const MAX_EXISTS_COMMITS = 20;

// The delivery card and the Markdown reader must agree on labels and destinations,
// including angle brackets around Windows paths containing spaces or parentheses.
export const MARKDOWN_LINK = /(!?)\[(?<linkLabel>[^\]]*)\]\((?:<(?<angleTarget>[^<>\r\n]+)>|(?<linkTarget>[^)<>\s]+))\)/;
export const CHAT_IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;

/** For img elements only. Never navigate to a data URI or pass it to the file resolver. */
export function embeddedRaster(src: string) {
  return src.length <= 8 * 1024 * 1024 && /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp);base64,[a-z0-9+/]+={0,2}$/i.test(src);
}

export interface FsExistsRequest {
  commits?: string[];
  /** As written: absolute, `file://…`, or relative to `cwd` (else to the project `workspaceId`). */
  paths: string[];
  workspaceId?: Id;
  /** An absolute folder relative paths start from (a tool call's working directory); default the project folder. */
  cwd?: string;
}

/** A path that exists: where it resolved to, and whether it is a folder. */
export interface ExistingPath {
  path: string;
  dir: boolean;
}

export interface FsExistsResult {
  commits?: Record<string, boolean>;
  /** Every asked path, as written: what it resolved to, or null when there is nothing there (or it cannot be told). */
  found: Record<string, ExistingPath | null>;
}

// ---- Host routes (declared here, part of api.ts's HostRoutes) --------------------------------------------------

/** Files named in a conversation (stage 12, S12-C): which exist, so only those become links. */
export interface ChatFileRoutes {
  /** Which of the paths exist (at most MAX_EXISTS_PATHS); relative ones resolve against `cwd` or the project. */
  "POST /api/fs/exists": { req: FsExistsRequest; res: FsExistsResult };
}
