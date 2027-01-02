import { createHash } from "node:crypto";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { splitFileRefItems, type BotAssignment, type ModelProfile, type Workspace } from "@amo-studio/protocol";
import { boundedText, HostError } from "../../core/shared.js";
import { parseTestScope } from "../../store/task-ownership.js";
import { knownImageInput } from "../../runtime/deepseek/vision.js";

export function assignmentFingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function worktreeChoice(raw: { useWorktree?: unknown }) {
  if (raw.useWorktree === undefined) return {};
  if (typeof raw.useWorktree !== "boolean") throw new HostError("bad_request", "请选择原项目目录或独立工作树。");
  return { useWorktree: raw.useWorktree };
}

export function assignmentData(raw: Record<string, unknown>): BotAssignment {
  if (raw.readOnly!==undefined && typeof raw.readOnly!=="boolean") throw new HostError("bad_request","请核对本次只读选项。");
  if (!Array.isArray(raw.attachments) || raw.attachments.some(id => typeof id !== "string") || raw.attachments.length > 10)
    throw new HostError("bad_request", "请检查附件，单次最多交办 10 张图片。");
  return {
    workspaceId: boundedText(raw.workspaceId, "项目编号", 200),
    ...worktreeChoice(raw),
    ...(raw.readOnly===true ? {readOnly:true} : {}),
    ...(raw.testScope !== undefined && { testScope: parseTestScope(raw.testScope) }),
    ...(raw.topicId ? { topicId: boundedText(raw.topicId, "专题编号", 200), linkedProject: raw.linkedProject === true } : {}),
    title: boundedText(raw.title, "标题", 100), text: boundedText(raw.text, "工作要求", 20_000),
    attachments: raw.attachments, operationId: boundedText(raw.operationId, "操作编号", 220),
  };
}

/** Check the actual path, including junctions. Report the position only, never echo a private path to another recipient. */
export function validateMaterials(workspace: Workspace, data: Pick<BotAssignment, "text"> & { attachments?: string[] }, profile: ModelProfile, model: string | null | undefined, available: (id: string) => boolean) {
  if (profile.unavailable || profile.runtime === "remote") throw new HostError("conflict", "当前模型渠道不可用。");
  if (data.attachments?.length && knownImageInput(model || profile.model || "") === false)
    throw new HostError("bad_request", "当前模型不支持直接接收图片，请调整模型或收件人。");
  for (const [i, id] of (data.attachments ?? []).entries()) {
    if (!available(id)) throw new HostError("bad_request", `图 ${i + 1} 已失效，请重新添加。`);
  }
  return splitFileRefItems(data.text).refs.map((ref, i) => {
    try {
      const path = realpathSync(resolve(workspace.path, ref.path));
      const rel = relative(realpathSync(workspace.path), path);
      if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) throw new Error();
      accessSync(path, constants.R_OK);
      const stat = statSync(path);
      if (!stat.isFile() && !stat.isDirectory()) throw new Error();
      return [rel, stat.size, stat.mtimeMs, stat.ino];
    } catch {
      throw new HostError("read_only", `文件 ${i + 1} 不在执行项目内、已失效或不可读，请重新选择。`);
    }
  });
}
