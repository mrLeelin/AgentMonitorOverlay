import { useEffect, useRef, useState, type PointerEvent } from "react";
import { REGION_CHECKS, REGION_ROLES, regionCollision, type OutcomeGroup, type RegionNote, type ReviewBoard, type ReviewBoardState, type ReviewImage, type Task } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { attachmentUrl, attachable, uploadAttachment } from "../lib/attachments.js";
import { rawFileUrl, type FileRef } from "../lib/openin.js";
import { inAmo } from "../lib/where.js";
import { Modal } from "../lib/Modal.js";
import "./reviewBoard.css";

type Props = { link: HostLink; workspaceId?: string; taskId?: string; file?: FileRef; resultId?: string };
type Rect = Pick<RegionNote, "image" | "x" | "y" | "width" | "height">;
type Photo = { blob: Blob; name: string; origin?: string; viewport?: string; selected?: boolean };
const label = (i: ReviewImage) => i.title + (i.selected ? " · 导入时已选用" : "") + " · " + i.width + "×" + i.height;
const error = (e: unknown) => e instanceof Error ? e.message : String(e);
const size = (r: Rect) => "左 " + r.x + " · 上 " + r.y + " · " + r.width + "×" + r.height;
const box = (r: Rect, i: ReviewImage) => ({ left: r.x / i.width * 100 + "%", top: r.y / i.height * 100 + "%", width: r.width / i.width * 100 + "%", height: r.height / i.height * 100 + "%" });

async function loadBlob(url: string) {
  const res = await fetch(url);
  if (!res.ok) throw new Error("无法读取图片，请检查文件。");
  return res.blob();
}

export function VisualReview(props: Props) {
  const [open, show] = useState(false);
  return <>
    <button type="button" className="btn-ghost small rb-open" onClick={() => show(true)}>组合选稿</button>
    {open && <Board {...props} close={() => show(false)}/>}
  </>;
}

