import { expect, it, vi } from "vitest";
import { ClaudeRoleInput } from "./role-input.js";

it("waits for the queued card's own model receipt and preserves a newer receipt", () => {
  const input = new ClaudeRoleInput();
  const older = vi.fn(), newer = vi.fn();
  input.attach("first", "older", false, () => ({ text: "old card", received: older }));
  input.lifecycle("older", "queued");
  input.modelStarted({});
  expect(older).not.toHaveBeenCalled();
  input.attach("next", "newer", false, () => ({ text: "new card", received: newer }));
  input.lifecycle("newer", "started");
  expect(newer).not.toHaveBeenCalled();
  input.modelStarted({ user_message_uuid: "newer" });
  expect(newer).toHaveBeenCalledOnce();
  input.lifecycle("older", "started");
  input.modelStarted({ user_message_uuid: "older" });
  expect(older).not.toHaveBeenCalled();
});

it("drops a failed or cancelled attempt and acknowledges a retry by its new UUID", () => {
  const input = new ClaudeRoleInput();
  const received = vi.fn();
  const load = () => ({ text: "current card", received });
  input.attach("first", "failed", true, load);
  input.turnEnded();
  input.attach("waiting", "cancelled", false, load);
  input.lifecycle("cancelled", "cancelled");
  input.modelStarted({ user_message_uuids: ["failed", "cancelled"] });
  expect(received).not.toHaveBeenCalled();
  input.attach("waiting", "retry", false, load);
  input.lifecycle("retry", "started");
  input.modelStarted({});
  expect(received).toHaveBeenCalledOnce();
  expect(input.attach("/compact", "local", true, load)).toBe("/compact");
  input.modelStarted({});
  expect(received).toHaveBeenCalledOnce();
});

it("uses the newest valid receipt when a consumed batch includes an expired message", () => {
  const input = new ClaudeRoleInput();
  const current = vi.fn(), expired = vi.fn();
  input.attach("current", "current", false, () => ({ text: "current", received: current }));
  input.attach("expired", "expired", false, () => ({ text: "expired", received: expired, valid: () => false }));
  input.modelStarted({ user_message_uuids: ["current", "expired"] });
  expect(current).toHaveBeenCalledOnce();
  expect(expired).not.toHaveBeenCalled();
});
