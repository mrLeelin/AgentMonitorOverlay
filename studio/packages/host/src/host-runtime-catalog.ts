import { join } from "node:path";
import { isLocalRuntime, type LocalRuntime, type ModelProfile, type StudioModules } from "@amo-studio/protocol";
import type { StartHostOptions } from "./host-process.js";
import type { hostPaths } from "./host-files.js";
import type { HostService } from "./service.js";
import type { Store } from "./store/store.js";
import type { CredentialReader } from "./runtime/credentials.js";
import type { ChannelRegistry } from "./runtime/channels.js";
import type { ClaudeAccounts } from "./runtime/claude/accounts.js";
import type { CodexRuntimeOptions } from "./runtime/codex/codex-runtime.js";
import type { McpIdentities } from "./mcp/identity.js";
import type { SessionRuntimeApi } from "./runtime/runtime.js";
import type { McpLaunch } from "./runtime/mcp-launch.js";
import { CLAUDE_CODE_MISSING, findClaudeCode } from "./runtime/claude/executable.js";
import { dshUnavailable } from "./runtime/dsh/install.js";
import { piUnavailable } from "./runtime/pi/pi-runtime.js";
import { agyUnavailable } from "./runtime/antigravity/antigravity-runtime.js";
import { amoInstructions, amoToolsFor, botInstructions, isBotCaller } from "./mcp/tools.js";
import { withToolInventory } from "./mcp/tool-inventory.js";
import { missingWorkGuidance, readExecutionPlanMode } from "./core/plan-guidance.js";
import { NO_MODEL_PROCESS } from "./core/role.js";
import { recordRole, roleCard, roleCardDelivery, roleCardFor } from "./features/guide/role.js";
import { AntigravityRuntime, ClaudeRuntime, CodexRuntime, DeepSeekRuntime, DshRuntime, PiRuntime } from "./host-runtimes.js";

interface Context {
  channels: ChannelRegistry;
  service(): HostService;
}

interface ManagedContext extends Context {
  modules: StudioModules;
  paths: ReturnType<typeof hostPaths>;
  localClaudeHome: string;
  claudeAccounts: ClaudeAccounts;
  identities: McpIdentities;
  mcp(): { url: string; token: string } | null;
}

type ManagedRuntime = SessionRuntimeApi & { closeAll(): Promise<void> };
type Entry = { unavailable(profile: ModelProfile): string | undefined };

