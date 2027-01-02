import { expect, it, onTestFinished, vi } from "vitest";
import type { ForkOptions } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { gorillaBoardSource } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { InternalPluginManager } from "../../plugins/manager.js";
import { bindPluginManager } from "../../plugins/ports.js";
import { Store } from "../../store/store.js";
import { TeamBoardHost } from "./board.js";
import { buildDeliveryReport } from "./delivery-report.js";
import { GORILLA_BOARD_CREDENTIAL, GORILLA_REPLY_MERGE_MS, GORILLA_UNSURE_REPOST_MS, GorillaTeamBoard, gorillaQuestionComment, gorillaQuestionConfirming, gorillaQuestionReply, gorillaReviewer, type GorillaCardDetail } from "../gorilla/board.js";

const workers = vi.hoisted(() => [] as Array<{
  pid: number | undefined;
  sent: unknown[];
  closed: () => boolean;
}>);
vi.mock("node:child_process", async (importOriginal) => {
  const node = await importOriginal<typeof import("node:child_process")>();
  return {
    ...node,
    fork(file: string, args: string[], options: ForkOptions) {
      const child = node.fork(file, args, options);
      if (args[0] === "gorilla") {
        const send = vi.spyOn(child, "send");
        workers.push({ pid: child.pid, sent: send.mock.calls, closed: () => child.exitCode !== null || child.signalCode !== null });
      }
      return child;
    },
  };
});

const robot = { id: "rb_bot", kind: "robot", name: "AMO 机器人" };
const reviewer = { id: "us_reviewer", kind: "person", name: "策划同学" };
const other = { id: "us_other", kind: "person", name: "路过的同事" };
const question = "机器人需要确认：按钮用哪套配色？\n\n1. 蓝色\n2. 金色";

function card(comments: GorillaCardDetail["comments"], people: Partial<GorillaCardDetail["card"]> = { requester: { id: reviewer.id, name: reviewer.name } }): GorillaCardDetail {
  return {
    card: { id: "cd_1", projectId: "pj_1", key: "#4", title: "活动 UI", role: "doing", assignee: robot, ...people },
    project: { id: "pj_1", name: "看板" },
    comments,
  };
}

const at = (minute: number) => `2026-12-09T04:${String(minute).padStart(2, "0")}:00.000Z`;

const asked = (id: string, text = question, minute = 1) => ({ id: `q-${id}`, author: robot, text: gorillaQuestionComment(text, reviewer.name, id), createdAt: at(minute) });
// Long after every reply in these tests, so the merge wait is over.
const later = Date.parse(at(59));

function boardFixture(readKey: () => string | null = () => "fixture", bound = true) {
  const store = new Store(":memory:");
  const write = vi.fn();
  const host = { store, options: { credentials: { read: vi.fn(readKey), write } } } as unknown as FeatureHost<"tasks" | "attachments">;
  const manager = new InternalPluginManager({ store, changed() {}, refresh() {}, subscribe: () => () => {} });
  const unbind = bound ? bindPluginManager(store, manager) : undefined;
  onTestFinished(async () => {
    unbind?.();
    try { await manager.stop(); }
    finally { store.close(); }
  });
  return { host, gorilla: new GorillaTeamBoard(host), manager, write };
}

function gorillaFetch(reply: (path: string) => Promise<Response> | Response) {
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => reply(new URL(String(url)).pathname));
  onTestFinished(() => fetch.mockRestore());
  return fetch;
}

it("connects after disabling both dependent plugins", async () => {
  let saved = "";
  const { gorilla, manager, write } = boardFixture(() => saved || null);
  write.mockImplementation((_credential, key: string) => { saved = key; });
  await manager.change("orders", { action: "disable" });
  await manager.change("chat", { action: "disable" });
  for (const id of ["orders", "chat"]) {
    expect(manager.list().find((entry) => entry.id === id)).toMatchObject({ installed: true, enabled: false });
  }
  const projects = [{ id: "pj_fixture", name: "项目 A" }];
  const remote = gorillaFetch((path) => path.endsWith("/me") ? Response.json({ robot }) : Response.json({ projects }));
  const key = "gbk_" + "x".repeat(24);
  const identity = { id: robot.id, name: robot.name };
  await expect(gorilla.connect(key)).resolves.toEqual({ robot: identity, projects, error: "" });
  expect(write).toHaveBeenCalledExactlyOnceWith(GORILLA_BOARD_CREDENTIAL, key);
  expect(gorilla.cachedIdentity()).toEqual(identity);
  await expect(gorilla.projects()).resolves.toEqual({ projects });
  expect(remote.mock.calls.map(([, init]) => init?.headers)).toEqual(Array.from({ length: 3 },
    () => expect.objectContaining({ authorization: `Bearer ${key}` })));
});

