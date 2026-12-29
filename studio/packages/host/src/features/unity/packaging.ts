import { HostError } from "../../core/shared.js";
import { withoutComments } from "../../core/unity-declaration.js";

// Inspect the whole entry file, including setup and local helpers. An EditMode
// test can build content and rewrite Assets even when its name only says Verify.
export const packagingMethods = [
  "BuildPlayerContent", "CleanPlayerContent", "BuildContentUpdate", "BuildAssetBundles",
  "BuildAssetBundle", "BuildAssetBundleExplicitAssetNames", "BuildStreamedSceneAssetBundle", "BuildPlayer",
];
const buildCall = new RegExp("\\b(" + packagingMethods.join("|") + ")\\s*\\(", "g");

export function checkBackgroundSource(source: string, path: string) {
  const code = withoutComments(source);
  // Game tests can also have a BuildPlayer helper for creating a character.
  const call = [...code.matchAll(buildCall)].find(match =>
    match[1] !== "BuildPlayer" || /\b(?:BuildPipeline|BuildPlayerOptions|BuildPlayerWindow)\b/.test(code));
  if (call) throw new HostError("conflict",
    "打包验证只允许在前台进行。后台已拦截 " + call[1] + "（" + path + "）。请在已打开的原工程用 unity_editor_slot 申请已有的 EditMode 用例。前台不可用时停止，不要改用后台。普通测试请与打包代码分文件。");
}
