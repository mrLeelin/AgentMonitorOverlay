import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, vi } from "vitest";
import { gorillaBoardSource, type ModelProfile } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { createAmoMcpServer } from "../../mcp/amo-mcp.js";
import { PROMPTED_WRITE_TOOLS } from "../../mcp/names.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { GORILLA_BOARD_CREDENTIAL } from "../gorilla/board.js";
import { readBoardMedia } from "./board-media.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const mp4 = readFileSync(new URL("../../../../../e2e/fixtures/viewer-video.mp4", import.meta.url));
const html = Buffer.from('\uFEFF \n<!-- 报告 -->\n<!doctype html><html lang="zh"><body>差异<script>throw Error("不应执行")</script></body></html>');

it("sends an independent comment and media through MCP, pins the ticket and never retries an uncertain POST", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-test-board-post-"));
  const profiles: ModelProfile[] = [{ id: "mock", label: "Mock", runtime: "codex", provider: null, model: null }];
  const store = new Store(join(root, "studio.db"));
  const servers = new FakeServers(profiles);
  const runtime = new CodexRuntime({ store, servers, profiles });
  const key = "gbk_board_post_fixture_1234567890";
  const host = new HostService(store, runtime, profiles, { commonDir: join(root, "common"),
    credentials: { read: id => id === GORILLA_BOARD_CREDENTIAL ? key : null } });
  const robot = { id: "rb_fixture", name: "工单机器人", kind: "robot" };
  const project = { id: "pj_fixture", name: "隔离看板" };
  const card = { id: "cd_fixture", projectId: project.id, key: "#250", title: "媒体测试", role: "doing", assignee: robot };
  const comments: { id: string; text: string; author: typeof robot }[] = [];
  const files: { id: string; name: string; mime: string; size: number }[] = [];
  const posts: string[] = [], bodies: Buffer[] = [];
  let loseReply = false, deny = false;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://workbench.dxx.cn");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer " + key);
    const path = url.pathname.replace("/ai/api/board/agent/", "");
    if (init?.method === "GET") {
      if (path === "me") return Response.json({ robot });
      if (path === "tasks/%23250" || path === "tasks/" + card.id) return Response.json({ project, card, comments, files });
    }
    if (init?.method === "POST") {
      posts.push(path);
      if (deny) return new Response(null, { status: 403 });
      if (path === "tasks/" + card.id + "/comments") {
        const body = JSON.parse(String(init.body));
        const entry = { id: "comment-" + comments.length, author: robot, ...body };
        comments.push(entry);
        if (loseReply) throw new Error("reply lost");
        return Response.json({ id: entry.id });
      }
      if (path === "tasks/" + card.id + "/files") {
        const file = init.body as Blob;
        const entry = { id: "bf_" + files.length, name: url.searchParams.get("name")!, mime: headers.get("content-type")!, size: file.size };
        bodies.push(Buffer.from(await file.arrayBuffer()));
        files.push(entry);
        return Response.json(entry);
      }
    }
    throw new Error("unexpected request " + path);
  });
  const client = new Client({ name: "board-post-test", version: "1" });
  try {
    host.config.updateSettings({ teamTasksEnabled: true });
    const workspace = store.addWorkspace({ name: "测试", path: root });
    const task = store.createTask({ title: "评论", workspaceId: workspace.id, column: "doing" });
    const session = await host.tasks.addSession(task.id, { profileId: "mock" });
    const caller = { sessionId: session.id };
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createAmoMcpServer(host, caller).connect(a);
    await client.connect(b);
    const { tools } = await client.listTools();
    expect(tools.find(t => t.name === "team_task_upload")?.description).toContain("UTF-8 HTML");
    for (const name of ["team_task_comment", "team_task_upload"]) {
      expect(tools.find(t => t.name === name)?.annotations).toMatchObject({ readOnlyHint: false, openWorldHint: true });
      expect(PROMPTED_WRITE_TOOLS).toContain(name);
      expect(amoToolsFor(host, caller).find(t => t.name === name)?.autoApprove).toBe(false);
    }
    const call = async (name: string, args: Record<string, unknown>, error = false) => {
      const result = await client.callTool({ name: "team_task_" + name, arguments: args });
      const text = (result.content as { text: string }[])[0]!.text;
      expect(!!result.isError, text).toBe(error);
      expect(text).not.toContain(key);
      return error ? text : JSON.parse(text);
    };
    const ticket = "#250";
    const { target, item } = await call("get", { ticket });
    expect(target).toEqual({ itemId: card.id, projectId: project.id, robotId: robot.id });
    expect(item.title).toBe(card.title);
    const text = "测试附件见工单";
    const mentions = ["us_fixture"];
    expect(await call("comment", { target, text, mentions })).toMatchObject({ type: "comment", id: "comment-0" });
    expect(comments).toEqual([{ id: "comment-0", author: robot, text, mentions }]);
    for (const [path, bytes, mime] of [["图 #1.png", png, "image/png"], ["clip.mp4", mp4, "video/mp4"], ["交付 #1.HTML", html, "text/html"]] as const) {
      writeFileSync(join(root, path), bytes);
      expect(await call("upload", { target, path })).toMatchObject({ type: "attachment", name: path, mime, size: bytes.length });
      expect(bodies.at(-1)?.equals(bytes)).toBe(true);
    }
    const page = await call("get", { ticket: card.id });
    expect(page.item.files).toEqual(files);
    expect(page.comments.items[0].text).toBe(text);
    expect(posts).toEqual(["tasks/cd_fixture/comments", "tasks/cd_fixture/files", "tasks/cd_fixture/files", "tasks/cd_fixture/files"]);
    writeFileSync(join(root, "fake.html"), png);
    expect(await call("upload", { target, path: "fake.html" }, true)).toContain("UTF-8");
    card.assignee = { ...robot, id: "another" };
    expect(await call("upload", { target, path: "clip.mp4" }, true)).toContain("直接派给");
    expect(await call("upload", { target, path: "交付 #1.HTML" }, true)).toContain("直接派给");
    for (const mismatch of [{ projectId: "pj_another" }, { robotId: "rb_other" }]) {
      await call("comment", { target: { ...target, ...mismatch }, text }, true);
    }
    card.key = "#251";
    await call("get", { ticket }, true);
    card.key = ticket;
    expect(posts).toHaveLength(4);
    deny = true;
    expect(await call("comment", { target, text }, true)).toContain("权限");
    deny = false;
    loseReply = true;
    expect(await call("comment", { target, text: "核对回执" }, true)).toContain("不要重复发送");
    expect((await call("get", { ticket, section: "comments" })).comments.items[0].text).toBe("核对回执");
    expect(posts).toHaveLength(6);
    const reader = await host.tasks.addSession(task.id, { profileId: "mock", options: { permission: "read-only" } });
    const readerTools = amoToolsFor(host, { sessionId: reader.id });
    const count = fetch.mock.calls.length;
    for (const name of ["team_task_comment", "team_task_upload"]) {
      const tool = readerTools.find(t => t.name === name)!;
      const args = name === "team_task_comment" ? { target, text } : { target, path: "clip.mp4" };
      expect((await tool.run(args)).isError).toBe(true);
    }
    host.teamTasks.board.linkPlaneBotTask(task.id, gorillaBoardSource(project.id), robot.id,
      { id: "cd_another", number: "#251", title: "其他工单", creator: "测试提单人" }, "test-other-link");
    expect(await call("comment", { target, text }, true)).toContain("已关联原单");
    expect(fetch.mock.calls).toHaveLength(count);
    expect(await call("get", { ticket }, true)).toContain("已关联原单");
    const cached = amoToolsFor(host, caller).find(t => t.name === "team_task_upload")!;
    host.config.updateSettings({ teamTasksEnabled: false });
    expect((await cached.run({ target, path: "clip.mp4" })).isError).toBe(true);
    expect(amoToolsFor(host, caller).some(t => t.name.startsWith("team_task_"))).toBe(false);
    expect(posts).toHaveLength(6);
  } finally {
    await client.close();
    await servers.close();
    await host.internalPlugins.stop();
    store.close();
    fetch.mockRestore();
    await removeTempDir(root);
  }
});

