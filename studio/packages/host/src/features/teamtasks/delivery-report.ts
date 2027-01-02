import { openAsBlob } from "node:fs";
import { createHash } from "node:crypto";
import { MAX_ATTACHMENT_BYTES } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { redactedTaskText } from "../botdata/task-brief.js";
import { git } from "../repository/git.js";
import type { GorillaDelivery } from "../gorilla/board.js";
import { MAX_VISUAL_BYTES, screenshotBytes, screenshotName, type DeliveryScreenshots } from "../gorilla/delivery-images.js";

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
    if (patch.length > 4 * 1024 * 1024 || /[\0\ufffd]|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:cookie|authorization|session[_-]?id|password|token|secret|api[_-]?key|口令|密码|私钥|凭据)["']?\s*[:：=]|\bBearer\s+\S/i.test(patch)) continue;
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
    if (!files.length) return note && '<section id="code"><h1>代码改动</h1>' + note + '</section>';
    return '<section id="code" data-digest="' + digest(json) + '"><div class="bar"><h1>代码改动</h1></div>' +
      '<p>共 ' + files.length + ' 个文件。展开文件查看验收提交的改动，也可以在 AMO 中查看。</p>' +
      '<noscript>查看内嵌差异需要启用脚本，也可以直接核对验收提交。</noscript>' + note +
      '</section><script type="application/json" id="amo-review-v1">' + json + '</script>';
  } catch {
    return '<section id="code"><h1>代码改动</h1><p>无法完整核对代码范围或改动过大，请查看验收提交。</p></section>';
  }
}

const escapeText = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const publicStep = (label: string) => escapeText(redactedTaskText(label).replace(/(https?:\/\/[^\s，。；]+)|(?:[A-Za-z]:[\\/]|\\\\|\/(?:Users|home|tmp)\/)[^\r\n，。；]+/giu, (_, url?: string) => url ?? "（本地路径）"));

const imageBudget = (bytes: number) => Math.ceil(bytes / 3) * 4;
const gallery = (steps: string) => '<section id="evidence" aria-label="验收图片"><div class="bar"><h1>图片与动图</h1></div>' + steps + '</section>';
const step = (title: string, format: "png" | "gif", data: string, alt = title) =>
  '<section class="step"><h3>' + title + '</h3><div class="frame"><img alt="' + alt +
  '" ' + (format === "gif" ? "data-gif " : "") + 'src="data:image/' + format + ';base64,' + data + '"></div>' +
  (format === "gif" ? '<div class="controls" hidden><button class="primary">播放</button><input type="range" min="0" aria-label="动图进度"><output></output></div>' : "") + '</section>';

async function screenshotSections(budget: number, runId: string, group: DeliveryScreenshots) {
  if (group.entries.length < 2 || group.entries.length > 32) throw new HostError("conflict", "本版验收截图清单无效。");
  const steps = group.entries.map((entry, i) => {
    const label = publicStep(entry.label);
    return { label, name: escapeText(screenshotName(runId, i)),
      section: (data: string) => step("步骤 " + (i + 1) + " · " + label, "png", data, "验收截图 " + (i + 1)) };
  });
  const files = await Promise.all(steps.map((_, i) => group.media(i)));
  const size = steps.reduce((sum, step, i) => sum + Buffer.byteLength(step.section("")) + imageBudget(files[i]!.size), Buffer.byteLength(gallery("")));
  if (size > budget) {
    return { embedded: false, html: gallery('<p>整组截图较大，请按顺序查看原单附件。</p><ol>' +
      steps.map(step => '<li>' + step.label + ' · ' + step.name + '</li>').join("") + '</ol>') };
  }
  const sections: string[] = [];
  for (const [i, step] of steps.entries()) sections.push(step.section((await screenshotBytes(group, i, files[i]!)).toString("base64")));
  return { embedded: true, html: gallery(sections.join("")) };
}

export async function buildDeliveryReport(template: string, resultId: string, target?: ReportCommit, image?: GorillaDelivery["image"]) {
  const code = target ? await snapshot(target) : "";
  const html = template.replace("<!--amo-snapshot-->", () => code);
  const slot = "<!--amo-evidence-->";
  if (image && html.split(slot).length !== 2) throw new HostError("conflict", "交付报告模板缺少唯一的验收截图位置。");
  const budget = MAX_ATTACHMENT_BYTES - Buffer.byteLength(html.replace(slot, ""));
  let media = "", embedded = false;
  if (image?.screenshots) {
    if (image.format !== "png") throw new HostError("conflict", "多步验收截图必须为 PNG。");
    const group = await screenshotSections(budget, image.runId, image.screenshots);
    media = group.html;
    embedded = group.embedded;
  } else if (image) {
    const file = image.media();
    const gif = image.format === "gif";
    const render = (data: string) => gallery(step(gif ? "验收动图" : "本轮验收截图", image.format, data));
    if (file.size > MAX_VISUAL_BYTES) media = gallery("<p>图片过大，请在 AMO 共享 Unity 验收中查看。</p>");
    else if (Buffer.byteLength(render("")) + imageBudget(file.size) > budget)
      media = gallery('<p>图片较大，请查看原单中的验收图片附件 AMO-Unity-' + escapeText(image.runId) + '.' + image.format + '</p>');
    else {
      const blob = await openAsBlob(file.path);
      if (!file.size || blob.size !== file.size) throw new HostError("conflict", "本轮验收图片已变化，请重新核对。");
      const bytes = Buffer.from(await blob.arrayBuffer());
      if (image.sha256 && createHash("sha256").update(bytes).digest("hex") !== image.sha256)
        throw new HostError("conflict", "本机验收图片内容已变化，请重新核对。");
      if (gif ? !/^GIF8[79]a$/.test(bytes.toString("ascii", 0, 6)) : bytes.toString("hex", 0, 8) !== "89504e470d0a1a0a") {
        throw new HostError("conflict", "验收图片格式与记录不一致。");
      }
      media = render(bytes.toString("base64"));
      embedded = true;
    }
  }
  const content = html.replace(slot, () => media);
  const body = new Blob([content], { type: "text/html" });
  if (body.size > MAX_ATTACHMENT_BYTES) throw new HostError("conflict", "交付报告超过 20 MB，请精简内容后重试。");
  const hash = digest(content);
  return { body, identity: { name: "AMO-交付报告-" + digest(resultId).slice(0, 10) + "-" + hash.slice(0, 10) + ".html", hash, size: body.size,
    ...(embedded && image && { embedded: { runId: image.runId, format: image.format, count: image.screenshots?.entries.length ?? 1 } }) } };
}
