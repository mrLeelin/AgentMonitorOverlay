import { customSkins, registerWallpaperUrl, setWallpaperLoader } from "./skin.js";

// 皮肤的本地壁纸（2026-12-10，plans/done/studio-custom-skin.md 4.2）：图片压到最长边 1920px 存进这个窗口配置的
// IndexedDB（amo-skin-assets），localStorage 里的皮肤只记它的 id。Studio 的各个窗口同源，读的是同一份。

const DB_NAME = "amo-skin-assets";
const STORE = "wallpapers";
/** 压缩后最长边（px）。 */
export const WALLPAPER_MAX_EDGE = 1920;
/** 原图上限：再大的图读进来解码就慢了。 */
export const WALLPAPER_MAX_BYTES = 30 * 1024 * 1024;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("打不开壁纸存储"));
  }).catch((e: unknown) => {
    dbPromise = null;
    throw e;
  });
  return dbPromise;
}

async function run<T>(mode: IDBTransactionMode, act: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  return new Promise<T>((resolve, reject) => {
    const req = act(db.transaction(STORE, mode).objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("壁纸存储出错"));
  });
}

/** 缩放后的尺寸：最长边不超过 max，不放大。 */
export function fitWithin(width: number, height: number, max = WALLPAPER_MAX_EDGE): { width: number; height: number } {
  const scale = Math.min(1, max / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** 用户选的图片 → 压缩后的 WebP。不是图片、太大或解不开时抛出能直接给人看的错误。 */
export async function compressWallpaper(file: Blob): Promise<Blob> {
  if (!file.type.startsWith("image/")) throw new Error("请选择图片文件（PNG、JPG、WebP 等）。");
  if (file.size > WALLPAPER_MAX_BYTES) throw new Error("图片超过 30 MB，请换一张小一点的。");
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error("这张图片读不出来，请换一张。");
  }
  const size = fitWithin(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  canvas.getContext("2d")?.drawImage(bitmap, 0, 0, size.width, size.height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", 0.86));
  if (!blob) throw new Error("图片压缩失败，请换一张。");
  return blob;
}

const urls = new Map<string, string>();

/** 存一张（已压缩的）壁纸，返回它的 id，并马上登记地址让预览和窗口能用。 */
export async function putWallpaper(blob: Blob): Promise<string> {
  const id = `wp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  await run("readwrite", (s) => s.put(blob, id));
  remember(id, blob);
  return id;
}

function remember(id: string, blob: Blob): string {
  let url = urls.get(id);
  if (!url) {
    url = URL.createObjectURL(blob);
    urls.set(id, url);
  }
  registerWallpaperUrl(id, url);
  return url;
}

/** 壁纸的 blob 地址；没有这张（被删了、换了电脑）时为 undefined。 */
export async function loadWallpaper(id: string): Promise<string | undefined> {
  const known = urls.get(id);
  if (known) return known;
  const blob = await run<Blob | undefined>("readonly", (s) => s.get(id) as IDBRequest<Blob | undefined>);
  return blob ? remember(id, blob) : undefined;
}

/** 删掉没有任何已保存皮肤用到的壁纸（keep 里的也留着，比如编辑区里还没保存的那张）。 */
export async function pruneWallpapers(keep: (string | undefined)[] = []): Promise<void> {
  const used = new Set([...customSkins().map((s) => s.bgImageId), ...keep].filter(Boolean));
  const keys = await run<IDBValidKey[]>("readonly", (s) => s.getAllKeys());
  for (const key of keys) {
    if (typeof key !== "string" || used.has(key)) continue;
    await run("readwrite", (s) => s.delete(key));
    const url = urls.get(key);
    if (url) URL.revokeObjectURL(url);
    urls.delete(key);
  }
}

/** 启动时装上：套皮肤遇到还没读出来的壁纸，就去 IndexedDB 读。读不到（没有 IndexedDB、图被删了）就不画壁纸。 */
export function installWallpaperLoader(): void {
  const pending = new Set<string>();
  setWallpaperLoader((id) => {
    if (pending.has(id) || typeof indexedDB === "undefined") return;
    pending.add(id);
    void loadWallpaper(id).catch(() => undefined).finally(() => pending.delete(id));
  });
}
