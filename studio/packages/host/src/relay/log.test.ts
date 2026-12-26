import { describe, expect, it } from "vitest";
import { formatRelayLog, sanitizeRelayLog } from "./log.js";

describe("relay log sanitization", () => {
  it("redacts configured secrets and common credential patterns while keeping exit details", () => {
    const raw = "app-server down (codex-default): exited with code 101: thread 'main' panicked\nAuthorization: Bearer eyJhbGciOi.secret-val api_key=my-secret-123 sk-proj-abcdef123456 token=host-tok-999";
    const out = sanitizeRelayLog(raw, ["host-tok-999", "my-secret-123"]);
    expect(out).toContain("app-server down (codex-default): exited with code 101: thread 'main' panicked");
    expect(out).not.toContain("eyJhbGciOi.secret-val");
    expect(out).not.toContain("my-secret-123");
    expect(out).not.toContain("sk-proj-abcdef123456");
    expect(out).not.toContain("host-tok-999");
    expect(out).not.toContain("\n");
  });

  it("caps long stderr lines and formats with a local timestamp prefix", () => {
    const line = formatRelayLog("x".repeat(500), [], new Date("2026-12-26T08:12:42.000Z"));
    expect(line).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[AMO relay\] x+\.\.\.$/);
    expect(line.length).toBeLessThanOrEqual(400);
  });
});
