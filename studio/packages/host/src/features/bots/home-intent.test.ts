import type { Workspace } from "@amo-studio/protocol";
import { describe, expect, it } from "vitest";
import { homeIntent, homeWorkLocation, targetHomeProject } from "./home-intent.js";

it.each([
  ["只读检查，不要用独立工作树", true, false],
  ["只读审查，不必再新建一个独立工作树", true, false],
  ["只读，使用隔离工作树", true, true],
  ["只读检查，按 HEAD 核对", true, true],
  ["只读核对，文档中提到「新建工作树」", true, false],
  ["开发页面，禁止使用新工作树", false, false],
  ["带队开发模块", false, true],
] as const)("uses the requested working directory for %s", (text, readOnly, useWorktree) => {
  expect(homeWorkLocation(text, true)).toEqual({ readOnly, useWorktree });
});

it("uses the source by default for solo work and honors explicit isolation", () => {
  expect(homeWorkLocation("整理说明", false).useWorktree).toBe(false);
  expect(homeWorkLocation("整理说明，仅读取文件，使用独立工作树", false)).toEqual({ readOnly: true, useWorktree: true });
  expect(homeWorkLocation("修改页面，不要创建独立工作树", false).useWorktree).toBe(false);
});

describe("homeIntent", () => {
  it.each([
    ["帮我修复商城重复购买", "修复商城重复购买"],
    ["麻烦你帮我修好结算按钮！", "修好结算按钮"],
    ["你来修复商城订单进度条", "修复商城订单进度条"],
    ["新增订单查询接口和发货提醒", "新增订单查询接口和发货提醒"],
    ["请把登录按钮改成蓝色", "把登录按钮改成蓝色"],
    ["帮我修一下库存排序", "修一下库存排序"],
    ["请开发商城系统的登录功能", "开发商城系统的登录功能"],
    ["请实现商城系统的完整退款流程", "实现商城系统的完整退款流程"],
    ["帮我开发一套完整的商城系统测试用例", "开发一套完整的商城系统测试用例"],
    ["修复结算逻辑，然后补测试", "修复结算逻辑，然后补测试"],
    ["请修复昨天发现的登录问题", "修复昨天发现的登录问题"],
    ["新增一个继续购物按钮", "新增一个继续购物按钮"],
    ["给我一份商城接口测试报告", "一份商城接口测试报告"],
    ["生成机器人建议清单.md", "生成机器人建议清单.md"],
    ["生成机器人建议并写入文档", "生成机器人建议并写入文档"],
    ["修复机器人建议", "修复机器人建议"],
    ["编写包含「task-checkout」示例的使用文档", "编写包含「task-checkout」示例的使用文档"],
    ["Please fix duplicate checkout.", "fix duplicate checkout."],
  ])("executes a concrete single assignment: %s", (text, title) => {
    expect(homeIntent(text)).toEqual({ kind: "execute", title });
  });

  it.each([
    ["帮我开发一套完整的商城系统", "开发一套完整的商城系统"],
    ["请搭建整套仓储平台，包括后台管理", "搭建整套仓储平台，包括后台管理"],
    ["帮我从零搭建一套商城系统", "从零搭建一套商城系统"],
    ["请开主控完成商城", "开主控完成商城"],
    ["请带队核对工单34的真实验收数据。只读核对，不要改文件、提交或发布。", "带队核对工单34的真实验收数据"],
    ["请开主控复核退回记录，禁止修改任何代码", "开主控复核退回记录，禁止修改任何代码"],
    ["你来带队完成商城", "带队完成商城"],
    ["麻烦你牵头交付新版商城", "牵头交付新版商城"],
    ["请你安排分工完成结算改版", "安排分工完成结算改版"],
    ["Please build a complete storefront system", "build a complete storefront system"],
  ])("leads a full system or explicit team assignment: %s", (text, title) => {
    expect(homeIntent(text)).toEqual({ kind: "lead", title });
  });

  it.each([
    "上次商城的问题继续改一下",
    "继续昨天那张卡",
    "麻烦你接着做上次的商城任务",
    "继续 task-checkout，补充边界测试",
    "在原卡上追加库存校验要求",
    "请在原卡上修复支付校验",
    "请修改 task-checkout 的支付校验",
    "Please resume task-checkout",
  ])("routes explicit continuation to the original card: %s", text => {
    expect(homeIntent(text)).toEqual({ kind: "existing" });
  });

  it.each([
    "完成了商城页面",
    "修复登录按钮是啥意思",
    "开发商城为啥需要这么久",
    "这个报错是什么意思",
    "我只想了解怎么做，不要建任务",
    "帮我看下排行榜改到哪了",
    "昨天那张卡进度如何",
    "汇报一下 task-checkout 的进度",
    "修复订单大概要多久",
    "帮我修复登录按钮吗",
    "麻烦帮我修复登录按钮吗，谢谢",
    "修复订单？",
    "继续昨天那张卡吗",
    "请修复结算逻辑\n（仅聊天，不要建卡。）",
    "修复商城订单，先不要开工",
    "带队核对验收数据，不要改文件，也不要开工",
    "带队核对验收数据，不要改文件，不要开主控",
    "带队修复商城，不要修改代码",
    "请开主控核对工单，只讨论，不要改文件",
    "修复商城订单，不要另开新任务",
    "暂不修复登录按钮",
    "不要帮我开发一套完整的商城系统",
    "只讨论开发一套完整的商城系统",
    "先聊聊商城开发，再考虑带队",
    "  「帮我修复商城重复购买」",
    "请：『你来带队完成商城』",
    "> 继续昨天那张卡",
    "原话是：帮我修复商城重复购买",
    "引用：继续 task-checkout",
    "他说帮我修复商城重复购买",
    "给我一个思路",
    "先生成机器人的建议。",
    "生成机器人建议",
    "请帮我生成三条界面优化建议！",
    "给我一份机器人改进建议",
    "商城重复购买",
    "帮我修复一下",
    "帮我开发一套",
    "你来带队完成",
    "商城系统",
    "继续",
    "继续修复商城",
    "继续查看昨天那张卡",
    "昨天那张卡",
    "task-checkout",
    "在原卡上有一条备注",
    "Hi, good morning",
    "Please don't fix duplicate checkout",
  ])("keeps questions, vetoes, quotes and unclear requests in chat: %s", text => {
    expect(homeIntent(text)).toEqual({ kind: "chat" });
  });
});

