import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { app, ipcMain } from "electron";
import { createHash } from "node:crypto";
import { acceptsBotMessages, botCanSeeProject, TASK_FIRST_MESSAGE_MAX, type NoteAnswer, type NoteDraft, type StateSnapshot, type StudioBot, type BotAssignmentPreview, type BotWorkStartReceipt, type TaskWorkflow } from "@amo-studio/protocol";

// Studio and AMO 便签 (2026-10-23): the scratchpad is a program of its own (packages/notes), so restarting Studio
// never closes it. Studio starts it with itself (in the tray), brings it up from the title bar's 便签, opens its
// settings from 设置 → 便签, and the first time hands it the pages Studio kept. It finds the running one through the
// running.json the program writes in its home.

export interface NotesLinkOptions {
  /** Studio's folder: the program is packages/notes in it, its UI packages/ui/dist. */
  studioRoot: string;
  /** Studio's data dir: the attachments of the pages handed over (and the program's home in tests). */
  dataDir: string;
  host: { url: string; token: string };
  testMode: boolean;
  log(line: string): void;
  /** A 待办's tag was clicked (问题 #10): the workbench shows that task (and session) and comes forward. */
  openTask(target: { taskId: string; sessionId?: string; botId?: string }): void;
}

interface Link {
  url: string;
  token: string;
}

export interface NotesStatus {
  running: boolean;
  /** The shortcut it has registered ("" none); what its settings ask for. */
  active?: string;
  wanted?: string;
  error?: string | null;
}

const START_WAIT_MS = 20_000;

