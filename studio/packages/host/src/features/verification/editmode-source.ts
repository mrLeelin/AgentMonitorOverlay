import { z } from "zod";
import { HostError } from "../../core/shared.js";

// The source is an explicit Git-root input, never a destination in the user's Unity project.
const file = z.string().max(512).regex(/^UnityTests\/EditMode\/(?:[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\/)*[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.cs$/u)
  .refine(value => !value.split("/").some(part => /^(?:con|prn|aux|nul|(?:com|lpt)[0-9¹²³])(?:\.|$)|\.$/i.test(part)));
const reference = z.string().max(160).regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/).refine(value => !/\.dll$/i.test(value));
export const externalTestSource = z.object({
  file: file.describe("One UTF-8 C# test under UnityTests/EditMode/ relative to the Git root, outside the Unity project inputs."),
  assemblyReferences: z.array(reference).max(32).refine(values => new Set(values.map(v => v.toLowerCase())).size === values.length)
    .optional().describe("Unity assembly names needed by the test, without .dll. No paths or compiler options."),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("Optional exact SHA-256 of the original file bytes returned by precheck."),
}).strict();
export type ExternalTestSource = z.infer<typeof externalTestSource>;

export const personalInputs = {
  businessSource: z.literal("head").optional().describe("Explicitly test committed HEAD only, excluding all workspace edits. Cannot combine with snapshotPaths."),
  testSource: externalTestSource.optional().describe("Personal background EditMode only. Freeze one standalone test independently of business files. Provide its exact C# method name. Defaults to HEAD when snapshotPaths is omitted."),
};

export function validatePersonalInputs(input: { businessSource?: "head"; snapshotPaths?: readonly string[]; testSource?: ExternalTestSource;
  editModeFile?: string; playModeFile?: string; method?: string }, edit: boolean) {
  if (input.businessSource && input.snapshotPaths) throw new HostError("bad_request", "仅验收 HEAD 时不能同时指定 snapshotPaths。");
  if (input.testSource && (!edit || !input.method || input.editModeFile || input.playModeFile))
    throw new HostError("bad_request", "独立 testSource 仅用于 EditMode，请提供完整 C# 方法名，不要同时指定其他测试源码。");
}
