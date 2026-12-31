import type { InternalPlugin } from "../sdk.js";
import type { IntakeFacts, IntakeRules, OrderDeliveryInput } from "../orders.js";

const fold = (text: string) => text.trim().toLowerCase();

export function intakeBranch(rules: IntakeRules, description?: string | null): string | undefined {
  if (!rules.allowCardBranch) return rules.startBranch;
  const lines = (description ?? "").split(/\r?\n/u).map(line => line.trim()).filter(line => /^起始分支\s*[:：]/u.test(line));
  if (!lines.length) return rules.startBranch;
  const branch = lines[0]!.replace(/^起始分支\s*[:：]/u, "").trim();
  if (lines.length !== 1 || !branch || /\s/u.test(branch) || branch.startsWith("amo/review/")) throw new Error("请在工单说明中只写一行「起始分支：本地分支名」，不能使用验收分支。");
  return branch;
}

export function autoIntakeMatches(rules: IntakeRules, card: IntakeFacts): boolean {
  if (rules.projectIds.length && !rules.projectIds.includes(card.projectId)) return false;
  const title = fold(card.title);
  if (rules.keywords.length && !rules.keywords.some(word => title.includes(fold(word)))) return false;
  const requester = card.requester && fold(card.requester);
  return !rules.requesters.length || (!!requester && rules.requesters.some(name => fold(name) === requester));
}

function deliveryText(parts: string[], limit: number): string {
  const sections = parts.filter(Boolean);
  let available = limit - (sections.length - 1) * 2;
  const shortestFirst = sections.map((section, index) => ({ length: section.length, index })).sort((a, b) => a.length - b.length);
  for (const [i, { index }] of shortestFirst.entries()) {
    const budget = Math.floor(available / (sections.length - i));
    const section = sections[index]!;
    const omitted = "\n（内容已截断）";
    sections[index] = section.length > budget ? section.slice(0, budget - omitted.length) + omitted : section;
    available -= sections[index]!.length;
  }
  return sections.join("\n\n");
}

const plugin: InternalPlugin<"orders.intake" | "orders.dispatch" | "orders.delivery"> = {
  id: "orders", apiVersion: 1, version: "1.0.0",
  handlers: {
    "orders.intake"({ scopes, assignments, bots, card }) {
      const scope = scopes.find(entry => autoIntakeMatches(entry.conditions, card));
      if (!scope) return { kind: "skip" };
      let startBranch: string | undefined;
      try { startBranch = intakeBranch(scope.conditions, card.description); }
      catch (error) { return { kind: "bad-branch", scopeId: scope.id, message: String(error) }; }
      const match = { kind: "match" as const, scopeId: scope.id, startBranch };
      const assignment = assignments.find(entry => entry.scopeId === scope.id);
      const title = fold(card.title);
      const route = assignment?.routes.find(entry => entry.keywords.some(word => title.includes(fold(word))));
      const lead = route?.botId ?? (assignment?.fallback === "fixed" ? assignment.botId : undefined);
      if (lead) {
        return { ...match, route: bots.some(bot => bot.id === lead && !bot.blocked)
          ? { kind: "assigned", botId: lead, method: route ? "关键词分配" : "固定主控" }
          : { kind: "wait", reason: "指定主控不可用" } };
      }
      if (assignment?.fallback === "smart") {
        const candidateBotIds = bots.filter(bot => assignment.candidateBotIds.includes(bot.id) && !bot.blocked).map(bot => bot.id);
        return { ...match, route: candidateBotIds.length && bots.some(bot => bot.id === assignment.dispatcherBotId && bot.canDispatch)
          ? { kind: "recommend", dispatcherBotId: assignment.dispatcherBotId, candidateBotIds }
          : { kind: "wait", reason: "调度机器人或候选主控不可用" } };
      }
      return { ...match, route: { kind: "wait", reason: "等待人工选择主控" } };
    },
    "orders.dispatch"({ capacity, rows }) {
      const fifo: string[] = [];
      let running = 0;
      for (const row of rows) {
        if (row.queued) {
          if (row.sameAccount) fifo.push(row.id);
        } else if (row.approved && !row.failedLead) running++;
      }
      return { ready: fifo.slice(0, Math.max(0, capacity - running)) };
    },
    "orders.delivery"(input) {
      const { summary, verification, acceptanceChecks, limit, pushed, integrated, bound, incompleteReport } = input;
      const labels = { verified: "已验证", failed: "未通过", unverified: "未验证", "needs-human": "需人工验证" };
      const clean = (value: string) => value.replace(/(?:[A-Za-z]:[\\/]|\\\\|\/(?:Users|home|tmp)\/)[^\s，。；]+/gu, "（本地路径）")
        .replace(/(?:https?:\/\/)[^\s/@]+@/gi, "https://").replace(/\b(?:Bearer\s+|(?:password|token|secret|api[_-]?key)\s*[:=]\s*)\S+/gi, "（已隐藏）");
      const deliver = (sections: string[]) => ({
        text: deliveryText(sections, limit),
        ...(input.report && { html: deliveryReport({ ...input.report, title: clean(input.report.title) }, sections.map(clean), !!incompleteReport) }),
      });
      if (bound || incompleteReport) {
        if (incompleteReport) {
          const rows = acceptanceChecks ?? [];
          const remaining = rows.filter(row => row.status !== "verified");
          return deliver([
            `AMO Studio · 存在未完成事项，提交发起人审核\n已验证 ${rows.length - remaining.length}/${rows.length} 项。未通过整体验收，未推送代码。`,
            ...[...remaining, ...rows.filter(row => row.status === "verified")].map(row => `【${labels[row.status]}】${clean(row.criterion)}`),
            `核对摘要\n${clean(summary)}`,
          ]);
        }
        if (!bound) throw new Error("缺少项目绑定。");
        return deliver([
          bound.automatic ? "AMO Studio · 自动核验通过，待发起人验收" : "AMO Studio · 人工验收通过",
          pushed ? `验收分支：origin/${pushed.branch}\n验收版本：${pushed.commit}\n请更新该分支至上述版本后验证。` : `验收分支：${bound.branch}\n本次仅交付结果，无代码推送。`,
          `交付摘要\n${clean(summary)}`, ...(acceptanceChecks ?? []).map(row => `【${labels[row.status]}】${clean(row.criterion)}`),
        ]);
      }
      const checks = acceptanceChecks?.length ? ["逐项验证（提交时）", ...acceptanceChecks.map(({ criterion, status, detail }) =>
        `【${labels[status]}】${criterion}\n${detail}`)].join("\n") : "";
      const evidence = integrated?.evidence;
      const integration = evidence ? `已接入本地提交 ${integrated.commit}\n环境：${evidence.environment}\n已测：${evidence.tested}\n未测：${evidence.untested || "无记录"}${evidence.artifacts ? `\n证据：${evidence.artifacts}` : ""}` : "";
      return deliver([
        "AMO Studio · 人工验收通过", pushed ? `已推送 origin/${pushed.branch}，提交 ${pushed.commit}` : "",
        `交付摘要\n${summary}`, `验证记录\n${verification}`, checks, integration,
      ]);
    },
  },
};
export default plugin;