export function installNotesLink(o: NotesLinkOptions): void {
  // Tests keep the program's home in the test's data dir (and stop the program with Studio).
  const home = process.env.AMO_NOTES_HOME ?? (o.testMode ? join(o.dataDir, "notes-home") : join(app.getPath("appData"), "AMO Notes"));
  const appDir = join(o.studioRoot, "packages", "notes");
  let child: ChildProcess | null = null;
  let starting: Promise<Link | null> | null = null;

  const request = async <T>(link: Link, method: string, path: string, body?: unknown, timeoutMs = 3000): Promise<T> => {
    const res = await fetch(`${link.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${link.token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = (await res.json()) as T & { error?: { message?: string } };
    if (!res.ok) throw Object.assign(new Error(data.error?.message ?? `${res.status}`), { status: res.status });
    return data;
  };

  /** The running program, if running.json names one that answers. */
  async function running(): Promise<Link | null> {
    try {
      const file = join(home, "running.json");
      if (!existsSync(file)) return null;
      const r = JSON.parse(readFileSync(file, "utf8")) as Partial<Link>;
      if (!r.url || !r.token) return null;
      const link = { url: r.url, token: r.token };
      await request(link, "GET", "/api/notes", undefined, 1500);
      return link;
    } catch {
      return null;
    }
  }

  /** Starts the program and waits until it answers. */
  async function launch(hidden: boolean): Promise<Link | null> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(AMO_STUDIO_|ELECTRON_RUN_AS_NODE$)/.test(k)) env[k] = v;
    env.AMO_NOTES_HOME = home;
    env.AMO_NOTES_UI_DIR = join(o.studioRoot, "packages", "ui", "dist");
    if (o.testMode) env.AMO_NOTES_TEST = "1";
    // The portable exe runs the program it is asked for (its launcher); in development Electron runs packages/notes.
    const args = [app.isPackaged ? "--amo-app=notes" : appDir, ...(hidden ? ["--hidden"] : [])];
    if (o.testMode) {
      child = spawn(process.execPath, args, { env, stdio: "ignore", windowsHide: true });
    } else {
      // Through `start`, so it is not Studio's child: ending Studio (even its whole process tree) leaves it running.
      const quote = (s: string) => `"${s}"`;
      const cmd = ["start", '""', quote(process.execPath), ...args.map(quote)].join(" ");
      const p = spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${cmd}"`], { env, stdio: "ignore", windowsHide: true, detached: true, windowsVerbatimArguments: true });
      p.unref();
    }
    const deadline = Date.now() + START_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      const link = await running();
      if (link) return link;
    }
    o.log("AMO 便签 did not start");
    return null;
  }

  /** The running program, started (in the tray) when it is not. */
  function ensure(hidden: boolean): Promise<Link | null> {
    starting ??= (async () => {
      const link = (await running()) ?? (await launch(hidden));
      // Linked for 待办's tags (问题 #10).
      if (link) connect(link);
      return link;
    })().finally(() => (starting = null));
    return starting;
  }

  /** Once: the pages Studio kept go to the program, with their images (only into an empty one). */
  async function handOver(link: Link): Promise<void> {
    try {
      const info = await request<{ settings: { importedAt: string | null } }>(link, "GET", "/api/notes");
      if (info.settings.importedAt) return;
      const doc = await request<{ pages: Array<{ text: string; attachments: string[] }>; activePage: number }>(o.host, "GET", "/api/scratchpad");
      if (doc.pages.every((p) => !p.text && !p.attachments.length)) return;
      const images = doc.pages.flatMap((p) => p.attachments).flatMap((id) => {
        try {
          return [JSON.parse(readFileSync(join(o.dataDir, "attachments", `${id}.json`), "utf8")) as { id: string; name: string; mime: string; path: string; createdAt?: string }];
        } catch {
          return [];
        }
      });
      await request(link, "POST", "/api/notes/import", { pages: doc.pages, pageCount: doc.pages.length, activePage: doc.activePage, images });
      o.log("AMO 便签: Studio's pages handed over");
    } catch (err) {
      // 409: the program has notes of its own already; anything else is tried again next time.
      if ((err as { status?: number }).status !== 409) o.log(`AMO 便签: hand-over failed: ${String(err)}`);
    }
  }

  async function show(): Promise<void> {
    const link = await ensure(false);
    if (!link) throw new Error("便签没有启动起来");
    await handOver(link);
    await request(link, "POST", "/api/notes/show");
  }

  async function openSettings(): Promise<void> {
    const link = await ensure(true);
    if (!link) throw new Error("便签没有启动起来");
    await request(link, "POST", "/api/notes/settings-window");
  }

  async function status(): Promise<NotesStatus> {
    const link = await running();
    if (!link) return { running: false };
    const info = await request<{ shortcut: { active: string; wanted: string; error: string | null } }>(link, "GET", "/api/notes").catch(() => null);
    return { running: true, ...(info ? { active: info.shortcut.active, wanted: info.shortcut.wanted, error: info.shortcut.error } : {}) };
  }

  // 待办 bound to tasks (2026-11-02, 问题 #10, the user: bound from the task's or the session's ⋯ here, not in 便签). The
  // binding is kept by the program (this computer's copy of 待办, not the server: the task is only in this Studio). Studio
  // keeps a socket to it (?client=studio): the program then knows Studio is there, and a click on an item's tag comes
  // back on it as `studio.open`. Lost (便签 quit or restarted): looked for again every 10 s.
  let socket: WebSocket | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let closing = false;
  const relink = (ms: number) => {
    if (closing || retry) return;
    retry = setTimeout(() => {
      retry = null;
      void running().then((link) => (link ? connect(link) : relink(10_000)));
    }, ms);
    retry.unref?.();
  };
  // Narrow bridge. Neither link token crosses into the other program.
  async function noteWork(link: Link, input: { action: string; draft?: NoteDraft; scope?: string; taskId?: string; botId?: string }): Promise<NoteAnswer> {
    const scope = createHash("sha256").update(o.dataDir).digest("hex");
    if (input.scope && input.scope !== scope || input.draft?.scope && input.draft.scope !== scope) throw new Error("连接的 Studio 已变化，请回到原工作台。");
    const [state, bots] = await Promise.all([request<StateSnapshot>(o.host, "GET", "/api/state"), request<StudioBot[]>(o.host, "GET", "/api/bots")]);
    const targets = state.workspaces.filter(w => !w.archivedAt && w.builtin !== "common").map(w => ({
      workspaceId: w.id, project: w.name,
      bots: bots.filter(b => botCanSeeProject(b, w) && acceptsBotMessages(b)).map(b => ({ id: b.id, name: b.name })),
      tasks: state.tasks.filter(t => t.workspaceId === w.id && !t.archivedAt && !t.remote && !t.botId &&
        (!t.topicId || !state.topics.find(topic => topic.id === t.topicId)?.archivedAt) &&
        (!t.holderBot || bots.some(b => b.id === t.holderBot!.id && botCanSeeProject(b, w)))).map(t => ({
        id: t.id, title: t.title, botId: t.holderBot?.id, owner: t.holderBot?.name ?? "原任务",
        status: ({ todo: "待做", doing: "进行中", review: "待验收", done: "已完成" })[t.column],
      })),
    }));
    if (input.action === "station") {
      const id = input.botId;
      if (input.scope !== scope || !id || !targets.some(p => p.bots.some(b => b.id === id) || p.tasks.some(t => t.botId === id))) throw new Error("机器人已移除或无权查看");
      o.openTask({ taskId: "", botId: id });
      return { scope, opened: true };
    }
    if (input.action === "targets") {
      // A custom portrait can be large. Send it once even if the bot works in many projects.
      const visible = new Set(targets.flatMap(p => [...p.bots.map(b => b.id), ...p.tasks.map(t => t.botId)]));
      const avatars = Object.fromEntries(bots.filter(b => visible.has(b.id)).map(b => [b.id, b.avatar ?? null]));
      return { scope, targets, avatars, canFileTask: true };
    }
    if (input.action === "open" || input.action === "result") {
      const task = targets.flatMap(t => t.tasks).find(t => t.id === input.taskId);
      if (!task) throw new Error("原任务已移除或无权查看");
      if (input.action === "open") { o.openTask({ taskId: task.id }); return { scope, opened: true }; }
      const result = (await request<TaskWorkflow>(o.host, "GET", "/api/tasks/" + encodeURIComponent(task.id) + "/workflow")).results.at(-1);
      return { scope, summary: result ? "交付 " + result.id.slice(-8) + "\n" + result.summary + "\n" + result.verification : "暂无正式交付，可在原任务查看进度。" };
    }
    const d = input.draft;
    const project = targets.find(p => p.workspaceId === d?.workspaceId);
    const bot = project?.bots.find(b => b.id === d?.botId);
    if (!d || !project || d.scope !== scope || !d.text?.trim()) throw new Error("请重新核对选区和目标项目。");
    const ordinary = d.mode === "task";
    if (ordinary && (d.botId !== undefined || d.taskId !== undefined) || !ordinary && (!bot || (d.mode !== "new" && d.mode !== "append"))) throw new Error("请重新核对任务类型和接收人。");
    const path = bot ? "/api/bots/" + encodeURIComponent(bot.id) + "/work/" : "";
    if (input.action === "confirm" || input.action === "check") {
      if (!d.plan || d.plan.botId !== bot?.id || d.plan.operationId !== d.operationId || d.plan.workspaceId !== project.workspaceId ||
          d.plan.text !== d.text || d.plan.attachments.length !== d.images.length || d.plan.appendTo !== (d.mode === "append" ? d.taskId : undefined)) throw new Error("请重新核对选区。");
      if (ordinary) {
        const { taskId, repeated } = await request<{taskId?: string; repeated: boolean}>(o.host, "POST", "/api/tasks/from-note", {
          action: input.action, workspaceId: project.workspaceId, operationId: d.operationId, text: d.text, attachments: d.plan.attachments,
        });
        return { scope, receipt: taskId ? { taskId, repeated, state: "carded" } : undefined };
      }
      if (input.action === "check") {
        const { receipt } = await request<BotAssignmentPreview>(o.host, "POST", path + "preview", d.plan);
        return { scope, receipt };
      }
      return { scope, receipt: await request<BotWorkStartReceipt>(o.host, "POST", path + "dispatch", d.plan, 30000) };
    }
    if (input.action !== "preview" || !Array.isArray(d.images) || d.images.length > 10) throw new Error("请核对选中的图片，单次最多 10 张。");
    if (d.text.trim().length > TASK_FIRST_MESSAGE_MAX) throw new Error(`请将选区缩短到 ${TASK_FIRST_MESSAGE_MAX} 个字符以内。`);
    const task = d.mode === "append" ? project.tasks.find(t => t.id === d.taskId && t.botId === bot?.id) : undefined;
    if (d.mode === "append" && !task) throw new Error("持卡人已变化，请重新选择任务。");
    const attachments: string[] = [];
    for (const image of d.images) {
      if (!/^att-[a-zA-Z0-9-]+$/.test(image)) throw new Error("图片编号无效");
      const res = await fetch(link.url + "/api/attachments/" + image, { headers: { authorization: "Bearer " + link.token } });
      if (!res.ok) throw new Error("图片已失效，请重新选择");
      const type = res.headers.get("content-type") ?? "";
      const query = new URLSearchParams({ name: image, type });
      const upload = await fetch(o.host.url + "/api/attachments?" + query, { method: "POST", body: await res.arrayBuffer(),
        headers: { authorization: "Bearer " + o.host.token, "content-type": type } });
      if (!upload.ok) throw new Error("图片上传失败，草稿已保留");
      attachments.push(((await upload.json()) as {id:string}).id);
    }
    if (!bot) {
      const plan = { workspaceId: project.workspaceId, operationId: d.operationId, text: d.text, attachments,
        title: d.text.trim().split("\n")[0]!.slice(0, 60) };
      // Check support before marking a draft pending. An older Host cannot recover a missing receipt.
      await request(o.host, "POST", "/api/tasks/from-note", { ...plan, action: "check" });
      return { scope, plan, receiver: "普通任务 · 待办" };
    }
    const plan = { workspaceId: project.workspaceId, botId: bot.id, operationId: d.operationId, text: d.text, attachments,
      title: task?.title ?? d.text.trim().split("\n")[0]!.slice(0, 72) + " · " + d.operationId.slice(-6), appendTo: task?.id };
    const preview = await request<BotAssignmentPreview>(o.host, "POST", path + "preview", plan);
    const candidate = preview.candidates.find(c => c.taskId === task?.id);
    if (task && !candidate?.target) throw new Error(candidate?.reason ?? "请打开原任务核对接收人");
    return { scope, plan: { ...plan, revision: preview.revision }, receiver: candidate?.target?.label ?? bot.name };
  }

  function connect(link: Link): void {
    if (closing || (socket && socket.readyState <= 1)) return;
    const ws = new WebSocket(`${link.url.replace(/^http/, "ws")}/api/events?client=studio&token=${encodeURIComponent(link.token)}`);
    socket = ws;
    ws.addEventListener("message", (e) => {
      try {
        const m = JSON.parse(String(e.data)) as { type?: string; id?: unknown; taskId?: unknown; sessionId?: unknown };
        if (m.type === "studio.note") {
          const { key, body } = m as unknown as { key: string; body: Parameters<typeof noteWork>[1] };
          const reply = (result: object) => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: "studio.note.answer", key, ...result })); };
          void noteWork(link, body).then(value => reply({ value }), err => reply({ error: String(err) }));
        }
        if (m.type === "studio.open" && typeof m.id === "string" && typeof m.taskId === "string") void openBound(link, m.id, m.taskId, typeof m.sessionId === "string" ? m.sessionId : undefined);
      } catch {
        // not one of ours
      }
    });
    ws.addEventListener("close", () => {
      if (socket === ws) socket = null;
      relink(10_000);
    });
  }

  /** A tag clicked in 待办: open the task when it is still here (its name refreshed on the tag), else grey the tag. */
  async function openBound(link: Link, id: string, taskId: string, sessionId: string | undefined): Promise<void> {
    try {
      const state = await request<{ tasks: Array<{ id: string; title: string }>; sessions: Array<{ id: string; taskId?: string | null; title: string }> }>(o.host, "GET", "/api/state");
      const view = await request<{ links: Record<string, { taskId: string; taskTitle: string; sessionId?: string; sessionTitle?: string; boundAt: number; gone?: boolean }> }>(link, "GET", "/api/todo");
      const was = view.links[id];
      const task = state.tasks.find((t) => t.id === taskId);
      const session = sessionId ? state.sessions.find((s) => s.id === sessionId) : undefined;
      if (task) o.openTask({ taskId, ...(session ? { sessionId: session.id } : {}) });
      if (!was) return;
      const next = { ...was, taskTitle: task?.title || was.taskTitle, ...(was.sessionId ? { sessionTitle: session?.title || was.sessionTitle } : {}), gone: !task || (!!was.sessionId && !session) };
      if (next.taskTitle !== was.taskTitle || next.sessionTitle !== was.sessionTitle || next.gone !== !!was.gone) {
        const { gone, ...rest } = next;
        await request(link, "POST", "/api/todo/link", { id, link: gone ? { ...rest, gone } : rest });
      }
    } catch (err) {
      o.log(`AMO 便签: opening a bound 待办 failed: ${String(err)}`);
    }
  }

  /** The program's 待办 for the bind dialog (started in the tray when it is not running). */
  async function todo(): Promise<unknown> {
    const link = await ensure(true);
    if (!link) throw new Error("便签没有启动起来");
    connect(link);
    return request(link, "GET", "/api/todo");
  }

  async function bindTodo(input: unknown): Promise<unknown> {
    const b = (input ?? {}) as { id?: unknown; link?: unknown };
    const link = await ensure(true);
    if (!link) throw new Error("便签没有启动起来");
    connect(link);
    return request(link, "POST", "/api/todo/link", { id: b.id, link: b.link ?? null });
  }

  ipcMain.handle("amo:notes-todo", () => todo());
  ipcMain.handle("amo:notes-todo-link", (_event, input: unknown) => bindTodo(input));
  app.on("will-quit", () => {
    closing = true;
    if (retry) clearTimeout(retry);
    socket?.close();
  });

  ipcMain.handle("amo:scratchpad-open", () => show());
  ipcMain.handle("amo:notes-status", () => status());
  ipcMain.handle("amo:notes-settings", () => openSettings());
  ipcMain.handle("amo:notes-start", async () => {
    const link = await ensure(true);
    if (link) await handOver(link);
    return status();
  });

  // Studio opening starts it too (in the tray), and hands the pages over the first time. Not in tests: each would
  // start a program; the ones about it press 便签.
  if (!o.testMode) void ensure(true).then((link) => link && handOver(link));
  // Tests stop the program they started; for the person it keeps running when Studio ends.
  if (o.testMode) app.on("will-quit", () => child?.kill());
}
