import { defaultScript } from "@amo-studio/testkit";
import type { StudioSettings } from "@amo-studio/protocol";
import { launchStudio } from "./studio.js";

// An ordinary echo can run without permission. Exercise the real pending approval path in this isolated Host.
export async function launchFocusApproval() {
  const studio = await launchStudio({ mockScript: req => {
    const command = /\[\[shell: (cmd \/c echo [\w-]+)\]\]/.exec(req.lastUserText)?.[1];
    if (!command || req.afterToolOutput) return defaultScript(req);
    const exec = req.tools.includes("exec_command");
    return { kind: "function_call", name: exec ? "exec_command" : "shell_command", arguments: {
      ...(exec ? { cmd: command } : { command }), sandbox_permissions: "require_escalated", justification: "验证 Focus 审批",
    } };
  } });
  try {
    const expected = (await studio.api<StudioSettings>("GET", "/api/settings")).executionPolicy!;
    const value = { ownerBased: true, defaultMode: "standard", projects: [] };
    const { revision } = await studio.api<{revision:string}>("POST", "/api/execution-policy/preview", { value });
    await studio.api("PUT", "/api/execution-policy", { expected, value, revision });
    return studio;
  } catch (e) { await studio.close(); throw e; }
}
