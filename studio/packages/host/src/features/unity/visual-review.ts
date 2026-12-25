import { spawn } from "node:child_process";
import { lstat } from "node:fs/promises";
import type { UnityVisualAudit } from "@amo-studio/protocol";

const width = 36, height = 64, size = width * height;

// Downsample every decoded frame while checking the frame count. A warning requires
// contextual review, since white UI, fades and intentional holds can be legitimate.
export class VisualScan {
  private previous?: Buffer;
  private count = 0;
  private white = -1;
  private flat = -1;
  private changes = Buffer.alloc(0);
  private warnings: UnityVisualAudit["warnings"] = [];
  constructor(private readonly expected: number) {
    if (!Number.isSafeInteger(expected) || expected < 2 || expected > 1000000) throw new Error("录像帧数超出复核范围。");
    this.changes = Buffer.alloc(Math.ceil(expected / 8));
  }
  private close(from: number, issue: "white" | "flat") {
    if (from >= 0 && this.count - from >= 4 && this.warnings.length < 16)
      this.warnings.push({ first: from, last: this.count - 1, issue });
  }
  frame(pixels: Buffer) {
    if (pixels.length !== size || this.count >= this.expected) throw new Error("录像解码后的帧数与本轮索引不一致。");
    let min = 255, max = 0, bright = 0, diff = 0;
    for (let i = 0; i < size; i++) {
      const p = pixels[i]!;
      min = Math.min(min, p);
      max = Math.max(max, p);
      if (p >= 250) bright++;
      if (this.previous && Math.abs(p - this.previous[i]!) >= 6) diff++;
    }
    const index = this.count;
    if (diff >= 2) this.changes[index >> 3] = this.changes[index >> 3]! | (1 << (index & 7));
    if (max - min < 9) { if (this.flat < 0) this.flat = index; }
    else { this.close(this.flat, "flat"); this.flat = -1; }
    if (bright >= size * 0.1) { if (this.white < 0) this.white = index; }
    else { this.close(this.white, "white"); this.white = -1; }
    this.previous = Buffer.from(pixels);
    this.count++;
  }
  finish(): UnityVisualAudit {
    if (this.count !== this.expected) throw new Error("录像解码后的帧数与本轮索引不一致。");
    this.close(this.flat, "flat");
    this.close(this.white, "white");
    return { frames: this.count, changes: this.changes.toString("base64"), warnings: this.warnings };
  }
}

export async function inspectVideo(path: string, expected: number) {
  const file = await lstat(path);
  if (!file.isFile() || !file.size) throw new Error("没有可读取的本轮录像。");
  const scan = new VisualScan(expected);
  const child = spawn("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-xerror", "-threads", "2",
    "-i", path, "-map", "0:v:0", "-an", "-vf", "scale=" + width + ":" + height + ":flags=area,format=gray",
    "-fps_mode", "passthrough", "-f", "rawvideo", "pipe:1"], { windowsHide: true, stdio: ["ignore","pipe","ignore"] });
  let rest = Buffer.alloc(0);
  const done = new Promise<boolean>(resolve => {
    child.once("error", () => resolve(false));
    child.once("close", code => resolve(code === 0));
  });
  const timer = setTimeout(() => child.kill(), 600000);
  try {
    for await (const chunk of child.stdout) {
      const bytes = Buffer.concat([rest, chunk]);
      let pos = 0;
      for (; pos + size <= bytes.length; pos += size) scan.frame(bytes.subarray(pos, pos + size));
      rest = bytes.subarray(pos);
    }
    if (!await done || rest.length) throw new Error("录像解码失败，不能核对本轮画面。");
    return scan.finish();
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await done;
  }
}
