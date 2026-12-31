import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { leadBucketOf } from "../board/leadTree.js";
import { readOnlyBotPermission } from "@amo-studio/protocol";
import { CANVAS_LINK_LABEL_MAX, CANVAS_SIDES, ITEM_CARD, REVIEW_STATUSES, isManagedBy, taskManagement, workspacesActivity, type CanvasCallout, type CanvasColor, type CanvasDoc, type CanvasGroup, type CanvasItem, type CanvasLink, type CanvasNode, type CanvasSide, type Id, type Point, type ModelProfile, type Rect, type ReviewStatus, type Session, type Task, type TaskColumn, type Topic, type Workspace } from "@amo-studio/protocol";
import { call, HostApiError } from "../host/client.js";
import { moveTask } from "../task/moveTask.js";
import { useCallouts } from "./useCallouts.js";
import { CalloutDialog, CalloutLayer, calloutFlags, ItemCard, ItemDetail, itemActivity, ITEM_MIN, TalkTab } from "./review.js";
import { TopicSessionChat } from "./TopicSessionChat.js";
import { TopicMemoryTab } from "./TopicMemoryTab.js";
import { CanvasSidebar, sidebarTabs, type SidebarTab } from "./CanvasSidebar.js";
import { CanvasDetail, type CanvasSelection, type DetailPrimaryStatus } from "./CanvasDetail.js";
import { useDragWidth } from "../lib/dragWidth.js";
import { AgentTab } from "./AgentTab.js";
import type { HostLink } from "../host/client.js";
import { addGroup, addLink, arrowBetween, contentBounds, deleteGroup, deleteGroupAndCards, duplicateNote, edgePanVelocity, gridStyle, GROUP_HEADER, groupContents, linkCurve, moveGroup, moveNode, nearestSide, outOfGroup, removeEdge, removeLink, resizeGroup, resizeNode, reverseEdge, reverseLink, setColor, setLinkLabel, sidePoint, updateGroup } from "./geometry.js";
import { useCanvas } from "./useCanvas.js";
import { RefPicker, type RefChoice } from "./RefPicker.js";
import { CARD_H, CARD_MIN, CARD_W, managementHeight, NOTE_H, NOTE_MIN, NOTE_W, NoteCard, RefCard, refCardSize, TaskCard, taskCardSize } from "./cards.js";
import { useChoicesFor } from "../lib/choices.js";
import { taskModelSource } from "../lib/task-models.js";
import { TaskModels } from "../lib/TaskModels.js";
import { decisionNeedsPerson } from "../focus/managedAttention.js";
import { DeleteGroupDialog } from "./DeleteGroupDialog.js";
import { DeleteSelectionDialog, type CanvasDeletion } from "./DeleteSelectionDialog.js";
import { canvasLinePolylines, polylineIntersectsRect } from "./selection.js";
import { CanvasMenu, item, SEP, type MenuEntry } from "./CanvasMenu.js";
import { DescriptionDialog } from "../task/DescriptionDialog.js";
import { DocsTab } from "./DocsTab.js";
import { TopicBookmarks } from "../marks/MarksApp.js";
import { PlanBanner, useTaskPlans } from "../taskplans/TaskPlans.js";
import { readStored, writeStored, readStoredJson, writeStoredJson } from "../lib/stored.js";
import { useOpenDecisions } from "../collab/DecisionPanel.js";
import { arrangeManagement } from "./management-layout.js";
import { managementPath } from "./management-routing.js";
import { newCanvasRelationIssues, canvasRelationMessage, CanvasRelationError } from "@amo-studio/protocol";
import { CanvasRelationProblems } from "./CanvasRelationProblems.js";
import { useReviewChanges } from "./useReviewChanges.js";
import { continuingThread, reviewRelations } from "./review-relations.js";
import { ReviewRelations } from "./ReviewRelations.js";
import { useCanvasReturns } from "./useCanvasReturns.js";
import { COLUMN_NAMES, taskStatus } from "../lib/status.js";
import { canvasDelivery, dependencyFlow } from "./task-flow.js";
import { usePrerequisites } from "../task/prerequisites.js";
import { useTaskFlow, workflowRoots } from "./useTaskFlow.js";
import { canvasContextHints } from "./useContextHints.js";
import { FlowOverlay } from "./FlowOverlay.js";
import { NebulaFxLayer } from "./NebulaFxLayer.js";
import { managementLaneOffset, nebulaDependencyCurve, nebulaManagementCurve } from "./nebula-curves.js";
import { LeadAppointment, openLeadReceipt, type LeadSeed } from "../bots/LeadAppointment.js";
import { LeadRun, LeadWorkflowPanel, leadRunLabel } from "../bots/LeadWorkflow.js";
import { LegacyLeadIssues } from "../bots/LeadLifecycle.js";
import type { LeadAttentionTarget } from "../bots/lead-navigation.js";
import { useBots } from "../bots/roster.js";
import { botSurface } from "../bots/botSurface.js";
import { taskSurface } from "../board/botMaterials.js";
import { HolderSwitchDialog } from "../task/HolderTag.js";
import { holderSwitchBlock } from "../task/holder.js";
import { CanvasEdgeBeacons, CanvasMinimap, CanvasRadarPill } from "./CanvasStatusRadar.js";
import { CanvasWorktrees } from "./CanvasWorktrees.js";
import { classifyRadarCard, computeEdgeBeacons, isRectInViewport, type MinimapCard, type RadarBeacon, type RadarItem, type RadarKind } from "./radar.js";

export { CARD_H, CARD_W, NOTE_H, NOTE_W } from "./cards.js";

const MIN_K = 0.3;
const MAX_K = 2.5;
const VIEW_KEY = "amo.canvasView";
/** The 画布小窗 keeps its own zoom and place. */
const MINI_VIEW_KEY = "amo.canvasMiniView";
/**
 * The sidebar (2026-10-29, the user: a switch like the task page's, and a width to drag): shown unless put away with
 * 侧栏 (it always showed before), its width and last tab, all kept on this machine.
 */
const SIDE_KEY = "amo.canvasSidebar";
const SIDE_W_KEY = "amo.canvasSidebarWidth";
const SIDE_TAB_KEY = "amo.canvasSideTab";
const MINIMAP_KEY = "amo.canvasMinimap";
export const SIDE_W = { def: 320, min: 260, max: 560 };

const readKey = readStored;
const writeKey = (key: string, value: string): void => writeStored(key, value);

interface View {
  x: number;
  y: number;
  k: number;
}

type Drag =
  | { kind: "pan"; button: number; sx: number; sy: number; vx: number; vy: number }
  | { kind: "marquee"; sx: number; sy: number; start: Point; base: ReadonlySet<Id>; lineBase: ReadonlySet<string>; lines: ReturnType<typeof canvasLinePolylines> }
  | { kind: "node" | "group-move"; id: Id; ids: readonly Id[]; sx: number; sy: number; start: Point; pointer?: Point; base: CanvasDoc; moved: boolean; selectOnClick: boolean }
  | { kind: "group-resize"; id: Id; sx: number; sy: number; base: CanvasDoc; moved: boolean }
  /** A card's bottom-right corner (2026-10-29), from the size it had when the drag began. */
  | { kind: "node-resize"; id: Id; sx: number; sy: number; base: CanvasDoc; moved: boolean; w: number; h: number }
  /** 连线 being drawn from a card's side handle (2026-10-19). */
  | { kind: "connect"; from: Id; side: CanvasSide };

type Menu = { x: number; y: number; label: string; entries: MenuEntry[] };

function loadView(key: string): View {
  const v = readStoredJson(key) as View | null | undefined;
  return v && [v.x, v.y, v.k].every(Number.isFinite) ? v : { x: 0, y: 0, k: 1 };
}

const saveView = (key: string, v: View) => writeStoredJson(key, v);

