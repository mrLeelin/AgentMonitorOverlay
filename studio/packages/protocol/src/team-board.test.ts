import { expect, it } from "vitest";
import { countGorillaBadge, DEFAULT_TEAM_BOARD_BADGE, GORILLA_GUIDE_URL, gorillaBoardSource, gorillaCardIds, gorillaCardUrl, gorillaProjectFromSource, normalizeTeamBoardBadge, parseGorillaReference, validateTeamBoardBadgeInput, type GorillaBoardSnapshot } from "./team-board.js";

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

it("counts mine and connected robot cards across default roles and custom project columns", () => {
  const boards: GorillaBoardSnapshot[] = [
    {
      id: "pj_default01",
      name: "标准看板",
      columns: [
        { id: "col_todo", name: "待办", role: "todo" },
        { id: "col_doing", name: "进行中", role: "doing" },
        { id: "col_review", name: "待验收", role: "review" },
      ],
      cards: [
        { id: "cd_mine0001", columnId: "col_todo", role: "todo", assignee: { id: "u_me", kind: "person" } },
        { id: "cd_robot001", columnId: "col_doing", role: "doing", assignee: { id: "bot_linked", kind: "robot" } },
        { id: "cd_otherbot", columnId: "col_todo", role: "todo", assignee: { id: "bot_other", kind: "robot" } },
        { id: "cd_review01", columnId: "col_review", role: "review", assignee: { id: "u_me", kind: "person" } },
        { id: "cd_archived", columnId: "col_todo", role: "todo", archived: true, assignee: { id: "u_me", kind: "person" } },
      ],
    },
    {
      id: "pj_custom01",
      name: "自定义看板",
      columns: [
        { id: "col_pool", name: "需求池" },
        { id: "col_dev", name: "研发中" },
        { id: "col_qa", name: "测试中" },
      ],
      cards: [
        { id: "cd_c_mine01", columnId: "col_pool", assignee: { id: "u_me", kind: "person" } },
        { id: "cd_c_dev001", columnId: "col_dev", assignee: { id: "bot_linked", kind: "robot" } },
        { id: "cd_c_qa0001", columnId: "col_qa", assignee: { id: "u_me", kind: "person" } },
      ],
    },
  ];

  // Default: only standard todo/doing roles match, custom board columns without role are skipped until configured.
  expect(countGorillaBadge(boards, { settings: DEFAULT_TEAM_BOARD_BADGE, meId: "u_me", robotId: "bot_linked" }))
    .toEqual({ total: 2, mine: 1, robot: 1 });

  // Custom columns override for pj_custom01: pick 需求池 + 研发中.
  const withCustom = normalizeTeamBoardBadge({
    ...DEFAULT_TEAM_BOARD_BADGE,
    projectColumns: { pj_custom01: ["col_pool", "col_dev"] },
  });
  expect(countGorillaBadge(boards, { settings: withCustom, meId: "u_me", robotId: "bot_linked" }))
    .toEqual({ total: 4, mine: 2, robot: 2 });

  // Empty custom array ignores the whole board.
  const ignoredDefault = normalizeTeamBoardBadge({
    ...withCustom,
    projectColumns: { ...withCustom.projectColumns, pj_default01: [] },
  });
  expect(countGorillaBadge(boards, { settings: ignoredDefault, meId: "u_me", robotId: "bot_linked" }))
    .toEqual({ total: 2, mine: 1, robot: 1 });

  // Mine-only and disabled.
  expect(countGorillaBadge(boards, { settings: { ...withCustom, includeRobot: false }, meId: "u_me", robotId: "bot_linked" }))
    .toEqual({ total: 2, mine: 2, robot: 0 });
  expect(countGorillaBadge(boards, { settings: { ...withCustom, enabled: false }, meId: "u_me", robotId: "bot_linked" }))
    .toEqual({ total: 0, mine: 0, robot: 0 });
});

it("validates and normalizes teamBoardBadge input", () => {
  expect(validateTeamBoardBadgeInput({
    enabled: true,
    includeMine: true,
    includeRobot: false,
    roles: ["doing", "todo"],
    projectColumns: { pj_custom01: ["c1", "c1", "c2"] },
  })).toEqual({
    enabled: true,
    includeMine: true,
    includeRobot: false,
    roles: ["todo", "doing"],
    projectColumns: { pj_custom01: ["c1", "c2"] },
  });
  expect(() => validateTeamBoardBadgeInput({ roles: ["bad"] })).toThrow();
  expect(() => validateTeamBoardBadgeInput({ projectColumns: { bad_id: ["c1"] } })).toThrow();
});
