import { readStored } from "../lib/stored.js";
import type { BotMaterial } from "./botSurface.js";

const moods: Record<string, [string, string]> = {
  working: ["⌨", "我还抱着键盘呢！"], help: ["!", "有件事想请你看看"], review: ["✓", "产出已经备好，等你验收"],
  archivable: ["▣", "收好行李，准备归档"], waiting: ["…", "在等发起人的回复"], queued: ["⌛", "马上就轮到我了"],
  unread: ["✉", "我有一条新回复"], idle: ["☕", "刚泡好咖啡，要去哪儿？"],
};
export const toyKey = "amo.bots.playful";
export const playful = () => readStored(toyKey) !== "0" && !matchMedia("(prefers-reduced-motion: reduce)").matches;

export function dragToys(preview: HTMLElement, origin: Element, _single: boolean) {
  const toys = playful();
  const state = origin.getAttribute("data-state") ?? origin.querySelector(".bot-nav-status")?.getAttribute("data-state");
  const mood = state ? moods[state] : undefined;
  const face = preview.firstElementChild as HTMLElement;
  if (mood && toys) face.dataset.mood = mood[0];
  let neighbor: Element | null = null;
  return {
    mood: toys ? mood?.[1] : undefined,
    approach(target: Element | null) {
      if (neighbor === target || !toys) return;
      neighbor?.removeAttribute("data-bot-neighbor");
      neighbor = target;
      if (target && target !== origin) target.setAttribute("data-bot-neighbor", "");
    },
    pack(bag: BotMaterial[]) {
      if (!toys) return;
      const tail = document.createElement("div");
      tail.className = "bot-flight-tail";
      for (const entry of bag.slice(-3)) {
        const card = document.createElement("i");
        card.textContent = entry.title.slice(0, 1);
        tail.append(card);
      }
      face.querySelector(".bot-flight-tail")?.remove();
      face.append(tail);
    },
    end(blackHole: boolean) {
      neighbor?.removeAttribute("data-bot-neighbor");
      if (blackHole && toys) {
        const avatar = origin.querySelector(".bot-avatar");
        avatar?.animate([{ opacity: 0, transform: "translateY(12px) scale(.25)" }, { opacity: .9, transform: "translateY(-3px) rotate(-14deg)" }, { opacity: 1, transform: "none" }], { duration: 550, delay: 400, fill: "backwards" });
        face.animate([{ rotate: "0deg" }, { rotate: "350deg", scale: .05 }], { duration: 190 });
      }
    },
  };
}
