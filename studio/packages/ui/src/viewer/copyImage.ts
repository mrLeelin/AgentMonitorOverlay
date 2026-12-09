const MAX_PIXELS = 16 * 1024 * 1024;
const MAX_PNG_BYTES = 32 * 1024 * 1024;

/** Encode the displayed image at its original size, using the browser's origin checks. */
export async function imagePng(image: HTMLImageElement): Promise<Blob> {
  const { naturalWidth: width, naturalHeight: height } = image;
  if (!width || !height) throw new Error("图片还没加载完成。");
  if (width * height > MAX_PIXELS) throw new Error("图片尺寸过大，无法复制。");
  const canvas = image.ownerDocument.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法读取图片。");
  ctx.drawImage(image, 0, 0);
  const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!png) throw new Error("无法生成图片。");
  if (png.size > MAX_PNG_BYTES) throw new Error("图片过大，无法复制。");
  return png;
}

export async function copyImage(image: HTMLImageElement): Promise<void> {
  const png = imagePng(image);
  if (window.amo?.copyMessage) {
    return window.amo.copyMessage({ text: "", html: "", png: new Uint8Array(await (await png).arrayBuffer()) });
  }
  if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
    return navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
  }
  await png;
  throw new Error("当前窗口无法访问剪贴板。");
}
