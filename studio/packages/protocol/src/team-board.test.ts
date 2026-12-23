import { expect, it } from "vitest";
import { GORILLA_GUIDE_URL, gorillaBoardSource, gorillaCardIds, gorillaCardUrl, gorillaProjectFromSource, parseGorillaReference } from "./team-board.js";

it("preserves published work order URLs, source keys and the guide across clients", () => {
  expect(GORILLA_GUIDE_URL).toBe("https://workbench.dxx.cn/ai/api/board/files/BOARD.md");
  for (const [projectId, itemId, number, title] of [
    ["pj_alphatest", "cd_firstcard", "#28", "核对任务说明"],
    ["pj_betatest", "cd_secondcard", "#73", "检查结算界面"],
  ] as const) {
    const source = gorillaBoardSource(projectId);
    expect(source).toBe("https://workbench.dxx.cn/ai/board/projects/" + projectId);
    expect(gorillaProjectFromSource(source)).toBe(projectId);
    const url = gorillaCardUrl(projectId, itemId);
    expect(url).toBe(`https://workbench.dxx.cn/ai/board/?project=${projectId}&card=${itemId}`);
    expect(parseGorillaReference({ url, number, title })).toEqual({ projectId, itemId, projectName: "", key: number, title });
  }
});

it("keeps saved links on the exact board path and checks both ids", () => {
  const card = gorillaCardUrl("pj_alphatest", "cd_firstcard");
  const subpage = card.replace("/board/", "/board/sub/");
  expect(gorillaCardIds(new URL(subpage))).toEqual({ projectId: "pj_alphatest", itemId: "cd_firstcard" });
  for (const url of [subpage, "bad URL", card.replace("https:", "http:"), card.replace("workbench.dxx.cn", "example.invalid"),
    gorillaCardUrl("short", "cd_firstcard"), gorillaCardUrl("pj_alphatest", "cd_firstcard&card=another")]) {
    expect(parseGorillaReference({ url })).toBeNull();
  }
  expect(parseGorillaReference(null)).toBeNull();
});
