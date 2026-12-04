import { expect, type Locator, type Page } from "@playwright/test";

type Root = Page | Locator;

function ownerPage(root: Root): Page {
  return "page" in root ? root.page() : root;
}

/** Pick a project on the new-task page through the V1 project pill + ChoicePicker. */
export async function pickDraftProject(root: Root, name: string): Promise<void> {
  await root.getByTestId("draft-project-pick").click();
  const page = ownerPage(root);
  const picker = page.getByTestId("choice-picker");
  await picker.getByRole("option").filter({ has: page.locator(".choice-name", { hasText: new RegExp(`^${escapeRegExp(name)}$`) }) }).first().click();
  await expect(picker).toHaveCount(0);
}

/** Pick a topic on the new-task page through the V1 topic pill + ChoicePicker. */
export async function pickDraftTopic(root: Root, name: string): Promise<void> {
  await root.getByTestId("draft-topic-pick").click();
  const page = ownerPage(root);
  const picker = page.getByTestId("choice-picker");
  await picker.getByRole("option").filter({ has: page.locator(".choice-name", { hasText: new RegExp(`^${escapeRegExp(name)}$`) }) }).first().click();
  await expect(picker).toHaveCount(0);
}

/** Open the optional task-name drawer when collapsed and fill it. */
export async function fillDraftTitle(root: Root, title: string): Promise<Locator> {
  const input = root.getByRole("textbox", { name: "任务名", exact: true });
  if (!(await input.isVisible())) await root.getByTestId("draft-title-toggle").click();
  await expect(input).toBeVisible();
  await input.fill(title);
  return input;
}

export async function expectDraftProject(root: Root, name: string): Promise<void> {
  await expect(root.getByTestId("draft-project-pick")).toHaveAccessibleName(`项目：${name}`);
}

export async function expectDraftTopic(root: Root, name: string): Promise<void> {
  await expect(root.getByTestId("draft-topic-pick")).toHaveAccessibleName(`专题：${name}`);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
