import { botTaskExecution, type Workspace } from "@amo-studio/protocol";
import { describe, expect, it } from "vitest";
import { homeIntent } from "./home-intent.js";

describe("single-bot task execution", () => {
  it.each([
    ["你自己开发一套完整的商城系统", "execute"],
    ["独立实现完整的商城系统", "execute"],
    ["开发完整的商城系统，你自己做", "execute"],
    ["请帮我开发完整的商城系统", "lead"],
    ["帮我开发一个商城系统", "lead"],
    ["你自己做，开发一个商城系统", "execute"],
    ["开发一个商城系统，这个你自己做", "execute"],
    ["我想让你自己开发一个商城系统", "execute"],
    ["帮我开发一个商城系统，不要找其他机器人", "execute"],
    ["帮我修改购物车，这次你来带队", "lead"],
    ["你带队，把这个功能做完", "lead"],
    ["你带队，把这个功能做好", "lead"],
    ["帮我修复订单，你来带队", "lead"],
    ["修改「你来带队」按钮", "execute"],
    ["更新文档，示例为「修复订单，你来带队」", "execute"],
    ["修改商城系统中的支付按钮", "execute"],
    ["请制作独立测试报告", "execute"],
  ])("matches the manual task route for %s", (text, kind) => {
    expect(botTaskExecution(text)).toBe(kind);
    expect(homeIntent(text).kind).toBe(kind);
  });

  it("respects explicit instructions after the project", () => {
    const project = { id: "ws-shop", name: "Shop" } as Workspace;
    for (const text of ["在 Shop 项目请你自己开发一套完整的商城系统", "在 Shop 项目请你来带队完成商城", "@ws-shop 你来带队完成商城", "在 @Shop 项目你负责带队完成商城"]) {
      expect(botTaskExecution(text, project)).toBe(homeIntent(text, project).kind);
    }
    expect(homeIntent("在 Shop 项目请你自己开发一套完整的商城系统", project).kind).toBe("execute");
    expect(homeIntent("在 Shop 项目请你来带队完成商城", project).kind).toBe("lead");
  });

  it("does not treat the person's own part as a restriction on the bot", () => {
    expect(botTaskExecution("你负责带队，独立完成的部分交给我")).toBe("lead");
  });

  it("uses the same task defaults for manual creation", () => {
    expect(botTaskExecution("修复购物车")).toBe("execute");
    expect(botTaskExecution("修复购物车，这个你自己做")).toBe("execute");
    expect(botTaskExecution("在 Shop 项目你独立实现商城系统", { name: "Shop", id: "ws-shop" })).toBe("execute");
  });

  it.each(["你带队，先讨论方案", "你带队，修复订单吗", "你带队，别开工", "你自己开发完整的商城系统，只讨论", "你带队，看看进展", "你自己做"])("does not authorize work for %s", text => {
    expect(homeIntent(text)).toEqual({ kind: "chat" });
  });
});