it("decodes both project listing formats in its worker and sends only project IDs and names", async () => {
  const { gorilla } = boardFixture(() => "fixture-secret");
  const first = [{ id: "pj_example", name: "项目 A" }, { id: "pj_second", name: "项目 B" }];
  const second = [{ id: "pj_other1", name: "另一个项目" }];
  const remote = gorillaFetch(() => Response.json({ projects: first.map((project) => ({ ...project, token: "fixture-extra" })), cookie: "fixture-session" }));
  await expect(gorilla.projects()).resolves.toEqual({ projects: first });
  remote.mockResolvedValueOnce(Response.json(second));
  await expect(gorilla.projects()).resolves.toEqual({ projects: second });
  remote.mockResolvedValueOnce(Response.json({ projects: [{ id: "pj_invalid", name: { secret: "nested" } }] }));
  await expect(gorilla.projects()).rejects.toThrow("无法识别的数据");
  expect(remote.mock.calls[0]?.[1]?.headers).toMatchObject({ authorization: "Bearer fixture-secret" });
  const worker = workers.at(-1)!;
  expect(worker.pid).toBeTypeOf("number");
  expect(worker.pid).not.toBe(process.pid);
  const sent = worker.sent.map((call) => (call as Array<{ operation: string; input: unknown }>)[0]!);
  expect(sent.map(({ operation, input }) => ({ operation, input }))).toEqual([
    { operation: "gorilla.projects", input: { projects: first } },
    { operation: "gorilla.projects", input: second },
    { operation: "gorilla.projects", input: { projects: [{ id: "pj_invalid", name: null }] } },
  ]);
});

const projectId = "pj_fixture";
const itemId = "cd_fixture";
const fixtureFile = { id: "bf_fixture", name: "附件", size: 3, mime: "text/plain" };

it("projects an authenticated robot card and comments and keeps attachment authorization in Host", async () => {
  const { gorilla } = boardFixture();
  const current = card([{ author: { ...reviewer, name: " 策划同学 " }, content: "长说明", createdAt: at(2), files: [fixtureFile] }], {
    description: "正文", creator: { id: reviewer.id, name: " 创建人 " }, review: { note: " 改一下 " },
  });
  current.card.id = itemId;
  current.card.projectId = projectId;
  current.project.id = projectId;
  const remote = gorillaFetch((path) => path.endsWith("/me") ? Response.json({ robot }) : Response.json({
    ...current, members: [{ id: "private-member" }], sessionToken: "fixture-session",
  }));
  const context = await gorilla.cardContext(itemId, projectId, robot.id, { section: "comments" });
  expect(context.item).toMatchObject({
    id: itemId, creator: "创建人", description: { text: "正文\n\n【最近一次打回说明】\n改一下" }, commentsTotal: 1, filesTotal: 0,
  });
  expect(context.comments).toEqual({ nextOffset: null, items: [{
    id: "gorilla-comment-0", author: "策划同学", at: Date.parse(at(2)), text: "长说明",
    length: 3, nextOffset: null, files: [fixtureFile], canEdit: false, canDelete: false,
  }] });
  const worker = workers.at(-1)!;
  expect(worker.sent).toEqual([[expect.objectContaining({
    operation: "gorilla.workItem", input: {
      description: "正文", reviewNote: " 改一下 ", creator: " 创建人 ",
      comments: [{ author: " 策划同学 ", text: "长说明", createdAt: at(2) }], readAt: expect.any(Number),
    },
  }), expect.any(Function)]]);
  await expect(gorilla.cardContext(itemId, projectId, "rb_other", {})).rejects.toThrow("发起接单时的机器人");
  await expect(gorilla.readCardAttachment(itemId, projectId, robot.id, fixtureFile.id)).rejects.toThrow("找不到这个附件");
  expect(worker.sent).toHaveLength(1);
  expect(remote.mock.calls.some(([url]) => String(url).includes("/files/"))).toBe(false);
});

