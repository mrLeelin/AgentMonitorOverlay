import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ClaudeProviderDef } from "./claude-env.js";

const mock = vi.hoisted(() => ({ query: vi.fn(), commands: vi.fn(), skills: vi.fn(), models: vi.fn(), close: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: mock.query }));
vi.mock("./executable.js", () => ({ requireClaudeCode: () => "C:/mock/claude.exe" }));
import { askCommandList, askModels, CLAUDE_FAST_TIER } from "./probe.js";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach } from "vitest";

let root: string;

beforeEach(() => {
  vi.clearAllMocks();
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-skill-probe-"));
  mock.commands.mockResolvedValue([{ name: "context", description: "上下文", builtin: true }, { name: "release-notes", description: "写发布说明" }]);
  mock.skills.mockResolvedValue({ skills: [{ name: "release-notes", description: "写发布说明" }] });
  mock.query.mockReturnValue({ supportedCommands: mock.commands, reloadSkills: mock.skills, supportedModels: mock.models, close: mock.close });
});
afterEach(() => removeTempDir(root));

describe("Claude first-message discovery", () => {
  it("uses the selected cwd/env and native skill list without yielding any model prompt", async () => {
    const cwd = join(root, "project"), home = join(root, "home");
    const dir = join(cwd, ".claude", "skills", "release-notes");
    mkdirSync(dir, { recursive: true }); mkdirSync(home);
    writeFileSync(join(dir, "SKILL.md"), "---\nname: release-notes\n---\n写发布说明。", "utf8");
    const env = { TEST_PROFILE: "selected", CLAUDE_CONFIG_DIR: home };
    const result = await askCommandList(env, cwd);
    expect(result.commands).toEqual([{ name: "context", description: "上下文", group: "runtime" }, { name: "release-notes", description: "写发布说明", group: "skill", skillPath: realpathSync(join(dir, "SKILL.md")) }]);
    const input = mock.query.mock.calls[0]![0];
    expect(input.options).toMatchObject({ cwd, env, settingSources: ["user", "project", "local"] });
    const prompts = [];
    for await (const prompt of input.prompt) prompts.push(prompt);
    expect(prompts).toEqual([]);
    expect(mock.close).toHaveBeenCalledOnce();
  });

  it("keeps commands and explains missing skill discovery on older CLIs", async () => {
    mock.skills.mockRejectedValue(new Error("unsupported reload_skills"));
    const result = await askCommandList({}, "C:/project");
    expect(result.commands).toHaveLength(2);
    expect(result.note).toContain("unsupported reload_skills");
    expect(mock.close).toHaveBeenCalledOnce();
  });

  it("closes the probe when command discovery fails", async () => {
    mock.commands.mockRejectedValue(new Error("CLI failed"));
    await expect(askCommandList({}, "C:/project")).rejects.toThrow("CLI failed");
    expect(mock.close).toHaveBeenCalledOnce();
  });
});

describe("Claude model list", () => {
  it("makes a missing cwd first (Studio's claude-home is absent with a local login), keeping Fast", async () => {
    mock.models.mockResolvedValue([{ value: "opus", displayName: "Opus", description: "", supportedEffortLevels: ["high"], supportsFastMode: true }, { value: "haiku", displayName: "Haiku", description: "" }]);
    const cwd = join(root, "claude-home");
    const models = await askModels({ id: "claude-subscription", label: "Claude", runtime: "claude", provider: null, model: "opus" }, {}, cwd);
    expect(existsSync(cwd)).toBe(true);
    expect(mock.query.mock.calls[0]![0].options).toMatchObject({ cwd });
    expect(models.map((m) => [m.id, m.fast?.tier ?? null])).toEqual([["opus", CLAUDE_FAST_TIER], ["haiku", null]]);
    expect(mock.close).toHaveBeenCalledOnce();
  });

  it("pulls and persists remote models for baseUrl Claude/GLM channels while keeping configured default model", async () => {
    const { Store } = await import("../../store/store.js");
    const { ClaudeRuntime } = await import("../../host-runtimes.js");
    const { StaticCredentialReader } = await import("../credentials.js");
    const store = new Store(join(root, "studio.db"));
    try {
      const listSiteModels = vi.fn(async () => ["glm-5.3[1m]", "glm-5.4-remote"]);
      const endpoint: ClaudeProviderDef = { baseUrl: "https://glm.example", models: [{ id: "glm-5.3[1m]", label: "GLM-5.3（1M 上下文）", efforts: ["low", "high"] }] };
      const runtime = new ClaudeRuntime({
        store,
        profiles: [{ id: "claude-glm", label: "GLM", runtime: "claude", provider: "glm", model: "glm-custom-default", credentialId: "glm-5.2" }],
        providers: { glm: endpoint },
        credentials: new StaticCredentialReader({ "glm-5.2": "sk-glm" }),
        claudeHome: join(root, "claude-home"),
        listSiteModels,
      });
      const before = await runtime.choices("claude-glm");
      expect(before.models.map((m) => m.id)).toEqual(["glm-5.3[1m]"]);

      const refreshed = await runtime.choices("claude-glm", true);
      expect(listSiteModels).toHaveBeenCalledWith("https://glm.example", "sk-glm");
      expect(refreshed.models.map((m) => m.id)).toEqual(["glm-custom-default", "glm-5.3[1m]", "glm-5.4-remote"]);
      expect(refreshed.models[0]).toMatchObject({ id: "glm-custom-default", isDefault: true });
      expect(refreshed.models[1]).toMatchObject({ id: "glm-5.3[1m]", label: "GLM-5.3（1M 上下文）" });
      // Persisted across reads without another remote call.
      const again = await runtime.choices("claude-glm");
      expect(again.models.map((m) => m.id)).toEqual(["glm-custom-default", "glm-5.3[1m]", "glm-5.4-remote"]);
      expect(listSiteModels).toHaveBeenCalledTimes(1);
      const pending = runtime.choices("claude-glm", true);
      endpoint.baseUrl = "https://new.example";
      store.setKv("claude:remote-models:claude-glm", "");
      await expect(pending).rejects.toThrow("渠道配置已更改");
      expect(store.getKv("claude:remote-models:claude-glm")?.value).toBe("");
    } finally {
      store.close();
    }
  });
});
