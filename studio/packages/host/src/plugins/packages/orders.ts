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
      // The dispatch prefix stays in the original receipt. Only strip the leading markup in public copies.
      const criterionText = (value: string) => value.replace(/^(?:\[\s*共享实测\s*\]|【\s*共享实测\s*】)\s*(?=\S)/u, "");
      const clean = (value: string) => value
        .replace(/(?:(?:cookie|authorization|password|token|secret|api[_-]?key|session[_-]?id|口令|密码|私钥|凭据)["']?[ \t]*[:：=]\s*(?:(?:Bearer|Basic)\s+)?|\bBearer\s+|gh[pousr]_|sk-[\w-]{12,})[^\r\n]*/gi, "（已隐藏）")
        .replace(/(?:https?:\/\/)[^\s/@]+@/gi, "https://")
        .replace(/(https?:\/\/[^\s，。；]+)|(?:[A-Za-z]:[\\/]|\\\\|\/(?:Users|home|tmp)\/)[^\r\n，。；]+/giu, (_, url?: string) => url ?? "（本地路径）");
      const deliver = (parts: string[]) => {
        const sections = parts.map(clean);
        const text = deliveryText(sections, limit);
        return { text, ...(input.report && { html: deliveryReport(input, sections, text, clean, criterionText) }) };
      };
      if (bound || incompleteReport) {
        if (incompleteReport) {
          const rows = acceptanceChecks ?? [];
          const remaining = rows.filter(row => row.status !== "verified");
          return deliver([
            `AMO Studio · 存在未完成事项，提交发起人审核\n已验证 ${rows.length - remaining.length}/${rows.length} 项。未通过整体验收，未推送代码。`,
            ...[...remaining, ...rows.filter(row => row.status === "verified")].map(row => `【${labels[row.status]}】${criterionText(row.criterion)}`),
            `核对摘要\n${summary}`,
          ]);
        }
        if (!bound) throw new Error("缺少项目绑定。");
        return deliver([
          bound.automatic ? "AMO Studio · 自动核验通过，待发起人验收" : "AMO Studio · 人工验收通过",
          pushed ? `验收分支：origin/${pushed.branch}\n验收版本：${pushed.commit}\n请更新该分支至上述版本后验证。` : `验收分支：${bound.branch}\n本次仅交付结果，无代码推送。`,
          `交付摘要\n${summary}`, ...(acceptanceChecks ?? []).map(row => `【${labels[row.status]}】${criterionText(row.criterion)}`),
        ]);
      }
      // With explicit public copy, keep the internal verification, integration notes and raw check details private.
      const checks = acceptanceChecks?.length ? ["逐项验证（提交时）", ...acceptanceChecks.map(({ criterion, status, detail }) =>
        `【${labels[status]}】${criterionText(criterion)}${!input.publicReport && detail ? "\n" + detail : ""}`)].join("\n") : "";
      const evidence = input.publicReport ? undefined : integrated?.evidence;
      const integration = evidence ? `已接入本地提交 ${integrated?.commit}\n环境：${evidence.environment}\n已测：${evidence.tested}\n未测：${evidence.untested || "无记录"}${evidence.artifacts ? `\n证据：${evidence.artifacts}` : ""}` : "";
      return deliver([
        "AMO Studio · 人工验收通过", pushed ? `已推送 origin/${pushed.branch}，提交 ${pushed.commit}` : "",
        `交付摘要\n${summary}`, input.publicReport ? "" : `验证记录\n${verification}`, checks, integration,
      ]);
    },
  },
};
export default plugin;