it("deduplicates desktop original attachments and rejects a changed or mismatched link", async () => {
  const { gorilla } = boardFixture();
  const current = card([], { creator: " " });
  const latestFile = { ...fixtureFile, name: "评论上更新的附件" };
  const anotherFile = { ...fixtureFile, id: "bf_another" };
  const raw = { card: {
    ...current.card, id: itemId, projectId,
    files: [fixtureFile, anotherFile], comments: [{ text: "评论", at: 25, files: [latestFile] }],
  }, token: "fixture-session" };
  const data = Buffer.from(JSON.stringify(raw));
  const { detail } = await gorilla.parseDesktopCard(data, projectId, itemId, () => true);
  expect(detail.files).toEqual([latestFile, anotherFile]);
  const worker = workers.at(-1)!;
  expect(worker.sent).toEqual([[expect.objectContaining({
    operation: "gorilla.desktopFiles", input: { fileIds: [fixtureFile.id, anotherFile.id, fixtureFile.id] },
  }), expect.any(Function)]]);
  const context = await gorilla.presentCard(detail, { section: "comment", commentId: "gorilla-comment-0" });
  expect(context.item).toMatchObject({ creator: "猩球办公", filesTotal: 2, commentsTotal: 1 });
  expect(context.comment).toMatchObject({ text: "评论", at: 25, author: "成员", files: [latestFile] });
  await expect(gorilla.parseDesktopCard(data, projectId, "cd_another", () => true)).rejects.toMatchObject({ code: "not_found" });
  const stillLinked = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
  await expect(gorilla.parseDesktopCard(data, projectId, itemId, stillLinked)).rejects.toThrow("关联已变化");
});

it.each([false, true])("rejects protected entry points without an enabled Host binding (bound=%s)", async (bound) => {
  const { gorilla, manager, host } = boardFixture(() => "fixture", bound);
  const fetch = gorillaFetch(() => Response.json([]));
  if (bound) {
    await gorilla.projects();
    const worker = workers.at(-1)!;
    for (const plugin of manager.list().reverse()) {
      if (plugin.enabled && plugin.requires?.includes("gorilla")) await manager.change(plugin.id, { action: "disable" });
    }
    let reply!: (response: Response) => void;
    const response = new Promise<Response>(send => { reply = send; });
    fetch.mockImplementationOnce(() => response);
    const inFlight = gorilla.projects();
    try {
      await expect(manager.change("gorilla", { action: "disable" })).rejects.toThrow("仍有任务或资源在使用");
    } finally {
      reply(Response.json([]));
      await inFlight;
    }
    await manager.change("gorilla", { action: "disable" });
    expect(worker.closed()).toBe(true);
    fetch.mockClear();
    vi.mocked(host.options.credentials!.read).mockClear();
  }
  const check = vi.fn(() => true);
  await expect(gorilla.projects()).rejects.toMatchObject({ code: "read_only" });
  await expect(gorilla.readCardForRobot(itemId, projectId, robot.id)).rejects.toMatchObject({ code: "read_only" });
  await expect(gorilla.parseDesktopCard(Buffer.from("{}"), projectId, itemId, check)).rejects.toMatchObject({ code: "read_only" });
  await expect(gorilla.presentCard(card([]), { section: "details" })).rejects.toMatchObject({ code: "read_only" });
  expect(() => gorilla.reference("fixture")).toThrow("插件未启用");
  expect(gorilla.cachedIdentity()).toBeNull();
  expect(check).not.toHaveBeenCalled();
  expect(host.options.credentials!.read).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

function imageDelivery(format: "png" | "gif" = "png") {
  let key = "fixture";
  const { gorilla } = boardFixture(() => key);
  const detail = card([]);
  vi.spyOn(gorilla, "readCardForRobot").mockResolvedValue({ robot, detail });
  const path = fileURLToPath(new URL("../../../../../design/" + (format === "gif" ? "claude-runner-preview/preview.gif" : "icon/viewfinder-512.png"), import.meta.url));
  const bytes = readFileSync(path);
  const media = vi.fn(() => ({ path, size: bytes.length }));
  const image = { format, runId: "run-2", size: bytes.length, media, sha256: createHash("sha256").update(bytes).digest("hex"), started: false,
    beforeSend: vi.fn(() => { image.started = true; }) };
  const file = { id: "bf_1", name: "AMO-Unity-run-2." + format, size: bytes.length, mime: "image/" + format, uploader: robot };
  const beforeSubmit = vi.fn();
  const delivery = { itemId: "cd_1", projectId: "pj_1", robotId: robot.id, resultId: "result", summary: "交付",
    reconcile: false, image, check: vi.fn(), beforeSubmit };
  const send = (changes: Partial<Parameters<GorillaTeamBoard["submitCardForRobot"]>[0]> = {}) =>
    gorilla.submitCardForRobot({ ...delivery, ...changes });
  const post = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ id: "ok" }));
  onTestFinished(() => post.mockRestore());
  return { send, detail, post, image, file, bytes, beforeSubmit, gorilla, switchRobot: () => { key = "other"; } };
}