it("rejects renamed files, path escapes, junctions and oversized media", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-studio-test-board-media-"));
  try {
    const root = join(dir, "allowed"), outside = join(dir, "outside");
    mkdirSync(root);
    mkdirSync(outside);
    writeFileSync(join(outside, "image.png"), png);
    symlinkSync(outside, join(root, "link"), "junction");
    for (const path of ["../outside/image.png", "link/image.png"]) await expect(readBoardMedia(root, path)).rejects.toThrow("工作目录");
    writeFileSync(join(root, "fake.mp4"), png);
    await expect(readBoardMedia(root, "fake.mp4")).rejects.toThrow("文件头");
    for (const [name, data, limit] of [["file.png", png, 20], ["file.mp4", mp4, 100], ["report.html", html, 20]] as const) {
      writeFileSync(join(root, name), data);
      truncateSync(join(root, name), limit * 1024 * 1024 + 1);
      await expect(readBoardMedia(root, name)).rejects.toThrow(limit + " MB");
    }
  } finally { await removeTempDir(dir); }
});

it("preserves UTF-8 HTML bytes and checks the complete document for invalid bytes", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-test-board-html-"));
  try {
    const file = join(root, "report.htm");
    const valid = Buffer.from('<HTML lang="zh-CN"><body>交付报告</body></HTML>');
    writeFileSync(file, valid);
    const { name, body } = await readBoardMedia(root, file);
    expect([name, body.type]).toEqual(["report.htm", "text/html"]);
    expect(Buffer.from(await body.arrayBuffer())).toEqual(valid);
    for (const invalid of ["<htmlish>", "<!doctype htmlx>", "普通文本", "<!-- <html> -->", ""]) {
      writeFileSync(file, invalid);
      await expect(readBoardMedia(root, file)).rejects.toThrow();
    }
    for (const byte of [0, 0xff]) {
      writeFileSync(file, Buffer.concat([valid, Buffer.alloc(500, 32), Buffer.from([byte])]));
      await expect(readBoardMedia(root, file)).rejects.toThrow("UTF-8");
    }
  } finally { await removeTempDir(root); }
});
