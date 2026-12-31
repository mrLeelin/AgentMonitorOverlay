import { expect, it } from "vitest";
import { BOT_MASCOT_IDS, PICKABLE_BOT_MASCOT_IDS, botMascotAvatar, botMascotId } from "@amo-studio/protocol";
import { botAvatarSrc, botMascotUrl, randomBotMascot } from "./BotAvatar.js";

it("shuffles to a different pickable mascot", () => {
  expect(randomBotMascot(null, () => 0)).toBe("mascot:M201");
  expect(randomBotMascot("mascot:M201", () => 0)).toBe("mascot:M202");
  expect(randomBotMascot(null, () => 16.5 / 65)).toBe("mascot:A1");
  expect(randomBotMascot("mascot:A1", () => 16.5 / 64)).toBe("mascot:B1");
  expect(randomBotMascot(null, () => 0.9999)).toBe("mascot:V130");
  for (let i = 0; i < 50; i++) expect(randomBotMascot("mascot:H2")).not.toMatch(/H2|S2/);
});

it("keeps mascot IDs unique, round-trippable and compatible with retired avatars", () => {
  expect(new Set(BOT_MASCOT_IDS).size).toBe(BOT_MASCOT_IDS.length);
  expect(PICKABLE_BOT_MASCOT_IDS).toHaveLength(65);
  expect(PICKABLE_BOT_MASCOT_IDS).not.toContain("S2");
  for (const id of BOT_MASCOT_IDS) expect(botMascotId(botMascotAvatar(id))).toBe(id);
  expect(botAvatarSrc("mascot:S2")).toBe(botMascotUrl("S2"));
});

it("resolves every mascot to its bundled picture", () => {
  for (const id of BOT_MASCOT_IDS) expect(botMascotUrl(id)).toMatch(new RegExp(`${id}.*\\.${id.startsWith("V") ? "webp" : "svg"}`));
  expect(botAvatarSrc("mascot:A1")).toBe(botMascotUrl("A1"));
});

it("keeps uploads as they are and falls back to the default face otherwise", () => {
  const upload = "data:image/png;base64,iVBORw0KGgo=";
  expect(botAvatarSrc(upload)).toBe(upload);
  expect(botAvatarSrc(null)).toBeNull();
  expect(botAvatarSrc(undefined)).toBeNull();
  expect(botAvatarSrc("mascot:Z9")).toBeNull();
});
