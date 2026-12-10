import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { BOT_ITEM_COMMENT_LIMIT, BOT_ITEM_LINK_LIMIT, BOT_ITEM_OPEN_LIMIT } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { Store } from "../../store/store.js";
import { BOT_ITEM_MEMORY_MS, BotItems } from "./items.js";

function fixture(run: (items: BotItems, store: Store, changes: () => number) => void) {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-test-bot-items-"));
  const store = new Store(join(root, "studio.db"));
  let changes = 0;
  try { run(new BotItems(store, () => { changes++; }), store, () => changes); }
  finally { store.close(); removeTempDir(root); }
}

const now = Date.parse("2026-12-10T08:00:00.000Z");

it("numbers a Bot's items and moves them under Orca's rules", () => fixture((items, _store, changes) => {
  const first = items.add("bot-a", "s-1", { title: "发布 0.9.18", doneMeans: "测试通道能装上新版本", status: "working", links: ["studio/CHANGELOG.md"] }, now);
  expect(first).toMatchObject({ number: 1, status: "working", version: 1, sessionId: "s-1", links: ["studio/CHANGELOG.md"], comments: [] });
  expect(items.add("bot-a", null, { title: "清理旧分支" }, now).number).toBe(2);
  expect(items.add("bot-b", null, { title: "别的 Bot" }, now).number).toBe(1);
  expect(changes()).toBe(3);
  expect(() => items.add("bot-a", null, { title: "直接等外部", status: "waiting" })).toThrow(/计划中或进行中/);
  expect(() => items.add("bot-a", null, { title: "两行\n标题" })).toThrow(/标题/);

  // Waiting always says what it waits on.
  expect(() => items.set("bot-a", { item: 1, status: "waiting" }, now)).toThrow(/waitNote/);
  expect(() => items.set("bot-a", { item: 1, waitNote: "等 CI" }, now)).toThrow(/只有等外部/);
  const waiting = items.set("bot-a", { item: 1, status: "waiting", waitNote: "等 CI #47 跑完，值守会叫醒我" }, now + 1);
  expect(waiting).toMatchObject({ status: "waiting", waitNote: "等 CI #47 跑完，值守会叫醒我", version: 2 });
  expect(items.set("bot-a", { item: 1, waitNote: "等 CI #48" }, now + 2).waitNote).toBe("等 CI #48");
  // Leaving waiting drops the note; only needs-you asks, and needs-you cannot become waiting.
  expect(() => items.set("bot-a", { item: 1, status: "working", ask: { question: "选哪个？" } }, now)).toThrow(/只有等你决定/);
  const asking = items.set("bot-a", { item: 1, status: "needs_you", ask: { question: "发测试通道还是正式通道？", options: ["测试", "正式", "测试"] } }, now + 3);
  expect(asking.waitNote).toBeUndefined();
  expect(asking.ask).toEqual({ question: "发测试通道还是正式通道？", options: ["测试", "正式"] });
  expect(() => items.set("bot-a", { item: 1, status: "waiting", waitNote: "x" }, now)).toThrow(/等用户决定/);

  // Canceling says why; a closed item changes only once reopened, but can still take a comment.
  expect(() => items.set("bot-a", { item: 2, status: "canceled" }, now)).toThrow(/reason/);
  expect(() => items.set("bot-a", { item: 2, reason: "不做了" }, now)).toThrow(/只有取消/);
  items.set("bot-a", { item: 2, status: "canceled", reason: "分支已经被同事删了" }, now + 4);
  expect(() => items.set("bot-a", { item: 2, title: "改个名" }, now)).toThrow(/重开/);
  expect(items.set("bot-a", { item: 2, comment: "补一句：远端也没了" }, now + 5).comments).toHaveLength(1);
  expect(() => items.set("bot-a", { item: 2, status: "waiting", waitNote: "x" }, now)).toThrow(/只能改回 planned 或 working/);
  const reopened = items.set("bot-a", { item: 2, status: "planned" }, now + 6);
  expect(reopened).toMatchObject({ status: "planned" });
  expect(reopened.reason).toBeUndefined();
  expect(reopened.canceledBy).toBeUndefined();
  expect(() => items.set("bot-a", { item: 2 }, now)).toThrow(/没有要改的内容/);
  expect(() => items.set("bot-a", { item: 9, status: "done" }, now)).toThrow(/不存在/);

  // A version the Bot has not seen is refused instead of overwritten.
  expect(() => items.set("bot-a", { item: 2, status: "working", expectedVersion: 1 }, now)).toThrow(/已经被改过/);
  expect(items.set("bot-a", { item: 2, status: "working", expectedVersion: reopened.version }, now + 7).status).toBe("working");

  // Links merge up to the limit.
  const many = Array.from({ length: BOT_ITEM_LINK_LIMIT + 1 }, (_, index) => `https://example.com/${index}`);
  expect(() => items.set("bot-a", { item: 2, links: many }, now)).toThrow(/最多/);
  expect(items.set("bot-a", { item: 2, links: ["studio/CHANGELOG.md", "studio/CHANGELOG.md"] }, now + 8).links).toEqual(["studio/CHANGELOG.md"]);
  // Web links and project paths only, Windows paths included.
  expect(() => items.set("bot-a", { item: 2, links: ["javascript:alert(1)"] }, now)).toThrow(/http\(s\)/);
  expect(() => items.add("bot-a", null, { title: "x", links: ["file:///C:/secret"] }, now)).toThrow(/http\(s\)/);
  expect(items.set("bot-a", { item: 2, links: ["C:\\Project\\notes.md", "HTTPS://example.com/a"] }, now + 9).links).toHaveLength(3);

  // Over the comment limit the Bot's own oldest notes go first; the person's answer stays.
  items.set("bot-a", { item: 1, status: "working" }, now + 10);
  const answered = items.add("bot-a", null, { title: "要用户定", status: "working" }, now);
  items.set("bot-a", { item: answered.number, status: "needs_you", ask: { question: "要不要？" } }, now + 11);
  items.answer("bot-a", answered.id, "要", now + 12);
  for (let index = 0; index < BOT_ITEM_COMMENT_LIMIT + 5; index++) items.set("bot-a", { item: answered.number, comment: `进展 ${index}` }, now + 13 + index);
  const comments = items.list("bot-a", now).find((item) => item.id === answered.id)!.comments;
  expect(comments).toHaveLength(BOT_ITEM_COMMENT_LIMIT);
  expect(comments[0]).toMatchObject({ by: "person", text: "要" });
  expect(comments.at(-1)!.text).toBe(`进展 ${BOT_ITEM_COMMENT_LIMIT + 4}`);

  // Needs-you first on the list.
  items.set("bot-a", { item: 2, status: "needs_you", ask: { question: "还要清理吗？" } }, now + 100);
  expect(items.list("bot-a")[0]!.number).toBe(2);
}));

