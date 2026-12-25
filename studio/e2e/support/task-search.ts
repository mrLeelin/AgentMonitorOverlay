import { expect, type Page } from "@playwright/test";

/** Child cards are grouped under the lead on the board. Search opens the original task directly. */
export async function openTaskByTitle(page: Page, title: string) {
  await page.getByTestId("search-input").waitFor({ state: "attached" });
  await page.keyboard.press("Control+k");
  await page.getByTestId("search-input").fill(title);
  const result = page.getByTestId("search-row").filter({ has: page.locator(".search-kind", { hasText: /^任务$/ }) })
    .filter({ has: page.locator(".search-title", { hasText: title }) });
  await result.click();
  await expect(page.getByTestId("task-title")).toContainText(title);
}
