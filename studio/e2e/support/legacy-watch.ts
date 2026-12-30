import type { Studio } from "./studio.js";

/** Seed a pre-upgrade reminder in launchStudio's isolated renderer. No new subscription UI is available. */
export async function legacyWatch(studio: Studio, botId: string, kind: "session" | "topic", id: string) {
  await studio.page.evaluate(watch => {
    const key = "amo.bots.watches";
    const records = JSON.parse(localStorage.getItem(key) ?? "[]");
    localStorage.setItem(key, JSON.stringify([...records, watch]));
    window.dispatchEvent(new Event(key));
  }, { botId, kind, id });
}