function stepDelivery() {
  const fixture = imageDelivery();
  const { image, detail, post, file, bytes } = fixture;
  const path = fileURLToPath(new URL("../../../../../design/icon/mascot-blue/01-idle.png", import.meta.url));
  const originals = [bytes, readFileSync(path)];
  const files = [{ ...file, uploader: robot }, { ...file, id: "bf_2", name: "AMO-Unity-run-2-0001.png", size: originals[1]!.length, uploader: robot }];
  const entries = ["首次打开", "再次打开"].map((label, i) => ({ label, sha256: createHash("sha256").update(originals[i]!).digest("hex") }));
  const first = image.media();
  const screenshots = { entries, started: 0, media: vi.fn(async (index: number) => index ? { path, size: files[1]!.size } : first),
    beforeSend: vi.fn((count: number) => { screenshots.started = count; }) };
  const options = { image: { ...image, screenshots } };
  const uploads: string[] = [];
  let disconnect = false;
  post.mockImplementation(async (url, init) => {
    if (String(url).endsWith("/submit")) return Response.json({ id: "ok" });
    if (init?.method === "POST") {
      const name = new URL(String(url)).searchParams.get("name")!;
      uploads.push(name);
      const index = files.findIndex(file => file.name === name);
      expect(screenshots.started).toBe(index + 1);
      expect(Buffer.from(await (init.body as Blob).arrayBuffer()).equals(originals[index]!)).toBe(true);
      (detail.files ??= []).push(files[index]!);
      if (disconnect && index === 1) throw new Error("timeout");
      return Response.json({});
    }
    return new Response(originals[files.findIndex(file => String(url).endsWith("/" + file.id))]!);
  });
  return { ...fixture, options, screenshots, files, originals, uploads, interrupt: () => { disconnect = true; } };
}

it("reconciles all originals after a lost upload receipt and requires fresh authorization on a doing card", async () => {
  const { send, options, uploads, screenshots, files, interrupt, beforeSubmit, detail, post } = stepDelivery();
  interrupt();
  await expect(send(options)).rejects.toThrow("无法连接");
  expect(beforeSubmit).not.toHaveBeenCalled();
  expect(uploads).toEqual(files.map(file => file.name));
  screenshots.media.mockRejectedValue(new Error("removed"));
  beforeSubmit.mockImplementationOnce(() => { throw new Error("本机验收证据已变化"); });
  await expect(send(options)).rejects.toThrow("本机验收证据已变化");
  expect(post.mock.calls.filter(([url]) => String(url).endsWith("/submit"))).toHaveLength(0);
  await expect(send(options)).resolves.toBe("ok");
  expect(JSON.parse(String(post.mock.calls.at(-1)![1]!.body)).summary).toContain("共 2 张");
  detail.card.role = "review";
  await expect(send(options)).rejects.toThrow("尚未提交");
  await expect(send({ ...options, reconcile: true })).resolves.toBe("gorilla-submit:result");
  expect(uploads).toHaveLength(2);
  expect(screenshots.media).toHaveBeenCalledTimes(2);
  expect(beforeSubmit).toHaveBeenCalledTimes(2);
});

it("rechecks the assignee before uploading after a long local group validation", async () => {
  const { send, options, uploads, screenshots, beforeSubmit, detail, image } = stepDelivery();
  screenshots.media.mockImplementationOnce(async () => {
    detail.card.assignee = other;
    return image.media();
  });
  await expect(send(options)).rejects.toThrow("负责人");
  expect(uploads).toEqual([]);
  expect(screenshots.beforeSend).not.toHaveBeenCalled();
  expect(beforeSubmit).not.toHaveBeenCalled();
});

it("never re-posts an unconfirmed screenshot or accepts missing, duplicated, foreign or altered originals", async () => {
  const { send, options, uploads, screenshots, files, beforeSubmit, detail, originals } = stepDelivery();
  screenshots.started = 2;
  detail.files = [files[0]!];
  await expect(send(options)).rejects.toThrow("缺少");
  detail.card.role = "done";
  const retry = { ...options, reconcile: true };
  await expect(send(retry)).rejects.toThrow("缺少");
  detail.files = [...files, files[1]!];
  await expect(send(retry)).rejects.toThrow("记录");
  detail.files = [files[0]!, { ...files[1]!, uploader: other }];
  await expect(send(retry)).rejects.toThrow("记录");
  detail.files = [...files];
  originals[1]![10] = 123;
  await expect(send(retry)).rejects.toThrow("内容");
  expect(uploads).toEqual([]);
  expect(beforeSubmit).not.toHaveBeenCalled();
});

