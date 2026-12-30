import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "@playwright/test";
import { firstSession, items } from "./bot-lead-local.js";
import type { Studio } from "./studio.js";

/** Restore the historical mode in a fixture and submit through the original mock session. */
export async function submitLegacyCommission(studio: Studio, taskId: string, payload: object, requireUserReview = false) {
  const session = await firstSession(studio, taskId);
  await expect.poll(async () => (await items(studio, session.id)).some(item => item.type === "agent")).toBe(true);
  const root = realpathSync(studio.root);
  const dbPath = realpathSync(join(studio.dataDir, "studio.db"));
  if (!/^amo-studio-e2e-[a-z0-9]+$/iu.test(relative(realpathSync(tmpdir()), root)) || dbPath !== join(root, "data", "studio.db")) {
    throw new Error("Legacy commission fixtures require an isolated launchStudio database");
  }
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const changed = db.prepare("UPDATE kv SET value = '1', updated_at = ? WHERE key = ? AND value IN ('ordinary', 'chat', '1')")
      .run(new Date().toISOString(), `bots.commission:${taskId}`);
    if (changed.changes !== 1) throw new Error(`Expected one new commission to seed as historical: ${taskId}`);
  } finally { db.close(); }
  if (requireUserReview) await studio.api("PATCH", `/api/tasks/${taskId}/workflow/delivery-mode`, { mode: "strict" });
  await studio.api("POST", `/api/sessions/${session.id}/messages`, {
    purpose: "work", text: `[[mcp: task_submit_result ${JSON.stringify(payload)}]]`,
  });
}