function Board({ link, workspaceId, taskId, resultId, file, close }: Props & { close(): void }) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [scope, select] = useState({ id: workspaceId ?? "", task: taskId ?? "" });
  const [state, set] = useState<ReviewBoardState>();
  const [groups, setGroups] = useState<OutcomeGroup[]>([]);
  const [busy, block] = useState(false), [problem, fail] = useState(""), [notice, report] = useState("");
  const [mode, display] = useState<"pair" | "slide">("pair");
  const [linked, linkPanes] = useState(true), [zoom, scale] = useState([100, 100]), [cut, split] = useState(50);
  const [draft, draw] = useState<Rect>(), [role, mark] = useState<RegionNote["role"]>("adopt");
  const [note, write] = useState(""), [expected, expect] = useState("");
  const [focus, highlight] = useState(""), [picked, pick] = useState<string[]>([]);
  const [preview, confirm] = useState<{ text: string; token: string; images: string[] }>();
  const panes = useRef<(HTMLDivElement | null)[]>([]);
  const drag = useRef<{ x: number; y: number; image: string } | null>(null);
  const moving = useRef<number | null>(null);
  const board = state?.board;
  const base = board?.images.find(i => i.id === board.base), candidate = board?.images.find(i => i.id === board.candidate);
  const same = !!base && base.width === candidate?.width && base.height === candidate?.height;
  const slide = mode === "slide" && same;
  const chosen = board?.regions.filter(r => picked.includes(r.id)) ?? [];
  const collision = (r: RegionNote, list: RegionNote[]) => list.some(n => regionCollision(r, n, board!.images));
  const overlapping = chosen.filter(r => collision(r, chosen)).map(r => board!.regions.indexOf(r) + 1);
  const canReturn = inAmo() && !!scope.task && !!state?.pending && (!resultId || state.pending === resultId);
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    block(true); fail(""); report("");
    try { await fn(); } catch (e) { fail(error(e)); } finally { block(false); }
  }
  async function open(id: string, task: string) {
    const data = await call(link, "POST /api/workspaces/:id/visual-review", { id }, { taskId: task || undefined });
    select({ id, task }); set(data); setGroups([]); pick([]); confirm(undefined); draw(undefined); display("pair"); highlight("");
    if (task) setGroups(await call(link, "POST /api/outcomes/list", {}, { taskId: task, workspaceId: id }));
  }
  useEffect(() => {
    void run(async () => {
      const snapshot = await call(link, "GET /api/state", {});
      const valid = snapshot.tasks.filter(t => !t.archivedAt && !t.botId && !t.remote);
      const origin = inAmo() && valid.find(t => t.id === taskId);
      const id = workspaceId || (origin && origin.workspaceId);
      if (!id || resultId && !origin) throw new Error("没有可用的来源项目或任务。");
      setTasks(valid.filter(t => t.workspaceId === id));
      await open(id, origin ? origin.id : "");
    });
  }, []);
  async function save(changes: Partial<ReviewBoard>) {
    const data = await call(link, "POST /api/workspaces/:id/visual-review", { id: scope.id }, { taskId: scope.task || undefined, board: { ...board!, ...changes }, revision: state!.revision });
    set(data); confirm(undefined); report("已保存到本机");
    if (changes.candidate || changes.base) { pick([]); draw(undefined); }
  }
  async function add(photos: Photo[]) {
    const images = [...board!.images];
    if (photos.length + images.length > 60) throw new Error("本次选稿最多 60 张图。");
    for (const photo of photos) {
      if (!attachable(photo.blob)) throw new Error("请使用不超过 20 MiB 的 PNG、JPEG、WebP 或 GIF 图片。");
      const bitmap = await createImageBitmap(photo.blob);
      const { width, height } = bitmap;
      bitmap.close();
      const { id } = await uploadAttachment(link, photo.blob, photo.name);
      images.push({ id, title: photo.name.slice(0, 240), width, height, origin: photo.origin, viewport: photo.viewport, selected: photo.selected });
    }
    if (photos.length) await save({ images, base: board!.base || images[0]!.id, candidate: images.at(-1)!.id });
  }
  async function importVersion(value: string) {
    const group = groups.find(g => g.versions.some(v => v.id === value));
    const v = group?.versions.find(i => i.id === value);
    if (!v || !group) return;
    const p = await call(link, "POST /api/outcomes/preview", {}, { taskId: group.taskId, versionId: v.id, path: group.path });
    if (!p.image) throw new Error("请先在查看器选用一张截图。");
    const view = v.view;
    await add([{ name: group.path + (view?.tab ? " · " + view.tab : "") + " · " + v.id.slice(-8), origin: v.id,
      viewport: view && view.width + "×" + view.height, selected: v.selected, blob: await loadBlob(attachmentUrl(link, p.image)) }]);
  }

  function point(e: PointerEvent<HTMLDivElement>, image: ReviewImage) {
    const r = e.currentTarget.getBoundingClientRect();
    return { image: image.id, x: Math.round(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * image.width),
      y: Math.round(Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)) * image.height) };
  }
  function move(e: PointerEvent<HTMLDivElement>, image: ReviewImage) {
    const a = drag.current;
    if (!a || a.image !== image.id) return;
    const b = point(e, image);
    draw({ image: image.id, x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) });
  }
  function sync(index: number) {
    const from = panes.current[index], to = panes.current[1 - index];
    if (!linked || !from || !to || moving.current === 1 - index) return;
    moving.current = index;
    to.scrollTop = from.scrollTop; to.scrollLeft = from.scrollLeft;
    requestAnimationFrame(() => { moving.current = null; });
  }
  function jump(r: RegionNote) {
    highlight(r.id); display("pair");
    void run(async () => {
      if (board!.base !== r.image) await save({ base: r.image });
      requestAnimationFrame(() => panes.current.forEach((p, i) => {
        if (p) p.scrollTo({ left: (r.x + r.width / 2) * zoom[i]! / 100 - p.clientWidth / 2, top: (r.y + r.height / 2) * zoom[i]! / 100 - p.clientHeight / 2 });
      }));
    });
  }
  function pane(image: ReviewImage, index: number) {
    const pct = zoom[index]!;
    return <section className="rb-pane" key={index}>
      <div className="rb-line">
        <select className="field" aria-label={index ? "候选版本" : "基准版本"} value={image.id} disabled={busy} onChange={e => void run(() => save(index ? { candidate: e.target.value } : { base: e.target.value }))}>
          {board!.images.map((v, n) => <option key={v.id} value={v.id}>{index ? "候选" : "基准"} {n + 1} · {label(v)}</option>)}
        </select>
        <select aria-label={index ? "候选缩放" : "基准缩放"} className="field rb-zoom" value={pct} onChange={e => scale(zoom.map((n, i) => linked || slide || i === index ? Number(e.target.value) : n))}>
          {[10, 25, 50, 75, 100, 125, 150, 200, 300].map(n => <option key={n} value={n}>{n}%</option>)}
        </select>
      </div>
      <small>{image.origin ? "产出 " + image.origin.slice(-8) : "本机图片 " + image.id.slice(-8)} · 视口 {image.viewport ?? "未记录"} · 原图 {image.width}×{image.height}</small>
      <div className="rb-canvas" ref={node => { panes.current[index] = node; }} onScroll={() => sync(index)}>
        <div className="rb-photo" style={{ width: image.width * pct / 100, height: image.height * pct / 100 }}
          onPointerDown={e => {
            if (busy || slide || e.button !== 0 || !e.isPrimary) return;
            e.currentTarget.setPointerCapture(e.pointerId); drag.current = point(e, image); draw(undefined);
            mark(index ? "adopt" : "keep"); write(""); expect("");
          }} onPointerMove={e => move(e, image)} onPointerUp={e => { move(e, image); drag.current = null; }} onPointerCancel={() => { drag.current = null; draw(undefined); }}>
          <img src={attachmentUrl(link, image.id)} draggable={false} alt={image.title}/>
          {slide && candidate && <img src={attachmentUrl(link, candidate.id)} draggable={false} alt={candidate.title} style={{ clipPath: "inset(0 0 0 " + cut + "%)" }}/>}
          {slide && <span className="rb-divider" style={{ left: cut + "%" }}/>}
          {board!.regions.map((r, n) => r.image === image.id || focus === r.id ?
            <span key={r.id} data-role={r.role} className={"rb-rect" + (r.id === focus ? " rb-focus" : "")} style={box(r, board!.images.find(v => v.id === r.image)!)}><b>{n + 1}</b></span> : null)}
          {draft?.image === image.id && <span className="rb-rect rb-new" style={box(draft, image)}/>}
        </div>
      </div>
    </section>;
  }

  async function addRegion() {
    const r: RegionNote = { ...draft!, id: crypto.randomUUID(), role, note, expected, checks: {} };
    await save({ regions: [...board!.regions, r] });
    draw(undefined); highlight(""); write(""); expect("");
  }
  async function review() {
    const res = await call(link, "POST /api/workspaces/:id/visual-return", { id: scope.id }, {
      taskId: scope.task, resultId: state!.pending!, revision: state!.revision, regionIds: picked, preview: preview?.token,
    });
    if (!res.returned) confirm(res);
    else { confirm(undefined); set({ ...state!, pending: undefined }); pick([]); report("原卡已退回修改。可在任务中核对通知送达情况。"); }
  }
  return <Modal portal busy={busy} label="组合选稿" onClose={close} backdropClassName="rb-layer" className="rb-modal rb-visual">
    <header><strong>组合选稿</strong>
      {state && !resultId && inAmo() ? <select className="field" value={scope.task} disabled={busy || !!preview} aria-label="批注归属" onChange={e => void run(() => open(scope.id, e.target.value))}>
        <option value="">项目本地批注</option>{tasks.map(t => <option key={t.id} value={t.id}>{t.title} · {t.id.slice(-8)}</option>)}
      </select> : <small>{state?.title}</small>}
      <small role="status">{busy ? "正在处理…" : notice}</small>
      <button type="button" className="btn-ghost" disabled={busy} onClick={close}>关闭</button>
    </header>
    {problem && <div className="form-error" role="alert">{problem}</div>}
    {preview ? <div className="rb-send">
      <b>退回原卡 · {state!.title}</b>
      {overlapping.length > 0 && <p className="rb-warn" role="status">第 {overlapping.join("、")} 条的选区按画面比例对齐后有重叠。请核对批注和期待结果，确认这些要求可以一起执行。</p>}
      <p>确认后将随退回要求附上以下 {preview.images.length} 张完整图片。</p>
      <div className="rb-line">{preview.images.map((id, n) => <figure key={id}>
        <img src={attachmentUrl(link, id)} alt={board!.images.find(i => i.id === id)?.title}/>
        <figcaption>图 {n + 1}</figcaption>
      </figure>)}</div>
      <pre>{preview.text}</pre>
      <div className="rb-line"><button type="button" className="btn-ghost" disabled={busy} onClick={() => confirm(undefined)}>取消</button>
        <button type="button" className="btn-primary" disabled={busy} onClick={() => void run(review)}>确认退回</button></div>
    </div> : board && <>
      <div className="rb-line">
        <label className="btn-ghost small rb-upload">添加图片<input type="file" multiple disabled={busy} accept="image/png,image/jpeg,image/webp,image/gif" onChange={e => {
          const files = Array.from(e.target.files ?? []); e.target.value = "";
          void run(() => add(files.map(f => ({ name: f.name, blob: f }))));
        }}/></label>
        {file && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void run(async () => add([{ name: file.path.split(/[\\/]/).at(-1)!, blob: await loadBlob(rawFileUrl(link, file)) }]))}>加入当前图片</button>}
        {!!groups.length && <select aria-label="添加产出版本" className="field" value="" disabled={busy} onChange={e => void run(() => importVersion(e.target.value))}>
          <option value="">添加产出版本…</option>
          {groups.map(g => g.versions.filter(v => !v.removed && (v.kind === "image" || v.view)).map(v => <option value={v.id} key={v.id}>
            {g.path} · {v.view?.tab} {v.selected ? "已选用" : v.decision ? "历史决定" : "交付"} · {new Date(v.at).toLocaleString()} · {v.id.slice(-8)}
          </option>))}
        </select>}
        <button type="button" aria-pressed={!slide} className="btn-ghost small" onClick={() => display("pair")}>并排</button>
        <button type="button" aria-pressed={slide} disabled={!same || base?.id === candidate?.id} className="btn-ghost small" onClick={() => { display("slide"); draw(undefined); }}>滑动对比</button>
        {!slide && <label><input type="checkbox" checked={linked} onChange={e => { linkPanes(e.target.checked); if (e.target.checked) scale([zoom[0]!, zoom[0]!]); }}/> 联动滚动与缩放</label>}
        {slide && <><input aria-label="对比分界" type="range" min={0} max={100} value={cut} onChange={e => split(Number(e.target.value))}/><small>右侧 · {label(candidate!)}</small></>}
      </div>
      {base && candidate && <small className={!same ? "rb-warn" : undefined}>{!same ? "尺寸不一致，选区映射仅供定位，不能标为已处理。" : slide ? "拖动分界线核对差异，返回并排可框选。" : "在图片上拖动框选。"} 如有遮挡或错位，请人工核对。</small>}
      <div className="rb-main">
        <div className="rb-panes">
          {base && candidate ? <>{pane(base, 0)}{!slide && pane(candidate, 1)}</> :
            <div className="rb-empty"><strong>添加基准和候选图片</strong><p>按顺序加入图片，在并排视图中框选要采用、参考或保持的区域。</p></div>}
        </div>
        <aside>
          <strong>区域批注 · {board.regions.length}</strong>
          {draft && draft.width > 0 && draft.height > 0 && <div className="rb-editor">
            <small>{board.images.find(i => i.id === draft.image)?.title} · {size(draft)}</small>
            <select className="field" aria-label="区域用途" value={role} onChange={e => mark(e.target.value as RegionNote["role"])}>
              <option value="adopt">采用</option><option value="refer">参考</option><option disabled={base?.id !== draft.image} value="keep">保持基准</option>
            </select>
            <textarea className="field" aria-label="区域批注" maxLength={800} value={note} placeholder={role === "refer" ? "希望借鉴的特征" : "写下区域要求"} onChange={e => write(e.target.value)}/>
            <textarea className="field" aria-label="期待结果" maxLength={800} value={expected} placeholder="期待结果" onChange={e => expect(e.target.value)}/>
            <div className="rb-line"><button type="button" className="btn-ghost small" onClick={() => draw(undefined)}>取消</button>
              <button type="button" className="btn-primary small" disabled={busy || !note.trim() || !expected.trim()} onClick={() => void run(addRegion)}>保存批注</button></div>
          </div>}
          {board.regions.map((r, n) => {
            const image = board.images.find(i => i.id === r.image)!;
            const reviewable = candidate && candidate.id !== image.id;
            const aligned = candidate?.width === image.width && candidate.height === image.height;
            const check = candidate && r.checks[candidate.id];
            return <article key={r.id} className={focus === r.id ? "rb-current" : undefined}>
              <button type="button" className="link-btn" disabled={busy} onClick={() => jump(r)}>{n + 1} · {REGION_ROLES[r.role]} · {image.title}</button>
              <small>{size(r)} · {image.width}×{image.height}</small>
              <p>{r.note}</p><p>期待 · {r.expected}</p>
              {collision(r, board.regions) && <small className="rb-warn">与其他选区有重叠</small>}
              {reviewable && <select className="field" aria-label={"复验第 " + (n + 1) + " 条"} value={check ?? ""} disabled={busy} onChange={e => {
                const checks = { ...r.checks };
                if (e.target.value) checks[candidate.id] = e.target.value as keyof typeof REGION_CHECKS;
                else delete checks[candidate.id];
                pick(picked.filter(k => k !== r.id));
                void run(() => save({ regions: board.regions.map(item => item.id === r.id ? { ...r, checks } : item) }));
              }}>
                <option value="">对照候选 · 未核对</option>
                {(Object.keys(REGION_CHECKS) as Array<keyof typeof REGION_CHECKS>).map(k => <option key={k} value={k} disabled={k === "done" && !aligned}>{REGION_CHECKS[k]}</option>)}
              </select>}
              {reviewable && !aligned && <small className="rb-warn">尺寸不一致，需人工核对</small>}
              {canReturn && <label><input type="checkbox" disabled={busy || check === "done"} checked={picked.includes(r.id)} onChange={() => pick(picked.includes(r.id) ? picked.filter(k => k !== r.id) : [...picked, r.id])}/> 退回第 {n + 1} 条</label>}
            </article>;
          })}
        </aside>
      </div>
      <footer className="rb-line">
        {!canReturn ? <small>批注仅保存在本机。当前没有可直接退回的 Studio 交付，未发送。</small> : <>
          <small>退回当前交付 {state!.pending!.slice(-8)} · 已选 {picked.length} 条</small>
          {overlapping.length > 0 && <small className="rb-warn">选区有重叠，可在预览中核对要求。</small>}
          <button type="button" className="btn-primary" disabled={busy || !picked.length} onClick={() => void run(review)}>预览退回</button>
        </>}
      </footer>
    </>}
  </Modal>;
}
