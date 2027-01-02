// AMO MCP tools that write but only touch the caller's own task (or its mail), so they run without asking the person.
// Shared by the tool definitions and the Codex server config (`tools.<name>.approval_mode = "approve"`).
// Mail never enters a conversation by itself (the person forwards it), so sending and reading it need no approval.
// Asking the person a question (decision_request) only puts it in front of them.
// session_start (2026-10-22): the person chose to have a session start another in its own task without asking.
// review_open and view_open (查看包, 2026-10-23) only put something in front of the person.
// session_archive (2026-11-01, 问题 #6): only sessions the caller itself started, so putting them away is as free as starting them.
// session_send (2026-11-01): the same sessions; telling them more is as free as starting them.
export const BOT_GROUP_ASK_TOOL = "bot_group_ask";
export const PLAN_TOOL = "session_update_plan";
export const BOT_PEER_TOOLS = ["bot_peers", "bot_contact", "bot_peer_reply", "bot_read_message"] as const;
export const BOT_WORK_ITEM_REASSIGN_TOOL = "bot_work_item_reassign";
export const isBotPeerTool = (name: string) => BOT_PEER_TOOLS.some((tool) => tool === name);
export const BOT_TASK_GET_TOOL = "bot_task_get";
export const isChatTool = (name:string) => name==="bot_chat_context" || name==="bot_chat_action";
export const isBotWorkTool = (name: string) => isChatTool(name) || name === "bot_work_find" || name === "bot_work_follow" || name === "bot_work_start";
/** 主动发现待办 (2026-12-10): a Bot files a suggestion on its own home page; the person adopts or dismisses it. */
export const BOT_SUGGEST_TOOL = "bot_suggest";
/** Bot 开专题提案 (Bot 持卡 step 7, 2026-12-11): a Bot proposes a topic it would lead; nothing is built until the person agrees. */
export const BOT_TOPIC_PROPOSE_TOOL = "bot_topic_propose";
/** Bot 事项 (2026-12-10): a Bot keeps its own list of deliverables and decisions for the person; only that list is written. */
export const BOT_ITEM_TOOLS = ["bot_item_add", "bot_item_set", "bot_item_list"] as const;
export const isBotItemTool = (name: string) => BOT_ITEM_TOOLS.some((tool) => tool === name);
export const PLANE_BOT_ORDERS_TOOL = "team_bot_orders";
export const PLANE_BOT_FEEDBACK_TOOL = "team_bot_feedback";
export function botConversationTool(name: string): boolean {
  if (name === "bot_duty_add") return true;
  if (name === "memory_search" || name === "memory_read" || name === "memory_save") return true;
  return isBotWorkTool(name) || name === BOT_GROUP_ASK_TOOL || isBotPeerTool(name) || name === BOT_TASK_GET_TOOL || name === BOT_SUGGEST_TOOL || name === BOT_TOPIC_PROPOSE_TOOL || isBotItemTool(name) || name === PLANE_BOT_ORDERS_TOOL || name === PLANE_BOT_FEEDBACK_TOOL;
}
export const AUTO_APPROVED_WRITE_TOOLS = ["plan_review", "bot_collaborate", "release_step", "topic_memory_save", "memory_save", "bot_ask", BOT_GROUP_ASK_TOOL, "bot_contact", "bot_peer_reply", BOT_WORK_ITEM_REASSIGN_TOOL, BOT_SUGGEST_TOOL, BOT_TOPIC_PROPOSE_TOOL, "bot_item_add", "bot_item_set", "bot_work_follow", "bot_work_start", "bot_chat_action", PLANE_BOT_FEEDBACK_TOOL, "context_save", "context_publish", "context_apply", "context_adopt", "task_set_lead", "task_note_add", "handoff_submit", "mailbox_send", "mailbox_read", "decision_request", "task_submit_result", "task_command_recovery", "task_worker_review", "task_review_result", "task_decision_answer", "task_worktree_add_paths", "checklist_check", "schedule_propose", "session_start", "session_send", "session_archive", "review_open", "view_open", "unity_editor_slot"] as const;

// Writes the person approves first. Codex's default ("auto") lets tools annotated as non-destructive run unasked
// (S5-05: canvas_group_create ran without a prompt), so these are set to "prompt" explicitly.
// mcp_server_save (MCP 设置, 2026-11-04): a server is a command run on this computer — never without the person's yes
// (and so never for DSH, which leaves these out).
export const PROMPTED_WRITE_TOOLS = ["bot_create", "bot_folder_create", "bot_folder_move", "bot_duty_add", "duty_save", "canvas_group_create", "canvas_depend", "canvas_place", "canvas_arrange", "canvas_move", "task_update", "task_archive", "topic_archive", "task_manager_set", "mcp_server_save", "session_switch_worktree", "gorilla_group_watch", "gorilla_group_send", "gorilla_dm_send", "team_task_comment", "team_task_upload"] as const;

// 2026-11-07: 主控 manages Studio's tasks and canvas directly; local files remain read-only in each runtime.
// Keep this explicit: session/terminal, settings and third-party command tools must not inherit management rights.
export const LEAD_MANAGEMENT_TOOLS = [
  "plan_review",
  "lead_operation",
  "bot_ask", "bot_collaborate",
  ...BOT_PEER_TOOLS, BOT_WORK_ITEM_REASSIGN_TOOL,
  "context_save", "context_publish", "context_apply", "context_adopt",
  "task_plan_propose", "task_describe", "task_message", "mailbox_send", "mailbox_read", "decision_request",
  "task_submit_result", "task_command_recovery", "task_worker_review", "task_review_result", "task_decision_answer",
  "team_unity_verification",
  "task_update", "task_set_lead", "task_manager_set", "task_network_access", "task_holder_set", "task_note_add", "handoff_submit", "checklist_check", "topic_doc_write", "topic_memory_save",
  "canvas_group_create", "canvas_depend", "canvas_color", "canvas_place", "canvas_arrange", "canvas_move",
  "canvas_items_post", "canvas_item_update", "canvas_callout", "canvas_callout_close",
] as const;
