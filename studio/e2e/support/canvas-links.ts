import { expect, type Locator, type Page } from "@playwright/test";

export async function linkDependency(page: Page, source: Locator, target: Locator) {
  await source.click({ button: "right" });
  await page.getByTestId("canvas-menu").getByTestId("menu-link").click();
  // The source's floating details can cover the next card. Closing them keeps the link operation active.
  await page.getByTestId("canvas-detail").getByRole("button", { name: "关闭详情" }).click();
  await target.click();
}

export async function rightClickLine(page: Page, hit: Locator) {
  const at = await hit.evaluate((el) => {
    const p = el as SVGGeometryElement;
    const matrix = p.getScreenCTM()!;
    for (const fraction of [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8]) {
      const point = p.getPointAtLength(p.getTotalLength() * fraction).matrixTransform(matrix);
      if (document.elementFromPoint(point.x, point.y) === p) return { x: point.x, y: point.y };
    }
    return null;
  });
  expect(at, "an unobstructed point on the requested connector").not.toBeNull();
  await page.mouse.click(at!.x, at!.y, { button: "right" });
  await expect(page.getByTestId("canvas-menu")).toBeVisible();
}