it.each(["png", "gif"] as const)("verifies the embedded %s by report hash without posting a second attachment on initial send or retry", async format => {
  const { send, detail, post, image, beforeSubmit } = imageDelivery(format);
  const { identity, body } = await buildDeliveryReport("<!doctype html><!--amo-evidence-->", "result", undefined, image);
  const beforeSend = vi.fn(), report = { identity, upload: { body, beforeSend } };
  const file = { id: "bf_1", name: identity.name, size: body.size, mime: "text/html", uploader: robot };
  let uploaded = 0, submitted = 0, corrupted = false;
  post.mockImplementation(async (url, init) => {
    if (String(url).endsWith("/submit")) {
      submitted++;
      expect(JSON.parse(String(init?.body)).summary).toContain("内嵌");
      return Response.json({ id: "ok" });
    }
    if (init?.method === "POST") {
      uploaded++;
      expect(init.body).toBe(body);
      detail.files = [file];
      return Response.json({});
    }
    return new Response(corrupted ? new Uint8Array(body.size) : body);
  });
  await expect(send({ report, image: { ...image, runId: "other" } })).rejects.toThrow("不一致");
  await expect(send({ report })).resolves.toBe("ok");
  expect(beforeSend).toHaveBeenCalledOnce();
  detail.card.role = "review";
  const retry = { report: { identity }, reconcile: true };
  corrupted = true;
  await expect(send(retry)).rejects.toThrow("内容与本版不一致");
  corrupted = false;
  await expect(send(retry)).resolves.toBe("gorilla-submit:result");
  expect(image.media).toHaveBeenCalledTimes(2);
  expect(beforeSubmit).toHaveBeenCalledOnce();
  expect([uploaded, submitted]).toEqual([1, 1]);
});

it.each(["png", "gif"] as const)("reconciles a lost %s upload and prevents a second send or a new submission without local proof", async format => {
  const { send, detail, post, image, file, bytes, beforeSubmit } = imageDelivery(format);
  post.mockRejectedValueOnce(new Error("timeout"));
  await expect(send()).rejects.toThrow("无法连接");
  const [url, init] = post.mock.calls[0]!;
  expect(String(url)).toContain("/tasks/cd_1/files?name=AMO-Unity-run-2." + format);
  expect(init).toMatchObject({ method: "POST", headers: { "content-type": "image/" + format } });
  expect(Buffer.from(await (init!.body as Blob).arrayBuffer())).toEqual(bytes);
  await expect(send()).rejects.toThrow("不重复上传");
  expect(post).toHaveBeenCalledOnce();
  expect(image.beforeSend).toHaveBeenCalledOnce();
  expect(beforeSubmit).not.toHaveBeenCalled();
  post.mockClear();
  detail.files = [file];
  post.mockImplementation(async url => String(url).endsWith("/submit") ? Response.json({ id: "ok" }) : new Response(bytes));
  await expect(send()).resolves.toBe("ok");
  expect(beforeSubmit).toHaveBeenCalledOnce();
  image.media.mockImplementation(() => { throw new Error("removed"); });
  await expect(send({ reconcile: true })).rejects.toThrow("removed");
  detail.card.role = "review";
  await expect(send({ reconcile: true })).resolves.toBe("gorilla-submit:result");
  expect(post.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
});

it.each(["review", "done"])("does not accept a manual move to %s after a failed upload or with a missing attachment", async (role) => {
  const { send, detail, post, file, beforeSubmit, bytes } = imageDelivery();
  post.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(send()).rejects.toThrow("503");
  detail.card.role = role;
  await expect(send()).rejects.toThrow("尚未提交");
  await expect(send({ reconcile: true })).rejects.toThrow("图片");
  detail.files = [{ ...file, size: file.size - 1 }];
  await expect(send({ reconcile: true })).rejects.toThrow("图片");
  detail.files = [file];
  await expect(send()).rejects.toThrow("尚未提交");
  post.mockResolvedValueOnce(new Response(bytes));
  await expect(send({ reconcile: true })).resolves.toBe("gorilla-submit:result");
  expect(beforeSubmit).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledTimes(2);
});

it("blocks a reassigned card and verifies unique, current single-image attachments and local content", async () => {
  const { send, detail, post, image, file, beforeSubmit, bytes } = imageDelivery();
  detail.card.assignee = other;
  await expect(send()).rejects.toThrow("负责人");
  detail.card.assignee = robot;
  for (const files of [[file, file], [{ ...file, uploader: other }], [{ ...file, mime: "text/plain" }]]) {
    detail.files = files;
    await expect(send()).rejects.toThrow("记录");
  }
  expect(post).not.toHaveBeenCalled();
  detail.files = [file];
  post.mockResolvedValueOnce(new Response(new Uint8Array(bytes.length)));
  await expect(send()).rejects.toThrow("内容");
  post.mockResolvedValueOnce(new Response(bytes));
  image.media.mockImplementationOnce(() => {
    const path = fileURLToPath(new URL("../../../../../design/icon/mascot-blue/01-idle.png", import.meta.url));
    return { path, size: readFileSync(path).length };
  });
  await expect(send()).rejects.toThrow("本机验收图片内容");
  post.mockImplementationOnce(async () => { detail.card.assignee = other; return new Response(bytes); });
  await expect(send()).rejects.toThrow("负责人");
  expect(beforeSubmit).not.toHaveBeenCalled();
  expect(post.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
});

it("stops when the image is replaced during the final card refresh", async () => {
  const { send, gorilla, image, file, detail, post, bytes, beforeSubmit } = imageDelivery();
  const dir = mkdtempSync(join(tmpdir(), "amo-single-picture-")), path = join(dir, "test.png");
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path, bytes);
  image.media.mockReturnValue({ path, size: bytes.length });
  detail.files = [file];
  post.mockResolvedValueOnce(new Response(bytes));
  vi.mocked(gorilla.readCardForRobot).mockResolvedValueOnce({ robot, detail }).mockImplementationOnce(async () => {
    const replacement = Buffer.from(bytes);
    replacement[100] = 255 - replacement[100]!;
    writeFileSync(path, replacement);
    return { robot, detail };
  });
  await expect(send()).rejects.toThrow("核对附件期间");
  expect(beforeSubmit).not.toHaveBeenCalled();
});

it("stops writes if the robot key changes before or during the upload", async () => {
  const { send, post, beforeSubmit, switchRobot } = imageDelivery();
  post.mockImplementationOnce(async () => { switchRobot(); return Response.json({}); });
  await expect(send()).rejects.toThrow("钥匙已更换");
  expect(beforeSubmit).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledTimes(1);
});

it("checks the original robot key after resolving the image and before uploading", async () => {
  const { send, image, post, switchRobot } = imageDelivery();
  const media = image.media();
  image.media.mockImplementation(() => { switchRobot(); return media; });
  await expect(send()).rejects.toThrow("钥匙已更换");
  expect(post).not.toHaveBeenCalled();
});

it("keeps text-only deliveries and counts the oversize notice against the full summary limit", async () => {
  const { send, detail, post, image } = imageDelivery();
  await send({ image: undefined });
  const tooLarge = { ...image, sha256: undefined, size: 100 * 1024 * 1024 + 1 };
  await send({ image: tooLarge, summary: "摘".repeat(40_100) });
  expect(post).toHaveBeenCalledTimes(2);
  const [plain, limited] = post.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).summary);
  expect(plain).toBe("交付");
  expect(limited).toContain("超过 100 MB");
  expect(limited.length).toBeLessThanOrEqual(40_100);
  detail.card.role = "done";
  await expect(send({ image: tooLarge, reconcile: true })).resolves.toBe("gorilla-submit:result");
  expect(image.media).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledTimes(2);
});

