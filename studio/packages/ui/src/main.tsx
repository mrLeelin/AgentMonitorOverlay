import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { FocusApp } from "./focus/FocusApp.js";
import { BotApp } from "./focus/BotApp.js";
import { ReviewApp } from "./gitreview/ReviewApp.js";
import { OutcomeWindow } from "./bots/OutcomeDetail.js";
import { MarksApp } from "./marks/MarksApp.js";
import { ViewerApp } from "./viewer/ViewerApp.js";
import { CanvasMiniApp } from "./canvas/CanvasMiniApp.js";
import { BotDesktopApp } from "./bots/BotDesktop.js";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/noto-serif-sc";
import "@fontsource-variable/jetbrains-mono";
// Styles live with their features; one bundle, so the order here is the cascade: base first, then the features.
import "./styles/base.css";
import "./styles/controls.css";
import "./styles/markdown.css";
import "./styles/code.css";
import "./shell/shell.css";
import "./board/board.css";
import "./board/nav.css";
import "./newtask/newtask.css";
import "./task/task.css";
import "./chat/chat.css";
import "./chat/pickers.css";
import "./chat/options.css";
import "./review/review.css";
import "./canvas/canvas.css";
import "./canvas/topic-memory.css";
import "./panorama/panorama.css";
import "./collab/collab.css";
import "./planning/planning.css";
import "./settings/settings.css";
import "./bots/bots.css";
import "./settings/stats.css";
import "./remote/remote.css";
import "./scratchpad/scratchpad.css";
import "./gitreview/gitreview.css";
import "./attach/attach.css";
import "./folders/folders.css";
import "./marks/marks.css";
import "./files/files.css";
import "./chat/questions/questions.css";
import "./chat/cli/cli.css";
import "./viewer/viewer.css";
import "./viewpacks/viewpacks.css";
import "./taskplans/taskplans.css";
import "./relays/relays.css";
import "./styles/workbench.css";
import "./styles/refLinks.css";
import "./styles/motion.css";
import { applyTheme, followThemeChanges } from "./lib/theme.js";
import { applySkin, followSkinChanges } from "./lib/skin.js";
import { installWallpaperLoader } from "./lib/skinWallpaper.js";
import { WindowBoundary } from "./lib/ErrorBoundary.js";
import { showToast, Toaster } from "./lib/toast.js";
import { BookmarkNotePrompt } from "./marks/NotePrompt.js";
import { startResizeTrace, traceFocusInput } from "./lib/resizeTrace.js";

// One bundle, two windows: the workbench, and the Focus window (loaded with #focus).
const focus = location.hash === "#focus";
// The Git Review window (#review?workspace=…).
const review = location.hash.startsWith("#review");
const outcome = location.hash === "#outcome";
// The saved theme before the first paint; the other window's changes follow.
applyTheme();
followThemeChanges();
installWallpaperLoader();
applySkin();
followSkinChanges((paused) => showToast(paused ? "已暂停皮肤的附加 CSS。再按 Ctrl+Alt+Shift+K 恢复。" : "已恢复皮肤的附加 CSS。"));
if (focus) document.documentElement.classList.add("focus-mode");
// The 便签's windows (#scratchpad, #notes-settings, #notes-tray-menu) are notes.html's since 2026-10-23.

// The file marks window (文件标记, S12-D), loaded with #marks?workspace=….
const marks = location.hash.startsWith("#marks");
// The viewer window (查看器, stage 13), loaded with #viewer?path=….
const viewer = location.hash.startsWith("#viewer");
// 画布小窗 (2026-10-27), loaded with #canvas-mini?topic=….
const canvasMini = location.hash.startsWith("#canvas-mini");
const botDesktop = location.hash.startsWith("#bot-desktop?");
// The angry robot flying about the screen (2026-10-15 evening), loaded with #bot.
const bot = location.hash === "#bot";
if (bot) document.documentElement.classList.add("bot-mode");
if (!focus && !bot && !review && !outcome && !marks && !viewer && !canvasMini && !botDesktop) document.body.classList.add("studio-workbench");

// Each window drag, summarised into logs/resize-trace.log (2026-10-15: the main window flickered when dragged).
startResizeTrace();
if (focus) traceFocusInput();

const root = document.getElementById("root");
if (!root) throw new Error("missing #root");
createRoot(root).render(
  <StrictMode>
    <WindowBoundary {...(focus || bot ? {} : { title: review ? "Git Review" : outcome ? "产出预览" : marks ? "书签" : viewer ? "查看器" : canvasMini ? "画布小窗" : botDesktop ? "桌面助手" : "AMO Studio" })}>
      {focus ? <FocusApp /> : bot ? <BotApp /> : review ? <ReviewApp /> : outcome ? <OutcomeWindow /> : marks ? <MarksApp /> : viewer ? <ViewerApp /> : canvasMini ? <CanvasMiniApp /> : botDesktop ? <BotDesktopApp /> : <App />}
      <Toaster />
      <BookmarkNotePrompt />
    </WindowBoundary>
  </StrictMode>,
);
