import type { Id, StudioModules } from "@amo-studio/protocol";
import type { CredentialReader, CredentialStore } from "../runtime/credentials.js";
import type { TerminalLauncher } from "../terminal/launcher.js";
import type { ChannelRegistry } from "../runtime/channels.js";
import type { DshRuntime } from "../runtime/dsh/dsh-runtime.js";
import type { ClaudeAccounts } from "../runtime/claude/accounts.js";

/** Startup inputs. Features depend on this contract, never the process that assembled it. */
export type HostOptions = Partial<StudioModules> & {
  /** startHost starts persisted work after its HTTP MCP endpoint is listening. */
  deferWorkflows?: boolean;
  launcher?: TerminalLauncher;
  credentials?: CredentialReader | CredentialStore;
  /** Where the common space lives when it is first made; default `common/` next to the database. */
  commonDir?: string;
  /** The person's Claude Code config dir (设置 → 模型 shows whether it holds a login); default theirs, ~/.claude. */
  localClaudeHome?: string;
  /** The person's Claude Code config file (~/.claude.json, or in their CLAUDE_CONFIG_DIR): MCP 设置 reads their servers there. */
  claudeConfigFile?: string;
  /** The Codex home its app-servers run with (tests: a stand-in); default CODEX_HOME or ~/.codex. 设置 → 模型 reads GPT's address there. */
  codexHome?: string;
  /** Claude 多账号: the Claude runtime's accounts (one for the person's own dir when absent). */
  claudeAccounts?: ClaudeAccounts;
  /** The person's own model channels (设置 → 模型); `profiles` is its list. */
  channels?: ChannelRegistry;
  /** DeepSeek on a DSH clone (stage 17): 设置 → 模型 →「检查」 runs through it. */
  dsh?: DshRuntime;
  /** Restarts a Codex profile's app-server so it picks up a channel's new address or key; false while it is busy. */
  restartProfileServer?: (profileId: Id) => Promise<boolean>;
};
