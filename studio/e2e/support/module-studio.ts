import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir, startFakeAppServer } from "@amo-studio/testkit";
import { launchStudio as launch, type Studio } from "./studio.js";

// The scripted ACP fixture calls the real session-bound MCP endpoint. The echo server only supplies chat and choices.
export const moduleReader = process.env.AMO_E2E_MODULE_FIXTURE === "1" ? "dsh-mock" : "codex-mock";

/** Optional offline transport for module tests. Like chat.spec.ts, adopt an existing testkit server.
 * A fresh data directory is mandatory so no local profile, token or thread can be reused. */
export async function launchStudio(options: { env: Record<string, string>; dsh?: boolean }): Promise<Studio> {
  if (process.env.AMO_E2E_MODULE_FIXTURE !== "1") return launch(options);
  const origin = URL.parse(options.env.AMO_STUDIO_TEST_GORILLA_ORIGIN ?? "");
  if (origin?.hostname !== "127.0.0.1" || origin.protocol !== "http:") throw new Error("模块验收只允许本地模拟平台");
  const root = mkdtempSync(join(tmpdir(), "amo-studio-e2e-modules-"));
  const server = await startFakeAppServer({
    defaultProvider: "amo-mock", defaultModel: "mock-model",
    script: ctx => ctx.agentMessage("MOCK: " + ctx.userText),
  });
  try {
    // An idle server without a loaded thread would be replaced on startup.
    server.threads.set("existing", {
      id: "existing", forkedFromId: null, parentThreadId: null, modelProvider: "amo-mock", model: "mock-model", cwd: root,
      sandbox: "read-only", config: {}, approvalPolicy: "on-request", approvalsReviewer: "user", archived: false, turns: [], activeTurn: null,
    });
    const dir = join(root, "data", "codex");
    mkdirSync(join(dir, "codex-tokens"), { recursive: true });
    writeFileSync(join(dir, "codex-servers.json"), JSON.stringify({ "codex-mock": { port: server.port, pid: null } }));
    writeFileSync(join(dir, "codex-tokens", "codex-mock.token"), server.token);
    const studio = await launch({ ...options, dsh: true, root });
    return { ...studio, async close(args) { try { await studio.close(args); } finally { await server.close(); } } };
  } catch (error) {
    await server.close();
    removeTempDir(root);
    throw error;
  }
}