let idCounter = 0;
export const newCanvasId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${(idCounter++).toString(36)}`;

interface CanvasPageProps {
  link: HostLink;
  /** For "转为任务" (the new task's model). */
  profiles?: readonly ModelProfile[];
  /** The topic whose canvas this is; `tasks` are its live tasks. */
  topic: Topic;
  tasks: readonly Task[];
  /** Every task (archived too) and topic: what reference cards point at, and the "引用任务" list. */
  allTasks?: readonly Task[];
  topics?: readonly Topic[];
  sessions: readonly Session[];
  workspaces: readonly Workspace[];
  onOpenTask(taskId: Id, sessionId?: Id, passage?: import("../host/client.js").Passage): void;
  /** "在专题里新建任务": the draft task page with this topic picked. */
  onNewTask?(center?: Point, participant?: { id: string; name: string }): void;
  /** A question to open once the canvas has it (from Focus); `nav` changes with each ask. */
  openCallout?: { id: Id; nav: number };
  focusTask?: { id: Id; nav: number; attention?: LeadAttentionTarget };
  botsEnabled?: boolean;
  online?: boolean;
  onBack?(): void;
  backLabel?: string;
  /**
   * 画布小窗 (2026-10-27): the canvas alone, no sidebar or editing tools — the cards, their bubbles and the question
   * window — fitted into view when it opens.
   */
  compact?: boolean;
}

export function CanvasPage({ link, topic, tasks, allTasks = tasks, topics = [topic], sessions, workspaces, profiles = [], onOpenTask, onNewTask, openCallout, focusTask, botsEnabled = false, online = true, compact = false, onBack, backLabel }: CanvasPageProps) {
  const { doc, save, conflict, dismissConflict, error, dismissError } = useCanvas(link, topic.id);
  const { changes: reviewChanges, acknowledge: acknowledgeReview } = useReviewChanges(doc, topic.id, link.url, !compact);
  const returns = useCanvasReturns(link, topic.id);
  const returnReceipts = useMemo(() => new Map(returns.status.receipts.map((r) => [r.itemId, r])), [returns.status.receipts]);
  const viewKey = compact ? MINI_VIEW_KEY : VIEW_KEY;
  const [cameraView, setView] = useState<View>(() => loadView(viewKey));
  const [drag, setDrag] = useState<Drag | null>(null);
  const [preview, setPreviewState] = useState<CanvasDoc | null>(null);
  const shown = preview ?? doc;
  const previewRef = useRef<CanvasDoc | null>(null);
  const setPreview = (next: CanvasDoc | null) => {
    previewRef.current = next;
    setPreviewState(next);
  };
  const [selection, setSelectionState] = useState<CanvasSelection>(null);
  const [detailFocus, setDetailFocus] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<Id>>(new Set());
  const [selectedLines, setSelectedLines] = useState<ReadonlySet<string>>(new Set());
  // Let Ctrl/Shift clicks reach cards covered by the detail box; typing shortcuts keep the editor visible.
  const [multiSelecting, setMultiSelecting] = useState(false);
  useEffect(() => {
    const onModifier = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = t?.matches?.("input, textarea, select") || t?.isContentEditable;
      if (!e.ctrlKey && !e.metaKey && !e.shiftKey) setMultiSelecting(false);
      else if (!typing) setMultiSelecting(true);
    };
    const reset = () => setMultiSelecting(false);
    window.addEventListener("keydown", onModifier);
    window.addEventListener("keyup", onModifier);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("keydown", onModifier);
      window.removeEventListener("keyup", onModifier);
      window.removeEventListener("blur", reset);
    };
  }, []);
  const [deletingSelection, setDeletingSelection] = useState<CanvasDeletion | null>(null);
  const [selectionBox, setSelectionBox] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [relations, setRelations] = useState({ management: true, dependency: true });
  const changeRelation = (key: keyof typeof relations, checked: boolean) => {
    setRelations((cur) => ({ ...cur, [key]: checked }));
    if (!checked && key === "dependency") setSelectedLines((cur) => new Set([...cur].filter((line) => !line.startsWith("edge:"))));
  };
  const [showReviewRelations, setShowReviewRelations] = useState(() => readKey("amo.canvasReviewRelations") !== "0");
  const [expandedDiscussion, setExpandedDiscussion] = useState<{ topicId: string; itemId: string } | null>(null);
  const [allLevels, setAllLevels] = useState(true);
  const foldKey = `${viewKey}.foldedBranches.${topic.id}`;
  const [foldedBranches, setFoldedBranches] = useState<ReadonlySet<Id>>(() => {
    const saved = readStoredJson(foldKey);
    return new Set(Array.isArray(saved) ? saved.filter((id): id is Id => typeof id === "string") : []);
  });
  const [leadSeed, setLeadSeed] = useState<LeadSeed>();
  const [legacyIssues, setLegacyIssues] = useState(false);
  const [awaitingCard, setAwaitingCard] = useState<Id>();
  const bots = useBots(link, !compact && botsEnabled);
  const [listChoice, setListChoice] = useState<boolean>();
  const decisions = useOpenDecisions(link);
  const contextHints = useMemo(() => canvasContextHints(tasks), [tasks]);
  // Whether each prerequisite is finished, as the Host counts it (2026-11-17, plans/done/task-dependencies.md).
  const prerequisites = usePrerequisites(link);
  const [animateFlow, setAnimateFlow] = useState(() => readKey("amo.canvasFlowAnimation") !== "0");
  const [hoveredTaskId, setHoveredTaskId] = useState<Id | null>(null);
  // Active card locator (2026-12-16): top radar pill, off-screen beacons, spotlight dimming, and minimap (open by default).
  const [minimapOpen, setMinimapOpenState] = useState(() => readKey(MINIMAP_KEY) !== "0");
  const setMinimapOpen = (on: boolean) => {
    setMinimapOpenState(on);
    writeKey(MINIMAP_KEY, on ? "1" : "0");
  };
  const [spotlight, setSpotlight] = useState(false);
  const [radarOpen, setRadarOpen] = useState(false);
  const [treesOpen, setTreesOpen] = useState(false);
  const [treePanelBottom, setTreePanelBottom] = useState(0);
  const [treeHover, setTreeHover] = useState<readonly Id[] | null>(null);
  const [treeFocus, setTreeFocus] = useState<{ ids: readonly Id[]; label: string; home: View } | null>(null);
  const toggleTrees = useCallback((open: boolean) => {
    setTreeHover(null);
    setTreesOpen(open);
    if (!open) setTreePanelBottom(0);
    if (open) setRadarOpen(false);
  }, []);
  const returnFromTree = useCallback(() => {
    if (treeFocus) setView(treeFocus.home);
    setTreeFocus(null);
    toggleTrees(false);
  }, [treeFocus, toggleTrees]);
  const treeScope = useMemo(() => {
    const ids = treeHover ?? treeFocus?.ids;
    return ids && new Set(ids);
  }, [treeHover, treeFocus]);
  const [radarCycle, setRadarCycle] = useState<{ running: number; review: number }>({ running: -1, review: -1 });
  const [pingCard, setPingCard] = useState<{ id: Id; kind: RadarKind } | null>(null);
  const pingTimer = useRef<number | undefined>(undefined);
  const beaconCycleRef = useRef<Map<string, number>>(new Map());
  useEffect(() => () => { if (pingTimer.current !== undefined) window.clearTimeout(pingTimer.current); }, []);
  const sessionsByTask = useMemo(() => {
    const grouped = new Map<Id, Session[]>();
    for (const session of sessions) {
      if (!session.taskId) continue;
      const own = grouped.get(session.taskId) ?? [];
      own.push(session);
      grouped.set(session.taskId, own);
    }
    return grouped;
  }, [sessions]);
  const flowStatus = useMemo(() => new Map(tasks.map((t) => [t.id, taskStatus(sessionsByTask.get(t.id) ?? [])])), [tasks, sessionsByTask]);
  // Selecting opens the 详情框 beside the card; the sidebar keeps its tab (2026-10-29: 详情 left the sidebar).
  const setSelection = (next: CanvasSelection) => {
    setSelectedIds(new Set());
    setSelectedLines(new Set());
    setSelectionState(next);
    setDetailFocus(false);
  };
  const [sideOpen, setSideOpenState] = useState(() => readKey(SIDE_KEY) !== "0");
  const setSideOpen = (on: boolean) => {
    setSideOpenState(on);
    writeKey(SIDE_KEY, on ? "1" : "0");
  };
  const sideW = useDragWidth(SIDE_W_KEY, SIDE_W.def, SIDE_W.min, SIDE_W.max, true);
  const [tabState, setTabState] = useState(() => { const saved = readKey(SIDE_TAB_KEY); return saved === "todo" ? "talk" : saved as SidebarTab | null; });
  const tabIds = sidebarTabs({ memoryTab: true, talkTab: true, docsTab: true, marksTab: true }).map(([id]) => id);
  const tab: SidebarTab = tabState && tabIds.includes(tabState) ? tabState : tabIds[0]!;
  const setTab = (next: SidebarTab) => {
    setTabState(next);
    writeKey(SIDE_TAB_KEY, next);
  };
  /** A tab of the sidebar, brought out if it was put away. */
  const showTab = (next: SidebarTab) => {
    setTab(next);
    if (!sideOpen) setSideOpen(true);
  };
  const [renaming, setRenaming] = useState<Id | null>(null);
  const [picking, setPicking] = useState(false);
  // Right-click (stage 16): the menu open now; 连依赖 waiting for its second card; the description being written.
  const [menu, setMenu] = useState<Menu | null>(null);
  const [linkFrom, setLinkFrom] = useState<Id | null>(null);
  const [describing, setDescribing] = useState<Id | null>(null);
  // 更换负责机器人 from the card's right-click menu (Bot 持卡 step 2b): clicking the card itself drags it.
  const [holderOf, setHolderOf] = useState<Id | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const plans = useTaskPlans(link).filter((p) => p.topicId === topic.id);
  // 画布审阅 (2026-10-27): the bubbles on the cards, the one open in its window, and a short notice (opening a session…).
  const callouts = useCallouts(link, topic.id);
  const [openedCallout, setOpenCallout] = useState<Id | null>(null);
  // 主控讨论（就这条展开聊）的专题会话：taskId 为 null、归属本专题。面板画在画布上，关闭即回到原卡。
  const [topicSession, setTopicSession] = useState<Session | null>(null);
  const [discussionDrafts, setDiscussionDrafts] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const world = useRef<HTMLDivElement>(null);
  // 连线 (2026-10-19): the line being drawn (its loose end follows the pointer), and the line whose label is edited.
  const [drawing, setDrawing] = useState<{ from: Id; side: CanvasSide; at: Point } | null>(null);
  const [editingLink, setEditingLink] = useState<Id | null>(null);
  const cancelLabel = useRef(false);
  // Only unresized notes grow with their text. Reading every card's size forces layout during the first paint.
  const [noteHeights, setNoteHeights] = useState<ReadonlyMap<Id, number>>(new Map());
  useLayoutEffect(() => {
    const next = new Map<Id, number>();
    if (shown?.nodes.some((node) => node.kind === "note" && !node.size)) {
      for (const note of world.current?.querySelectorAll<HTMLElement>(".canvas-note:not(.is-sized)[data-node-id]") ?? []) {
        next.set(note.dataset.nodeId!, note.offsetHeight);
      }
    }
    if (next.size !== noteHeights.size || [...next].some(([id, h]) => noteHeights.get(id) !== h)) setNoteHeights(next);
  });

  const movingCards = drag?.kind === "node" || drag?.kind === "group-move";
  useEffect(() => {
    if (!movingCards && !treeFocus) saveView(viewKey, cameraView);
  }, [cameraView, viewKey, movingCards, treeFocus]);

  // The viewport's size, for the 详情框 to stay inside it (the sidebar's width and the window change it).
  const [area, setArea] = useState({ w: 0, h: 0, pageWidth: 0 });
  const [radarCrowded, setRadarCrowded] = useState(false);
  const taskList = !compact && (listChoice ?? (area.pageWidth > 0 && area.pageWidth < 760));
  useEffect(() => {
    toggleTrees(false);
    setTreeFocus(null);
  }, [topic.id, taskList, toggleTrees]);
  useLayoutEffect(() => {
    const el = viewport.current;
    const tools = el?.querySelector<HTMLElement>(".canvas-tools");
    const pill = el?.querySelector<HTMLElement>(".canvas-radar-pill");
    if (!el || !tools || !pill) return;
    const measure = () => setRadarCrowded(tools.getBoundingClientRect().right + 12 > pill.getBoundingClientRect().left);
    const observer = new ResizeObserver(measure);
    for (const target of [tools, pill, el]) observer.observe(target);
    measure();
    return () => observer.disconnect();
  }, [taskList, compact]);
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const measure = () => {
      const pageWidth = el.closest(".canvas-page")?.clientWidth ?? el.clientWidth;
      setArea((a) => a.w === el.clientWidth && a.h === el.clientHeight && a.pageWidth === pageWidth ? a : { w: el.clientWidth, h: el.clientHeight, pageWidth });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const latestDoc = useRef(doc);
  latestDoc.current = doc;
  const requiredTaskIds = useMemo(() => {
    const ids = new Set<Id>();
    for (const task of tasks) {
      if (task.botLead?.kind !== "appointed") continue;
      ids.add(task.id);
      for (const child of taskManagement(tasks, task.id).descendants) ids.add(child.id);
    }
    return ids;
  }, [tasks]);
  const persist = useCallback((next: CanvasDoc, base?: CanvasDoc) => {
    const formal = new Set(next.nodes.flatMap((node) => node.kind === "task" ? [node.taskId] : []));
    if (latestDoc.current?.nodes.some((node) => node.kind === "task" && requiredTaskIds.has(node.taskId) && !formal.has(node.taskId))) {
      setNotice({ text: "活动管理任务需要保留正式卡。可收起分支，或打开任务处理归属或归档。", error: true });
      return;
    }
    const issue = newCanvasRelationIssues(next, latestDoc.current ?? undefined)[0];
    if (issue) { setNotice({ text: canvasRelationMessage(next, issue, allTasks), error: true }); return; }
    void save(next, base).catch(() => undefined);
  }, [save, allTasks, requiredTaskIds]);
  const edit = useCallback(
    (apply: (d: CanvasDoc) => CanvasDoc) => {
      const cur = latestDoc.current;
      if (!cur) return;
      try {
        const next = apply(cur);
        if (next !== cur) persist(next);
      } catch (err) { setNotice({ text: err instanceof CanvasRelationError ? canvasRelationMessage(cur, err.issue, allTasks) : err instanceof Error ? err.message : String(err), error: true }); }
    },
    [persist, allTasks],
  );

  const taskById = new Map(tasks.map((t) => [t.id, t]));
  // The topic's archived tasks keep their cards, greyed (2026-10-22); a task that left the topic does not.
  const cardTaskById = new Map([...allTasks.filter((t) => t.archivedAt && t.topicId === topic.id), ...tasks].map((t) => [t.id, t]));
  const anyTaskById = useMemo(() => new Map(allTasks.map((t) => [t.id, t])), [allTasks]);
  const modelTaskIds = new Set((doc?.nodes ?? []).flatMap((n) => (n.kind === "task" || n.kind === "ref") && anyTaskById.has(n.taskId) && !anyTaskById.get(n.taskId)?.remote ? [n.taskId] : []));
  const modelChoices = useChoicesFor(link, [...modelTaskIds].flatMap((id) => {
    const source = taskModelSource(sessionsByTask.get(id) ?? [], anyTaskById.get(id)?.plannedModel);
    return source ? [source.profileId] : [];
  }));
  const nodeSize = useCallback((n: CanvasNode) => n.kind === "task" ? taskCardSize(n, anyTaskById.get(n.taskId)) : n.kind === "ref" ? refCardSize(n, anyTaskById.get(n.taskId)) : n.size ?? (n.kind === "note" ? { w: NOTE_W, h: NOTE_H } : ITEM_CARD), [anyTaskById]);
  // Keep the visible part of the canvas below the overview. Closing it restores the untouched camera.
  const view = useMemo(() => {
    if (!treePanelBottom || !shown) return cameraView;
    const nodes = shown.nodes.filter(n => n.kind === "task" && isRectInViewport({ ...n.pos, ...nodeSize(n) }, cameraView, area));
    if (!nodes.length) return cameraView;
    const bounds = contentBounds({ ...shown, groups: [], nodes }, nodeSize);
    if (!bounds) return cameraView;
    const top = treePanelBottom + 52, bottom = area.h - 60;
    if (bottom <= top || bounds.y * cameraView.k + cameraView.y >= top) return cameraView;
    const width = area.w - (minimapOpen ? 244 : 36);
    const k = Math.min(cameraView.k, Math.max(MIN_K, Math.min((bottom - top) / bounds.h, width / bounds.w)));
    return { k, x: 18 + (width - bounds.w * k) / 2 - bounds.x * k, y: top - bounds.y * k };
  }, [treePanelBottom, shown, nodeSize, area, cameraView, minimapOpen]);
  const rectOf = useCallback((n: CanvasNode) => ({ ...n.pos, ...(n.kind === "note" && !n.size ? { w: NOTE_W, h: noteHeights.get(n.id) ?? NOTE_H } : nodeSize(n)) }), [nodeSize, noteHeights]);
  const minSize = (n: CanvasNode) => (n.kind === "note" ? NOTE_MIN : n.kind === "item" ? ITEM_MIN : n.kind === "task" ? { ...CARD_MIN, h: CARD_MIN.h + managementHeight(anyTaskById.get(n.taskId)) } : CARD_MIN);
  const expandedItem = expandedDiscussion?.topicId === topic.id ? expandedDiscussion.itemId : null;
  const reviewModel = useMemo(() => shown && !compact && showReviewRelations ? reviewRelations(shown, sessions, allTasks, expandedItem, rectOf) : null, [shown, sessions, allTasks, expandedItem, rectOf, compact, showReviewRelations]);

  // 删除分组 (2026-10-29): a group with cards asks first whether they go too; an empty one goes at once.
  const [deletingGroup, setDeletingGroup] = useState<Id | null>(null);
  const askDeleteGroup = (groupId: Id, confirmEmpty = false) => {
    const cur = latestDoc.current;
    if (!cur) return;
    if (confirmEmpty || groupContents(cur, groupId).total > 0) return setDeletingGroup(groupId);
    persist(deleteGroup(cur, groupId));
    setSelectionState((s) => (s?.kind === "group" && s.id === groupId ? null : s));
  };
  // The group went meanwhile (deleted elsewhere): nothing left to ask about.
  useEffect(() => {
    if (deletingGroup && doc && !doc.groups.some((g) => g.id === deletingGroup)) setDeletingGroup(null);
  }, [deletingGroup, doc]);

  // Delete / Backspace removes selected canvas cards (never the tasks themselves), or asks about a selected group's
  // cards, unless typing or interacting with an overlay. Escape leaves 连依赖, else closes the 详情框: a field in the box being
  // typed in is left first (its text kept), and an Esc meant for a dialog, a menu or a field elsewhere is not ours.
  const overlayOpen = !!(menu || describing || holderOf || deletingGroup || deletingSelection || openedCallout || picking || editingLink || renaming);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
      if (e.key === "Escape" && linkFrom) {
        setLinkFrom(null);
        return;
      }
      if (e.key === "Escape") {
        if (!typing && !overlayOpen && !e.defaultPrevented && !document.querySelector('[aria-modal="true"]') && (treesOpen || treeFocus)) {
          e.preventDefault();
          if (treesOpen) toggleTrees(false); else returnFromTree();
          return;
        }
        if (!typing && !overlayOpen && !e.defaultPrevented && !document.querySelector('[aria-modal="true"]') && (selectedIds.size || selectedLines.size || drag?.kind === "marquee")) {
          e.preventDefault();
          setSelectedIds(new Set());
          setSelectedLines(new Set());
          setSelectionBox(null);
          setPreview(null);
          setDrag(null);
          return;
        }
        if (!selection || overlayOpen || e.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
        if (typing) {
          if (!t!.closest(".canvas-detail")) return;
          e.preventDefault();
          t!.blur();
          return;
        }
        e.preventDefault();
        setSelectionState(null);
        return;
      }
      if ((e.key !== "Delete" && e.key !== "Backspace") || !doc || compact || drag || overlayOpen || e.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
      if (typing) return;
      if (selectedIds.size || selectedLines.size) {
        e.preventDefault();
        setDeletingSelection({ nodes: new Set(selectedIds), lines: new Set(selectedLines) });
      } else if (selection?.kind === "group") {
        e.preventDefault();
        askDeleteGroup(selection.id, true);
      } else if (selection?.kind === "node") {
        e.preventDefault();
        setDeletingSelection({ nodes: new Set([selection.id]), lines: new Set() });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- askDeleteGroup reads the latest document itself
  }, [doc, selection, selectedIds, selectedLines, drag, persist, linkFrom, deletingGroup, overlayOpen, callouts, compact, treesOpen, treeFocus, toggleTrees, returnFromTree]);

  const zoomAt = useCallback((px: number, py: number, factor: number) => {
    setView((v) => {
      const k = Math.min(MAX_K, Math.max(MIN_K, v.k * factor));
      return { k, x: px - ((px - v.x) * k) / v.k, y: py - ((py - v.y) * k) / v.k };
    });
  }, []);

  // Wheel zoom around the cursor (native listener: React's onWheel is passive and cannot prevent scrolling).
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if ((e.target as HTMLElement | null)?.closest?.(".ref-picker, .canvas-detail, .lead-narrow-cards, .canvas-radar-popover")) return;
      e.preventDefault();
      const box = el.getBoundingClientRect();
      zoomAt(e.clientX - box.left, e.clientY - box.top, e.deltaY < 0 ? 1.1 : 1 / 1.1);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  const zoomCenter = (factor: number) => {
    const box = viewport.current?.getBoundingClientRect();
    zoomAt((box?.width ?? 800) / 2, (box?.height ?? 600) / 2, factor);
  };

  /** 全部显示: everything on the canvas in view (at most 100%). */
  const fitAll = () => {
    let cards = doc && contentBounds(doc, nodeSize);
    if (cards && reviewModel) {
      const bounds = [cards, ...reviewModel.sources.map((c) => c.rect), ...reviewModel.discussions.map((c) => c.rect)];
      const x = Math.min(...bounds.map((r) => r.x));
      const y = Math.min(...bounds.map((r) => r.y));
      cards = { x, y, w: Math.max(...bounds.map((r) => r.x + r.w)) - x, h: Math.max(...bounds.map((r) => r.y + r.h)) - y };
    }
    const box = viewport.current?.getBoundingClientRect();
    if (!cards || !box) return setView({ x: 0, y: 0, k: 1 });
    // Bubbles stand above their cards' top-right corners: room for them too (画布审阅).
    const out = callouts.some((c) => c.state !== "closed");
    const b = out ? { x: cards.x, y: cards.y - 70, w: cards.w + 240, h: cards.h + 70 } : cards;
    const k = Math.min(1, MAX_K, Math.max(MIN_K, Math.min((box.width - 80) / b.w, (box.height - 80) / b.h)));
    setView({ k, x: (box.width - b.w * k) / 2 - b.x * k, y: (box.height - b.h * k) / 2 - b.y * k });
  };

  // The small window shows the whole canvas when it opens (and when it switches topic: the page is made anew).
  // Again once when its bubbles first arrive (they load after the document), to make room for them.
  const fitted = useRef({ doc: false, bubbles: false });
  const anyOut = callouts.some((c) => c.state !== "closed");
  useEffect(() => {
    if (!compact || !doc) return;
    const f = fitted.current;
    if (f.doc && (f.bubbles || !anyOut)) return;
    f.doc = true;
    if (anyOut) f.bubbles = true;
    requestAnimationFrame(fitAll);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- when the document, then its bubbles, first arrive
  }, [compact, doc !== null, anyOut]);

  /** A rect in the middle of the view, at the current zoom. */
  const centreOf = (r: { x: number; y: number; w: number; h: number }) => {
    const box = viewport.current?.getBoundingClientRect();
    setView((v) => ({ ...v, x: (box?.width ?? 800) / 2 - (r.x + r.w / 2) * v.k, y: (box?.height ?? 600) / 2 - (r.y + r.h / 2) * v.k }));
  };

  // Dragging: window listeners so the pointer can leave the element or the viewport. Layout effect: the listeners must
  // be in place before the next pointer event, or a fast drag ends before it is seen.
  useLayoutEffect(() => {
    if (!drag) return;
    // 鼠标停在边缘时没有新的 mousemove。用同一帧的视角算卡片坐标，松手时也沿用它。
    let camera = view;
    let frame: number | undefined;
    let lastTime = 0;
    const previewMove = () => {
      if ((drag.kind !== "node" && drag.kind !== "group-move") || !drag.pointer) return;
      const at = worldAt(drag.pointer.x, drag.pointer.y, camera);
      const dx = Math.round(at.x - drag.start.x);
      const dy = Math.round(at.y - drag.start.y);
      let next = drag.base;
      const groups = new Set(drag.base.groups.filter((g) => drag.ids.includes(g.id)).map((g) => g.id));
      for (const id of groups) next = moveGroup(next, id, dx, dy);
      // A selected card already carried by a selected group must move only once.
      for (const node of drag.base.nodes) if (drag.ids.includes(node.id) && (node.groupId === null || !groups.has(node.groupId))) next = moveNode(next, node.id, { x: node.pos.x + dx, y: node.pos.y + dy }, nodeSize(node));
      setPreview(next);
    };
    const panFrame = (now: number) => {
      frame = undefined;
      if ((drag.kind !== "node" && drag.kind !== "group-move") || !drag.pointer || !viewport.current) return;
      const velocity = edgePanVelocity(drag.pointer, viewport.current.getBoundingClientRect());
      if (!velocity.x && !velocity.y) return;
      const seconds = Math.max(0, Math.min(now - lastTime, 50)) / 1000;
      lastTime = now;
      camera = { ...camera, x: camera.x + velocity.x * seconds, y: camera.y + velocity.y * seconds };
      setView(camera);
      previewMove();
      frame = requestAnimationFrame(panFrame);
    };
    const schedulePan = () => {
      if (frame !== undefined) return;
      lastTime = performance.now();
      frame = requestAnimationFrame(panFrame);
    };
    const stopPan = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
    };
    // A zoom or a task update can rebind these listeners during the same gesture.
    if ((drag.kind === "node" || drag.kind === "group-move") && drag.pointer) schedulePan();
    const onMove = (e: MouseEvent) => {
      if (drag.kind === "marquee") {
        const at = worldAt(e.clientX, e.clientY);
        const box = { x: Math.min(drag.start.x, at.x), y: Math.min(drag.start.y, at.y), w: Math.abs(at.x - drag.start.x), h: Math.abs(at.y - drag.start.y) };
        const moved = Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) >= 3;
        setSelectionBox(moved ? box : null);
        const ids = new Set(drag.base);
        if (moved) for (const node of doc?.nodes ?? []) {
          if (!visibleNode(node)) continue;
          const r = rectOf(node);
          if (r.x < box.x + box.w && r.x + r.w > box.x && r.y < box.y + box.h && r.y + r.h > box.y) ids.add(node.id);
        }
        setSelectedIds(ids);
        const lines = new Set(drag.lineBase);
        if (moved) for (const line of drag.lines) if (polylineIntersectsRect(line.points, box)) lines.add(line.key);
        setSelectedLines(lines);
        return;
      }
      if (drag.kind === "pan") {
        setView((v) => ({ ...v, x: drag.vx + e.clientX - drag.sx, y: drag.vy + e.clientY - drag.sy }));
        return;
      }
      if (drag.kind === "connect") {
        setDrawing({ from: drag.from, side: drag.side, at: worldAt(e.clientX, e.clientY) });
        return;
      }
      // Judge the gesture in screen pixels so zoom does not turn a click's small jitter into a drag.
      // A one-pixel wobble on both axes still counts as a click.
      const threshold = drag.kind === "node" || drag.kind === "group-move" ? 2 : 3;
      if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < threshold) return;
      if (!drag.moved) {
        // Moving cards keeps only their selection outline; details belong to a completed click.
        setSelectionState(null);
        setSelectedIds(new Set(drag.kind === "node" || drag.kind === "group-move" ? drag.ids : [drag.id]));
        setSelectedLines(new Set());
      }
      drag.moved = true;
      if (drag.kind === "node" || drag.kind === "group-move") {
        drag.pointer = { x: e.clientX, y: e.clientY };
        previewMove();
        schedulePan();
        return;
      }
      const dx = Math.round((e.clientX - drag.sx) / view.k);
      const dy = Math.round((e.clientY - drag.sy) / view.k);
      if (drag.kind === "node-resize") {
        // The card stays where it is (and in its group); only its size follows the corner, down to its kind's least.
        const min = minSize(drag.base.nodes.find((n) => n.id === drag.id)!);
        setPreview(resizeNode(drag.base, drag.id, { w: Math.max(min.w, drag.w + dx), h: Math.max(min.h, drag.h + dy) }));
      } else {
        const g = drag.base.groups.find((x) => x.id === drag.id)!;
        setPreview(resizeGroup(drag.base, drag.id, g.rect.w + dx, g.rect.h + dy));
      }
    };
    const onUp = (e: MouseEvent) => {
      if (e.button !== (drag.kind === "pan" ? drag.button : 0)) return;
      if (drag.kind === "marquee") {
        onMove(e);
        setSelectionBox(null);
        setDrag(null);
        return;
      }
      if (drag.kind === "connect") {
        // Let go on another card: on one of its handles, that side; elsewhere on it, the side nearest the pointer.
        const hit = document.elementFromPoint(e.clientX, e.clientY);
        const to = hit?.closest<HTMLElement>("[data-node-id]")?.dataset.nodeId;
        const target = to ? latestDoc.current?.nodes.find((n) => n.id === to) : undefined;
        if (target) {
          const side = hit?.closest<HTMLElement>(".canvas-handle")?.dataset.side as CanvasSide | undefined;
          const toSide = side && CANVAS_SIDES.includes(side) ? side : nearestSide(rectOf(target), worldAt(e.clientX, e.clientY));
          edit((d) => addLink(d, { id: newCanvasId("l"), from: drag.from, fromSide: drag.side, to: target.id, toSide }));
        }
        setDrawing(null);
        setDrag(null);
        return;
      }
      if (drag.kind !== "pan") {
        // A fast gesture may release before its last mousemove reaches the window listener.
        onMove(e);
        stopPan();
        if (drag.moved && previewRef.current) persist(previewRef.current, drag.base);
        else if ((drag.kind === "node" || drag.kind === "group-move") && drag.selectOnClick) {
          setSelection({ kind: drag.kind === "node" ? "node" : "group", id: drag.id });
        }
      }
      setPreview(null);
      setDrag(null);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    const cancel = () => { stopPan(); setDrag(null); setPreview(null); setSelectionBox(null); setDrawing(null); };
    window.addEventListener("blur", cancel);
    return () => {
      stopPan();
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("blur", cancel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- nodeSize follows the tasks, which do not change mid-drag
  }, [drag, persist, view.k]);

  const nodeById = new Map((shown?.nodes ?? []).map((n) => [n.id, n]));
  const selectedNode = selection?.kind === "node" ? nodeById.get(selection.id) : undefined;
  const selectedTask = selectedNode && (selectedNode.kind === "task" || selectedNode.kind === "ref") ? anyTaskById.get(selectedNode.taskId) : undefined;
  const selectedLead = selectedTask?.botLead;
  const pendingLegacyUpgrade = !selectedTask?.lead && selectedLead?.kind === "legacy" && selectedLead.state === "needs-bot" ? selectedLead : undefined;
  const rootByTask = useMemo(() => workflowRoots(tasks), [tasks]);
  const canLinkTasks = (from: Id, to: Id) => {
    const root = rootByTask.get(from);
    return from !== to && !!root && root === rootByTask.get(to);
  };
  const selectedRoot = selectedNode?.kind === "task" && selectedTask ? rootByTask.get(selectedTask.id) : null;
  const branch = selectedRoot && selectedTask && !foldedBranches.has(selectedTask.id) ? {
    rootId: selectedRoot, parentId: selectedTask.lead ? selectedTask.id : selectedTask.managerTaskId ?? selectedRoot,
  } : null;
  const taskFlow = useTaskFlow(link, tasks, branch);
  const deliveries = new Map(tasks.map(task => [task.id, canvasDelivery(task, flowStatus.get(task.id) ?? null, taskFlow.rows.get(task.id),
    !!taskFlow.homes.get(task.id)?.pendingUserReviewResultId, !!task.managerTaskId && decisions.some(q => q.taskId === task.id && q.routedToTaskId === task.managerTaskId))]));
  const attentionFromNavigation = focusTask?.id === selectedTask?.id ? focusTask?.attention : undefined;
  const selectedTree = useMemo(() => selectedTask?.lead ? taskManagement(allTasks, selectedTask.id) : null, [allTasks, selectedTask]);
  const selectedScope = selectedTree && new Set([selectedTask!.id, ...selectedTree.descendants.map((t) => t.id)]);
  const layoutTaskIds = new Set([...rootByTask].flatMap(([id, root]) => root && (!selectedScope || selectedScope.has(id)) ? [id] : []));
  const canArrangeManagement = doc?.nodes.some((node) => node.kind === "task" && !node.groupId && layoutTaskIds.has(node.taskId));
  const collapsedTree = allLevels ? null : selectedTree;
  const collapsedManagerId = allLevels ? undefined : selectedTask?.id;
  const hiddenTasks = useMemo(() => {
    const hidden = new Set(collapsedTree?.descendants.filter((t) => t.managerTaskId !== collapsedManagerId).map((t) => t.id));
    for (const id of foldedBranches) for (const child of taskManagement(tasks, id).descendants) hidden.add(child.id);
    return hidden;
  }, [collapsedTree, collapsedManagerId, foldedBranches, tasks]);
  const visibleNode = useCallback((n: CanvasNode) => n.kind !== "task" || !hiddenTasks.has(n.taskId) || !!treeScope?.has(n.taskId), [hiddenTasks, treeScope]);
  const locateWorktree = (ids: readonly Id[], label: string) => {
    toggleTrees(false);
    if (!shown || !ids.length) return;
    const nodes = shown.nodes.filter(n => n.kind === "task" && ids.includes(n.taskId));
    const bounds = contentBounds({ ...shown, groups: [], nodes }, nodeSize);
    if (!bounds) { onOpenTask(ids[0]!); return; }
    const top = 154, bottom = 72;
    const k = Math.max(MIN_K, Math.min(1.2, (area.w - 100) / bounds.w, (area.h - top - bottom) / bounds.h));
    setSelection(null);
    setHoveredTaskId(null);
    setTreeFocus({ ids, label, home: treeFocus?.home ?? cameraView });
    setView({ k, x: (area.w - bounds.w * k) / 2 - bounds.x * k, y: (area.h + top - bottom - bounds.h * k) / 2 - bounds.y * k });
  };
  const visibleLinks = shown?.links ?? [];
  const locateTask = (id: Id, takeFocus = true) => {
    setTreeFocus(null);
    const node = shown?.nodes.find((n) => n.kind === "task" && n.taskId === id);
    if (node) {
      setAllLevels(true);
      setFoldedBranches((previous) => new Set([...previous].filter((ancestor) => !isManagedBy(tasks, id, ancestor))));
      setSelection({ kind: "node", id: node.id });
      setDetailFocus(takeFocus);
      centreOf(rectOf(node));
    }
    else onOpenTask(id);
  };
  const located = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!focusTask || !doc || !area.w) return;
    const key = `${focusTask.id}:${focusTask.nav}`;
    if (located.current === key || !doc.nodes.some((node) => node.kind === "task" && node.taskId === focusTask.id)) return;
    located.current = key;
    locateTask(focusTask.id);
  }, [doc, area.w, focusTask?.id, focusTask?.nav]);
  useEffect(() => {
    if (!awaitingCard || !area.w || !doc?.nodes.some((node) => node.kind === "task" && node.taskId === awaitingCard)) return;
    locateTask(awaitingCard);
    setAwaitingCard(undefined);
  }, [doc, area.w, awaitingCard]);
  const toggleFold = (id: Id) => {
    const next = new Set(foldedBranches);
    if (next.has(id)) next.delete(id); else next.add(id);
    setFoldedBranches(next);
    // 定位子任务时临时展开祖先，只有手动切换分支才保存。
    if (next.size) writeStoredJson(foldKey, [...next]);
    else writeStored(foldKey, null);
  };
  const fitTree = () => {
    if (!shown || !selectedScope) return;
    const bounds = contentBounds({ ...shown, groups: [], nodes: shown.nodes.filter((node) => node.kind === "task" && selectedScope.has(node.taskId) && visibleNode(node)) }, nodeSize);
    if (!bounds) return;
    const k = Math.max(MIN_K, Math.min(1, (area.w - 80) / bounds.w, (area.h - 80) / bounds.h));
    setView({ k, x: (area.w - bounds.w * k) / 2 - bounds.x * k, y: (area.h - bounds.h * k) / 2 - bounds.y * k });
  };

  /** 连线: a drag from one of a card's four side handles draws a line to another card. */
  const startConnect = (e: ReactMouseEvent, nodeId: Id, side: CanvasSide) => {
    if (e.button !== 0 || !doc || drag) return;
    e.preventDefault();
    e.stopPropagation();
    setLinkFrom(null);
    setDrag({ kind: "connect", from: nodeId, side });
    setDrawing({ from: nodeId, side, at: worldAt(e.clientX, e.clientY) });
  };
  /**
   * A card's size (2026-10-29): dragged from its bottom-right corner (the four side handles draw lines, so the corner is
   * free), kept once let go; a double-click there gives the card back its own size.
   */
  const startResize = (e: ReactMouseEvent, nodeId: Id) => {
    if (e.button !== 0 || !doc || drag) return;
    const node = doc.nodes.find((n) => n.id === nodeId);
    if (!node) return;
    e.preventDefault();
    e.stopPropagation();
    (document.activeElement as HTMLElement | null)?.blur?.();
    setLinkFrom(null);
    setSelection({ kind: "node", id: nodeId });
    const { w, h } = rectOf(node);
    setDrag({ kind: "node-resize", id: nodeId, sx: e.clientX, sy: e.clientY, base: doc, moved: false, w, h });
  };
  const handlesOf = (nodeId: Id) => (
    <>
      {CANVAS_SIDES.map((side) => (
        <span key={side} className="canvas-handle" data-side={side} title="拖到另一张卡片上，连一条线" onMouseDown={(e) => startConnect(e, nodeId, side)} onDoubleClick={(e) => e.stopPropagation()} data-testid="canvas-handle" />
      ))}
      <span
        className="canvas-card-resize"
        aria-label="调整卡片大小"
        title="拖动调整卡片大小；双击恢复原来的大小"
        onMouseDown={(e) => startResize(e, nodeId)}
        onDoubleClick={(e) => {
          e.stopPropagation();
          edit((d) => (d.nodes.find((n) => n.id === nodeId)?.size ? resizeNode(d, nodeId, null) : d));
        }}
        data-testid="canvas-card-resize"
      />
    </>
  );
  const saveLabel = (linkId: Id, text: string) => {
    setEditingLink(null);
    if (cancelLabel.current) {
      cancelLabel.current = false;
      return;
    }
    edit((d) => setLinkLabel(d, linkId, text));
  };

  // preventDefault on every drag start: a leftover text selection would otherwise turn the gesture into a native
  // drag-and-drop, which swallows the mousemove/mouseup events the canvas listens to.
  // 中键只移动视角；空白处左键框选卡片，卡片上的左键仍用于拖动。先提交正在编辑的字段。
  const startPan = (e: ReactMouseEvent) => {
    if (e.button !== 1 || drag) return;
    e.preventDefault();
    (document.activeElement as HTMLElement | null)?.blur?.();
    setPicking(false);
    setRadarOpen(false);
    setLinkFrom(null);
    setDrag({ kind: "pan", button: e.button, sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y });
  };

  const startMarquee = (e: ReactMouseEvent) => {
    if (e.button === 1) return startPan(e);
    if (e.button !== 0 || !doc || drag || compact) return;
    e.preventDefault();
    (document.activeElement as HTMLElement | null)?.blur?.();
    setPicking(false);
    setRadarOpen(false);
    setLinkFrom(null);
    const append = e.ctrlKey || e.metaKey || e.shiftKey;
    const base = append ? new Set([...selectedIds, ...(selection ? [selection.id] : [])]) : new Set<Id>();
    const lineBase = append ? new Set(selectedLines) : new Set<string>();
    setSelectionState(null);
    setSelectedIds(base);
    setSelectedLines(lineBase);
    setDrag({ kind: "marquee", sx: e.clientX, sy: e.clientY, start: worldAt(e.clientX, e.clientY), base, lineBase, lines: canvasLinePolylines(world.current) });
  };

  const selectLine = (e: ReactMouseEvent, key: string) => {
    e.stopPropagation();
    if (e.button !== 0 || drag || compact) return;
    e.preventDefault();
    (document.activeElement as HTMLElement | null)?.blur?.();
    const append = e.ctrlKey || e.metaKey || e.shiftKey;
    const lines = append ? new Set(selectedLines) : new Set<string>();
    if (append && lines.has(key)) lines.delete(key); else lines.add(key);
    setSelectedIds(append ? new Set([...selectedIds, ...(selection ? [selection.id] : [])]) : new Set());
    setSelectionState(null);
    setSelectedLines(lines);
    setLinkFrom(null);
  };

  const startDrag = (e: ReactMouseEvent, kind: "node" | "group-move" | "group-resize", id: Id) => {
    if (e.button !== 0 || !doc || drag) return;
    e.preventDefault();
    e.stopPropagation();
    (document.activeElement as HTMLElement | null)?.blur?.(); // commit any open field (e.g. the group name)
    if (kind === "node" || kind === "group-move") {
      let ids = selectedIds.has(id) ? [...selectedIds] : [id];
      const append = e.ctrlKey || e.metaKey || e.shiftKey;
      const selectOnClick = !append && (selectedIds.size <= 1 || !selectedIds.has(id));
      if (append) {
        const next = new Set([...selectedIds, ...(selection ? [selection.id] : [])]);
        const removing = next.has(id);
        if (removing) next.delete(id); else next.add(id);
        setSelectionState(null);
        setSelectedIds(next);
        if (removing) return;
        ids = [...next];
      }
      // Do not open details on mousedown: the same press must be able to start an unselected card's drag.
      setDrag({ kind, id, ids, sx: e.clientX, sy: e.clientY, start: worldAt(e.clientX, e.clientY), base: doc, moved: false, selectOnClick });
    } else {
      setSelection({ kind: "group", id });
      setDrag({ kind, id, sx: e.clientX, sy: e.clientY, base: doc, moved: false });
    }
  };

  /** A point of the canvas (world coordinates) under the pointer, or the middle of the view. */
  const worldAt = (clientX?: number, clientY?: number, camera = view) => {
    const el = viewport.current;
    const box = el?.getBoundingClientRect();
    const px = clientX !== undefined && el && box ? clientX - box.left - el.clientLeft : (box?.width ?? 800) / 2;
    const py = clientY !== undefined && el && box ? clientY - box.top - el.clientTop : (box?.height ?? 600) / 2;
    return { x: (px - camera.x) / camera.k, y: (py - camera.y) / camera.k };
  };

  /** New group, in the middle of the view or where the menu was opened. */
  const newGroup = (at = worldAt()) => {
    if (!doc) return;
    const group: CanvasGroup = { id: newCanvasId("g"), title: "新分组", workspaceId: null, rect: { x: Math.round(at.x - 210), y: Math.round(at.y - 150), w: 420, h: 300 } };
    persist(addGroup(doc, group));
    setSelection({ kind: "group", id: group.id });
  };

  /** New note, in the middle of the view or where the menu was opened. */
  const newNote = (at = worldAt()) => {
    if (!doc) return;
    const x = Math.round(at.x - NOTE_W / 2);
    const y = Math.round(at.y - NOTE_H / 2);
    const id = newCanvasId("n");
    persist(moveNode({ ...doc, nodes: [...doc.nodes, { id, kind: "note", text: "", groupId: null, pos: { x, y } }] }, id, { x, y }, { w: NOTE_W, h: NOTE_H }));
    setSelection({ kind: "node", id });
    editNote();
  };

  /** The note's text is written in its 详情框 (once the box has found its place beside the note). */
  const editNote = () => requestAnimationFrame(() => requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.canvas-detail textarea[aria-label="便签内容"]')?.focus()));

  /**
   * "引用任务": a reference card for another topic's task, or this topic's own task placed as its card, in the middle of
   * the visible area (moved down while it would cover another card; inside a group if it lands in one).
   */
  const addPicked = (choice: RefChoice) => {
    if (!doc) return;
    const mid = worldAt();
    const x = Math.round(mid.x - CARD_W / 2);
    let y = Math.round(mid.y - CARD_H / 2);
    for (let i = 0; i < 40 && doc.nodes.some((n) => Math.abs(n.pos.x - x) < CARD_W && Math.abs(n.pos.y - y) < CARD_H); i++) y += CARD_H + 12;
    const id = newCanvasId("n");
    const node: CanvasNode = { id, kind: choice.kind === "ref" ? "ref" : "task", taskId: choice.taskId, groupId: null, pos: { x, y } };
    persist(moveNode({ ...doc, nodes: [...doc.nodes, node] }, id, { x, y }, nodeSize(node)));
    setPicking(false);
    setSelection({ kind: "node", id });
  };

  /** 连依赖: the task picked second waits for the first. */
  const link2 = (toTaskId: Id) => {
    const from = linkFrom;
    setLinkFrom(null);
    if (!doc || !from || !canLinkTasks(from, toTaskId)) return;
    persist({ ...doc, edges: [...doc.edges, { id: newCanvasId("e"), kind: "depends", from, to: toTaskId }] });
  };

  const openMenu = (e: ReactMouseEvent, label: string, entries: MenuEntry[]) => {
    e.preventDefault();
    e.stopPropagation();
    setPicking(false);
    setMenu({ x: e.clientX, y: e.clientY, label, entries });
  };
  const setTaskColumn = (task: Task, column: TaskColumn) => {
    if (task.column === column) return;
    void moveTask(link, task, column)
      .then((updated) => {
        if (updated.column !== column) setNotice({ text: `任务当前仍为「${COLUMN_NAMES[updated.column]}」（可能还有未完成的子任务或待验收交付）` });
      })
      .catch(failed("没能修改状态"));
  };
  const statusOf = (task: Task): MenuEntry => ({ kind: "status", value: task.column, onPick: (c) => setTaskColumn(task, c) });
  const colorOf = (target: { kind: "group" | "node"; id: Id }, value: CanvasColor | undefined): MenuEntry => ({ kind: "colors", value, onPick: (c) => edit((d) => setColor(d, target, c)) });
  const groupItems = (node: CanvasNode): MenuEntry[] => (node.groupId ? [item("移出分组", () => edit((d) => outOfGroup(d, node.id, nodeSize(node))))] : []);
  const centreItem = (node: CanvasNode) => item("居中显示", () => centreOf({ ...node.pos, ...nodeSize(node) }));

  // ---- 画布审阅 ---------------------------------------------------------------------------------------------------

  const sessionById = new Map(sessions.map((s) => [s.id, s]));
  const discussion = topicSession && sessionById.get(topicSession.id);
  const items = (shown?.nodes ?? []).filter((n): n is CanvasItem => n.kind === "item");
  const flags = calloutFlags(callouts);
  const openQuestions = callouts.filter((c) => c.kind === "question" && c.state === "open");
  const nodeOfTarget = (target: Id) => shown?.nodes.find((n) => n.id === target || (n.kind === "task" && n.taskId === target));
  /** A bubble's card (or its group's title bar). */
  const anchorOf = (target: Id) => {
    const n = nodeOfTarget(target);
    if (n) return rectOf(n);
    const g = shown?.groups.find((x) => x.id === target);
    return g ? { ...g.rect, h: GROUP_HEADER } : null;
  };
  const targetName = (target: Id) => {
    const n = nodeOfTarget(target);
    if (n?.kind === "item") return `#${n.num} ${n.title}`;
    if (n?.kind === "note") return `便签「${n.text.replace(/\s+/g, " ").trim().slice(0, 24)}」`;
    if (n?.kind === "task" || n?.kind === "ref") return `任务「${anyTaskById.get(n.taskId)?.title || "未命名任务"}」`;
    const g = shown?.groups.find((x) => x.id === target);
    return g ? `分组「${g.title}」` : "卡片已不在画布上";
  };
  const failed = (what: string) => (err: unknown) => setNotice({ text: `${what}：${err instanceof HostApiError ? err.message : String(err)}`, error: true });
  /** Centres a bubble's card; one still out opens in its window. */
  const focusCallout = (c: CanvasCallout) => {
    const r = anchorOf(c.target);
    if (r) centreOf(r);
    if (c.state !== "closed") setOpenCallout(c.id);
  };
  const closeCallout = (c: CanvasCallout) => void call(link, "POST /api/callouts/:id/close", { id: c.id }).catch(failed("没能收起"));
  const openSession = (sessionId: Id) => {
    const s = sessionById.get(sessionId);
    if (s?.taskId) onOpenTask(s.taskId, s.id);
    else if (s?.topicId === topic.id && !s.archivedAt && s.options.permission === readOnlyBotPermission(s.runtime)) setTopicSession(s);
    else setNotice({ text: "这个会话不在任何任务里，任务页打不开它", error: true });
  };
  const setItemStatus = (id: Id, status: ReviewStatus) => edit((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === id && n.kind === "item" ? { ...n, status } : n)) }));
  /** Task cards leave the canvas; review items go with their open bubbles, just as in their context menu. */
  const deleteNodes = (ids: ReadonlySet<Id>, lines: ReadonlySet<string> = new Set()) => {
    if (latestDoc.current?.nodes.some((node) => ids.has(node.id) && node.kind === "task" && requiredTaskIds.has(node.taskId))) {
      setNotice({ text: "所选卡片包含活动管理任务。可收起对应分支，或在任务页处理归属或归档。", error: true });
      return;
    }
    const items = new Set(latestDoc.current?.nodes.filter((n) => ids.has(n.id) && n.kind === "item").map((n) => n.id));
    edit((d) => ({ ...d, groups: d.groups.filter((g) => !ids.has(g.id)), nodes: d.nodes.filter((n) => !ids.has(n.id)).map((n) => n.groupId && ids.has(n.groupId) ? { ...n, groupId: null } : n), links: (d.links ?? []).filter((l) => !lines.has(`link:${l.id}`) && !ids.has(l.from) && !ids.has(l.to)), edges: d.edges.filter((e) => !lines.has(`edge:${e.id}`)) }));
    for (const c of callouts) if (items.has(c.target) && c.state !== "closed") closeCallout(c);
    setSelection(null);
  };
  const deleteItem = (id: Id) => deleteNodes(new Set([id]));
  /** 就这条展开聊: a new session on this item, opened at once. */
  const openingDiscussions = useRef(new Set<string>());
  const discuss = (it: CanvasItem) => {
    if (openingDiscussions.current.has(it.id)) return;
    openingDiscussions.current.add(it.id);
    setNotice({ text: `正在为 #${it.num} 开会话…` });
    call(link, "POST /api/topics/:id/canvas/items/:itemId/discuss", { id: topic.id, itemId: it.id }, {})
      .then((s) => {
        setNotice(null);
        if (s.taskId) onOpenTask(s.taskId, s.id);
        else if (s.topicId === topic.id && !s.archivedAt && s.options.permission === readOnlyBotPermission(s.runtime)) setTopicSession(s);
        else setNotice({ text: "讨论会话已建，但它不在任何任务或本专题里", error: true });
      })
      .catch(failed("没能开会话"))
      .finally(() => openingDiscussions.current.delete(it.id));
  };
  const shownCallout = openedCallout ? callouts.find((c) => c.id === openedCallout && c.state !== "closed") : undefined;
  // Asked from outside (Focus): once the canvas and its bubbles are here, centre that question and open it.
  const asked = useRef<string | null>(null);
  useEffect(() => {
    if (!openCallout || !doc) return;
    const key = `${openCallout.id}:${openCallout.nav}`;
    const c = callouts.find((x) => x.id === openCallout.id);
    if (asked.current === key || !c) return;
    asked.current = key;
    focusCallout(c);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per ask, when its bubble is known
  }, [openCallout?.id, openCallout?.nav, doc !== null, callouts]);

  // ---- the menus --------------------------------------------------------------------------------------------------

  const canvasMenu = (e: ReactMouseEvent) => {
    if (!doc) return;
    const at = worldAt(e.clientX, e.clientY);
    openMenu(e, "画布", [
      item("新便签", () => newNote(at), { testId: "menu-new-note" }),
      item("新分组", () => newGroup(at), { testId: "menu-new-group" }),
      item("引用任务…", () => setPicking(true)),
      ...(onNewTask ? [item("在专题里新建任务", () => onNewTask(at))] : []),
      item("查看管理关系异常…", () => setLegacyIssues(true)),
      SEP,
      item("全部显示", fitAll, { testId: "menu-fit" }),
      item("复位缩放", () => setView({ x: 0, y: 0, k: 1 })),
    ]);
  };

  const taskMenu = (e: ReactMouseEvent, node: CanvasNode, task: Task) => {
    setSelection({ kind: "node", id: node.id });
    if (task.archivedAt) {
      // Archived: read-only, so no description or new dependencies; the card can still be moved, grouped or taken off.
      return openMenu(e, "已归档的任务卡片", [
        colorOf({ kind: "node", id: node.id }, node.color),
        item("打开任务（只读）", () => onOpenTask(task.id)),
        ...groupItems(node),
        centreItem(node),
        SEP,
        item("从画布上拿掉", () => edit((d) => ({ ...d, nodes: d.nodes.filter((n) => n.id !== node.id) })), { danger: true, hint: "只拿掉卡片：任务仍是归档状态" }),
      ]);
    }
    openMenu(e, "任务卡片", [
      colorOf({ kind: "node", id: node.id }, node.color),
      ...(!task.remote ? [statusOf(task), SEP] : []),
      item(task.description ? "编辑说明…" : "添加说明…", () => setDescribing(task.id), { testId: "menu-describe" }),
      item("打开任务", () => onOpenTask(task.id)),
      ...(doc?.nodes.some((candidate) => candidate.kind === "task" && canLinkTasks(task.id, candidate.taskId)) ? [item("连依赖：选它之后的任务…", () => setLinkFrom(task.id), { hint: "再点一张同一管理树的任务卡片：那个任务要等这个做完才开始", testId: "menu-link" })] : []),
      ...(botsEnabled && !task.lead && !task.remote ? [item(task.holderBot ? "更换负责机器人…" : "交给机器人…", () => setHolderOf(task.id), { disabled: !!holderSwitchBlock(task) || (!!task.holderSwitch && task.holderSwitch.state !== "failed"), hint: holderSwitchBlock(task) ?? (task.holderSwitch && task.holderSwitch.state !== "failed" ? "这张卡正在更换负责机器人，到任务页可以取消" : undefined), testId: "menu-holder" })] : []),
      ...groupItems(node),
      centreItem(node),
      SEP,
      ...(requiredTaskIds.has(task.id) ? [task.lead ? item(foldedBranches.has(task.id) ? "展开分支" : "收起分支", () => toggleFold(task.id)) : item("打开任务处理归属或归档", () => onOpenTask(task.id))]
        : [item("从画布上拿掉（任务不变）", () => edit((d) => ({ ...d, nodes: d.nodes.filter((n) => n.id !== node.id) })), { danger: true, hint: "只拿掉卡片：任务仍在专题里，依赖也保留" })]),
    ]);
  };

  const refMenu = (e: ReactMouseEvent, node: CanvasNode, target: Task | undefined) => {
    setSelection({ kind: "node", id: node.id });
    const live = target && !target.archivedAt;
    openMenu(e, "引用卡片", [
      colorOf({ kind: "node", id: node.id }, node.color),
      ...(live && !target.remote ? [statusOf(target), SEP] : []),
      ...(live ? [item(target.description ? "编辑说明…" : "添加说明…", () => setDescribing(target.id)), item("打开任务", () => onOpenTask(target.id))] : []),
      ...groupItems(node),
      centreItem(node),
      SEP,
      item("删除引用卡片", () => edit((d) => ({ ...d, nodes: d.nodes.filter((n) => n.id !== node.id) })), { danger: true, hint: "任务不受影响" }),
    ]);
  };

  const noteMenu = (e: ReactMouseEvent, node: CanvasNode) => {
    setSelection({ kind: "node", id: node.id });
    openMenu(e, "便签", [
      colorOf({ kind: "node", id: node.id }, node.color),
      item("编辑", editNote),
      item("复制一份", () => edit((d) => duplicateNote(d, node.id, newCanvasId("n")))),
      ...groupItems(node),
      SEP,
      item("删除便签", () => edit((d) => ({ ...d, nodes: d.nodes.filter((n) => n.id !== node.id) })), { danger: true }),
    ]);
  };

  const itemMenu = (e: ReactMouseEvent, node: CanvasItem) => {
    setSelection({ kind: "node", id: node.id });
    const poster = node.sessionId ? sessionById.get(node.sessionId) : undefined;
    openMenu(e, `审阅条目 #${node.num}`, [
      ...REVIEW_STATUSES.map((s) => item(`${node.status === s.id ? "✓ " : ""}标为${s.label}`, () => setItemStatus(node.id, s.id), { disabled: node.status === s.id, testId: `menu-item-${s.id}` })),
      SEP,
      item("就这条展开聊（新会话）", () => discuss(node), { hint: "在铺这份审阅的任务里开一个会话，先读这一条", testId: "menu-item-thread" }),
      ...(poster?.taskId ? [item("打开铺它的会话", () => openSession(poster.id))] : []),
      colorOf({ kind: "node", id: node.id }, node.color),
      ...groupItems(node),
      centreItem(node),
      SEP,
      item("删除条目", () => deleteItem(node.id), { danger: true }),
    ]);
  };

  const groupMenu = (e: ReactMouseEvent, g: CanvasGroup) => {
    const at = worldAt(e.clientX, e.clientY);
    setSelection({ kind: "group", id: g.id });
    openMenu(e, "分组", [
      colorOf({ kind: "group", id: g.id }, g.color),
      ...(onNewTask ? [item("在专题里新建任务", () => onNewTask(at))] : []),
      item("改名", () => setRenaming(g.id)),
      item("居中显示", () => centreOf(g.rect)),
      SEP,
      item("删除分组…", () => askDeleteGroup(g.id), { danger: true, hint: "可以选卡片留在原处，还是一起删（任务卡片只从画布上拿掉，任务不删）", testId: "menu-delete-group" }),
    ]);
  };

  const linkMenu = (e: ReactMouseEvent, l: CanvasLink) => {
    openMenu(e, "连线", [
      item(l.label ? "编辑文字" : "添加文字", () => setEditingLink(l.id), { testId: "menu-link-label" }),
      item("反过来", () => edit((d) => reverseLink(d, l.id))),
      SEP,
      item("删除连线", () => edit((d) => removeLink(d, l.id)), { danger: true, testId: "menu-link-delete" }),
    ]);
  };

  const edgeMenu = (e: ReactMouseEvent, edgeId: Id, from: Id, to: Id) => {
    openMenu(e, "依赖", [
      ...(canLinkTasks(to, from) ? [item("反过来", () => edit((d) => reverseEdge(d, edgeId)), { hint: `改成「${anyTaskById.get(to)?.title || "任务"}」先做` })] : []),
      item("删除依赖", () => edit((d) => removeEdge(d, edgeId)), { danger: true }),
    ]);
  };

  const wsName = (id: Id | null) => (id ? (workspaces.find((w) => w.id === id)?.name ?? "") : "");
  // Whether each bound project is free (design/scheduler.md): the scheduler only proposes work for free ones.
  const activity = workspacesActivity(workspaces, sessions);
  const cardOf = useMemo(() => {
    const cards = new Map<Id, Rect>();
    for (const n of shown?.nodes ?? []) if (n.kind === "task" && visibleNode(n)) cards.set(n.taskId, rectOf(n));
    return cards;
  }, [shown?.nodes, visibleNode, rectOf]);
  // Geometry follows the layout and collapsed branches. Flow updates, panning and hover can reuse these paths.
  const managementCurves = useMemo(() => {
    const curves = new Map<Id, string>();
    if (!relations.management || !shown?.nodes.length) return curves;
    const children = new Map<Id, { id: Id; rect: Rect }[]>();
    for (const task of tasks) {
      const rect = cardOf.get(task.id);
      const managerId = task.managerTaskId;
      if (!rect || !managerId || !cardOf.has(managerId)) continue;
      const siblings = children.get(managerId) ?? [];
      siblings.push({ id: task.id, rect });
      children.set(managerId, siblings);
    }
    const obstacles = shown.nodes.filter(visibleNode).map(rectOf);
    for (const [managerId, siblings] of children) {
      const from = cardOf.get(managerId)!;
      const bottom = from.y + from.h;
      const childTop = Math.min(...siblings.map(({ rect }) => rect.y));
      const branchY = childTop > bottom ? (bottom + childTop) / 2 : undefined;
      siblings.sort((a, b) => (a.rect.x + a.rect.w / 2) - (b.rect.x + b.rect.w / 2));
      for (const [i, { id, rect }] of siblings.entries()) {
        const laneOffset = managementLaneOffset(i, siblings.length, from.w);
        const { points } = managementPath(from, rect, obstacles, branchY);
        curves.set(id, nebulaManagementCurve(points, from, rect, obstacles, laneOffset));
      }
    }
    return curves;
  }, [relations.management, shown?.nodes, tasks, cardOf, visibleNode, rectOf]);
  // 星云脉冲 hover lineage focus: isolates direct upstream/downstream tasks & edges without overriding explicit tree focus.
  const hoverFocusId = !treeScope && !selectedScope && !drag && !linkFrom && !drawing ? hoveredTaskId : null;
  const hoverConnected = useMemo(() => {
    if (!hoverFocusId) return null;
    const connected = new Set<Id>([hoverFocusId]);
    const focusTask = tasks.find((t) => t.id === hoverFocusId);
    if (focusTask?.managerTaskId) connected.add(focusTask.managerTaskId);
    for (const t of tasks) if (t.managerTaskId === hoverFocusId) connected.add(t.id);
    for (const e of shown?.edges ?? []) {
      if (e.from === hoverFocusId) connected.add(e.to);
      if (e.to === hoverFocusId) connected.add(e.from);
    }
    return connected;
  }, [hoverFocusId, tasks, shown?.edges]);
  const fxRevision = useMemo(() => {
    const posSig = [...cardOf.entries()].map(([id, r]) => `${id}:${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.w)},${Math.round(r.h)}`).join("|");
    const statusSig = tasks.map((t) => `${t.id}:${flowStatus.get(t.id) ?? ""}:${deliveries.get(t.id)?.flow?.state ?? ""}:${(prerequisites?.[t.id] ?? []).length}`).join("|");
    return `${relations.management ? 1 : 0}:${relations.dependency ? 1 : 0}:${shown?.edges.length ?? 0}:${posSig}:${statusSig}`;
  }, [cardOf, tasks, flowStatus, deliveries, prerequisites, relations.management, relations.dependency, shown?.edges.length]);

  // Active card radar data (2026-12-16): running & review lists, off-screen beacons, and minimap cards.
  const groupTitleById = useMemo(() => new Map((shown?.groups ?? []).map((g) => [g.id, g.title])), [shown?.groups]);
  const radarItems = useMemo<RadarItem[]>(() => {
    if (!shown) return [];
    const list: RadarItem[] = [];
    for (const node of shown.nodes) {
      if (node.kind !== "task" || !visibleNode(node)) continue;
      const task = cardTaskById.get(node.taskId);
      if (!task || task.archivedAt) continue;
      const status = flowStatus.get(task.id) ?? null;
      const delivery = deliveries.get(task.id);
      const waitingOn = taskFlow.rows.get(task.id)?.waitingForWorktree?.length ? "等待接入前置改动" : (prerequisites?.[task.id]?.length ? "等待前置任务" : undefined);
      const classified = classifyRadarCard({ task, status, flowState: delivery?.flow?.state, deliveryLabel: delivery?.deliveryLabel, waitingOn });
      if (!classified) continue;
      const rect = rectOf(node);
      list.push({
        nodeId: node.id,
        taskId: task.id,
        title: task.title || "未命名任务",
        kind: classified.kind,
        subLabel: classified.subLabel,
        groupTitle: node.groupId ? groupTitleById.get(node.groupId) : undefined,
        rect,
        inView: isRectInViewport(rect, view, area),
      });
    }
    return list;
  }, [shown, visibleNode, cardTaskById, flowStatus, deliveries, taskFlow.rows, prerequisites, groupTitleById, rectOf, view, area]);
  const radarRunning = useMemo(() => radarItems.filter((item) => item.kind === "running"), [radarItems]);
  const radarReview = useMemo(() => radarItems.filter((item) => item.kind === "review"), [radarItems]);
  const radarActiveTaskIds = useMemo(() => new Set(radarItems.map((item) => item.taskId)), [radarItems]);
  const edgeBeacons = useMemo(
    () => (compact || taskList ? [] : computeEdgeBeacons(radarItems, view, area, { minimapOpen })),
    [compact, taskList, radarItems, view, area, minimapOpen],
  );
  const minimapCards = useMemo<MinimapCard[]>(() => {
    if (!shown) return [];
    const byTask = new Map(radarItems.map((item) => [item.taskId, item.kind]));
    const cards: MinimapCard[] = [];
    for (const node of shown.nodes) {
      if (!visibleNode(node)) continue;
      let tone: MinimapCard["tone"] = "normal";
      if (node.kind === "task") {
        const kind = byTask.get(node.taskId);
        const st = flowStatus.get(node.taskId);
        tone = kind ?? (st === "error" || st === "interrupted" ? "error" : "normal");
      }
      cards.push({ id: node.id, rect: rectOf(node), tone });
    }
    return cards;
  }, [shown, visibleNode, radarItems, flowStatus, rectOf]);

  const triggerPing = useCallback((id: Id, kind: RadarKind) => {
    if (pingTimer.current !== undefined) window.clearTimeout(pingTimer.current);
    setPingCard(null);
    requestAnimationFrame(() => {
      setPingCard({ id, kind });
      pingTimer.current = window.setTimeout(() => setPingCard(null), 1200);
    });
  }, []);

  const locateRadarItem = useCallback((item: RadarItem) => {
    locateTask(item.taskId, false);
    triggerPing(item.nodeId, item.kind);
  }, [locateTask, triggerPing]);

  const cycleRadar = useCallback((kind: RadarKind, dir: 1 | -1) => {
    const list = kind === "running" ? radarRunning : radarReview;
    if (!list.length) return;
    setRadarCycle((prev) => {
      const cur = prev[kind];
      const next = cur < 0 || cur >= list.length ? (dir > 0 ? 0 : list.length - 1) : (cur + dir + list.length) % list.length;
      locateRadarItem(list[next]!);
      return { ...prev, [kind]: next };
    });
  }, [radarRunning, radarReview, locateRadarItem]);

  const selectBeacon = useCallback((beacon: RadarBeacon) => {
    if (!beacon.items.length) return;
    const prev = beaconCycleRef.current.get(beacon.id) ?? -1;
    const next = (prev + 1) % beacon.items.length;
    beaconCycleRef.current.set(beacon.id, next);
    locateRadarItem(beacon.items[next]!);
  }, [locateRadarItem]);

  const jumpFromMinimap = useCallback((worldX: number, worldY: number) => {
    const box = viewport.current?.getBoundingClientRect();
    const w = box?.width ?? area.w;
    const h = box?.height ?? area.h;
    if (!w || !h) return;
    setView((v) => ({ ...v, x: w / 2 - worldX * v.k, y: h / 2 - worldY * v.k }));
  }, [area.w, area.h]);

  useEffect(() => {
    if (compact || taskList) return;
    const onRadarKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
      if (typing || overlayOpen || e.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
      if (e.altKey && !e.ctrlKey && !e.metaKey) {
        if (e.key === "1") { e.preventDefault(); cycleRadar("running", 1); return; }
        if (e.key === "2") { e.preventDefault(); cycleRadar("review", 1); return; }
        if (e.key === "f" || e.key === "F") { e.preventDefault(); returnFromTree(); setSpotlight((v) => !v); return; }
      }
      if (e.key === "Escape") {
        if (radarOpen) { e.preventDefault(); setRadarOpen(false); return; }
        if (spotlight && !selection && !selectedIds.size && !selectedLines.size && !linkFrom) {
          e.preventDefault();
          setSpotlight(false);
        }
      }
    };
    window.addEventListener("keydown", onRadarKey);
    return () => window.removeEventListener("keydown", onRadarKey);
  }, [compact, taskList, overlayOpen, cycleRadar, radarOpen, spotlight, selection, selectedIds.size, selectedLines.size, linkFrom, returnFromTree]);
  const describedTask = describing ? anyTaskById.get(describing) : undefined;
  const holderTask = holderOf ? anyTaskById.get(holderOf) : undefined;
  // The 详情框's card (or group) in the viewport's pixels: the box sits beside it wherever the view has put it.
  const selectedRect = (() => {
    if (!selection || !shown) return null;
    if (selection.kind === "group") return shown.groups.find((g) => g.id === selection.id)?.rect ?? null;
    const n = nodeById.get(selection.id);
    return n ? rectOf(n) : null;
  })();
  const onScreen = (r: { x: number; y: number; w: number; h: number }) => ({ x: r.x * view.k + view.x, y: r.y * view.k + view.y, w: r.w * view.k, h: r.h * view.k });
  const detailAnchor = selectedRect && onScreen(selectedRect);
  // The other cards, which the box tries not to cover (the side covering least of them wins).
  const detailAvoid = selectedRect && !compact ? (shown?.nodes ?? []).filter((n) => !(selection?.kind === "node" && n.id === selection.id)).map((n) => onScreen(rectOf(n))) : [];
  // The viewport also contains menus, controls and read-only cards. Only the background is a draft target.
  const { ref: registerCanvas, ...canvasSurface } = botSurface(hit => {
    if (!onNewTask || !botsEnabled || compact || topic.archivedAt || !doc || taskList ||
      (hit !== viewport.current && hit !== world.current && !hit.classList.contains("canvas-group"))) return null;
    return {
      kind: "canvas", title: topic.title, text: topic.title, hint: "松手在此新建任务",
      onDrop: (id, event) => {
        const bot = bots.find(b => b.enabled && b.id === id);
        if (!bot) return setNotice({ text: "机器人暂不可用，请重新选择。", error: true });
        onNewTask(worldAt(event.clientX, event.clientY), { id, name: bot.name });
      },
    };
  });

  const selectedPrimaryStatus = useMemo((): DetailPrimaryStatus | undefined => {
    if (!selectedTask) return undefined;
    if (selectedTask.archivedAt) return { label: "已归档 · 只读", tone: "idle" };
    const own = sessionsByTask.get(selectedTask.id) ?? [];
    const sessStatus = taskStatus(own);
    const rootPage = selectedRoot ? taskFlow.homes.get(selectedRoot) : undefined;
    const leadState = selectedTask.botLead;
    const runState = leadState?.kind === "appointed" ? leadState.term.runState : undefined;
    if (runState === "failed" || runState === "needs-reconciliation") return { label: leadRunLabel(selectedTask, sessions) || "主控异常", tone: "error" };
    if (sessStatus === "error" || sessStatus === "interrupted") return { label: sessStatus === "error" ? "出错" : "被中断", tone: "error" };
    if (sessStatus === "awaiting-approval") return { label: "待批准", tone: "attention", pulse: true };
    if (sessStatus === "awaiting-answer") return { label: "等你回答", tone: "attention", pulse: true };
    const publicDecisions = new Set(rootPage?.decisions.map((item) => item.id));
    const humanCount = rootPage?.rootTaskId === selectedTask.id
      ? decisions.filter((item) => publicDecisions.has(item.id) && decisionNeedsPerson(item, allTasks)).length
      : 0;
    if (humanCount > 0) return { label: `有 ${humanCount} 个问题待回答`, tone: "attention", pulse: true };
    if (rootPage?.rootTaskId === selectedTask.id && rootPage.pendingUserReviewResultId) return { label: "待你验收", tone: "ok", pulse: true };
    if (leadState?.kind === "pending-upgrade" || (leadState?.kind === "appointed" && leadState.term.state === "handing-off") || (leadState?.kind === "legacy" && leadState.state === "needs-bot")) {
      return { label: leadRunLabel(selectedTask, sessions) || "待处理", tone: "attention", pulse: true };
    }
    const leadLabel = leadRunLabel(selectedTask, sessions);
    if (leadLabel) {
      if (runState === "running" || sessStatus === "running") return { label: leadLabel, tone: "running", pulse: true };
      if (runState === "paused") return { label: leadLabel, tone: "attention" };
      return { label: leadLabel, tone: "idle" };
    }
    if (sessStatus === "running") return { label: "运行中", tone: "running", pulse: true };
    if (sessStatus === "awaiting-review") return { label: "待审阅", tone: "attention" };
    return { label: COLUMN_NAMES[selectedTask.column], tone: selectedTask.column === "done" ? "ok" : selectedTask.column === "review" ? "attention" : "idle" };
  }, [selectedTask, sessionsByTask, selectedRoot, taskFlow.homes, decisions, allTasks, sessions]);

  return (
    <section className="canvas-page" aria-label="画布" data-task-list={taskList || undefined}>
      <div className="toaster">
      {conflict && (
        <div role="status" className="toast" data-testid="canvas-conflict">
          <span>画布已载入最新内容。与其他窗口冲突的改动未保存，请核对后再试。</span>
          <button type="button" className="toast-close" aria-label="关闭提示" onClick={dismissConflict}>
            ×
          </button>
        </div>
      )}
      {error && (
        <div role="alert" className="toast toast-error" data-testid="canvas-error">
          <span>画布没有保存，已载入最新内容：{error}</span>
          <button type="button" className="toast-close" aria-label="关闭提示" onClick={dismissError}>
            ×
          </button>
        </div>
      )}
      {notice && (
        <div role={notice.error ? "alert" : "status"} className={notice.error ? "toast toast-error" : "toast"} data-testid="canvas-notice">
          <span>{notice.text}</span>
          <button type="button" className="toast-close" aria-label="关闭提示" onClick={() => setNotice(null)}>
            ×
          </button>
        </div>
      )}
      </div>
      {!compact && <div className="canvas-relations" role="group" aria-label="关系图例与显示">{([ ["management", "管理 ⇢ 虚线"], ["dependency", "依赖 → 实线"] ] as const).map(([key, label]) => <label key={key}><input type="checkbox" checked={relations[key]} onChange={(e) => changeRelation(key, e.target.checked)} />{label}</label>)}<label title="自动显示问题来源和展开的讨论，不改变管理归属"><input type="checkbox" checked={showReviewRelations} onChange={(e) => { setShowReviewRelations(e.target.checked); writeKey("amo.canvasReviewRelations", e.target.checked ? "1" : "0"); }} />来源与讨论 · 点划线</label>{selectedTree && <button type="button" className="link-btn" aria-pressed={allLevels} onClick={() => setAllLevels(!allLevels)}>{allLevels ? "收起间接下辖" : "展开全部层级"}</button>}</div>}
      {!compact && <div className="canvas-flow-legend" role="group" aria-label="任务流转">
        {onBack && <button type="button" className="link-btn" onClick={onBack}>返回{backLabel === "Bots" ? " Bots" : backLabel}</button>}
        <strong>{topic.title}</strong>
        <label title="仅在任务执行时显示流动高亮"><input type="checkbox" checked={animateFlow} onChange={(e) => { setAnimateFlow(e.target.checked); writeKey("amo.canvasFlowAnimation", e.target.checked ? "1" : "0"); }} />流转动画</label>
        <span data-state="running">执行中</span><span data-state="submitted">待验收</span><span data-state="blocked">验收受阻</span><span data-state="waiting">等待中</span>
        {taskFlow.unavailable && <span role="status">交付状态暂未加载</span>}
        {awaitingCard && <span role="status">已承接，正在定位正式卡…</span>}
        {!taskFlow.unavailable && taskFlow.loading && <span role="status">正在更新交付状态…</span>}
        {contextHints.unavailable && <span role="status">共同需求状态暂未加载</span>}
        {focusTask && doc && tasks.some((item) => item.id === focusTask.id) && !doc.nodes.some((node) => node.kind === "task" && node.taskId === focusTask.id) && <button type="button" className="link-btn" onClick={() => onOpenTask(focusTask.id)}>正式卡暂未显示 · 打开任务</button>}
        <button type="button" className="link-btn" aria-pressed={taskList} onClick={() => setListChoice(!taskList)}>{taskList ? "显示画布" : "任务列表"}</button>
        {selectedTree && !taskList && <button type="button" className="link-btn" onClick={fitTree}>聚焦本树</button>}
      </div>}
      {doc && <CanvasRelationProblems doc={doc} tasks={allTasks} onLocate={(node) => { setSelection({ kind: "node", id: node.id }); centreOf(rectOf(node)); }} onRemove={(source, id) => edit((d) => source === "link" ? removeLink(d, id) : removeEdge(d, id))} />}
      {!compact && reviewChanges.size > 0 && <div className="canvas-review-changes" role="group" aria-label="审阅变化" data-testid="canvas-review-changes">
        <span title="与本机上次标为已看时比较；包含标题、正文、结论、状态和引用的变化">审阅变化 {reviewChanges.size} 条</span>
        <button type="button" className="link-btn" onClick={() => {
          const ids = [...reviewChanges.keys()];
          const index = selection?.kind === "node" ? ids.indexOf(selection.id) : -1;
          const node = doc?.nodes.find((n) => n.id === ids[(index + 1) % ids.length]);
          if (node) { setSelection({ kind: "node", id: node.id }); centreOf(rectOf(node)); }
        }}>查看下一条</button>
        {selection?.kind === "node" && reviewChanges.has(selection.id) && <button type="button" className="link-btn" onClick={() => acknowledgeReview(selection.id)}>本条已看</button>}
        <button type="button" className="link-btn" onClick={() => acknowledgeReview()}>全部标为已看</button>
      </div>}
      {!compact && (returns.error || returns.status.receipts.length > 0) && <div className="canvas-review-changes" data-testid="canvas-returns" role="status">
        <span>{returns.error || `结论已回传 ${returns.status.receipts.filter((r) => r.state === "returned").length} 条`}</span>
        {returns.status.rounds.map((r) => <span key={`${r.targetSessionId}:${r.groupId}`} title={r.detail}>{doc?.groups.find((g) => g.id === r.groupId)?.title ?? "未分组"}：{r.state === "sent" ? "已通知继续" : r.state === "failed" ? "继续通知未送达" : "等待来源会话接收"}</span>)}
        {returns.status.receipts.some((r) => r.state === "blocked") && <span>有结论回传受阻</span>}
        {(returns.status.receipts.some((r) => r.state === "blocked") || returns.status.rounds.some((r) => r.retryable)) && <button type="button" className="link-btn" onClick={() => void returns.retry()}>重试回传</button>}
        {returns.status.rounds.some((r) => r.state === "failed" && !r.retryable) && <span>请打开来源会话查看发送失败原因</span>}
      </div>}
      <div className="canvas-row">
      <div
        className={drag?.kind === "pan" ? "canvas-viewport panning" : "canvas-viewport"}
        {...canvasSurface}
        ref={element => {
          viewport.current = element;
          const release = registerCanvas(element);
          return () => { release?.(); viewport.current = null; };
        }}
        style={gridStyle(view)}
        onMouseDown={startMarquee}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          e.currentTarget.style.setProperty("--mx", `${e.clientX - rect.left}px`);
          e.currentTarget.style.setProperty("--my", `${e.clientY - rect.top}px`);
        }}
        onMouseLeave={() => setHoveredTaskId(null)}
        onContextMenu={canvasMenu}
        data-testid="canvas-viewport"
        data-linking={linkFrom ? "true" : undefined}
        data-connecting={drawing ? "true" : undefined}
        data-animate-flow={animateFlow ? "true" : "false"}
        data-spotlight={spotlight && !treeScope ? "true" : undefined}
        data-tree-focus={treeScope ? "true" : undefined}
      >
        <div className="canvas-world" ref={world} data-testid="canvas-world" data-management={selectedScope ? "selected" : undefined} style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }} onMouseDownCapture={(e) => {
          // 中键优先平移，避免卡片、连线或编辑框截走拖动事件；工具栏和详情框不在 world 内。
          if (e.button !== 1) return;
          e.stopPropagation();
          startPan(e);
        }}>
          {shown?.groups.map((g) => (
            <div
              key={g.id}
              className={(selection?.kind === "group" && selection.id === g.id) || selectedIds.has(g.id) ? "canvas-group selected" : "canvas-group"}
              style={{ left: g.rect.x, top: g.rect.y, width: g.rect.w, height: g.rect.h }}
              data-testid="canvas-group"
              data-group-id={g.id}
              data-color={g.color}
              onContextMenu={(e) => groupMenu(e, g)}
            >
              <div className="canvas-group-bar" style={{ height: GROUP_HEADER }} onMouseDown={(e) => startDrag(e, "group-move", g.id)} onDoubleClick={() => setRenaming(g.id)}>
                <span className="grip" aria-hidden="true">
                  ⠿
                </span>
                {renaming === g.id ? (
                  <input
                    className="group-rename"
                    aria-label="分组名称"
                    defaultValue={g.title}
                    autoFocus
                    onMouseDown={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                      if (e.key === "Escape") setRenaming(null);
                    }}
                    onBlur={(e) => {
                      setRenaming(null);
                      const title = e.target.value.trim();
                      if (doc && title && title !== g.title) persist(updateGroup(doc, g.id, { title }));
                    }}
                  />
                ) : (
                  <span className="group-title">{g.title}</span>
                )}
                {g.workspaceId && <span className="group-ws">· {wsName(g.workspaceId)}</span>}
                {g.workspaceId && activity.get(g.workspaceId) && (
                  <span className={activity.get(g.workspaceId)!.idle ? "group-activity idle" : "group-activity busy"} data-testid="group-activity">
                    {activity.get(g.workspaceId)!.idle ? "空闲" : `忙碌 · ${activity.get(g.workspaceId)!.busy} 个会话`}
                  </span>
                )}
                <button
                  type="button"
                  className="group-remove soft-danger"
                  aria-label={`删除分组 ${g.title}`}
                  title="删除分组（会问卡片留下还是一起删）"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => askDeleteGroup(g.id)}
                  data-testid="group-remove"
                >
                  ×
                </button>
              </div>
              <div className="canvas-group-resize" aria-label="调整分组大小" onMouseDown={(e) => startDrag(e, "group-resize", g.id)} />
            </div>
          ))}
          <svg className="canvas-edges" aria-hidden="true">
            <defs>
              <filter id="amo-nebula-glow" x="-30%" y="-30%" width="160%" height="160%">
                <feGaussianBlur stdDeviation="3.5" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
              <marker id="amo-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0 0 L10 5 L0 10 Z" style={{ fill: "var(--edge)" }} />
              </marker>
              <marker id="amo-link-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0 0 L10 5 L0 10 Z" style={{ fill: "var(--link-line)" }} />
              </marker>
              <marker id="amo-management-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0 L10 5 L0 10" fill="none" stroke="var(--primary)" /></marker>
            </defs>
            {relations.management && tasks.map((t) => {
              const d = managementCurves.get(t.id);
              const to = cardOf.get(t.id);
              if (d === undefined || !to) return null;
              const flow = deliveries.get(t.id)?.flow ?? null;
              const hoverDim = treeScope ? !treeScope.has(t.id) || !treeScope.has(t.managerTaskId!) : !!hoverFocusId && t.id !== hoverFocusId && t.managerTaskId !== hoverFocusId;
              return <g key={`management-${t.id}`} className={`${selectedScope && !selectedScope.has(t.id) ? "management-dimmed" : ""}${hoverDim ? " nebula-dimmed" : ""}${flow ? " has-flow" : ""}`.trim() || undefined} data-flow-task-id={t.id} data-radar-active={radarActiveTaskIds.has(t.id) || (t.managerTaskId && radarActiveTaskIds.has(t.managerTaskId)) ? "true" : undefined}>
                <path d={d} fill="none" className={`canvas-management-line${selectedScope?.has(t.id) ? " active" : ""}${selectedTask?.id === t.managerTaskId ? " direct" : ""}`} markerEnd={flow ? undefined : "url(#amo-management-arrow)"} data-testid="canvas-management-line" />
                <FlowOverlay d={d} at={{ x: to.x + to.w / 2, y: to.y - 23 }} flow={flow} animate={animateFlow} />
              </g>;
            })}
            {visibleLinks.map((l) => {
              const from = nodeById.get(l.from);
              const to = nodeById.get(l.to);
              if (!from || !to || !visibleNode(from) || !visibleNode(to)) return null;
              const { d } = linkCurve(sidePoint(rectOf(from), l.fromSide), l.fromSide, sidePoint(rectOf(to), l.toSide), l.toSide);
              return (
                <g key={l.id} className={!selectedLines.has(`link:${l.id}`) && selectedScope && ![from, to].every((n) => (n.kind === "task" || n.kind === "ref") && selectedScope.has(n.taskId)) ? "management-dimmed" : undefined}>
                  <path d={d} className={`canvas-link${selectedLines.has(`link:${l.id}`) ? " selected" : ""}`} markerEnd="url(#amo-link-arrow)" data-testid="canvas-link" data-link-id={l.id} />
                  <path
                    d={d}
                    className="canvas-edge-hit canvas-link-hit"
                    onMouseDown={(ev) => selectLine(ev, `link:${l.id}`)}
                    onDoubleClick={() => setEditingLink(l.id)}
                    onContextMenu={(ev) => linkMenu(ev, l)}
                    data-testid="canvas-link-hit"
                    data-line-selection={`link:${l.id}`}
                  />
                </g>
              );
            })}
            {drawing &&
              (() => {
                const from = nodeById.get(drawing.from);
                if (!from) return null;
                return <path d={linkCurve(sidePoint(rectOf(from), drawing.side), drawing.side, drawing.at, null).d} className="canvas-link drawing" markerEnd="url(#amo-link-arrow)" data-testid="canvas-link-drawing" />;
              })()}
            {relations.dependency && shown?.edges.map((e) => {
              const from = cardOf.get(e.from);
              const to = cardOf.get(e.to);
              if (!from || !to) return null;
              const { d, mid } = nebulaDependencyCurve(from, to);
              const source = anyTaskById.get(e.from), target = anyTaskById.get(e.to);
              const flow = source && target ? dependencyFlow(source, target, flowStatus.get(e.to) ?? null, prerequisites ? (prerequisites[e.to] ?? []).includes(e.from) : undefined) : null;
              const hoverDim = treeScope ? !treeScope.has(e.from) || !treeScope.has(e.to) : !!hoverFocusId && e.from !== hoverFocusId && e.to !== hoverFocusId;
              return (
                <g key={e.id} className={`${!selectedLines.has(`edge:${e.id}`) && selectedScope && !(selectedScope.has(e.from) && selectedScope.has(e.to)) ? "management-dimmed" : ""}${hoverDim ? " nebula-dimmed" : ""}${flow ? " has-flow" : ""}`.trim() || undefined} data-radar-active={radarActiveTaskIds.has(e.from) || radarActiveTaskIds.has(e.to) ? "true" : undefined}>
                  <path d={d} fill="none" className={`canvas-edge${selectedLines.has(`edge:${e.id}`) ? " selected" : ""}`} markerEnd={flow ? undefined : "url(#amo-arrow)"} data-testid="canvas-edge" data-edge-id={e.id} />
                  <FlowOverlay d={d} at={mid} flow={flow} animate={animateFlow} />
                  {/* A wider, invisible path takes the right-click and marquee hit test. */}
                  <path d={d} fill="none" className="canvas-edge-hit" data-testid="canvas-edge-hit" data-line-selection={`edge:${e.id}`} onMouseDown={(ev) => selectLine(ev, `edge:${e.id}`)} onContextMenu={(ev) => edgeMenu(ev, e.id, e.from, e.to)} />
                </g>
              );
            })}
          </svg>
          {shown?.nodes.map((node) => {
            if (!visibleNode(node)) return null;
            const selected = (selection?.kind === "node" && selection.id === node.id) || selectedIds.has(node.id);
            if (node.kind === "note") {
              return <NoteCard key={node.id} node={node} selected={selected} flag={flags.get(node.id)} handles={handlesOf(node.id)} onMouseDown={(e) => startDrag(e, "node", node.id)} onContextMenu={(e) => noteMenu(e, node)} onEdit={editNote} />;
            }
            if (node.kind === "item") {
              return (
                <ItemCard
                  key={node.id}
                  node={node}
                  activity={itemActivity(node, callouts, sessions)}
                  returnReceipt={returnReceipts.get(node.id)}
                  change={reviewChanges.get(node.id)}
                  discussionCount={new Set(node.threads ?? []).size}
                  canContinue={!!continuingThread(node, sessions)}
                  expanded={showReviewRelations && expandedItem === node.id}
                  onDiscussion={compact ? undefined : () => { const existing = continuingThread(node, sessions); if (existing) openSession(existing.id); else discuss(node); }}
                  onToggleDiscussions={() => {
                    setSelection(null);
                    setShowReviewRelations(true);
                    writeKey("amo.canvasReviewRelations", "1");
                    const next = expandedItem === node.id && showReviewRelations ? null : node.id;
                    setExpandedDiscussion(next ? { topicId: topic.id, itemId: next } : null);
                    if (next && shown) {
                      const model = reviewRelations(shown, sessions, allTasks, next, rectOf);
                      const card = model.discussions[0];
                      if (card) centreOf({ x: node.pos.x, y: Math.min(node.pos.y, card.rect.y), w: card.rect.x + card.rect.w - node.pos.x, h: Math.max(rectOf(node).h, card.rect.y + card.rect.h - node.pos.y) });
                    }
                  }}
                  flag={flags.get(node.id)}
                  selected={selected}
                  handles={handlesOf(node.id)}
                  onOpen={() => {
                    if (!compact) return setSelection({ kind: "node", id: node.id });
                    // No sidebar here: its bubble, else the session that laid it out.
                    const c = callouts.find((x) => x.target === node.id && x.state !== "closed");
                    if (c) focusCallout(c);
                    else if (node.sessionId) openSession(node.sessionId);
                  }}
                  onMouseDown={(e) => startDrag(e, "node", node.id)}
                  onContextMenu={(e) => itemMenu(e, node)}
                />
              );
            }
            if (node.kind === "ref") {
              const target = anyTaskById.get(node.taskId);
              return (
                <RefCard
                  key={node.id}
                  node={node}
                  target={target}
                  profiles={profiles}
                  choices={modelChoices}
                  topics={topics}
                  sessions={sessions}
                  workspaces={workspaces}
                  selected={selected}
                  flag={flags.get(node.id)}
                  handles={handlesOf(node.id)}
                  onOpen={() => target && onOpenTask(target.id)}
                  onMouseDown={(e) => startDrag(e, "node", node.id)}
                  onContextMenu={(e) => refMenu(e, node, target)}
                />
              );
            }
            const task = cardTaskById.get(node.taskId);
            if (!task) return null;
            const tree = task.lead ? taskManagement(tasks, task.id) : null;
            const folded = foldedBranches.has(task.id);
            const workers = tree && folded ? taskManagement(allTasks, task.id, { includeCompletedArchives: true }).descendants.filter((child) => !child.lead) : [];
            const done = workers.filter((child) => leadBucketOf(child, sessionsByTask.get(child.id) ?? [], Number(decisions.some((d) => d.taskId === child.id))).bucket === "done").length;
            const rootPage = taskFlow.homes.get(task.id);
            const scope = tree && new Set([task.id, ...tree.descendants.map((t) => t.id)]);
            const pending = scope ? new Set([
              ...decisions.filter((d) => d.taskId && scope.has(d.taskId)).map((d) => d.id),
              ...callouts.filter((c) => {
                const target = nodeById.get(c.target);
                return c.kind === "question" && c.state === "open" && (scope.has(c.target) || (target?.kind === "task" || target?.kind === "ref") && scope.has(target.taskId));
              }).map((c) => c.id),
              ...(rootPage?.pendingUserReviewResultId ? [rootPage.pendingUserReviewResultId] : []),
            ]).size : 0;
            const delivery = deliveries.get(task.id);
            const summary = taskFlow.rows.get(task.id)?.branchProgress;
            return (
              <TaskCard
                key={node.id}
                node={node}
                task={task}
                profiles={profiles}
                choices={modelChoices}
                manager={task.managerTaskId ? anyTaskById.get(task.managerTaskId) : undefined}
                management={tree ? { directLeadCount: tree.directLeadCount, workerCount: tree.workerCount, pending, toggle: tree.descendants.length || folded ? () => toggleFold(task.id) : undefined, progress: folded ? { done, total: workers.length } : undefined } : undefined}
                contextHint={contextHints.hints.get(task.id)}
                dimmed={!treeScope && !!selectedScope && !selectedScope.has(task.id)}
                hoverDimmed={treeScope ? !treeScope.has(task.id) : !!hoverConnected && !hoverConnected.has(task.id)}
                hoverFocused={treeScope ? treeScope.has(task.id) : hoverFocusId === task.id}
                radarActive={radarActiveTaskIds.has(task.id)}
                pingKind={pingCard?.id === node.id ? pingCard.kind : undefined}
                flowState={delivery?.flow?.state}
                blocker={delivery?.blocker}
                branchProgress={summary && tree ? { ...summary, running: tree.descendants.filter(child => flowStatus.get(child.id) === "running").length } : undefined}
                onMouseEnter={() => setHoveredTaskId(task.id)}
                onMouseLeave={() => setHoveredTaskId((cur) => (cur === task.id ? null : cur))}
                onLocateManager={() => task.managerTaskId && locateTask(task.managerTaskId)}
                onDetails={() => locateTask(task.id)}
                sessions={sessionsByTask.get(task.id) ?? []}
                workspaces={workspaces}
                runLabel={leadRunLabel(task, sessionsByTask.get(task.id) ?? [])}
                deliveryLabel={delivery?.deliveryLabel}
                waitingOn={taskFlow.rows.get(task.id)?.waitingForWorktree?.length ? "等待接入前置改动" : (prerequisites?.[task.id]?.length ? `等待「${anyTaskById.get(prerequisites[task.id]![0]!)?.title || "前置任务"}」${prerequisites[task.id]!.length > 1 ? `等 ${prerequisites[task.id]!.length} 项` : ""}` : undefined)}
                selected={selected}
                flag={flags.get(task.id) ?? flags.get(node.id)}
                linking={!!linkFrom && canLinkTasks(linkFrom, task.id)}
                handles={handlesOf(node.id)}
                onOpen={() => onOpenTask(task.id)}
                onMouseDown={(e) => {
                  if (linkFrom && e.button === 0 && canLinkTasks(linkFrom, task.id)) {
                    e.preventDefault();
                    e.stopPropagation();
                    return link2(task.id);
                  }
                  startDrag(e, "node", node.id);
                }}
                onContextMenu={(e) => taskMenu(e, node, task)}
              />
            );
          })}
          {/* 连线 labels over the cards; double-click a line (or its label) to write one. */}
          {visibleLinks.map((l) => {
            const from = nodeById.get(l.from);
            const to = nodeById.get(l.to);
            if (!from || !to || !visibleNode(from) || !visibleNode(to)) return null;
            const { mid } = linkCurve(sidePoint(rectOf(from), l.fromSide), l.fromSide, sidePoint(rectOf(to), l.toSide), l.toSide);
            if (editingLink === l.id) {
              return (
                <input
                  key={l.id}
                  className="canvas-link-input"
                  style={{ left: mid.x, top: mid.y }}
                  defaultValue={l.label ?? ""}
                  maxLength={CANVAS_LINK_LABEL_MAX}
                  placeholder="连线上的文字"
                  aria-label="连线上的文字"
                  autoFocus
                  onMouseDown={(e) => e.stopPropagation()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") e.currentTarget.blur();
                    if (e.key === "Escape") {
                      cancelLabel.current = true;
                      e.currentTarget.blur();
                    }
                  }}
                  onBlur={(e) => saveLabel(l.id, e.currentTarget.value)}
                  data-testid="canvas-link-input"
                />
              );
            }
            if (!l.label) return null;
            return (
              <div
                key={l.id}
                className={`canvas-link-label${selectedLines.has(`link:${l.id}`) ? " selected" : ""}`}
                style={{ left: mid.x, top: mid.y }}
                title="双击修改文字，右键看更多"
                onMouseDown={(e) => selectLine(e, `link:${l.id}`)}
                onDoubleClick={() => setEditingLink(l.id)}
                onContextMenu={(e) => linkMenu(e, l)}
                data-testid="canvas-link-label"
              >
                {l.label}
              </div>
            );
          })}
          {reviewModel && <ReviewRelations model={reviewModel} onOpen={(taskId, sessionId) => { if (taskId) onOpenTask(taskId, sessionId); else if (sessionId) openSession(sessionId); }} />}
          <CalloutLayer callouts={callouts} sessions={sessions} anchor={anchorOf} onOpen={focusCallout} onClose={closeCallout} onMore={() => showTab("talk")} />
          {selectionBox && <div className="canvas-selection-box" data-testid="canvas-selection-box" style={{ left: selectionBox.x, top: selectionBox.y, width: selectionBox.w, height: selectionBox.h }} />}
        </div>
        <NebulaFxLayer viewportRef={viewport} worldRef={world} view={view} animate={animateFlow} revision={fxRevision} />

        {!compact && !taskList && (
          <>
            <CanvasEdgeBeacons beacons={edgeBeacons} onSelect={selectBeacon} />
            <CanvasRadarPill
              worktrees={<CanvasWorktrees key={topic.id} link={link} topicId={topic.id} tasks={tasks} bots={bots} workspaces={workspaces}
                world={world} cards={cardOf} scope={treeScope} radar={radarItems} status={flowStatus} open={treesOpen} focus={treeFocus?.label} onOpen={toggleTrees}
                onHover={setTreeHover} onLocate={locateWorktree} onReturn={returnFromTree} onPanelBottom={setTreePanelBottom} />}
              running={radarRunning}
              review={radarReview}
              cycleIndex={radarCycle}
              selectedTaskId={selectedTask?.id}
              popoverOpen={radarOpen}
              spotlight={spotlight}
              offsetDown={!!linkFrom || radarCrowded}
              onCycle={cycleRadar}
              onTogglePopover={() => { toggleTrees(false); setRadarOpen((v) => !v); }}
              onToggleSpotlight={() => { returnFromTree(); setSpotlight((v) => !v); }}
              onLocate={locateRadarItem}
              onOpenTask={(taskId) => onOpenTask(taskId)}
            />
            {minimapOpen && minimapCards.length > 0 && (
              <CanvasMinimap cards={minimapCards} view={view} area={area} spotlight={spotlight} onJump={jumpFromMinimap} />
            )}
          </>
        )}

        <div className="canvas-tools" onMouseDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.stopPropagation()}>
          {!compact && (
          <>
          {onNewTask && (
            <button type="button" className="btn-primary small" onClick={() => onNewTask()}>
              + 在专题里新建任务
            </button>
          )}
          <button type="button" className="btn-ghost small" onClick={() => newGroup()} disabled={!doc}>
            + 分组
          </button>
          <button type="button" className="btn-ghost small" onClick={() => setPicking((v) => !v)} disabled={!doc} aria-expanded={picking}>
            引用任务
          </button>
          <button type="button" className="btn-ghost small" onClick={() => newNote()} disabled={!doc}>
            + 便签
          </button>
          <button type="button" className="btn-ghost small" title="排列选中的管理树，未选中时排列画布上的管理树。主控在上，子树居中。" onClick={() => { setAllLevels(true); edit((d) => arrangeManagement(d, allTasks, nodeSize, layoutTaskIds)); setSelection(null); }} disabled={!canArrangeManagement}>按管理层级排列</button>
          {window.amo?.openCanvasMini && (
            <button type="button" className="btn-ghost small" onClick={() => void window.amo?.openCanvasMini?.({ topicId: topic.id })} title="在一个置顶的小窗里看这张画布，做别的事时也能看到问题和进度" data-testid="canvas-open-mini">
              小窗
            </button>
          )}
          </>
          )}
          {openQuestions.length > 0 && (
            <button type="button" className="btn-ghost small canvas-asking" onClick={() => focusCallout(openQuestions[0]!)} title="跳到最早的一个问题并打开它" data-testid="canvas-asking">
              ? {openQuestions.length} 个问题待你确认
            </button>
          )}
        </div>

        <PlanBanner link={link} plans={plans} tasks={allTasks} workspaces={workspaces} profiles={profiles} />

        {linkFrom && (
          <div className="canvas-linking" role="status" data-testid="canvas-linking" onMouseDown={(e) => e.stopPropagation()}>
            点同一管理树里的另一张任务卡片：它要等「{anyTaskById.get(linkFrom)?.title || "这个任务"}」做完才开始
            <button type="button" className="link-btn" onClick={() => setLinkFrom(null)}>
              取消（Esc）
            </button>
          </div>
        )}

        {picking && doc && (
          <RefPicker
            doc={doc}
            topicId={topic.id}
            tasks={allTasks}
            topics={topics}
            sessions={sessions}
            workspaces={workspaces}
            onPick={addPicked}
            onClose={() => setPicking(false)}
          />
        )}

        <div className="canvas-zoom" onMouseDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.stopPropagation()}>
          <button type="button" aria-label="缩小" onClick={() => zoomCenter(1 / 1.2)}>
            −
          </button>
          <span data-testid="zoom-label">{Math.round(view.k * 100)}%</span>
          <button type="button" aria-label="放大" onClick={() => zoomCenter(1.2)}>
            +
          </button>
          <button type="button" className="canvas-reset" onClick={fitAll} title="把画布上的内容都放进视野">
            全部
          </button>
          <button type="button" className="canvas-reset" onClick={() => setView({ x: 0, y: 0, k: 1 })}>
            复位
          </button>
          {!compact && !taskList && (
            <>
              <span className="canvas-zoom-sep" aria-hidden="true" />
              <button
                type="button"
                className={`canvas-minimap-toggle${minimapOpen ? " is-active" : ""}`}
                aria-pressed={minimapOpen}
                aria-label={minimapOpen ? "隐藏状态热力小图" : "显示状态热力小图"}
                title={minimapOpen ? "隐藏状态热力小图" : "显示状态热力小图"}
                onClick={() => setMinimapOpen(!minimapOpen)}
                data-testid="canvas-minimap-toggle"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <rect x="3" y="4" width="18" height="16" rx="2" />
                  <rect x="12" y="11" width="6" height="5" rx="1" fill="currentColor" fillOpacity="0.3" />
                </svg>
              </button>
            </>
          )}
        </div>
        {!compact && <div className="canvas-hint"><span>中键移动视角 · 左键拖动卡片 · 空白处框选 · Ctrl／Shift 点击或框选多选 · 滚轮缩放 · Del 删除 · 双击打开任务 · 右键更多操作</span>
          <span className="canvas-bot-hint">Ctrl 圈住卡片中心 · Shift 停留收集 · 空白处新建任务</span>
        </div>}
        {!compact && !taskList && (
          <button
            type="button"
            className="btn-ghost small sidebar-toggle canvas-side-toggle"
            aria-pressed={sideOpen}
            title={sideOpen ? "收起侧栏" : "显示侧栏：专题记忆、沟通、文档、书签、agent 视角"}
            onMouseDown={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.stopPropagation()}
            onClick={() => setSideOpen(!sideOpen)}
            data-testid="canvas-sidebar-toggle"
          >
            <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
              <rect x="2" y="2.5" width="12" height="11" rx="1" />
              <path d="M10 2.5v11" />
            </svg>
            侧栏
            {!sideOpen && openQuestions.length > 0 && <span className="sidebar-count" title={`${openQuestions.length} 个问题待你确认`}>{openQuestions.length}</span>}
          </button>
        )}
        {taskList && shown && <div className="lead-narrow-cards" role="region" aria-label="专题任务列表" onMouseDown={(event) => event.stopPropagation()}>
          {shown.nodes.flatMap((node) => {
            if (node.kind !== "task" || !visibleNode(node)) return [];
            const task = cardTaskById.get(node.taskId);
            if (!task) return [];
            const status = leadRunLabel(task, sessionsByTask.get(task.id) ?? []);
            return <button type="button" key={node.id} className="btn-ghost small" {...taskSurface(task, status || undefined)} aria-pressed={selection?.kind === "node" && selection.id === node.id} onClick={() => locateTask(node.taskId)}>{task.title || "未命名任务"}{status && ` · ${status}`}</button>;
          })}
        </div>}
        {shown && selection && !compact && (
          <CanvasDetail
            link={link}
            anchor={detailAnchor}
            avoid={detailAvoid}
            area={area}
            hidden={!!preview || multiSelecting}
            onClose={() => setSelectionState(null)}
            doc={shown}
            selection={selection}
            tasks={tasks}
            dependencyCandidates={selectedTask ? tasks.filter((task) => canLinkTasks(task.id, selectedTask.id)) : []}
            allTasks={allTasks}
            topics={topics}
            sessions={sessions}
            workspaces={workspaces}
            profiles={profiles}
            choices={modelChoices}
            primaryStatus={selectedPrimaryStatus}
            stacked={taskList}
            focusDetail={detailFocus}
            onLocateTask={locateTask}
            keepTaskCard={requiredTaskIds.has(selectedTask?.id ?? "")}
            onFold={selectedTask?.lead ? () => toggleFold(selectedTask.id) : undefined}
            folded={foldedBranches.has(selectedTask?.id ?? "")}
            renderWorkflow={selectedTask && (selectedRoot || selectedTask.botLead || selectedTask.leadMode === "local") ? <div className="lead-workflow" key={`${selectedTask.id}:${attentionFromNavigation ? focusTask?.nav : ""}`}>
              <LeadRun link={link} task={selectedTask} sessions={sessions} botsEnabled={botsEnabled} compact modelNode={
                <TaskModels sessions={sessionsByTask.get(selectedTask.id) ?? []} profiles={profiles} choices={selectedTask.remote ? new Map() : modelChoices} planned={selectedTask.plannedModel} />
              } onOpen={onOpenTask} directory={{
                link, bots, tasks: allTasks, topics, workspaces, profiles, onTask: onOpenTask, onCanvas: (_topic, id) => locateTask(id),
              }} onChooseUpgrade={pendingLegacyUpgrade ? () => setLeadSeed({ source: { kind: "manual" }, intent: "upgrade", taskId: selectedTask.id, title: selectedTask.title,
                topicTitle: pendingLegacyUpgrade.topicTitle, summary: pendingLegacyUpgrade.summary || selectedTask.title }) : undefined} />
              {selectedRoot && <LeadWorkflowPanel link={link} task={selectedTask} root={taskFlow.homes.get(selectedRoot)} pages={taskFlow.selected?.pages ?? []} selectedRow={taskFlow.rows.get(selectedTask.id)} pending={taskFlow.selected?.loading ?? taskFlow.loading} error={taskFlow.selected?.error}
                decisions={decisions} tasks={allTasks} online={online} compact focusReview={attentionFromNavigation?.resultId} focusDecision={attentionFromNavigation?.decisionId} onRefresh={() => taskFlow.refresh(selectedRoot)} onMore={taskFlow.more} onLocate={locateTask} onOpen={onOpenTask} />
              }
            </div> : undefined}
            onChange={(next) => persist(next, shown)}
            onEdit={edit}
            onClearSelection={() => setSelectionState(null)}
            onDeleteGroup={askDeleteGroup}
            onOpenTask={onOpenTask}
            onDescribe={(taskId) => setDescribing(taskId)}
            newId={newCanvasId}
            renderItem={(it) => (
            <ItemDetail
              key={it.id}
              item={it}
              sessions={sessions}
              callouts={callouts}
              activity={itemActivity(it, callouts, sessions)}
              onStatus={(status) => setItemStatus(it.id, status)}
              onDiscuss={() => discuss(it)}
              onOpenSession={openSession}
              onFocus={focusCallout}
              onDelete={() => deleteItem(it.id)}
            />
          )}
          />
        )}
      </div>
      {shown && !compact && !taskList && (
        <>
          {sideOpen && sideW.handle("调整画布侧栏宽度")}
          <div className="canvas-side-slot" style={{ flexBasis: sideOpen ? sideW.width : 0 }}>
            {sideOpen && <CanvasSidebar
              width={sideW.width}
              tab={tab}
              onTab={setTab}
              memoryTab={<TopicMemoryTab tasks={tasks} prerequisites={prerequisites} key={topic.id} link={link} topicId={topic.id} profiles={profiles} readOnly={!!topic.archivedAt} onOpenTask={onOpenTask} />}
              agentTab={<AgentTab link={link} topicId={topic.id} />}
              docsTab={<DocsTab link={link} topicId={topic.id} readOnly={!!topic.archivedAt} />}
              marksTab={<TopicBookmarks link={link} state={{ tasks: allTasks, sessions, topics, workspaces }} topicId={topic.id} />}
              talkTab={<TalkTab items={items} callouts={callouts} nameOf={targetName} onFocus={focusCallout} />}
              talkCount={openQuestions.length}
            />}
          </div>
        </>
      )}
      </div>
      {leadSeed && <LeadAppointment directory={{ link, bots, tasks: allTasks, topics, workspaces, profiles, onTask: onOpenTask, onCanvas: (_topic, id) => {
        const ready = latestDoc.current?.nodes.some((node) => node.kind === "task" && node.taskId === id);
        if (ready) locateTask(id); else setAwaitingCard(id);
      } }} seed={leadSeed} onClose={() => setLeadSeed(undefined)} onReceipt={(receipt) => {
        setLeadSeed(undefined);
        openLeadReceipt({ onCanvas: (_topic, id) => setAwaitingCard(id), onTask: onOpenTask }, receipt);
      }} />}
      {menu && <CanvasMenu x={menu.x} y={menu.y} label={menu.label} entries={menu.entries} onClose={closeMenu} />}
      {legacyIssues && <LegacyLeadIssues link={link} onTask={onOpenTask} onClose={() => setLegacyIssues(false)} />}
      {describedTask && <DescriptionDialog link={link} task={describedTask} onClose={() => setDescribing(null)} />}
      {holderTask && <HolderSwitchDialog link={link} task={holderTask} tasks={allTasks} bots={bots} profiles={profiles} running={(sessionsByTask.get(holderTask.id) ?? []).some((s) => !s.archivedAt && s.status === "running")} onClose={() => setHolderOf(null)} />}
      {deletingSelection && doc && <DeleteSelectionDialog doc={doc} selection={deletingSelection} onCancel={() => setDeletingSelection(null)} onConfirm={() => {
        const pending = deletingSelection;
        setDeletingSelection(null);
        deleteNodes(pending.nodes, pending.lines);
      }} />}
      {deletingGroup && doc?.groups.some((g) => g.id === deletingGroup) && (
        <DeleteGroupDialog
          key={deletingGroup}
          doc={doc}
          group={doc.groups.find((g) => g.id === deletingGroup)!}
          onCancel={() => setDeletingGroup(null)}
          onConfirm={(withCards) => {
            const id = deletingGroup;
            setDeletingGroup(null);
            if (withCards && doc.nodes.some((node) => node.groupId === id && node.kind === "task" && requiredTaskIds.has(node.taskId))) {
              setNotice({ text: "此分组有活动管理任务。可保留卡片并移除分组，或收起对应分支。", error: true });
              return;
            }
            // Review items that go take the bubbles still out on them, as 删除条目 does.
            const goneItems = withCards ? new Set(doc.nodes.filter((n) => n.groupId === id && n.kind === "item").map((n) => n.id)) : new Set<Id>();
            edit((d) => (withCards ? deleteGroupAndCards(d, id) : deleteGroup(d, id)));
            for (const c of callouts) if (goneItems.has(c.target) && c.state !== "closed") closeCallout(c);
            setSelectionState((s) => (s && (s.kind === "group" ? s.id === id : withCards && doc.nodes.some((n) => n.id === s.id && n.groupId === id)) ? null : s));
          }}
        />
      )}
      {shownCallout && (
        <CalloutDialog
          key={shownCallout.id}
          link={link}
          callout={shownCallout}
          where={targetName(shownCallout.target)}
          author={shownCallout.sessionId ? sessionById.get(shownCallout.sessionId) : undefined}
          onOpenSession={shownCallout.sessionId && (sessionById.get(shownCallout.sessionId)?.taskId || sessionById.get(shownCallout.sessionId)?.topicId) ? () => openSession(shownCallout.sessionId!) : undefined}
          onClose={() => setOpenCallout(null)}
        />
      )}
      {topicSession?.topicId === topic.id && (
        <TopicSessionChat key={topicSession.id} link={link} session={discussion ?? topicSession}
          unavailable={!discussion || !!discussion.archivedAt || discussion.topicId !== topic.id || !!discussion.taskId || discussion.options.permission !== readOnlyBotPermission(discussion.runtime)}
          draft={discussionDrafts[topicSession.id] ?? ""} updateDraft={value => setDiscussionDrafts(prev => ({ ...prev, [topicSession.id]: value }))}
          onClose={() => setTopicSession(null)} />
      )}
    </section>
  );
}
