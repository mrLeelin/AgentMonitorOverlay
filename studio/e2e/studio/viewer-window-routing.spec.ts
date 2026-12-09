import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Session, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

test("the formal file and pack endpoints open separate windows after pinning", async () => {
  studio = await launchStudio();
  const { app, api } = studio;
  const dir = studio.workspace("routing");
  writeFileSync(join(dir, "one.txt"), "First file\n");
  writeFileSync(join(dir, "two.txt"), "Second file\n");
  const ws = await api<Workspace>("POST", "/api/workspaces", { path: dir });

  const [file] = await Promise.all([
    app.waitForEvent("window"),
    api("POST", "/api/review/open", { workspaceId: ws.id, mode: "file", file: "one.txt" }),
  ]);
  await expect(file.getByTestId("viewer-code")).toContainText("First file");
  await file.getByTestId("viewer-pin").click();

  const [pack] = await Promise.all([
    app.waitForEvent("window"),
    api("POST", "/api/viewpacks", { workspaceId: ws.id, title: "Second pack", items: [{ kind: "file", path: "two.txt" }] }),
  ]);
  await expect(pack.getByTestId("viewpack-title")).toHaveText("Second pack");
  await expect(file.getByTestId("viewer-code")).toContainText("First file");
});

test("files and AI packs share only their session's preview, and pinning preserves it", async () => {
  studio = await launchStudio();
  const { app, api, page } = studio;
  const dir = studio.workspace("sessions");
  writeFileSync(join(dir, "one.txt"), "First file\n");
  writeFileSync(join(dir, "two.txt"), "Second file\n");
  const ws = await api<Workspace>("POST", "/api/workspaces", { path: dir });
  const { task, session: a } = await api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "Routing",
    workspaceId: ws.id,
    firstSession: { profileId: "codex-mock" },
  });
  const b = await api<Session>("POST", `/api/tasks/${task.id}/sessions`, { profileId: "codex-mock" });
  await api("PATCH", `/api/sessions/${a.id}`, { title: "Routing session A" });

  const openFile = (session: Session, file: string) =>
    api("POST", "/api/review/open", { workspaceId: ws.id, sessionId: session.id, mode: "file", file });
  const [first] = await Promise.all([app.waitForEvent("window"), openFile(a, "one.txt")]);
  await expect(first.getByTestId("viewer-code")).toContainText("First file");
  await expect(first).toHaveURL(new RegExp(`[?&]session=${a.id}&`));

  const openPack = (session: Session, title: string) =>
    api("POST", `/api/sessions/${session.id}/messages`, {
      text: `[[mcp: view_open ${JSON.stringify({ title, items: [{ kind: "file", path: "two.txt" }] })}]]`,
    });
  const [second] = await Promise.all([app.waitForEvent("window"), openPack(b, "B pack")]);
  await expect(second.getByTestId("viewpack-title")).toHaveText("B pack");
  await expect(second).toHaveURL(new RegExp(`[?&]session=${b.id}&`));
  await expect(first.getByTestId("viewer-code")).toContainText("First file");

  await openPack(a, "A pack");
  await expect(first.getByTestId("viewpack-title")).toHaveText("A pack");
  await expect(first).toHaveURL(new RegExp(`[?&]session=${a.id}&`));
  await expect(second.getByTestId("viewpack-title")).toHaveText("B pack");

  await first.getByTestId("viewer-pin").click();
  await expect(first.getByTestId("viewer-pin")).toHaveAttribute("aria-pressed", "true");
  const [replacement] = await Promise.all([app.waitForEvent("window"), openFile(a, "one.txt")]);
  await expect(replacement.getByTestId("viewer-code")).toContainText("First file");
  await expect(first.getByTestId("viewpack-title")).toHaveText("A pack");
  await expect(second.getByTestId("viewpack-title")).toHaveText("B pack");

  await page.getByTestId("task-card").filter({ hasText: "Routing" }).click();
  await page.getByTestId("session-row").filter({ hasText: "Routing session A" }).click();
  const windowCount = app.windows().length;
  await page.getByTestId("tool-open-pack").first().click();
  await expect(replacement.getByTestId("viewpack-title")).toHaveText("A pack");
  await expect(replacement).toHaveURL(new RegExp(`[?&]session=${a.id}&`));
  expect(app.windows()).toHaveLength(windowCount);
  await expect(first.getByTestId("viewpack-title")).toHaveText("A pack");
  await expect(second.getByTestId("viewpack-title")).toHaveText("B pack");
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow())).toBeNull();
});
