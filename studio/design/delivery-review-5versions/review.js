// 只在预览页内保存示例工作区批注。原任务的交付记录没有可供审阅的文件改动。
const review = { file:0, split:false, basis:false, seen:new Set(), notes:new Map() };
const examples = [
  { path:'src/core/assets.ts', start:12, lines:[
    'import { resolve } from "./paths";',
    '',
    ['const ROOT = "/assets/";', 'const ROOT = "./assets/";'],
    '',
    'export function assetUrl(name: string) {',
    ['  return ROOT + name;', '  const path = name.trim();'],
    [null, '  if (!path) return ROOT;'],
    [null, '  return resolve(ROOT, path);'],
    '}',
    '',
    'export function preload(names: string[]) {',
    ['  return names.map(assetUrl);', '  return [...new Set(names)].map(assetUrl);'],
    '}'
  ]},
  { path:'src/main.ts', start:4, lines:[
    'import { start } from "./app";',
    [null,'import { preload } from "./core/assets";'],
    '',
    'export function boot() {',
    ['  start();','  const files = preload(["cover.png", "logo.svg"]);'],
    [null,'  start({ files });'],
    '}'
  ]},
  { path:'tests/assets.test.ts', start:1, lines:[
    [null,'import { expect, it } from "vitest";'],
    [null,'import { assetUrl, preload } from "../src/core/assets";'],
    [null,''],
    [null,'it("resolves a relative URL", () => {'],
    [null,'  expect(assetUrl("logo.svg")).toBe("./assets/logo.svg");'],
    [null,'});'],
    [null,''],
    [null,'it("removes duplicates", () => {'],
    [null,'  expect(preload(["a", "a"])).toHaveLength(1);'],
    [null,'});']
  ]}
];
function reviewLines(file) {
  let old = file.start, next = file.start;
  return file.lines.map(row => {
    const pair = Array.isArray(row);
    const [before,after] = pair ? row : [row,row];
    return {before,after,old:before == null ? null : old++, next:after == null ? null : next++,pair};
  });
}
function totals(rows) {
  const count = i => rows.filter(row => Array.isArray(row) && row[i] !== null).length;
  return `<span class="rv-count"><span>+${count(1)}</span><span>−${count(0)}</span></span>`;
}
function plain(text) {
  return text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
}
function syntax(text) {
  return plain(text).replace(/"[^"]*"|\b(?:import|export|function|return|if|from|new|const|string)\b|\b\w+(?=\()/g, token =>
    `<span class="${token.startsWith('"') ? 'literal' : /^(import|export|function|return|if|from|new|const|string)$/.test(token) ? 'keyword' : 'func'}">${token}</span>`);
}
const rvKey = (index, side, line) => [index, side, line].join('-');
const rvLabel = key => {
  const [index, side, line] = key.split('-');
  return `${examples[index].path} · ${side === 'old' ? '原行' : '第'} ${line} 行`;
};
function reviewFiles() {
  return examples.map((file,i) => {
    const count = [...review.notes.keys()].filter(key => key.startsWith(i+'-')).length;
    const marker = review.seen.has(i) ? icon('CircleCheck',16) : fileIcon(file.path);
    return btn('rv-file:' + i, `${marker}<span class="rv-path">${file.path}</span>${count ? `<span class="rv-comment-count">${icon('MessageSquare',13)}${count}</span>` : ''}${totals(file.lines)}`, 'rv-file', '', `aria-pressed="${review.file === i}"`);
  }).join('');
}
function codeLine(row, side, split) {
  const before = side === 'old';
  const num = before ? row.old : row.next;
  if (!num) return '<div class="rv-blank"></div>';
  const kind = row.pair ? before ? 'minus' : 'plus' : 'context';
  const key = rvKey(review.file,side,num);
  const note = review.notes.get(key);
  const data = before ? row.before : row.after;
  const numCells = split ? `<span>${num}</span>` : `<span>${!row.pair || before ? row.old : ''}</span><span>${!row.pair || !before ? row.next : ''}</span>`;
  const label = (note ? '编辑批注，' : '添加批注，') + rvLabel(key);
  return `<div class="rv-line ${kind}">
    ${btn('rv-note:' + key, `<i>${icon(note ? 'MessageSquare' : 'Plus',14)}</i>${numCells}<b>${kind === 'plus' ? '+' : kind === 'minus' ? '−' : ''}</b><code>${syntax(data)}</code>`, 'rv-code',label)}
    ${note ? btn('rv-note:' + key, icon('MessageSquare',14) + '<span>' + plain(note) + '</span>' + icon('PenLine',14),'rv-inline', '编辑批注，' + rvLabel(key)) : ''}</div>`;
}
function reviewDiff() {
  const file = examples[review.file];
  const rows = reviewLines(file);
  const count = side => rows.filter(row => row[side]).length;
  const hunk = `@@ -${count('old') ? file.start : 0},${count('old')} +${file.start},${count('next')} @@`;
  const body = rows.map(row => {
    if (review.split) return `<div class="rv-pair">${codeLine(row,'old',true)}${codeLine(row,'next',true)}</div>`;
    const del = row.pair && row.old ? codeLine(row,'old',false) : '';
    // 双栏原行的批注在切回单栏时仍可见。
    const leftKey = rvKey(review.file,'old',row.old);
    const keep = !row.pair && review.notes.has(leftKey) ? btn('rv-note:' + leftKey,icon('MessageSquare') + '原行 · ' + plain(review.notes.get(leftKey)),'rv-inline') : '';
    return del + (row.next ? codeLine(row,'next',false) : '') + keep;
  }).join('');
  return `<div class="code-scroll scroll ${review.split ? 'rv-split' : ''}" tabindex="0" aria-label="代码差异">
    ${review.split ? '<div class="rv-pair rv-cols"><b>修改前</b><b>修改后</b></div>' : ''}
    <div class="rv-hunk">${hunk}</div>${body}</div>`;
}
function reviewPane() {
  const file = examples[review.file], seen = review.seen.has(review.file);
  const mode = (key, glyph, label, active) => btn('rv-mode:' + key,icon(glyph,15)+label,'', '', `aria-pressed="${active}"`);
  const info = `<div class="rv-intro"><strong>${icon('GitPullRequest',17)}Git Review</strong>
    <span class="demo-tag">工作区示例</span><span class="intro-note">本次交付未修改代码，以下为独立示例。</span>
    ${btn('rv-basis', review.basis ? '返回 Review 示例' : '查看交付依据', 'quiet')}</div>`;
  if (review.basis) return `<div class="rv-main">${info}<div class="scroll basis-scroll" tabindex="0">${source()}</div></div>`;
  return `<div class="rv-main">${info}<div class="rv-layout">
    <aside class="rv-files"><div class="rv-heading"><b>变更文件 <span class="counter">${examples.length}</span></b>${totals(examples.flatMap(f=>f.lines))}</div>
      <div class="rv-list scroll">${reviewFiles()}</div>
      <div class="rv-progress"><div>已查看 <b>${review.seen.size} / ${examples.length}</b></div><progress aria-label="已查看文件" value="${review.seen.size}" max="${examples.length}"></progress></div></aside>
    <section class="rv-source"><div class="rv-file-head">
      ${btn('rv-files',icon('PanelLeft',16) + '文件','rv-picker')}
      <b>${fileIcon(file.path)}${file.path}</b>
      <div class="rv-switch">${mode('unified','Rows3','单栏',!review.split)}${mode('split','Columns2','双栏',review.split)}</div>
      ${btn('rv-seen',icon(seen?'SquareCheck':'Square',16) + '已查看','rv-seen','',`aria-pressed="${seen}"`)}
    </div>${reviewDiff()}</section></div></div>`;
}
function reviewFooter() {
  return `<footer class="rv-footer">${btn('rv-notes', icon('MessageSquare',16) + '草稿批注 <span class="counter">' + review.notes.size + '</span>', 'quiet')}
    <span class="rv-hint">点击代码行添加批注</span><div class="actions">
    ${btn('rv-copy', icon('Copy',15) + '复制批注','quiet', '',review.notes.size ? '' : 'disabled')}
    ${btn('rv-next','下一个文件' + icon('ArrowRight',15),'primary')}</div></footer>`;
}
function reviewAction(what, key) {
  const action = what + (key ? ':' + key : '');
  switch (what) {
    case 'rv-compare': popup.close(); return run('tab:3');
    case 'rv-basis': review.basis = !review.basis; break;
    case 'rv-mode': review.split = key === 'split'; break;
    case 'rv-seen':
      if (review.seen.has(review.file)) review.seen.delete(review.file);
      else review.seen.add(review.file);
      break;
    case 'rv-next': review.file = (review.file + 1) % examples.length; break;
    case 'rv-files': return show('变更文件',reviewFiles());
    case 'rv-file':
      popup.close(); review.file = +key;
      return render(matchMedia('(max-width: 810px)').matches ? 'rv-files' : action);
    case 'rv-note': {
      const [index,side,num] = key.split('-');
      const row = reviewLines(examples[index]).find(row => row[side] === +num);
      const text = review.notes.get(key);
      show(text ? '编辑批注' : '添加批注', `<label for="comment">${rvLabel(key)}</label>
        <pre class="code-sample">${syntax(side === 'old' ? row.before : row.after)}</pre>
        <textarea id="comment" autofocus placeholder="写下问题或修改建议…" maxlength="1600"></textarea>
        <p class="muted">草稿仅保留在本次预览中，不会发送到会话。</p><div class="note-actions">
        ${text ? btn('rv-remove:' + key,icon('Trash2',15)+'删除','danger') : ''}
        ${btn('dismiss','取消','quiet') }${btn('rv-save:' + key,'保存批注','primary','','disabled')}</div>`, 'note-editor');
      const field = $('#comment');
      field.value = text || '';
      field.addEventListener('input',()=>$('.note-actions .primary').disabled = !field.value.trim());
      field.focus(); field.setSelectionRange(field.value.length,field.value.length);
      return;
    }
    case 'rv-save':
    case 'rv-remove': {
      if (what === 'rv-save') {
        const text = $('#comment').value.trim();
        if (!text) return;
        review.notes.set(key,text);
      } else review.notes.delete(key);
      popup.close();
      render();
      (actionElement('rv-note:' + key) || actionElement('rv-notes')).focus({preventScroll:true});
      return notify(what === 'rv-save' ? '批注已保存到示例草稿' : '已删除批注');
    }
    case 'rv-notes': {
      const rows = [...review.notes].map(([id,text]) => btn('rv-jump:' + id, `<b>${rvLabel(id)}</b><span>${plain(text)}</span>`,'rv-draft')).join('');
      return show('草稿批注', rows ? rows + '<p class="muted">选择批注可定位到对应的代码行。</p>' : '<p>还没有批注。点击任意代码行，可在本页添加草稿。</p>');
    }
    case 'rv-jump':
      popup.close(); review.file = Number(key.split('-')[0]); render();
      const line = actionElement('rv-note:' + key);
      line.focus({preventScroll:true});
      line.scrollIntoView({block:'center', inline:'nearest', container:'nearest'});
      return;
    case 'rv-copy': {
      const text = [...review.notes].map(([id,note])=>rvLabel(id) + '\n' + note).join('\n\n');
      return Promise.resolve().then(()=>navigator.clipboard.writeText(text)).then(()=>notify('已复制全部批注')).catch(()=>{
        show('手动复制批注','<textarea readonly aria-label="批注内容"></textarea>');
        $('textarea').value = text; $('textarea').select();
      });
    }
  }
  render(action);
}
