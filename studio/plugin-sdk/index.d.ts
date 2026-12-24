/** Public plugin SDK v1. The file is UTF-8 JSON, never a path or an archive to extract. */
export type ExternalPermission = "storage" | "tasks.read" | "tasks.create" | "notifications.send" | "tools" | "events";
export interface ExternalAction { id: string; label: string; description: string }
export interface ExternalField { id: string; label: string; default: string }
export interface ExternalManifest {
  id: string; name: string; description: string; version: string; apiVersion: 1; entry: "main.js";
  permissions: ExternalPermission[];
  contributes: {
    commands: ExternalAction[];
    tools: ExternalAction[];
    events: "tasks.changed"[];
    settings: ExternalField[];
    sidebar?: { label: string };
  };
}
export interface ExternalPackage { manifest: ExternalManifest; files: { "main.js": string } }
export interface ExternalRequest {
  kind: "command" | "tool" | "panel" | "event"; id: string; input: string;
  settings: Record<string, string>; grants: ExternalPermission[];
  tasks?: { title: string; column: string }[];
  data?: unknown;
}
export interface ExternalView { title: string; rows: { label: string; value: string }[] }
export interface ExternalResult {
  text?: string; view?: ExternalView; data?: unknown; notification?: string;
  task?: { title: string };
}
export type Activate = (request: ExternalRequest) => ExternalResult;
