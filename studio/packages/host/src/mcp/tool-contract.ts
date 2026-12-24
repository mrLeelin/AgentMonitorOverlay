import type { z } from "zod";

export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

export interface AmoTool {
  name: string;
  title: string;
  description: string;
  inputSchema: z.ZodRawShape;
  /** Reads only Studio's state (annotated readOnlyHint). */
  readOnly: boolean;
  /**
   * Runs without asking the person: reads, writes to the caller's own task, and a lead's task/canvas management. Codex gets
   * `tools.<name>.approval_mode = "approve"` for these; Claude lists them in allowedTools.
   */
  autoApprove: boolean;
  /** A write that waits for the runtime (session_start) answers with a promise. */
  run(args: Record<string, unknown>): ToolResult | Promise<ToolResult>;
}