// Build from the very same public sections as the board summary, before its length limit.
// Only the Host can fill the two reserved slots with the verified commit and the selected run's image.
function deliveryReport(report: NonNullable<OrderDeliveryInput["report"]>, sections: string[], incomplete: boolean) {
  const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\0", "");
  const title = escape([report.number, report.title].filter(Boolean).join(" · "));
  const [status, ...rows] = sections;
  const body = rows.filter(Boolean).map(part => {
    const [heading, ...lines] = part.split("\n");
    if (heading?.startsWith("【")) return '<p class="check">' + escape(part) + '</p>';
    return lines.length && heading && heading.length < 40
      ? "<h2>" + escape(heading) + "</h2><p>" + escape(lines.join("\n")) + "</p>"
      : "<p>" + escape(part) + "</p>";
  }).join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${title} · 交付报告</title><style>
*{box-sizing:border-box}body{margin:0;background:#f4f7fa;color:#182b40;font:15px/1.7 system-ui,"Microsoft YaHei",sans-serif;overflow-wrap:anywhere}
main{max-width:1024px;margin:auto;padding:32px 20px 60px}header,.bar,summary,.controls{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
header{color:#546478;border-bottom:1px solid #d9e2eb;padding-bottom:16px}strong{color:#142d48}h1{font-size:clamp(22px,4vw,32px);line-height:1.4;margin:28px 0 12px}h2{font-size:18px;margin:18px 0 8px}
section,dialog{background:white;border:1px solid #d9e2eb;border-radius:14px;padding:22px;margin:18px 0}section>:first-child{margin-top:0}
p{margin:8px 0;white-space:pre-wrap}.status,.check{color:#135e5d;background:#e7f5f2;padding:10px 14px;border-radius:8px}.check{background:#f3f6fa;color:inherit}.pending{background:#fff2d9;color:#87540d}
button,input{font:inherit;color:inherit;border-radius:8px;border:1px solid #d0dbe7;padding:6px 12px;background:white;max-width:100%}button,summary{cursor:pointer}button:hover{background:#eaf5f4}
button.primary{color:white;background:#087772;border-color:#087772}button.primary:hover{background:#085e5a}.bar{justify-content:space-between}.bar h2{margin:0}
details{margin-top:12px;border-top:1px solid #e0e8ef}summary{padding:12px 0}summary:before{content:'▸'}details[open] summary:before{content:'▾'}summary span{flex:1;min-width:120px}
pre{font:13px/1.7 Consolas,monospace;background:#102235;color:#dfe9f4;max-height:540px;overflow:auto;padding:14px;border-radius:10px}pre div{min-width:max-content}.add{color:#92ebcb;background:#163e3d}.del{color:#ffbac1;background:#4a2836}
img,canvas{max-width:100%;max-height:70vh;display:block;margin:auto;object-fit:contain}input[type=range]{flex:1;accent-color:#087772;padding:0}.controls{margin-top:14px}
dialog{margin:auto;max-width:min(90vw,420px);color:inherit}dialog::backdrop{background:#12233cb0}[hidden]{display:none!important}
@media(max-width:600px){main,section{padding:14px}summary button{font-size:13px}.bar input{width:100%}}
</style></head><body><main><header><strong>AMO Studio</strong> / 团队工单 / 交付报告</header><h1>${title}</h1>
<p class="status${incomplete ? " pending" : ""}">${escape(status ?? "")}</p><section>${body}</section><!--amo-evidence--><!--amo-snapshot-->
<dialog><h2>还没打开 AMO？</h2><p>请允许浏览器打开应用。使用源码版时，在「插件管理 → 团队工单 → 交付设置」中开启浏览器唤起。未安装 AMO 也可以在本页查看差异。</p><button class="primary">继续在网页查看</button></dialog>
</main><script>${reportInteractions}</script></body></html>`;
}

const reportInteractions = String.raw`
const q=s=>document.querySelector(s), data=q('#amo-review-v1'), dialog=q('dialog');
let timer, pending;
function reset(){clearTimeout(timer);pending=null;dialog.close()}
dialog.querySelector('button').onclick=reset;
function review(index){
  reset();
  pending=Math.random().toString(36).slice(2);
  timer=setTimeout(()=>dialog.showModal(),2600);
  if(parent!==window){parent.postMessage({amoReport:{id:pending,index}},'*');return}
  try {
    const name=decodeURIComponent(location.pathname.split('/').pop());
    location.href='amo-review://report/'+q('#code').dataset.digest+'/'+index+'/'+encodeURIComponent(/\.html?$/i.test(name)?name:'report.html');
  }catch{reset();dialog.showModal()}
}
addEventListener('message',e=>{
  const r=e.data?.amoReportResult;
  if(parent!==window&&e.source===parent&&pending&&r?.id===pending){reset();if(!r.ok)dialog.showModal()}
});
addEventListener('blur',()=>{if(parent===window)reset()});
document.addEventListener('visibilitychange',()=>{if(document.hidden)reset()});
if(data){
  const changes=JSON.parse(data.textContent), code=q('#code'), search=code.querySelector('input');
  const rows=changes.map((file,index)=>{
    const row=document.createElement('details'),head=document.createElement('summary'),label=document.createElement('span'),btn=document.createElement('button');
    label.textContent=file.file+'   +'+file.plus+'  −'+file.minus;
    btn.textContent='在 AMO 中查看';
    btn.onclick=e=>{e.preventDefault();review(index)};
    head.append(label,btn);row.append(head);code.append(row);
    row.ontoggle=()=>{
      if(!row.open){row.querySelector('pre')?.remove();return}
      if(row.querySelector('pre'))return;
      const pre=document.createElement('pre');
      for(const line of file.patch.split('\n')){
        const item=document.createElement('div');
        item.className=line.startsWith('+')?'add':line.startsWith('-')?'del':'';
        item.textContent=line||' ';pre.append(item);
      }
      row.append(pre);
    };
    return row;
  });
  search.oninput=()=>{
    let count=0;
    rows.forEach((row,i)=>{row.hidden=!changes[i].file.toLowerCase().includes(search.value.trim().toLowerCase());if(!row.hidden)count++});
    code.querySelector('h2').textContent='代码改动 · '+count+' / '+rows.length;
  };
}
async function player(img){
  if(!window.ImageDecoder)return;
  const bytes=Uint8Array.from(atob(img.src.split(',')[1]),c=>c.charCodeAt(0));
  const decoder=new ImageDecoder({type:'image/gif',data:bytes});
  await decoder.tracks.ready;
  const total=decoder.tracks.selectedTrack.frameCount;
  if(total<2)return;
  const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d'),controls=q('.controls');
  const play=controls.querySelector('button'),range=controls.querySelector('input'),label=controls.querySelector('output');
  let frame=0,playing=false,token=0,next;
  range.max=total-1;
  function pause(){clearTimeout(next);token++;playing=false;play.textContent='播放'}
  async function draw(n){
    const id=++token;
    try{
      const {image}=await decoder.decode({frameIndex:n});
      try{
        if(id!==token)return;
        canvas.width=image.displayWidth;canvas.height=image.displayHeight;ctx.drawImage(image,0,0);
        img.hidden=true;canvas.hidden=false;controls.hidden=false;
        frame=n;range.value=n;label.textContent=(n+1)+' / '+total;
        if(playing)next=setTimeout(()=>draw((n+1)%total),Math.max(20,(image.duration||100000)/1000));
      }finally{image.close()}
    }catch{pause();canvas.hidden=controls.hidden=true;img.hidden=false}
  }
  canvas.hidden=true;img.after(canvas);
  play.onclick=()=>{if(playing)pause();else{playing=true;play.textContent='暂停';draw(frame)}};
  range.oninput=()=>{pause();draw(+range.value)};
  document.addEventListener('visibilitychange',()=>{if(document.hidden)pause()});
  await draw(0);
}
const gif=q('img[data-gif]');if(gif)player(gif).catch(()=>{gif.hidden=false});
`;
