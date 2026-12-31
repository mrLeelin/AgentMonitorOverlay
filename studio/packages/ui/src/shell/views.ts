import { workbenchEntries, type WorkbenchEntry, type EntrySettings } from "./entries.js";
import { experimentalOn, featureOn } from "../lib/features.js";
import type { ReactNode } from "react";
import type { ChecklistItem, DecisionRequest, ExperimentalFeature, MailMessage, OptionalFeature, Point, ScheduleProposal, StateSnapshot, StudioSettings, TodoItem } from "@amo-studio/protocol";
import type { HostLink, Passage } from "../host/client.js";
import type { Scope } from "../board/Board.js";
import type { ReadPlace } from "../task/readPlace.js";
import type { LeadAttentionTarget } from "../bots/lead-navigation.js";
import type { StudioModuleId } from "@amo-studio/protocol";

export interface ModuleViews {}

// What a feature hands the shell (ui/src/features.ts lists them): its pages ("views"), the top-bar tab that opens
// one, and panels it adds to other pages. The shell keeps the view in state and renders the one in front.

// `nav` changes when Focus asks for a session, so an already open task page re-opens on that session.
// `back`: the page the new-task or task page was opened from, where its "←" returns (the board when absent).
export type View =
  | { kind: "board" }
  | { kind: "bots"; botId?: string; groupId?: string; chat?: "empty-home" | "new"; initialText?: string; nav?: number }
  | ModuleViews[keyof ModuleViews]
  /** `callout`: a question on the canvas to open (from Focus, 画布审阅 2026-10-27); `nav` changes with each ask. */
  | { kind: "canvas"; topicId?: string; taskId?: string; referenceTaskId?: string; attention?: LeadAttentionTarget; callout?: string; nav?: number; back?: View }
  /** 全景 (设置 → 测试功能, 2026-11-01): the topic in scope as a tilted map, one lane per task. */
  | { kind: "panorama" }
  /** `remote` (远程创建, 2026-10-29): opened in 「在别的设备上」 with that device picked. */
  | { kind: "new"; topicId?: string; todoOnly?: boolean; canvasCenter?: Point; participant?: { id: string; name: string }; back?: View; remote?: { account: string; device: string } }
  /**
   * `created`: opened right after the task was made (its session list starts folded). `passage`: a bookmarked passage
   * of `sessionId` to scroll to and flash (书签). `scroll`: where its conversation was read (后退 back to it).
   */
  | { kind: "task"; taskId: string; sessionId?: string; nav?: number; back?: View; created?: boolean; passage?: Passage; deliveryId?: string; scroll?: ReadPlace; botWorkspace?: string };

const BACK_LABEL: Partial<Record<View["kind"], string>> = { board: "看板", bots: "Bots", team: "团队任务", canvas: "画布", panorama: "全景" };

/** Where a page's "←" goes and what it says: the page it came from when that is the board, a canvas or 全景, else the board. */
export function backTo(back: View | undefined, available?: readonly AnyViewDef[]): { view: View; label: string } {
  const label = back && (!available || viewAvailable(available, back.kind)) ? BACK_LABEL[back.kind] : undefined;
  return back && label ? { view: back, label } : { view: { kind: "board" }, label: "看板" };
}

/**
 * Where a task or new-task page opened now returns (stage 14): the board or canvas in front, or the place the page in
 * front was itself opened from. A page that says where it returns keeps that.
 */
export function withOrigin(next: View, current: View): View {
  if ((next.kind !== "task" && next.kind !== "new") || next.back) return next;
  const origin = current.kind === "board" || current.kind === "bots" || current.kind === "team" || current.kind === "canvas" || current.kind === "panorama" ? current : current.kind === "task" || current.kind === "new" ? current.back : undefined;
  return origin ? { ...next, back: origin } : next;
}

/** 搜索、最近会话等入口会沿用上一个页面的范围。看板保留能看到本任务的筛选，画布只认自己的专题。 */
export function taskBoardScope(scope: Scope, workspaceId?: string, topicId?: string): Scope {
  if (scope.kind === "all" || (scope.kind === "workspace" ? scope.id === workspaceId : scope.id === topicId)) return scope;
  if (scope.kind === "topic" && topicId) return { kind: "topic", id: topicId };
  if (workspaceId) return { kind: "workspace", id: workspaceId };
  return topicId ? { kind: "topic", id: topicId } : { kind: "all" };
}

export function taskCanvasOrigin(view: Extract<View, { kind: "task" }>, topicId: string | undefined, topics: StateSnapshot["topics"]): View {
  const { back } = view;
  if (back?.kind !== "canvas" || (topicId && back.topicId === topicId)) return view;
  // 直接打开引用卡时，来源画布可以属于另一个专题。这个例外不传给随后跳转到的其他任务。
  if (back.referenceTaskId === view.taskId && topics.some(t => t.id === back.topicId && !t.archivedAt)) return view;
  return { ...view, back: topicId ? { kind: "canvas", topicId } : { kind: "board" } };
}

/** Live data several pages share, loaded once by the shell. */
export interface AppData {
  unreadMail: readonly MailMessage[];
  openDecisions: readonly DecisionRequest[];
  /** Open decisions per task. */
  decisionsByTask: ReadonlyMap<string, number>;
  checklist: readonly ChecklistItem[];
  proposals: readonly ScheduleProposal[];
  todos: readonly TodoItem[];
}

export interface ViewContext {
  link: HostLink;
  state: StateSnapshot;
  scope: Scope;
  data: AppData;
  /** Optional features turned off (设置 → 功能). */
  disabled: readonly OptionalFeature[];
  /** Features being tried out that are turned on (设置 → 测试功能). */
  experimental: readonly ExperimentalFeature[];
  views: readonly AnyViewDef[];
  teamTasksEnabled: boolean;
  botsEnabled: boolean;
  online?: boolean;
  setView(view: View): void;
}

export interface ViewDef<K extends View["kind"] = View["kind"]> {
  kind: K;
  requires?: StudioModuleId;
  enabledBy?: WorkbenchEntry;
  /** The optional feature it belongs to: gone while that is turned off. */
  feature?: OptionalFeature;
  /** The feature being tried out it belongs to: there only while that is turned on (设置 → 测试功能). */
  experimental?: ExperimentalFeature;
  /** A tab in the top bar: the view it opens in this scope, or null when it does not apply there. */
  tab?: { label: string; open(scope: Scope, current: View | null): View | null; /** Other views during which the tab shows as current. */ alsoFor?: View["kind"][] };
  render(view: Extract<View, { kind: K }>, ctx: ViewContext): ReactNode;
}

/** Any one feature's view, whatever its kind. */
export type AnyViewDef = { [K in View["kind"]]: ViewDef<K> }[View["kind"]];

type ViewSettings = EntrySettings & Partial<Pick<StudioSettings, "disabledFeatures" | "experimentalFeatures">>;

export function visibleViews(pages: readonly AnyViewDef[], settings: ViewSettings | null) {
  const enabled = workbenchEntries(settings);
  return pages.filter(page => (!page.requires || enabled[page.requires]) && (!page.enabledBy || enabled[page.enabledBy])
    && featureOn(settings?.disabledFeatures, page.feature) && experimentalOn(settings?.experimentalFeatures, page.experimental));
}

export function viewAvailable(pages: readonly AnyViewDef[], kind: View["kind"]) {
  return pages.some(page => page.kind === kind);
}

/** Something a feature shows above the board. */
export interface BoardPanel {
  feature?: OptionalFeature;
  render(ctx: ViewContext): ReactNode;
}