// Keep public fields separate from the private verdict. The Host alone fills the media and verified diff slots.
function deliveryReport(input: OrderDeliveryInput, sections: string[], comment: string, clean: (value: string) => string, criterion: (value: string) => string) {
  const { report, acceptanceChecks: checks = [], bound, incompleteReport: incomplete } = input;
  const notes = incomplete ? undefined : input.publicReport, esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\0", "");
  const text = (s: string) => esc(clean(s));
  const states = { verified: "已验证", failed: "未通过", unverified: "未验证", "needs-human": "需人工验证" };
  const passed = checks.filter(c => c.status === "verified").length;
  const number = text(report!.number), title = text(report!.title);
  const status = incomplete ? "存在未完成事项，待发起人审核" : bound?.automatic ? "自动核验通过，待发起人验收" : "人工验收通过";
  const details = (heading: string, body?: string) => body ? '<details class="sheet"><summary>' + heading + '</summary><p>' + esc(body) + '</p></details>' : "";
  const overview = notes?.summary || input.summary;
  const focus = notes?.highlights?.length ? notes.highlights : checks.map(c => criterion(c.criterion)).slice(0, 4);
  const checksHtml = checks.map((check, i) => {
    const info = notes?.checks?.find(c => c.index === i + 1);
    const row = (label: string, value: string) => '<div><dt>' + label + '</dt><dd>' + text(value) + '</dd></div>';
    const body = info ? row("输入与操作", info.operation) + row("预期", info.expected) + row("实测与待确认", info.actual)
      : !notes && !bound && !incomplete && check.detail ? row("验证记录", check.detail) : "";
    const heading = '<span class="num">' + String(i + 1).padStart(2, "0") + '</span><span>【' + states[check.status] + '】' +
      text(criterion(check.criterion)) + '</span>';
    return body ? '<details class="check ' + check.status + '" open><summary>' + heading + '</summary><dl>' + body + '</dl></details>'
      : '<div class="check ' + check.status + '"><div class="checkHead">' + heading + '</div></div>';
  }).join("");
  const metadata = JSON.stringify({ pictures: notes?.pictures?.map(p => ({ index: p.index, title: clean(p.title), group: p.group && clean(p.group) })),
    demo: notes?.demo?.map(({ from, to, action, x, y, width, height }) => ({ from, to, action: clean(action), x, y, width, height })) }).replaceAll("<", "\\u003c");
  const version = !incomplete && sections[1] ? '<p class="version">' + esc(sections[1]) + '</p>' : "";
  const scope = notes?.scope ? '<p>' + text(notes.scope) + '</p>' : "";
  const technical = incomplete ? "" : [scope && sections[1], !bound && sections[3], !bound && sections[5]].filter(Boolean).join("\n\n");
  const tally = checks.length ? '<span class="tag' + (passed === checks.length ? '' : ' warning') + '">' + passed + ' / ' + checks.length + ' 已验证</span>' : "";
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${number} · ${title} · 交付报告</title><style>${reportStyles}</style></head>
<body><header><div class="wrap bar"><div class="brand"><strong><i>◆</i> AMO Studio</strong><span>/</span>交付报告<span>/</span>${number}</div><span class="tag${incomplete ? ' warning' : ''}">${status}</span></div></header>
<div class="tabs" hidden><nav class="wrap" aria-label="报告导览"></nav></div>
<main class="wrap">
<section id="summary" class="page" aria-label="概览">
<div class="hero"><div class="intro"><b>${number}　/　${incomplete ? "核对报告" : "交付概览"}</b>
<h1>${title}</h1><p>${text(overview)}</p><div class="actions"></div></div></div>
<div class="columns"><section class="panel"><h2>${notes?.highlights?.length ? "本版要点" : "验收重点"}</h2>
${focus.length ? '<ol>' + focus.map(s => '<li>' + text(s) + '</li>').join("") + '</ol>' : '<p>' + text(input.summary) + '</p>'}</section>
<section class="panel"><div class="bar"><h2>验收范围</h2>${tally}</div>${scope || version}<div class="checkLink"></div></section></div>
${details("工单评论预览", comment)}
${details("技术说明与边界", technical)}
</section>
<!--amo-evidence--><!--amo-snapshot-->
${checks.length ? '<section id="checks" class="page"><div class="bar"><h1>验收记录</h1>' + tally + '</div>' +
  (incomplete ? '<p class="notice">尚未通过整体验收，请逐项核对未完成事项。</p>' : '') + scope +
  '<div class="bar sub"><h2>验收清单</h2></div><div class="sheet">' + checksHtml + '</div></section>' : ''}
</main>
<dialog id="launch"><h2>还没打开 AMO？</h2><p>请允许浏览器打开应用。使用源码版时，在「插件管理 → 团队工单 → 交付设置」中开启浏览器唤起。未安装 AMO 也可以在本页查看差异。</p><button class="primary">继续在网页查看</button></dialog>
<script type="application/json" id="guide-data">${metadata}</script>
<script>${reportInteractions}</script></body></html>`;
}

const reportStyles = String.raw`
*{box-sizing:border-box}body{margin:0;background:#f4f7f8;color:#122840;font:15px/1.65 system-ui,"Microsoft YaHei",sans-serif;overflow-wrap:anywhere}
:root{--ink:#112840;--sub:#546981;--teal:#086c62;--line:#d9e3ec;--mint:#e0f5ef}button,input{font:inherit;color:inherit;max-width:100%}
.wrap{margin:auto;width:min(1120px,92%)}header,.tabs{background:white;border-bottom:1px solid var(--line)}
header .wrap{padding:16px 0}.bar,.brand,.actions,.tools,.switcher,.controls,.filters,.pager,.row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.bar,.tools,.pager{justify-content:space-between}.brand{font-size:14px;color:var(--sub);gap:15px}.brand strong{font-size:20px;color:var(--ink);letter-spacing:-.6px}
.brand i{font:13px system-ui;color:var(--teal);vertical-align:2px}.tag,.badge{color:var(--teal);background:var(--mint);padding:5px 13px;border-radius:24px;font-size:13px;white-space:pre-line}
.warning,.notice{background:#fff6e5;color:#875614}.notice{border:1px solid #f5dfb5;border-radius:12px;padding:14px 18px}
.tabs{position:sticky;top:0;z-index:2}nav{display:flex;gap:32px;overflow:auto;scrollbar-width:thin}
a{color:var(--teal);text-decoration:none}nav a{white-space:nowrap;display:flex;align-items:center;gap:6px;font-weight:600;color:var(--sub);padding:15px 0 12px;border-bottom:3px solid transparent}
nav a[aria-current]{border-color:var(--teal);color:var(--teal)}nav small{padding:1px 6px;border-radius:5px;background:#eef2f7}
main{padding:28px 0 54px}.page{scroll-margin-top:76px}.page+.page{margin-top:28px}.live .page+.page{margin-top:0}
h1,h2,h3,p{margin:0}h1{font-size:clamp(25px,3.2vw,36px);line-height:1.3;letter-spacing:-.6px}h2{font-size:20px;line-height:1.5}h3{font-size:16px}
p,dd{white-space:pre-wrap}p{margin-top:10px;color:var(--sub)}button,.action,input{border:1px solid #cfdbe5;border-radius:9px;padding:7px 14px;background:white}
button,.action,summary{cursor:pointer}button,.action{font-size:14px;font-weight:600}button:hover,.action:hover{background:#e9f5f2}
.primary{color:white;background:var(--teal);border-color:transparent}.primary:hover{background:#04554e}
button:disabled{opacity:.45;cursor:default}button:focus-visible,a:focus-visible,.frame:focus-visible,summary:focus-visible,input:focus-visible{outline:3px solid #28ab98;outline-offset:-3px}
.hero,.panel,.sheet,dialog,.card{border:1px solid var(--line);border-radius:16px;background:white}
.hero{display:flex;border:0;color:white;background:#132941;border-radius:20px;overflow:hidden;align-items:stretch}
.intro{padding:clamp(24px,3.5vw,40px);flex:1;min-width:0;align-self:center}.intro b{color:#87e7d5;font-size:13px;letter-spacing:1px}
.intro h1{margin-top:14px}.intro p{color:#edf6ff;margin:14px 0 0;font-size:16px}.actions:not(:empty){margin-top:22px}
.actions .primary{color:#103634;background:#9aefdc}.actions .primary:hover{background:#c1fff0}
.cover{display:block;position:relative;border:0;background:#0d2036;width:46%;min-height:275px;padding:0;border-radius:0;overflow:hidden}
.cover:hover{background:#173453}.cover img{position:absolute;inset:0;width:100%;height:100%;object-fit:contain}
.columns{display:grid;grid-template-columns:1.5fr 1fr;gap:18px;margin:20px 0}.panel{padding:24px;min-width:0}
ol{padding:0;margin:12px 0 0;list-style:none;counter-reset:item}li{position:relative;counter-increment:item;padding:9px 0 9px 36px}
li:before{content:counter(item,decimal-leading-zero);color:var(--teal);position:absolute;left:0;top:11px;font:600 13px/1.7 Consolas,monospace}
.version{font-size:14px}.checkLink{margin-top:18px}.sheet{overflow:hidden;margin-top:12px}.sheet>p{margin:0;padding:0 22px 20px}
summary,.checkHead{padding:16px 20px;list-style:none;font-weight:600}summary::-webkit-details-marker{display:none}
summary:before{content:"›";margin-right:12px;display:inline-block;color:var(--sub)}details[open]>summary:before{transform:rotate(90deg)}
summary:hover,.check[open]>summary{background:#f5f9fa}.num{font-variant-numeric:tabular-nums;margin-right:12px;color:var(--teal)}
.sub{margin:22px 0 8px}.check+.check,.file+.file{border-top:1px solid var(--line)}.check:not(.verified) .num,.check:not(.verified) summary,.check:not(.verified) .checkHead{color:#92570a}
dl{margin:0;padding:12px 22px 19px 44px}dl div{display:grid;grid-template-columns:110px 1fr;gap:8px;padding:6px 0}dt{color:var(--sub)}dd{margin:0}
.tools{margin:20px 0 8px}.filters{gap:4px}.filters button{background:transparent;border:0;color:var(--sub)}.filters [aria-pressed=true]{background:var(--mint);color:var(--teal)}
input[type=search]{width:300px;font-size:14px}.pager{margin:14px 0;color:var(--sub);font-size:14px}
.gallery{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}.card{padding:0;position:relative;overflow:hidden;text-align:left;border-radius:12px}
.card:hover{border-color:var(--teal)}.card img{width:100%;height:100%;object-fit:contain;display:block}.thumb{display:block;aspect-ratio:16/10;background:#e3ebf2;overflow:hidden}
.card.portrait .thumb{aspect-ratio:4/5}.badge{position:absolute;top:12px;left:12px;background:#10273fed;color:white;padding:3px 9px;border-radius:6px;max-width:85%}
.cap{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:14px}.cap small{color:var(--sub);white-space:nowrap;font-weight:400}
.step{margin:16px 0 0;min-width:0;text-align:center}.frame{overflow:auto;background:#e4ecf4;border-radius:12px}.frame img,.frame canvas{display:block;max-width:100%;max-height:68vh;object-fit:contain;margin:auto}
.controls{margin-top:14px}.controls input{flex:1;min-width:60px;padding:0;accent-color:#18a48d}
dialog{margin:auto;max-width:min(90vw,440px);color:inherit;padding:22px}dialog::backdrop{background:#12233cb0}#launch button{margin-top:18px}
body:has(dialog[open]){overflow:hidden}.viewer{padding:14px 20px;width:100vw;height:100dvh;max-width:none;max-height:none;border:0;border-radius:0;background:#101c2b;color:white}
.viewer[open]{display:flex;flex-direction:column;gap:10px}.viewer button{background:#213349;color:white;border-color:#506279}.viewer button:hover{background:#324960}
.viewer .step{display:flex;flex-direction:column;min-height:0;flex:1;margin:0;background:transparent}.viewer .tools{margin:0}
.viewer h3{margin:0 0 8px;max-height:14vh;overflow:auto}.viewer .frame{display:flex;flex:1;min-height:0;background:#0b1521;cursor:zoom-in}
.viewer img,.viewer canvas{width:100%;height:100%;max-height:none;flex:none}.viewer .original .frame{cursor:zoom-out}
.viewer .original img,.viewer .original canvas{width:auto;height:auto;max-width:none}
.file summary{display:flex;align-items:center;flex-wrap:wrap;gap:10px}.file summary b{flex:1;min-width:110px;word-break:break-all}.file .type{color:var(--teal);background:var(--mint);padding:2px 8px;border-radius:6px}
.file .row{padding:0 18px 14px}pre{margin:0 12px 14px;font:13px/1.7 Consolas,monospace;background:#102235;color:#dfe9f4;max-height:510px;overflow:auto;padding:14px;border-radius:10px}
pre div{min-width:max-content}.add{color:#92ebcb;background:#163e3d}.del{color:#ffbac1;background:#4a2836}mark{background:#ffde89;color:#112840}
.viewer pre{flex:1;max-height:none;margin:0}.stage{margin:20px auto;position:relative;width:fit-content;max-width:100%}.stage img{display:block;max-width:100%;max-height:clamp(260px,100dvh - 355px,78dvh)}
.hotspot{position:absolute;border:2px solid white;outline:3px solid #08776b;box-shadow:0 0 0 5px #ffffff60;border-radius:8px;background:#0aa68520;padding:0}.hotspot:hover{background:#0aa68544}
[hidden]{display:none!important}
@media(max-width:850px){.gallery{grid-template-columns:repeat(2,minmax(0,1fr))}.columns{grid-template-columns:1fr}.cover{width:41%}}
@media(max-width:660px){
  .brand{gap:8px}.brand strong{font-size:17px}nav{gap:21px}nav a{font-size:14px}.hero{flex-direction:column}.cover{width:100%;min-height:215px}
  main{padding:16px 0}.panel{padding:18px}.intro{padding:20px}.gallery{grid-template-columns:minmax(0,1fr)}.card.portrait .thumb{aspect-ratio:1}.columns{gap:12px;margin:12px 0}
  dl{padding:8px 16px 14px}dl div{grid-template-columns:1fr;gap:3px}.checkHead,summary{padding:14px}input[type=search]{width:100%}
  .stage img{max-height:clamp(220px,100dvh - 390px,70dvh)}
  .viewer{padding:10px}.switcher,.tools,.controls{gap:5px}.switcher button,.tools button,.controls button{padding:6px 8px}
}
@media print{.tabs,.gallery,.tools,.actions,.controls,.pager,.cover,.checkLink,button{display:none!important}.page[hidden],.step[hidden]{display:block!important}.step,.panel{break-inside:avoid}}
`;

const reportInteractions = String.raw`
const q=s=>document.querySelector(s), data=q('#amo-review-v1'), dialog=q('#launch');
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
const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n};
function button(text,fn,cls){const node=el('button',cls,text);node.onclick=fn;return node}
function link(id,text,cls){
  const a=el('a',cls,text);a.href='#'+id;
  // srcdoc resolves fragment links against the host page. Keep tab changes inside the report.
  if(parent!==window)a.onclick=e=>{e.preventDefault();route('#'+id)};
  return a;
}
const meta=JSON.parse(q('#guide-data').textContent),steps=Array.from(document.querySelectorAll('#evidence .step'));
const pages=[],nav=q('nav');
function page(id,title,total){
  const root=q('#'+id);if(!root)return;
  root.classList.add('page');
  const tab=link(id,title);
  if(total)tab.append(el('small','',total));
  nav.append(tab);pages.push({id,root,tab});
}
function route(hash=location.hash){
  const current=pages.find(p=>'#'+p.id===hash)||pages[0];
  for(const p of pages){
    p.root.hidden=p!==current;
    if(p===current)p.tab.setAttribute('aria-current','page');else p.tab.removeAttribute('aria-current');
  }
  for(const item of document.querySelectorAll('dialog[open]'))item.close();
  window.scrollTo(0,0);
  current.tab.scrollIntoView({block:'nearest',inline:'nearest'});
}
function browse(root,items,limit,placeholder,render){
  const tools=el('div','tools'),filters=el('div','filters'),search=el('input'),pager=el('div','pager'),count=el('span'),buttons=el('div','row');
  const prev=button('上一页',()=>move(-1)),next=button('下一页',()=>move(1));
  let filter=null,at=0,subset=[];
  search.type='search';search.placeholder=placeholder;search.setAttribute('aria-label',placeholder);
  const groups=Array.from(new Set(items.map(v=>v.group)));
  if(groups.length>1)for(const name of [null,...groups]){
    const btn=button((name===null?'全部':name)+'　'+items.filter(x=>name===null||x.group===name).length,()=>{filter=name;at=0;paint()});
    btn.group=name;filters.append(btn);
  }
  count.setAttribute('aria-live','polite');tools.append(filters,search);buttons.append(prev,next);pager.append(count,buttons);root.append(tools,pager);
  function paint(){
    const term=search.value.toLowerCase().trim();
    subset=items.filter(v=>(filter===null||v.group===filter)&&(!term||v.search.toLowerCase().includes(term)));
    for(const btn of filters.children)btn.setAttribute('aria-pressed',String(btn.group===filter));
    const n=subset.length;
    count.textContent=n?'显示 '+(at+1)+' – '+Math.min(at+limit,n)+'　/　共 '+n+' 项':'无匹配结果';
    prev.disabled=at===0;next.disabled=at+limit>=n;buttons.hidden=n<=limit;
    render(subset.slice(at,at+limit),term);
  }
  function move(by){at+=limit*by;paint()}
  search.oninput=()=>{at=0;paint()};
  paint();
  return {items:()=>subset,show:i=>{const row=subset.findIndex(v=>v.i===i);if(row>=0&&Math.floor(row/limit)*limit!==at){at=Math.floor(row/limit)*limit;paint()}}};
}
function foldButton(root){
  const btn=button('展开本页',()=>{const rows=Array.from(root.querySelectorAll('details'));const open=rows.some(r=>!r.open);for(const row of rows)row.open=open;sync()});
  function sync(){btn.textContent=root.querySelector('details:not([open])')?'展开本页':'收起本页'}
  root.addEventListener('toggle',sync,true);sync();return btn;
}
const changes=data?JSON.parse(data.textContent):[];
if(changes.length){
  const code=q('#code'),list=el('div','sheet'),actions=el('div','row'),fold=foldButton(list);
  code.querySelector('.bar').append(actions);actions.append(fold);
  const diff=el('dialog','viewer'),toolbar=el('div','bar'),label=el('strong');
  toolbar.append(label,button('关闭',()=>diff.close()));diff.append(toolbar);document.body.append(diff);
  diff.onclose=()=>diff.querySelector('pre')?.remove();
  function lines(file,term){
    const pre=el('pre');
    for(const line of file.patch.split('\n')){
      const node=el('div',line.startsWith('+')?'add':line.startsWith('-')?'del':'');
      const pos=term?line.toLowerCase().indexOf(term):-1;
      if(pos<0)node.textContent=line||' ';
      else node.append(line.slice(0,pos),el('mark','',line.slice(pos,pos+term.length)),line.slice(pos+term.length));
      pre.append(node);
    }
    const mark=pre.querySelector('mark');if(mark)requestAnimationFrame(()=>{pre.scrollTop=mark.parentElement.offsetTop-pre.offsetTop-70});
    return pre;
  }
  const types={add:'新增',delete:'删除',update:'修改'};
  browse(code,changes.map((file,i)=>({file,i,group:types[file.change],search:file.file+'\n'+file.patch})),8,'搜索文件、路径或代码内容',(rows,term)=>{
    list.replaceChildren();fold.hidden=list.hidden=!rows.length;fold.textContent='展开本页';
    for(const {file,i,group} of rows){
      const row=el('details','file'),head=el('summary'),tools=el('div','row');
      head.append(el('small','type',group),el('b','',file.file),el('span','','+'+file.plus+'　−'+file.minus));
      tools.append(button('全屏查看',()=>{label.textContent=file.file;diff.append(lines(file,term));diff.showModal()}),
        button('在 AMO 中查看',()=>review(i),'primary'));
      row.append(head,tools);list.append(row);
      row.ontoggle=()=>{if(!row.open)row.querySelector('pre')?.remove();else if(!row.querySelector('pre'))row.append(lines(file,term))};
    }
  });
  code.append(list);
}else if(q('#code')){
  const note=q('#code p');if(note){note.className='notice';q('#summary').append(note)}
  q('#code').remove();
}
const checks=q('#checks');
if(checks){
  if(checks.querySelector('details'))checks.querySelector('.sub').append(foldButton(checks));
  q('.checkLink').append(link('checks','查看验收记录 →','action'));
}
const photos=q('#evidence'),actions=q('.actions');
if(photos)actions.append(link('evidence',steps.length?'查看验收画面':'查看附件清单','action primary'));
if(steps.length){
  const items=steps.map((step,i)=>{
    const img=step.querySelector('img'),heading=step.querySelector('h3'),caption=(meta.pictures||[]).find(p=>p.index===i);
    const gif=img.hasAttribute('data-gif'),title=caption?.title||heading.textContent,group=caption?.group||(gif?'GIF':'截图');
    if(caption)heading.textContent=title;
    return {step,i,img,gif,title,group,search:group+' '+title};
  });
  const viewer=el('dialog','viewer'),tools=el('div','tools'),controls=el('div','switcher'),count=el('output');
  const prev=button('上一步',()=>show(index-1)),next=button('下一步',()=>show(index+1)),size=button('原图大小',()=>fit(!selection[index].step.classList.contains('original')));
  let selection=items,index=0,scope,origin;
  controls.append(prev,count,next);tools.append(controls,size,button('关闭',()=>viewer.close()));
  viewer.setAttribute('aria-label','查看验收图片');viewer.append(tools);document.body.append(viewer);
  function fit(original){
    const step=selection[index].step,frame=step.querySelector('.frame');
    step.classList.toggle('original',original);size.textContent=original?'适应窗口':'原图大小';
    frame.scrollTop=frame.scrollLeft=0;
  }
  function show(i){
    if(i<0||i>=selection.length)return;
    const old=selection[index].step;
    if(viewer.contains(old)){old.dispatchEvent(new Event('leave'));old.hidden=true;photos.append(old)}
    index=i;
    const {step}=selection[i];
    viewer.append(step);step.hidden=false;fit(false);
    count.textContent=(i+1)+' / '+selection.length;
    const active=document.activeElement;
    controls.hidden=selection.length===1;prev.disabled=i===0;next.disabled=i===selection.length-1;
    if(active===prev&&prev.disabled)next.focus();else if(active===next&&next.disabled)prev.focus();
  }
  function open(row,filtered){
    origin=document.activeElement;scope=filtered;
    selection=scope?scope.items():items;index=selection.indexOf(row);
    show(index);viewer.showModal();viewer.querySelector('.tools > button:last-child').focus();
  }
  viewer.onkeydown=e=>{
    if(e.target.matches('input')||e.altKey||e.ctrlKey||e.metaKey)return;
    if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();show(index+(e.key==='ArrowLeft'?-1:1))}
  };
  viewer.onclose=()=>{
    const {step,i}=selection[index];step.hidden=true;photos.append(step);
    step.dispatchEvent(new Event('leave'));
    if(scope){scope.show(i);origin=photos.querySelector('[data-photo="'+i+'"]')}
    origin?.focus({preventScroll:true});
  };
  const cover=button('',e=>{e.preventDefault();open(items[0])},'cover');
  cover.setAttribute('aria-label','放大查看首张验收图片');const preview=items[0].img.cloneNode();
  preview.removeAttribute('data-gif');cover.append(preview);q('.hero').append(cover);
  const grid=el('div','gallery');
  const browser=browse(photos,items,6,'搜索图片标题或分组',rows=>{
    grid.replaceChildren();
    for(const item of rows){
      const card=button('',e=>{e.preventDefault();open(item,browser)},'card'),thumb=el('span','thumb'),cap=el('span','cap');
      const img=item.img.cloneNode();img.hidden=false;img.removeAttribute('data-gif');img.alt='';img.loading='lazy';
      img.onload=()=>card.classList.toggle('portrait',img.naturalHeight>img.naturalWidth);
      thumb.append(img);card.dataset.photo=item.i;
      cap.append(el('b','',item.title),el('small','',(item.i+1)+' / '+items.length));
      card.append(thumb,el('span','badge',item.group),cap);grid.append(card);
    }
  });
  photos.append(grid);
  for(const item of items){
    item.step.hidden=true;
    item.step.querySelector('.frame').onclick=e=>{e.preventDefault();size.click()};
    if(item.gif)photos.querySelector('.bar').append(button('播放动图',async()=>{
      open(item);await ready;
      const play=item.step.querySelector('.controls button');
      if(viewer.open&&viewer.contains(play)&&play.getAttribute('aria-pressed')!=='true')play.click();
    },'primary'));
  }
  const flow=meta.demo||[];
  if(flow.length&&flow.every(s=>items[s.from]&&!items[s.from].gif&&items[s.to]&&!items[s.to].gif)){
    const demo=el('section','page'),bar=el('div','bar'),stage=el('div','stage'),image=el('img'),hint=el('p');
    demo.id='demo';bar.append(el('h1','','互动样例'),button('重置',()=>advance(0)));
    demo.append(bar,el('p','notice','通过本版实测截图演示操作路径。点击标注区域切换画面，不连接游戏或写入数据。'),hint,stage);
    hint.setAttribute('aria-live','polite');stage.append(image);q('main').append(demo);actions.append(link('demo','试一试 ↗','action'));
    function advance(i){
      const step=flow[i],item=items[step?step.from:flow.at(-1).to];
      stage.querySelector('button')?.remove();image.src=item.img.src;image.alt=item.title;
      hint.textContent=step?'第 '+(i+1)+' 步　'+step.action:'演示完成　'+item.title;
      if(step){
        const spot=button('',()=>advance(i+1),'hotspot');spot.setAttribute('aria-label',step.action);spot.title=step.action;
        Object.assign(spot.style,{left:step.x*100+'%',top:step.y*100+'%',width:step.width*100+'%',height:step.height*100+'%'});
        stage.append(spot);
      }
    }
    advance(0);
  }
}
page('summary','概览');page('evidence','图片与动图',steps.length);page('code','代码改动',changes.length);
page('checks','验收记录',checks?.querySelectorAll('.check').length);page('demo','互动样例');
if(pages.length>1){
  q('.tabs').hidden=false;document.body.classList.add('live');route();window.addEventListener('hashchange',()=>route());
}else nav.remove();

async function player(img){
  if(!window.ImageDecoder)return;
  const bytes=Uint8Array.from(atob(img.src.split(',')[1]),c=>c.charCodeAt(0));
  const decoder=new ImageDecoder({type:'image/gif',data:bytes});
  await decoder.tracks.ready;
  const total=decoder.tracks.selectedTrack.frameCount;
  if(total<2)return;
  const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d'),step=img.closest('.step'),controls=step.querySelector('.controls');
  const play=controls.querySelector('button'),range=controls.querySelector('input'),label=controls.querySelector('output');
  let frame=0,playing=false,token=0,next;
  range.max=total-1;
  function pause(){clearTimeout(next);token++;playing=false;play.textContent='播放';play.setAttribute('aria-pressed','false')}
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
  play.onclick=()=>{if(playing)pause();else{playing=true;play.textContent='暂停';play.setAttribute('aria-pressed','true');draw(frame)}};
  function seek(n){pause();draw(Math.max(0,Math.min(total-1,n)))}
  range.before(button('上一帧',()=>seek(+range.value-1)));
  range.after(button('下一帧',()=>seek(+range.value+1)));
  range.oninput=()=>seek(+range.value);
  step.addEventListener('leave',pause);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)pause()});
  await draw(0);
}
const gif=q('#evidence .step img[data-gif]');
const ready=gif&&player(gif).catch(()=>{gif.hidden=false});
`;