describe("home chat project references", () => {
  const shop: Workspace = { id: "ws-shop", name: "Shop", path: "E:/Shop", createdAt: "2026-12-21T00:00:00Z" };
  const stock: Workspace = { ...shop, id: "ws-stock", name: "Stock", path: "E:/Stock" };
  const projects = [shop, stock];

  it("keeps explicit targets and classifies the request after the project prefix", () => {
    const text = "请在 Shop 项目中修复商城重复购买";
    expect(targetHomeProject(projects, text)).toBe(shop);
    expect(homeIntent(text, shop)).toEqual({ kind: "execute", title: "修复商城重复购买" });
    expect(homeIntent("@ws-shop 你来带队完成商城", shop)).toEqual({ kind: "lead", title: "带队完成商城" });
    expect(homeIntent("在 Shop 项目继续昨天那张卡", shop)).toEqual({ kind: "existing" });
    expect(homeIntent("在 Shop 项目修复订单要多久", shop)).toEqual({ kind: "chat" });
    expect(homeIntent("在 Shop 项目先生成机器人的建议。", shop)).toEqual({ kind: "chat" });
  });

  it("retains the selected project for local work and leaves unknown or conflicting targets unresolved", () => {
    const local = "请在当前项目修复订单";
    const unknown = "请在 Unknown 项目修复订单";
    expect(targetHomeProject(projects, local, shop.id)).toBe(shop);
    expect(homeIntent(local, shop)).toEqual({ kind: "execute", title: "修复订单" });
    expect(homeIntent("在当前项目中修复订单", shop)).toEqual({ kind: "execute", title: "修复订单" });
    expect(targetHomeProject(projects, unknown, shop.id)).toBeUndefined();
    expect(homeIntent(unknown)).toEqual({ kind: "execute", title: "修复订单" });
    expect(targetHomeProject(projects, "请在 Stock 项目修复订单", shop.id)).toBeUndefined();
    expect(targetHomeProject(projects, "请修复订单，参考 Stock 的校验规则")).toBeUndefined();
    expect(targetHomeProject(projects, "请在 ws-shop 和 Stock 项目修复订单")).toBeUndefined();
  });
});
