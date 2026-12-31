import { openAsBlob } from "node:fs";
import { createHash } from "node:crypto";
import { MAX_ATTACHMENT_BYTES } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { git } from "../repository/git.js";
import type { GorillaDelivery } from "../gorilla/board.js";

type Change = { file: string; change: "add" | "delete" | "update"; patch: string; plus: number; minus: number };
export type ReportCommit = { cwd: string; commit: string; base?: string };
const digest = (data: string) => createHash("sha256").update(data).digest("hex");
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const excluded = /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|id_rsa|id_ed25519|credentials(?:\..*)?|[^/]+\.(?:pfx|p12|pem|key|keystore))$/i;

// Only publish a verified delivery commit. Never diff a working directory, a branch tip or an arbitrary merge.
export async function reportChanges({ cwd, commit, base }: ReportCommit) {
  if (!oid.test(commit) || base && !oid.test(base)) throw new Error("Invalid report commit");
  const parents = (await git(cwd, ["--no-replace-objects", "rev-list", "--parents", "-n", "1", commit, "--"])).trim().split(" ");
  if (parents.length !== 2 || parents[0] !== commit || (base && parents[1] !== base)) throw new Error("Ambiguous delivery base");
  const args = ["--no-replace-objects", "diff", "--relative", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--ignore-submodules=all"];
  const range = [parents[1]!, commit, "--"];
  const names = (await git(cwd, [...args, "--name-only", "-z", ...range])).split("\0").filter(Boolean);
  if (!names.length) return { files: [], omitted: 0 };
  const raw = await git(cwd, [...args, "--unified=3", "--no-prefix", ...range], 5 * 1024 * 1024);
  const parts = raw.split(/^diff --git /m).slice(1);
  if (parts.length !== names.length) throw new Error("Incomplete delivery diff");
  return selectChanges(names, parts);
}

export function selectChanges(names: string[], parts: string[]) {
  const files: Change[] = [];
  let lines = 0;
  for (const [index, file] of names.entries()) {
    const part = parts[index]!;
    const at = part.search(/^@@ -\d/m);
    if (at < 0 || file.length > 512 || /[:\\\x00-\x1f\ufffd]/.test(file) || file.split("/").length > 64 ||
        file.split("/").some(p => !p || p === "." || p === "..") || excluded.test(file)) continue;
    const patch = part.slice(at).replace(/\r\n/g, "\n").replace(/\n$/, "");
    if (patch.length > 4 * 1024 * 1024 || /[\0\ufffd]|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:Bearer\s+|(?:password|token|secret|api[_-]?key)\s*[:=]\s*)["']?[^\s"']{8}/i.test(patch)) continue;
    const rows = patch.split("\n");
    if (files.length >= 1000 || lines + rows.length > 100000 || rows.some(line => line.length > 65536)) continue;
    const plus = rows.filter(line => line.startsWith("+")).length;
    const minus = rows.filter(line => line.startsWith("-")).length;
    if (!plus && !minus) continue;
    lines += rows.length;
    const header = part.slice(0, at);
    files.push({ file, change: /^new file mode /m.test(header) ? "add" : /^deleted file mode /m.test(header) ? "delete" : "update", patch, plus, minus });
  }
  return { files, omitted: names.length - files.length };
}

async function snapshot(target: ReportCommit) {
  try {
    const { files, omitted } = await reportChanges(target);
    const json = JSON.stringify(files).replaceAll("<", "\\u003c");
    if (json.length > 8 * 1024 * 1024) throw new Error("Too large");
    const note = omitted ? '<p>有 ' + omitted + ' 个文件未嵌入，请核对验收提交。</p>' : "";
    if (!files.length) return note;
    return '<section id="code" data-digest="' + digest(json) + '"><div class="bar"><h2>代码改动 · ' + files.length +
      '</h2><input type="search" aria-label="筛选文件" placeholder="按文件名筛选"></div>' + note +
      '</section><script type="application/json" id="amo-review-v1">' + json + '</script>';
  } catch {
    return "<p>无法完整核对代码范围或改动过大，请查看验收提交。</p>";
  }
}

export async function buildDeliveryReport(template: string, resultId: string, target?: ReportCommit, image?: GorillaDelivery["image"]) {
  const code = target ? await snapshot(target) : "";
  const html = template.replace("<!--amo-snapshot-->", () => code);
  let media = "";
  if (image) {
    const file = image.media();
    const gif = image.format === "gif";
    if (file.size > 100 * 1024 * 1024) media = "<p>图片过大，请在 AMO 共享 Unity 验收中查看。</p>";
    else if (Buffer.byteLength(html) + Math.ceil(file.size / 3) * 4 + 1024 > MAX_ATTACHMENT_BYTES) media = "<p>图片较大，请查看原单中的验收图片附件。</p>";
    else {
      const blob = await openAsBlob(file.path);
      if (!file.size || blob.size !== file.size) throw new HostError("conflict", "本轮验收图片已变化，请重新核对。");
      const bytes = Buffer.from(await blob.arrayBuffer());
      if (gif ? !/^GIF8[79]a$/.test(bytes.toString("ascii", 0, 6)) : bytes.toString("hex", 0, 8) !== "89504e470d0a1a0a") {
        throw new HostError("conflict", "验收图片格式与记录不一致。");
      }
      media = '<section><h2>验收图片</h2><img alt="本轮验收截图" ' + (gif ? 'data-gif ' : '') + 'src="data:image/' + (gif ? 'gif' : 'png') + ';base64,' +
        bytes.toString("base64") + '">' + (gif ? '<div class="controls" hidden><button class="primary">播放</button><input type="range" min="0" aria-label="动图进度"><output></output></div>' : '') + '</section>';
    }
  }
  const content = html.replace("<!--amo-evidence-->", () => media);
  const body = new Blob([content], { type: "text/html" });
  if (body.size > MAX_ATTACHMENT_BYTES) throw new HostError("conflict", "交付报告超过 20 MB，请精简内容后重试。");
  const hash = digest(content);
  return { body, identity: { name: "AMO-交付报告-" + digest(resultId).slice(0, 10) + "-" + hash.slice(0, 10) + ".html", hash, size: body.size } };
}
