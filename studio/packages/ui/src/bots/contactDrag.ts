import { registerContactDrag } from "./botDrag.js";

export function contactDrag(rail: HTMLElement, getPanel: () => HTMLElement | null, open: () => void,
  move: (id: string, folder: string | null) => void,
  favorite: (id: string, team: boolean, anchor?: string, after?: boolean) => void,
  remove: (id: string, team: boolean) => void,
  closeOrbit: () => void) {
  return registerContactDrag((origin, id, team) => {
    const panel = getPanel();
    const fromOrbit = !!origin.closest("[data-team-orbit]");
    const fromPanel = fromOrbit || panel?.contains(origin);
    if (!fromPanel && !rail.contains(origin)) return;
    if (fromOrbit) closeOrbit();
    const bounds = fromPanel && panel?.getBoundingClientRect();
    let timer: number | undefined;
    let marked: HTMLElement | undefined;
    function reset() {
      if (marked) delete marked.dataset.contactDrop;
      marked = undefined;
    }
    function stopTimer() {
      window.clearTimeout(timer);
      timer = undefined;
    }
    const trigger = rail.querySelector<HTMLElement>("[data-contacts-trigger]");
    const eject = rail.querySelector<HTMLElement>("[data-contact-remove]");
    if (!fromPanel && eject) eject.hidden = false;
    return {
      move(event) {
        reset();
        const { clientX: x, clientY: y } = event;
        // 保持原列表挂载，移出边界后直到结束都让下方的真实目标参与命中。
        if (bounds && (x < bounds.left || x >= bounds.right || y < bounds.top || y >= bounds.bottom)) {
          panel?.setAttribute("data-away", "");
        }
        if (!trigger?.contains(document.elementFromPoint(x, y))) stopTimer();
      },
      target(hit, event, drop) {
        if (trigger?.contains(hit)) {
          if (!fromPanel && !getPanel() && !timer && !drop) {
            timer = window.setTimeout(() => {
              if (rail.isConnected) open();
              if (eject) eject.hidden = true;
            }, 360);
          }
          return { hint: fromPanel ? "松手取消" : "停留展开通讯录", blocked: true };
        }
        if (eject?.contains(hit)) {
          marked = eject;
          marked.dataset.contactDrop = "on";
          if (drop) remove(id, team);
          return { hint: "松手移出常用" };
        }
        const folder = hit.closest<HTMLElement>("[data-contact-folder]");
        if (!team && folder && getPanel()?.contains(folder)) {
          marked = folder;
          marked.dataset.contactDrop = "on";
          const key = folder.dataset.contactFolder;
          if (drop) move(id, key || null);
          return { hint: key ? "松手移入文件夹" : "松手移出文件夹" };
        }
        if (!rail.contains(hit) || hit.closest("[data-contact-inbox]")) return;
        const button = hit.closest<HTMLElement>("[data-bot-id], [data-group-id]");
        const anchor = team ? button?.dataset.groupId : button?.dataset.botId;
        if (button && !anchor) return { hint: team ? "请拖到团队区" : "请拖到机器人区", blocked: true };
        if (anchor === id) return { hint: "松手取消", blocked: true };
        const rect = button?.getBoundingClientRect();
        const after = !!rect && event.clientY >= rect.top + rect.height / 2;
        marked = button ?? rail;
        marked.dataset.contactDrop = button ? after ? "after" : "before" : "on";
        if (drop) favorite(id, team, anchor, after);
        return { hint: button ? after ? "松手放在下方" : "松手放在上方" : fromPanel ? "松手加入常用" : "松手移到末尾" };
      },
      end() {
        reset();
        stopTimer();
        if (eject) eject.hidden = true;
        panel?.removeAttribute("data-away");
      },
    };
  });
}
