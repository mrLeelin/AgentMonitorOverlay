import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import { removeTempDir, TINY_PNG_BASE64 } from "@amo-studio/testkit";
import { packedApp } from "../support/packed.js";
import { studioBuild } from "../support/studio.js";

for (const [teamPlatform, unity] of [[false, false], [false, true], [true, false], [true, true]] as const) {
  test(`业务换版使用当前程序的内置模块，失败后回退并保留附件和查看包（平台 ${teamPlatform}，Unity ${unity}）`,
    () => verifyReplacement(teamPlatform, unity));
}

async function verifyReplacement(teamPlatform: boolean, unity: boolean) {
  // Use the same compiled JS as the selected program. Simulate old digests without rewriting a live build.
  const app = packedApp ? join(packedApp, "AMO Studio", "resources", "app") : studioBuild;
  const dist = join(app, "packages", "host", "dist");
  const url = (file: string) => pathToFileURL(join(dist, file)).href;
  const { businessBuild, businessServices } = await import(url("restart-signature.js")) as typeof import("../../packages/host/dist/restart-signature.js");
  const { startResidentServer } = await import(url("http/resident.js")) as typeof import("../../packages/host/dist/http/resident.js");
  const { HostService } = await import(url("service.js")) as typeof import("../../packages/host/dist/service.js");
  const { StaticCredentialReader } = await import(url("runtime/credentials.js")) as typeof import("../../packages/host/dist/runtime/credentials.js");
  const { RuntimeRouter } = await import(url("host-router.js")) as typeof import("../../packages/host/dist/host-router.js");
  const { Store } = await import(url("store/store.js")) as typeof import("../../packages/host/dist/store/store.js");
  const build = businessBuild(dist);
  const previous = { signature: "previous", modules: Object.fromEntries(Object.keys(build.modules).map(file => [file, "previous"])) };
  const root = mkdtempSync(join(tmpdir(), "amo-business-reload-"));
  const store = new Store(join(root, "studio.db"));
  const token = randomUUID();
  const headers = { authorization: "Bearer " + token, connection: "close" };
  let service: InstanceType<typeof HostService> | undefined;
  let server: Awaited<ReturnType<typeof startResidentServer>> | undefined;
  try {
    service = new HostService(store, new RuntimeRouter(store, [], {}), [], {
      deferWorkflows: true, teamPlatform, unity, credentials: new StaticCredentialReader({}),
      localClaudeHome: join(root, "claude"), claudeConfigFile: join(root, "claude.json"), codexHome: join(root, "codex"),
    });
    const initial = service.business;
    const sessions = service.sessions;
    const runtime = service.runtime;
    const verification = service.unity;
    const plugins = service.internalPlugins;
    const standard = ["usage", "automation", "memory", "remote", "desktop"];
    const expected = [...standard, ...(unity ? ["unity"] : []), ...(teamPlatform ? ["gorilla", "orders", "chat"] : [])];
    const enabledPlugins = () => plugins.list().filter(p => p.enabled).map(p => p.id);
    expect(enabledPlugins()).toEqual(expected);
    const orders = teamPlatform ? service.teamTasks : undefined;
    expect(!!verification).toBe(unity);
    expect(service.hasTeamPlatform).toBe(teamPlatform);
    service.liveWindows = 1;
    const path = join(root, "files");
    mkdirSync(path);
    writeFileSync(join(path, "review.md"), "version one");
    const workspace = service.projects.addWorkspace({ path });
    const { pack } = await service.viewPacks.open({ workspaceId: workspace.id, items: [{ kind: "file", path: "review.md" }] });
    const bytes = Buffer.from(TINY_PNG_BASE64, "base64");
    const attachment = service.attachments.save(bytes, { name: "draft.png", mime: "image/png" });
    let fail = true;
    server = await startResidentServer({ port: 0, token, service, businessBuild: previous }, () => {
      if (fail) throw new Error("publication failed");
    });
    const address = server.url;
    const control = "http://127.0.0.1:" + server.runtimePort + "/api/runtime";
    const before = await (await fetch(control, { headers })).json() as { runtimePid: number; hostPid: number; bridge: number; businessSignature: string };
    expect(before).toMatchObject({ hostPid: server.hostPid, runtimePid: process.pid, businessSignature: previous.signature });
    const replace = async (businessSignature: string) => {
      const response = await fetch(control + "/restart-host", { method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ expectedPid: before.hostPid, expectedRuntimePid: before.runtimePid, bridge: before.bridge, fromBusiness: before.businessSignature, businessSignature }) });
      return { status: response.status, body: await response.json() };
    };
    const readBack = async () => {
      expect(enabledPlugins()).toEqual(expected);
      const summary = await fetch(address + "/api/unity/summary", { headers });
      expect(summary.status).toBe(unity ? 200 : 404);
      expect(await summary.json()).toMatchObject(unity ? { state: "off", waiting: 0, paused: false } : { error: { code: "not_found" } });
      const usage = await fetch(address + "/api/stats/tokens", { headers });
      expect(usage.status).toBe(200);
      expect(await usage.json()).toMatchObject({ days: [], turns: 0, models: [] });
      expect(plugins.list().find(p => p.id === "usage")?.state).toBe("running");
      // The platform is installed independently of the board preference. Closed boards stay read-only.
      const settings = await fetch(address + "/api/team-board/reply-settings", { headers });
      expect(settings.status).toBe(teamPlatform ? 409 : 404);
      expect(await settings.json()).toMatchObject({ error: { code: teamPlatform ? "read_only" : "not_found" } });
      // The evidence route requires both installed modules.
      const evidence = await fetch(address + "/api/team-board/local/task/bot/unity-review/run/log", { headers });
      expect(evidence.status).toBe(teamPlatform && unity ? 409 : 404);
      expect(await evidence.json()).toMatchObject({ error: { code: teamPlatform && unity ? "read_only" : "not_found" } });
      const download = await fetch(address + "/api/attachments/" + attachment.id, { headers });
      expect(download.status).toBe(200);
      expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes);
      expect(await (await fetch(address + "/api/viewpacks/" + pack.id, { headers })).json()).toEqual(pack);
    };
    await readBack();
    expect((await replace("mismatch")).status).toBe(409);
    expect(await replace(build.signature)).toMatchObject({ status: 500, body: { error: { message: "publication failed" } } });
    expect(server.hostPid).toBe(before.hostPid);
    expect(service.business).toBe(initial);
    expect(await (await fetch(control, { headers })).json()).toEqual(before);
    await readBack();

    const switchable = [...(teamPlatform ? ["orders", "chat", "gorilla"] : []), ...(unity ? ["unity"] : [])];
    for (const id of switchable) await plugins.change(id, { action: "disable" });
    const checkDisabled = async () => {
      for (const path of ["/api/team-board/gorilla/status", "/api/team-board/reply-settings", "/api/gorilla/chat/attention", "/api/unity/summary", "/api/unity/console"]) {
        const result = await fetch(address + path, { headers });
        expect(result.status).toBe(404);
        expect(await result.json()).toMatchObject({ error: { code: "not_found" } });
      }
      expect(enabledPlugins()).toEqual(standard);
      expect(plugins.list().find(p => p.id === "usage")?.state).toBe("running");
    };
    await checkDisabled();
    fail = false;
    const after = await replace(build.signature);
    expect(after).toMatchObject({ status: 200, body: { hostPid: server.hostPid, runtimePid: before.runtimePid, businessSignature: build.signature } });
    expect(server.hostPid).not.toBe(before.hostPid);
    expect(service.sessions).toBe(sessions);
    expect(service.runtime).toBe(runtime);
    await checkDisabled();
    for (const id of switchable.reverse()) await plugins.change(id, { action: "enable" });
    const chat = await fetch(address + "/api/gorilla/chat/attention", { headers });
    expect(chat.status).toBe(teamPlatform ? 200 : 404);
    await chat.json();
    expect(service.unity).toBe(verification);
    expect(service.internalPlugins).toBe(plugins);
    if (orders) expect(service.teamTasks).toBe(orders);
    for (const name of businessServices) {
      expect(service[name].constructor, name).not.toBe(initial[name].constructor);
      expect(service[name].store).toBe(store);
    }
    expect((await replace(build.signature)).status).toBe(409);
    await readBack();
    if (orders) {
      service.config.updateSettings({ teamTasksEnabled: true });
      const enabled = await fetch(address + "/api/team-board/reply-settings", { headers });
      expect(enabled.status).toBe(200);
      expect(await enabled.json()).toEqual(orders.board.replySettings);
    }
  } finally {
    try { await server?.close(); } finally {
      try { await service?.stopWorkflows(); } finally { store.close(); removeTempDir(root); }
    }
  }
}