it("posts open questions without mentions and preserves their audience when the setting changes", async () => {
  const { host, gorilla } = boardFixture();
  const board = new TeamBoardHost(host, gorilla);
  const source = gorillaBoardSource("pj_fixture");
  const detail = card([], {});
  vi.spyOn(gorilla, "readCardForRobot").mockResolvedValue({ robot, detail });
  const post = vi.spyOn(gorilla, "commentCardForRobot").mockImplementation(async (_item, _project, _robot, text, mentions, _current, _check, beforePost) => {
    expect(mentions).toEqual([]);
    expect(text).not.toContain("@");
    beforePost();
    detail.comments = [{ ...asked("open"), text }];
    return true;
  });
  const persist = vi.fn();
  board.replySettings = { recipient: "all", pollSeconds: 25, mergeSeconds: 60 };
  await board.syncPlaneBotQuestion(source, "cd_fixture", robot.id, "open", question, () => true, undefined, persist, later);
  const progress = persist.mock.calls[0]![0];
  expect(progress).toMatchObject({ allowAllReplies: true });
  detail.comments!.push(
    { author: { ...robot, id: "rb_other" }, text: "机器人", createdAt: at(2) },
    { author: "未知", text: "未知作者", createdAt: at(3) },
    { author: reviewer, text: "蓝色", createdAt: at(4) },
    { author: other, text: "同意", createdAt: at(5) },
    { author: robot, text: "结束", createdAt: at(6) },
    { author: other, text: "下一题", createdAt: at(7) },
  );
  board.replySettings = { ...board.replySettings, recipient: "reviewer" };
  const result = await board.syncPlaneBotQuestion(source, "cd_fixture", robot.id, "open", question, () => true, progress, persist, later);
  expect(result.reply?.answer).toBe("策划同学：蓝色\n\n路过的同事：同意");
  expect(post).toHaveBeenCalledTimes(1);
  expect(gorillaReviewer(card([], { createdBy: other }), "reviewer")).toBeNull();
});

