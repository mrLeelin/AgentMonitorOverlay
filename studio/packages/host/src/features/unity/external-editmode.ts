import { posix } from "node:path";
import type { ExternalTestSource } from "../verification/editmode-source.js";
import { editModeAssembly, projectEditorTest } from "../verification/editor-test.js";
export type { FrozenEditModeSource } from "../verification/editor-test.js";

export function editModeLayout(directory: string, file: string) {
  const assembly = editModeAssembly(file);
  const folder = posix.join(directory, "Assets", "AmoEditMode_" + assembly.slice(-16));
  return { folder, assembly, projectedFile: folder + "/Tests.cs", definition: folder + "/" + assembly + ".asmdef" };
}

export type ProjectionChange = ReturnType<typeof editModeLayout> & { remove: boolean };

export function editModeProjection(directory: string, source: ExternalTestSource, bytes: Buffer) {
  return projectEditorTest(source, bytes, editModeLayout(directory, source.file));
}