/** Keep each availability probe next to the matching factory. Never cache a credential or executable probe. */
export function runtimeCatalog(options: StartHostOptions, store: Store, credentials: CredentialReader) {
  // Codex server ownership is separate: an external manager and an existing relay must outlive a failed attachment.
  const codex = {
    unavailable: () => undefined,
    create({ channels, service, servers, kept, identities }: Context & Pick<CodexRuntimeOptions, "servers" | "kept" | "identities">) {
      const profiles = channels.profiles;
      return new CodexRuntime({
        kept, store, servers, profiles,
        balanceFor: (profileId) => {
          if (!profiles.some((p) => p.id === profileId && p.balance)) return null;
          const ask = channels.balanceOf(profileId);
          return ask && { profileId, ...ask };
        },
        ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
        ...(identities ? { identities } : {}),
        roleInstructions: (draft): string | undefined => {
          try {
            // The AMO MCP server's own instructions say the rest.
            return roleCardFor(service(), { ...draft, kind: "main", runtime: "codex" });
          } catch {
            return undefined;
          }
        },
        roleGiven: (sessionId): void => {
          try {
            recordRole(service(), sessionId);
          } catch {
            // Its card is still what amo_whoami says.
          }
        },
      });
    },
  };

  const managed = {
    claude: {
      unavailable: () => findClaudeCode() ? undefined : CLAUDE_CODE_MISSING,
      create({ modules, channels, paths, claudeAccounts, service }) {
        const profiles = channels.profiles;
        return new ClaudeRuntime({
          reviewPlan: (id, plan, signal) => service().planReviews.native(id, plan, signal),
          teamPlatform: () => modules.teamPlatform && service().hasTeamPlatform,
          store,
          profiles,
          providers: channels.claudeProviders,
          credentials,
          claudeHome: paths.claudeHome,
          ...(options.claudeBaseEnv ? { baseEnv: options.claudeBaseEnv } : {}),
          // Only an explicit dir is passed down: otherwise the CLI is left to find ~/.claude (and ~/.claude.json) itself.
          ...(options.localClaudeHome ? { localClaudeHome: options.localClaudeHome } : {}),
          accounts: claudeAccounts,
          mcp: { launch: (target, native): McpLaunch => service().mcp.launch(target, native), noteStatus: (sessionId, list): void => service().mcp.noteStatus(sessionId, list) },
          mcpTools: (sessionId): ReturnType<typeof amoToolsFor> => {
            const current = () => amoToolsFor(service(), { sessionId });
            return withToolInventory(current(), current);
          },
          roleInstructions: (sessionId): ReturnType<typeof roleCardDelivery> => roleCardDelivery(service(), sessionId),
          amoInstructions: (): string => amoInstructions(service()),
        });
      },
    },
    dsh: {
      unavailable: () => options.dshAgent ? undefined : dshUnavailable(store) ?? undefined,
      create({ channels, paths, identities, mcp, service }) {
        const profiles = channels.profiles;
        return new DshRuntime({
          store,
          profiles,
          credentials,
          providers: channels.dshProviders,
          dir: paths.dsh,
          mcp,
          mcpServers: { launch: (target, native): McpLaunch => service().mcp.launch(target, native) },
          identities,
          ...(options.dshAgent ? { agent: options.dshAgent } : {}),
          ...(options.dshEnv ? { env: options.dshEnv } : {}),
          ...(options.dshFolderAccess !== undefined ? { folderAccess: options.dshFolderAccess } : {}),
          ...(options.dshFolderScanMs !== undefined ? { folderScanEveryMs: options.dshFolderScanMs } : {}),
          ...(options.dshAutoQuietMs !== undefined ? { autoQuietMs: options.dshAutoQuietMs } : {}),
          ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
          ...(options.dshAutoStallMs !== undefined ? { autoStallMs: options.dshAutoStallMs } : {}),
        });
      },
    },
    pi: {
      unavailable: () => options.pi?.command ? undefined : piUnavailable() ?? undefined,
      create({ channels, mcp, identities, service }) {
        const profiles = channels.profiles;
        return new PiRuntime(store, profiles, {
          dir: join(options.dataDir, "pi"),
          mcp,
          identities,
          mcpServers: { launch: (target, native): McpLaunch => service().mcp.launch(target, native) },
          ...options.pi,
        });
      },
    },
    antigravity: {
      unavailable: () => options.antigravity?.agent ? undefined : agyUnavailable() ?? undefined,
      create({ channels, identities, mcp, service }) {
        const profiles = channels.profiles;
        return new AntigravityRuntime({
          store,
          profiles,
          dir: join(options.dataDir, "antigravity"),
          mcp,
          identities,
          mcpServers: { launch: (target, native): McpLaunch => service().mcp.launch(target, native) },
          leadMcpToolAllowed: (sessionId, name): boolean => amoToolsFor(service(), { sessionId }).some((tool) => tool.name === name && (tool.readOnly || tool.autoApprove)),
          ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
          ...options.antigravity,
        });
      },
    },
    deepseek: {
      unavailable: (p) => credentials.read(p.credentialId ?? "deepseek-v4") ? undefined : "请先保存 DeepSeek API Key",
      create({ channels, localClaudeHome, service }) {
        const profiles = channels.profiles;
        return new DeepSeekRuntime(store, profiles, { credentials, ...(options.deepseekClient ? { client: options.deepseekClient } : {}), tools: (id): ReturnType<typeof amoToolsFor> => amoToolsFor(service(), { sessionId: id }),
          instructions: (id,tools): string => isBotCaller(service(), { sessionId: id })
            ? [botInstructions(service().hasTeamPlatform,tools), NO_MODEL_PROCESS, missingWorkGuidance("deepseek", readExecutionPlanMode(store))].join("\n")
            : `${amoInstructions(service())}\n\n${roleCard(service(), id)}`,
          skills: { ...(options.codexEnv?.CODEX_HOME ? { codexHome: options.codexEnv.CODEX_HOME } : {}), claudeHome: localClaudeHome } });
      },
    },
  } satisfies Record<Exclude<LocalRuntime, "codex">, Entry & { create(context: ManagedContext): ManagedRuntime }>;
  const entries = { codex, ...managed } satisfies Record<LocalRuntime, Entry>;
  type Managed = { [K in keyof typeof managed]: ReturnType<typeof managed[K]["create"]> };

  return {
    unavailable(profile: ModelProfile) {
      return isLocalRuntime(profile.runtime) ? entries[profile.runtime].unavailable(profile) : undefined;
    },
    createCodex: codex.create,
    createManaged(context: ManagedContext, own: (adapter: ManagedRuntime) => void): Managed {
      // Record each adapter immediately. The next constructor may throw.
      return Object.fromEntries(Object.entries(managed).map(([name, entry]) => {
        const adapter = entry.create(context);
        own(adapter);
        return [name, adapter];
      })) as Managed;
    },
  };
}