it("can target only the human creator and skip the reply merge delay", () => {
  const detail = card([asked("dec-1"), { author: reviewer, text: "忽略", createdAt: at(2) }, { author: other, text: "蓝色", createdAt: at(3) }], { requester: reviewer, createdBy: other });
  expect(gorillaReviewer(detail, "creator")?.id).toBe(other.id);
  expect(gorillaReviewer(card([], { requester: reviewer, createdBy: robot }), "creator")).toBeNull();
  expect(gorillaQuestionReply(detail, robot.id, "dec-1", other.id, Date.parse(at(3)), 0).reply?.answer).toBe("蓝色");
});

it("takes the card's requester as the reviewer, falling back only to a person who created it", () => {
  expect(gorillaReviewer(card([]))).toEqual({ id: reviewer.id, name: reviewer.name });
  expect(gorillaReviewer(card([], { createdBy: reviewer }))).toEqual({ id: reviewer.id, name: reviewer.name });
  expect(gorillaReviewer(card([], { createdBy: robot }))).toBeNull();
  // A creator without a kind may be a robot or a system account: not @-ed.
  expect(gorillaReviewer(card([], { createdBy: { id: "us_x", name: "未知" } }))).toBeNull();
});

it("finds a posted question by its id and answers only with the reviewer's reply", () => {
  expect(gorillaQuestionReply(card([]), robot.id, "dec-1", reviewer.id, later)).toEqual({ posted: false, reply: null });
  // Someone else's comment that quotes the question does not count as the robot having asked.
  expect(gorillaQuestionReply(card([{ ...asked("dec-1"), author: other }]), robot.id, "dec-1", reviewer.id, later).posted).toBe(false);

  const posted = [asked("dec-1")];
  expect(gorillaQuestionComment(question, reviewer.name, "dec-1")).toContain("@策划同学");
  expect(gorillaQuestionReply(card(posted), robot.id, "dec-1", reviewer.id, later)).toEqual({ posted: true, reply: null });
  const withOther = [...posted, { id: "c2", author: other, text: "我觉得蓝色", createdAt: at(2) }];
  expect(gorillaQuestionReply(card(withOther), robot.id, "dec-1", reviewer.id, later)).toEqual({ posted: true, reply: null });

  const answered = [...withOther, { id: "c3", author: reviewer, text: "金色", createdAt: at(3) }, { id: "c4", author: reviewer, text: "边框也用金色", createdAt: at(4) }];
  expect(gorillaQuestionReply(card(answered), robot.id, "dec-1", reviewer.id, later)).toEqual({ posted: true, reply: { commentId: "c3", answer: "金色\n\n边框也用金色" } });
  // Only the reviewer the question @-ed answers, whoever the card's requester is now.
  expect(gorillaQuestionReply(card(answered), robot.id, "dec-1", other.id, later).reply).toEqual({ commentId: "c2", answer: "我觉得蓝色" });
});

it("does not let a new question take an older one's answer, even when its text starts the older one's", () => {
  const comments = [
    asked("dec-1", "机器人需要确认：按钮颜色和边框", 1),
    { id: "c2", author: reviewer, text: "都用金色", createdAt: at(2) },
    asked("dec-2", "机器人需要确认：按钮颜色", 3),
  ];
  expect(gorillaQuestionReply(card(comments), robot.id, "dec-2", reviewer.id, later)).toEqual({ posted: true, reply: null });
  expect(gorillaQuestionReply(card(comments), robot.id, "dec-1", reviewer.id, later).reply).toEqual({ commentId: "c2", answer: "都用金色" });
  // A question whose comment is not on the card yet is still to be posted, whatever text the card has.
  expect(gorillaQuestionReply(card(comments), robot.id, "dec-3", reviewer.id, later).posted).toBe(false);
});

it("ignores replies before the question and stops at the robot's next comment", () => {
  const comments = [
    { id: "c0", author: reviewer, text: "早先的评论", createdAt: at(0) },
    asked("dec-1"),
    { id: "c3", author: robot, text: "机器人的另一条评论", createdAt: at(3) },
    { id: "c4", author: reviewer, text: "回答另一条", createdAt: at(4) },
  ];
  expect(gorillaQuestionReply(card(comments), robot.id, "dec-1", reviewer.id, later)).toEqual({ posted: true, reply: null });
});

it("waits a minute after the first reply so a reply split over a few comments arrives whole", () => {
  const comments = [asked("dec-1"), { id: "c2", author: reviewer, text: "金色", createdAt: at(2) }];
  const firstAt = Date.parse(at(2));
  expect(gorillaQuestionReply(card(comments), robot.id, "dec-1", reviewer.id, firstAt + GORILLA_REPLY_MERGE_MS - 1).reply).toBeNull();
  const more = [...comments, { id: "c3", author: reviewer, text: "边框也是", createdAt: at(2) }];
  expect(gorillaQuestionReply(card(more), robot.id, "dec-1", reviewer.id, firstAt + GORILLA_REPLY_MERGE_MS).reply).toEqual({ commentId: "c2", answer: "金色\n\n边框也是" });
});