it("lets the person answer, comment, close and reopen, and keeps a person's cancel closed for the Bot", () => fixture((items) => {
  items.add("bot-a", "s-1", { title: "选发布通道", status: "working" }, now);
  expect(() => items.answerable("bot-a", "1", { text: "测试" })).toThrow(/不在等你回答/);
  expect(() => items.set("bot-a", { item: 1, status: "needs_you" }, now)).toThrow(/要带 ask/);
  items.set("bot-a", { item: 1, status: "needs_you", ask: { question: "发哪个通道？", options: ["测试", "正式"] } }, now + 1);
  // Checking an answer writes nothing: the item still waits until the Bot has been sent it.
  const checked = items.answerable("bot-a", "#1", { text: "先发测试通道" });
  expect(checked.text).toBe("先发测试通道");
  expect(() => items.answerable("bot-a", "#1", { text: "x", expectedVersion: 1 })).toThrow(/已经被改过/);
  expect(items.list("bot-a")[0]!.status).toBe("needs_you");
  const item = items.answer("bot-a", checked.item.id, checked.text, now + 2);
  expect(item).toMatchObject({ status: "working", comments: [{ by: "person", text: "先发测试通道" }] });
  expect(item.ask).toBeUndefined();
  // The same answer recorded twice (two clicks racing) is kept once.
  expect(items.answer("bot-a", item.id, "先发测试通道", now + 3).comments).toHaveLength(1);

  expect(items.note("bot-a", item.id, { text: "顺便看一下更新说明" }, now + 3).comments.at(-1)).toMatchObject({ by: "person", text: "顺便看一下更新说明" });
  expect(() => items.setStatus("bot-a", item.id, { status: "waiting" }, now)).toThrow(/由 Bot 设置/);
  expect(() => items.setStatus("bot-a", item.id, { status: "working" }, now)).toThrow(/已经是进行中/);
  const canceled = items.setStatus("bot-a", item.id, { status: "canceled" }, now + 4);
  expect(canceled).toMatchObject({ status: "canceled", canceledBy: "person" });
  expect(() => items.set("bot-a", { item: 1, status: "working" }, now)).toThrow(/用户取消的/);
  // The person may reopen what they canceled.
  expect(items.setStatus("bot-a", item.id, { status: "planned" }, now + 5)).toMatchObject({ status: "planned" });
  expect(items.setStatus("bot-a", item.id, { status: "done" }, now + 6).status).toBe("done");
}));

it("caps open items, forgets closed ones after two weeks and leaves a damaged record alone", () => fixture((items, store) => {
  for (let index = 0; index < BOT_ITEM_OPEN_LIMIT; index++) items.add("bot-a", null, { title: `事项 ${index}` }, now);
  expect(() => items.add("bot-a", null, { title: "再来一个" }, now)).toThrow(/没结束的事项/);
  items.set("bot-a", { item: 1, status: "done" }, now);
  // A reopen also needs room.
  items.add("bot-a", null, { title: "补上一个" }, now);
  expect(() => items.set("bot-a", { item: 1, status: "working" }, now)).toThrow(/没结束的事项/);
  expect(items.list("bot-a", now).some((item) => item.number === 1)).toBe(true);
  // A late comment on a closed item does not extend how long it is kept.
  items.set("bot-a", { item: 1, comment: "晚点补一句" }, now + BOT_ITEM_MEMORY_MS - 10);
  expect(items.list("bot-a", now + BOT_ITEM_MEMORY_MS).some((item) => item.number === 1)).toBe(false);
  items.set("bot-a", { item: 2, status: "done" }, now + BOT_ITEM_MEMORY_MS + 1);
  expect(items.list("bot-a", now + BOT_ITEM_MEMORY_MS + 1).some((item) => item.number === 1)).toBe(false);
  // Numbers are not reused after an item is forgotten.
  items.set("bot-a", { item: 3, status: "done" }, now + BOT_ITEM_MEMORY_MS + 2);
  expect(items.add("bot-a", null, { title: "新的" }, now + BOT_ITEM_MEMORY_MS + 3).number).toBe(BOT_ITEM_OPEN_LIMIT + 2);

  store.setKv("bots.items:bot-x", "{damaged");
  expect(items.list("bot-x")).toEqual([]);
  expect(() => items.add("bot-x", null, { title: "t" }, now)).toThrow(/损坏/);
  expect(store.getKv("bots.items:bot-x")?.value).toBe("{damaged");
  items.clear("bot-a");
  expect(items.list("bot-a")).toEqual([]);
}));