it("says so when a long reply is cut", () => {
  const long = "长".repeat(3000);
  const answer = gorillaQuestionReply(card([asked("dec-1"), { id: "c2", author: reviewer, text: long, createdAt: at(2) }]), robot.id, "dec-1", reviewer.id, later).reply!.answer;
  expect(answer).toHaveLength(2000);
  expect(answer.endsWith("（回复较长，后面的内容见原单评论。）")).toBe(true);
});

it("goes by the card's comment order, so an old comment without a time is not taken for a reply", () => {
  const comments = [{ id: "c0", author: reviewer, text: "早先没有时间的评论" }, asked("dec-1")];
  expect(gorillaQuestionReply(card(comments), robot.id, "dec-1", reviewer.id, later)).toEqual({ posted: true, reply: null });
});

it("does not answer when the comment times contradict the card's order (comments returned newest first)", () => {
  // Oldest first this would be: the reviewer's earlier remark, then the question. Newest first it looks like a reply.
  const comments = [asked("dec-1", question, 5), { id: "c0", author: reviewer, text: "之前说过的旧话", createdAt: at(2) }];
  expect(gorillaQuestionReply(card(comments), robot.id, "dec-1", reviewer.id, later)).toEqual({ posted: true, reply: null, outOfOrder: true });
  // Newest first with equal times passes the order check, but a reply must be later than the question.
  const same = [{ id: "c9", author: reviewer, text: "新答复", createdAt: at(1) }, asked("dec-1"), { id: "c0", author: reviewer, text: "旧答复", createdAt: at(1) }];
  expect(gorillaQuestionReply(card(same), robot.id, "dec-1", reviewer.id, later)).toEqual({ posted: true, reply: null, outOfOrder: true });
  // A reply without a time, or with one that does not parse, cannot be placed after the question either.
  for (const createdAt of [undefined, "not a date"]) {
    expect(gorillaQuestionReply(card([asked("dec-1"), { id: "c2", author: reviewer, text: "金色", createdAt }]), robot.id, "dec-1", reviewer.id, later)).toEqual({ posted: true, reply: null, outOfOrder: true });
  }
  // Nor can any reply when the question itself has no time.
  expect(gorillaQuestionReply(card([{ ...asked("dec-1"), createdAt: undefined }, { id: "c2", author: reviewer, text: "金色", createdAt: at(2) }]), robot.id, "dec-1", reviewer.id, later).outOfOrder).toBe(true);
});

it("only counts the id on the robot's last line, not one quoted inside a later comment", () => {
  const comments = [
    asked("dec-1"),
    { id: "c2", author: robot, text: "补充说明：（提问编号：dec-1）那个问题先不用回答。\n（提问编号：dec-2）", createdAt: at(2) },
    { id: "c3", author: reviewer, text: "好的", createdAt: at(3) },
  ];
  expect(gorillaQuestionReply(card(comments), robot.id, "dec-1", reviewer.id, later)).toEqual({ posted: true, reply: null });
  expect(gorillaQuestionReply(card(comments), robot.id, "dec-2", reviewer.id, later).reply).toEqual({ commentId: "c3", answer: "好的" });
});

it("looks for a persisted send until its five-minute window expires", () => {
  const sentAt = at(1), deadline = Date.parse(sentAt) + GORILLA_UNSURE_REPOST_MS;
  expect(gorillaQuestionConfirming(sentAt, deadline - 1)).toBe(true);
  expect(gorillaQuestionConfirming(sentAt, deadline)).toBe(false);
  expect(gorillaQuestionConfirming(undefined, deadline)).toBe(false);
});

it("confirms a question found on the final read even when its reply needs a manual answer", async () => {
  const { host, gorilla } = boardFixture();
  const board = new TeamBoardHost(host, gorilla);
  const reads = vi.spyOn(gorilla, "readCardForRobot")
    .mockResolvedValueOnce({ robot, detail: card([]) })
    .mockResolvedValueOnce({ robot, detail: card([asked("dec-1"), { id: "c2", author: reviewer, text: "金色", createdAt: at(1) }]) });
  const persist = vi.fn();
  const post = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fixture must not post"));
  try {
    await expect(board.syncPlaneBotQuestion(gorillaBoardSource("pj_fixture"), "cd_fixture", robot.id, "dec-1", question, () => true, undefined, persist, later))
      .rejects.toThrow("评论顺序和时间不一致");
    expect(reads).toHaveBeenCalledTimes(2);
    expect(post).not.toHaveBeenCalled();
    expect(persist).toHaveBeenCalledExactlyOnceWith({ reviewerId: reviewer.id, reviewerName: reviewer.name, confirmed: true });
  } finally {
    post.mockRestore();
  }
});
