// 只读设计样例。首屏之外的目录、旧版本和检查内容均为演示数据。
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
const shell = $('#window'), popup = $('#popup');
const concepts = ['清爽单栏', '章节导航', '目录浏览', '核对清单', '版本对照'];
const features = ['单栏排版，连续阅读交付正文', '按章节跳转，适合长文档', '展开目录，逐个查看文件用途', '对照正文，逐项查看检查依据', '并排阅读，定位两版文字差异'];
const task = '整理一份项目目录结构说明，仅读取文件';
const path = 'E:\\Project\\Ai\\SuperCards';
const head = 'd045c498695f2502d88591c4962c585c44512eb2';
const views = [['FileText', '看效果'], ['CodeXml', '查代码'], ['Activity', '诊断与日志']];
const chapters = ['阅读范围', '从哪里开始', '目录总览', '核心模块', '构建与运行'];
const entries = [
  ['README.md', '了解项目', 'BookOpen', '项目介绍、安装步骤和本地运行方式。'],
  ['知识库索引', '查玩法设计', 'LibraryBig', '按主题查阅玩法规则、交互流程和设计决策。'],
  ['src/main.ts', '跟读代码', 'CodeXml', '装配依赖，注册游戏场景，并初始化会话。'],
  ['index.html', '打开网页版', 'Globe', '浏览器入口。请保留同级的 dist/ 目录，以便加载构建产物。']
];
const files = [
  ['src/', '游戏主程序', '从 main.ts 开始，依次了解依赖装配、场景切换和游戏会话的生命周期。', [
    ['main.ts', '装配依赖、注册场景、初始化会话', entries[2][3]],
    ['vendor.ts', '目录版共享的 Three.js 导出', '集中导出渲染依赖，供多个场景复用。'],
    ['imports.d.ts', '导入资源类型声明', '向 TypeScript 声明图片与其他静态资源的导入类型。'],
    ['app/', '跨场景会话和阵容组装', '负责组装阵容，并在场景之间传递玩家的会话状态。'],
    ['core/', '场景切换、资源管理、生命周期', '维护游戏循环，调度各场景的加载与释放。'],
    ['ui/', '界面视图与交互', '组织游戏内各页面的展示和交互。']
  ]],
  ['assets/', '图片、音频和字体'], ['docs/', '项目说明与知识库', '从知识库索引查找各主题的规则和设计依据。', [['知识库索引', '玩法与设计说明', entries[1][3]]]],
  ['dist/', '浏览器版构建产物'], ['public/', '直接发布的静态资源'], ['scripts/', '构建、检查和打包脚本'],
  ['tests/', '自动化测试'], ['tools/', '开发辅助工具'], ['config/', '构建配置'], ['data/', '关卡与卡牌数据'],
  ['output/', '运行与验证输出'], ['archive/', '历史快照'], ['node_modules/', '第三方依赖'], ['.cache/', '本地缓存'],
  ['README.md', '项目介绍与运行指南', entries[0][3]], ['index.html', '浏览器版入口', entries[3][3]],
  ['package.json', '项目命令与依赖清单'], ['package-lock.json', '依赖版本锁定'], ['tsconfig.json', '类型检查配置'],
  ['vite.config.ts', '开发服务与构建配置'], ['.gitignore', '版本控制忽略规则'], ['LICENSE', '许可说明']
];
const checks = [
  ['目录与根文件', '列出 14 个一级目录和 8 个根文件，区分源码、资源和生成物。'],
  ['入口与用途', '标明项目介绍、玩法设计、代码和浏览器版的阅读入口。'],
  ['只读范围', '仅整理文件与路径说明。未修改项目文件，也未执行构建。']
];
const params = new URLSearchParams(location.search);
const isFrame = params.has('frame');
const validDesign = () => Number(location.hash.slice(1)) || 6;
const combined = () => design === 6;
const readingOffsets = new Map();
let design = 1, view = 0, revision = 2, selection = 'src/', openFolders = new Set(['src/']);
let changedOnly = false, activeChapter = 0, maximized = false, closed = false, timer;
const root = document.documentElement;
if (isFrame) root.classList.add('frame');
if (params.get('theme') === 'light') root.dataset.theme = 'light';

function icon(name, size = 16) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">${glyphs[name]}</svg>`;
}
function btn(action, text, cls = '', label = '', attrs = '') {
  return `<button type="button" class="${cls}" data-do="${action}" ${label ? `aria-label="${label}" title="${label}"` : ''} ${attrs}>${text}</button>`;
}
const ib = (action, name, label) => btn(action, icon(name, 17), 'icon', label);
const version = (n = revision) => `第 ${n} 版`;
const time = (n = revision) => n === 2 ? '22:18:11' : '21:46:02';
const historyButton = () => btn('history', `${icon('History')}历史交付 <span class="counter">2</span>`, 'quiet history', '查看两版交付');
const status = () => revision === 2 ? `<span class="status">${icon('CircleCheck', 15)} 已交付<span class="auto">无需本人验收</span></span>` : `<span class="status past">${icon('History', 15)}历史交付 · 只读</span>`;
const identity = () => `<span class="person">${avatar}公司 Codex</span><span class="model">${modelIcon}gpt-6.3-astra <span>· 思考强度 高</span></span>`;
const meta = () => `<div class="meta"><span class="project">${icon('Layers', 15)}SuperCards</span>${identity()}<time>2026/12/30 ${time()}</time></div>`;
const branch = () => `<span class="branch">${icon('GitBranch', 15)}main</span>${btn('copy:head', icon('GitCommitHorizontal', 16) + head.slice(0, 8) + icon('Copy', 13), 'hash', '复制完整提交号 ' + head)}`;
const scope = () => `<div class="scope">${btn('copy:path', icon('Folder', 16) + path, 'path', '复制项目路径')}${branch()}</div>`;
const title = () => `<h2>SuperCards 项目目录结构与用途说明${revision === 2 ? '<small>补充版</small>' : ''}</h2>`;
const intro = () => `<p>共整理 <b>14</b> 个一级目录和 <b>8</b> 个根文件。${revision === 2 ? '本次按当前工作树整理，包含尚未提交的本地内容。' : '以下按用途介绍项目结构。'}</p>`;
const note = '单独检出这一提交时，可能看不到下文标注的本地目录。';
const controls = () => `<div class="controls">${ib('maximize', maximized ? 'Minimize2' : 'Maximize2', maximized ? '还原窗口' : '放大窗口')}${ib('close', 'X', '关闭交付')}</div>`;
function toolbar() {
  $('#toolbar').innerHTML = `<div class="brand">${icon('Layers3', 20)}交付预览</div>
    <nav class="choices" aria-label="切换设计版本">${btn('design:6', '整合版', 'combined-choice', '章节导航、代码 Review 与版本对照', `aria-pressed="${combined()}"`)}
      ${concepts.map((name, i) => btn('design:' + (i + 1), `<em>0${i + 1}</em><span>${name}</span>`, '', name + ' · ' + features[i], `aria-pressed="${design === i + 1}"`)).join('')}</nav>
    <div class="tools">${ib('guide','Info','示例数据与快捷键')}${ib('theme', root.dataset.theme === 'dark' ? 'Sun' : 'Moon','切换深浅主题')}${btn('overview', icon('LayoutGrid') + '<span>总览</span>', 'overview', '并排查看五版')}</div>`;
}

// 小幅信息插图，沿等角网格绘制文件夹和文档。
function art() {
  return `<svg class="art" viewBox="0 0 230 128" fill="none" aria-hidden="true">
    <defs>
      <pattern id="grid" width="12" height="12" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r=".85" fill="currentColor" opacity=".45"/></pattern>
      <linearGradient id="cover" x1="0" y1="0" x2=".85" y2="1"><stop stop-color="currentColor" stop-opacity=".9"/><stop offset="1" stop-color="currentColor" stop-opacity=".16"/></linearGradient>
      <linearGradient id="paper" x1=".2" y1="0" x2=".7" y2="1"><stop stop-color="currentColor" stop-opacity=".8"/><stop offset="1" stop-color="currentColor" stop-opacity=".11"/></linearGradient>
    </defs>
    <path d="M0 0h230v128H0z" fill="url(#grid)" opacity=".65"/>
    <g stroke="currentColor" stroke-linejoin="round">
      <path d="m35 81 83-46 84 46-83 46zM55 81l63-35 64 35-63 35z" stroke-dasharray="3 4" opacity=".45"/>
      <path d="m58 77 59 31 62-33-61-30z" fill="currentColor" opacity=".09"/>
      <path d="M72 72V27q0-5 5-3l20 10 6 11 25 13q4 2 4 7v39Z" fill="url(#cover)"/>
      <path d="m81 75 5-48 42 22 10 15-5 38z" fill="var(--paper)"/>
      <path d="m88 78 10-62 39 20 10 18-9 49z" fill="var(--paper)"/>
      <path d="m88 78 10-62 39 20 10 18-9 49z" fill="url(#paper)"/>
      <path d="m137 36-2 12 12 6m-44-20 21 11m-22-4 28 15m-29-8 14 7"/>
      <path d="M72 72 88 48q2-3 6-1l52 28q4 2 2 6l-16 23Z" fill="var(--paper)"/>
      <path d="M72 72 88 48q2-3 6-1l52 28q4 2 2 6l-16 23Z" fill="url(#cover)"/>
      <path d="m105 72 13 7" stroke-width="3" stroke-linecap="round"/>
      <path d="M64 51 44 40H20m137 22 27-15h25M147 102l19 10h33" stroke-dasharray="3 3" opacity=".7"/>
      <g fill="var(--paper)"><circle cx="20" cy="40" r="3"/><circle cx="210" cy="47" r="3"/><circle cx="199" cy="112" r="3"/></g>
      <path d="M174 17v12m-6-6h12m-139 76v10m-5-5h10m158-33v8m-4-4h8" stroke-width="1.5"/>
    </g></svg>`;
}
function tab(i) {
  const [glyph, text] = i === 3 ? ['GitCompareArrows', '版本对照'] : views[i];
  const badge = i === 0 ? '<span class="counter">3 / 3</span>' : combined() && i === 1 ? '<span class="review-label">Review</span>' : '';
  return btn('tab:' + i, icon(glyph, 17) + text + badge, 'tab', '', `role="tab" id="t${i}" tabindex="${i === view ? 0 : -1}" aria-selected="${i === view}" aria-controls="content"`);
}
const tabOrder = () => combined() ? [0,1,3,2] : [0,1,2];
const tabs = () => `<div class="tabs" role="tablist" aria-label="交付内容">${tabOrder().map(tab).join('')}</div>`;
const comparing = () => view === 3 || (design === 5 && revision === 2 && !view);
function header() {
  return `<header class="head"><div class="hgroup"><h1>${task}</h1>${btn('history',version() + icon('ChevronDown',13),'rev','选择交付版本')}${status()}</div>${controls()}${meta()}</header>
    <div class="bar">${tabs()}${(design === 2 || combined()) && !view ? btn('chapters', icon('List') + '目录','mobile-toc') : ''}${comparing() ? btn('filter',`<span class="toggle"></span>仅看差异`, 'filter', '', `aria-pressed="${changedOnly}"`) : historyButton()}</div>`;
}
function footer() {
  if (combined() && view === 1 && !review.basis) return reviewFooter();
  return `<footer><div class="footnote">${icon('LockKeyhole',14)}${revision === 2 ? '本版交付记录只读' : '正在查看历史交付'}</div>
    ${comparing() ? historyButton() : ''}
    <div class="actions">${btn('copy:document', icon('Copy') + '复制正文', 'quiet copydoc')}
    ${revision === 2 ? btn('resume', '继续任务' + icon('ArrowUpRight',16),'primary') : btn('rev:2','查看最新版本' + icon('ArrowRight'),'primary')}</div></footer>`;
}
function shortcuts(list = false) {
  return `<div class="links ${list ? 'list' : ''}">${entries.slice(0, revision === 2 ? 4 : 3).map(([file, desc, sym], i) => btn('entry:' + i, `<i>${icon(sym,18)}</i><span><strong>${file}</strong><small>${desc}</small></span>${icon('ArrowUpRight',14)}`, 'entry')).join('')}</div>`;
}
function fileIcon(name) {
  if (name.endsWith('/')) return `<span class="folder">${icon(openFolders.has(name) ? 'FolderOpen' : 'Folder',17)}</span>`;
  return name.endsWith('.ts') ? '<span class="ts">TS</span>' : `<span class="file">${icon(name.endsWith('.json') ? 'FileJson' : name.endsWith('.html') ? 'CodeXml' : 'FileText',16)}</span>`;
}
function tree(compact = false, items = files, level = 0) {
  return items.map(([name, desc, , children]) => {
    const expand = children && openFolders.has(name);
    const marker = children ? icon(expand ? 'ChevronDown' : 'ChevronRight', 14) : '<span class="spacer"></span>';
    const line = compact ? `<div class="file-line ${selection === name ? 'chosen' : ''}" style="--depth:${level}">${children ? btn('toggle:' + name, marker, 'expander', (expand ? '收起 ' : '展开 ') + name, `aria-expanded="${!!expand}"`) : marker}${btn('item:' + name, fileIcon(name) + name,'node','', selection === name ? 'aria-current="true"' : '')}</div>` :
      btn((children ? 'toggle:' : 'item:') + name, `<span class="filename" style="--depth:${level}">${marker}${fileIcon(name)}${name}</span><span class="purpose">${desc}</span>`,'file-row','', children ? `aria-expanded="${!!expand}"` : '');
    return line + (expand ? `<div class="children">${tree(compact, children, level + 1)}</div>` : '');
  }).join('');
}
function table() {
  return `<div class="table"><div class="table-head"><span>${icon('FolderTree')} SuperCards/</span>${btn('copy:tree',icon('Copy',14) + '复制目录','quiet')}</div><div class="tree">${tree()}</div></div>`;
}
const modules = '<p><code>app/</code> 保留跨场景的玩家会话和阵容，<code>core/</code> 负责场景切换与资源管理。界面逻辑集中在 <code>ui/</code>。</p>';
const buildNote = '<p>从 <code>index.html</code> 打开浏览器版，保留同级的 <code>dist/</code>。若要重新构建，请先核对 README.md 中的开发环境说明。</p>';
function extra() {
  return `<h3>核心模块</h3>${modules}<h3>构建与运行</h3>${buildNote}`;
}
function reader() {
  return `<article class="doc"><div class="hero"><div>${title()}${scope()}${intro()}</div>${art()}</div>
    <h3>从哪里开始</h3>${shortcuts()}
    <h3>目录总览</h3>${table()}${extra()}${revision === 2 ? `<aside class="note">${icon('Info')}${note}</aside>` : ''}</article>`;
}
function contents() {
  return `<nav class="toc" aria-label="正文章节">${chapters.map((text,i) => btn('chapter:' + i, `<em>0${i+1}</em>${text}`, '', '', `aria-current="${activeChapter === i ? 'location' : 'false'}"`)).join('')}</nav>`;
}
function book() {
  const sections = [
    scope() + intro() + (revision === 2 ? `<blockquote>${note}</blockquote>` : ''),
    shortcuts(true), table(), modules, buildNote
  ];
  return `<div class="book"><aside class="index"><div class="booklabel">${icon('BookOpen', 18)}文档目录</div>${contents()}
    <div class="type-tools">正文字号<div>${btn('font:-1','A−','','减小字号')}<output id="size">${fontSize}</output>${btn('font:1','A+','','增大字号')}</div></div></aside>
    <article class="scroll text-page" tabindex="0"><div class="paper" style="--size:${fontSize / 16}rem">${title()}
    ${sections.map((html, i) => `<section data-chapter="${i}"><h3><em>0${i + 1}</em>${chapters[i]}</h3>${html}</section>`).join('')}</div></article></div>`;
}
const allItems = files.flatMap(item => [item, ...(item[3] || [])]);
const filePath = name => (files.find(file => file[3]?.some(sub => sub[0] === name))?.[0] || '') + name;
function fileDetails(name) {
  const [, desc, text, children] = allItems.find(row => row[0] === name);
  const folder = name.endsWith('/');
  return `<div class="file-info"><div class="file-top"><div><div class="kind">${folder ? '目录说明' : '文件说明'}</div>
    <h2>${name}</h2><b>${desc}</b></div>${folder ? art() : icon('FileCode2',66)}</div>
    ${text ? `<p>${text}</p>` : ''}${children ? `<h3>目录内容 <small>${children.length}</small></h3>
    <div class="subfiles">${children.map(([child, purpose]) => btn('item:' + child, `<span>${fileIcon(child)}${child}</span><small>${purpose}</small>${icon('ChevronRight',15)}`)).join('')}</div>` : ''}
    <div class="scope">${btn('copy:file',icon('Copy',15) + '复制相对路径','quiet') }${branch()}</div></div>`;
}
function explorer() {
  return `<div class="explore"><aside class="file-pane"><div class="tree-head"><b>${icon('FolderTree')} SuperCards</b>${ib('fold', 'FoldVertical', '收起所有目录')}</div><div class="scroll tree" tabindex="0">${tree(true)}</div></aside>
    <section class="details"><div class="crumbs">${btn('files',icon('PanelLeft',16) + '目录', 'mobile-files')}${btn('summary', 'SuperCards', 'root-link', '阅读完整交付正文')}${icon('ChevronRight',14)}
    ${filePath(selection) !== selection ? btn('item:' + filePath(selection).split('/')[0] + '/',filePath(selection).split('/')[0]) + icon('ChevronRight',14) : ''}<b>${selection}</b>
    ${btn('summary', icon('BookOpen') + '<span>阅读正文</span>','quiet full-text','阅读完整交付正文')}</div>
    <div class="scroll detail-body" tabindex="0">${fileDetails(selection)}</div></section></div>`;
}
function evidence() {
  return `<div class="evidence">${checks.map(([name,detail], i) => `<details ${i === 0 ? 'open' : ''}><summary>${icon('CircleCheck',17)}${name}${icon('ChevronDown',15)}</summary><p>${detail}</p></details>`).join('')}</div>`;
}
function audit() {
  return `<div class="audit"><article class="scroll report" tabindex="0">
    <span class="kicker">${icon('FileText')}交付正文</span>${title()}${intro()}${scope()}
    <h3>从哪里开始</h3>${shortcuts()}<h3>目录总览</h3>${table()}${extra()}</article>
    <aside class="scroll proof" tabindex="0"><div class="proof-head"><div><h3>交付检查</h3><span>全部通过</span></div><div class="ring" aria-label="通过 3 项，共 3 项">3<small>/ 3</small></div></div>
    ${evidence()}<div class="limit"><b>${icon('Info',16)}阅读提示</b><p>${revision === 2 ? note : '此处保留的是初版目录说明。'}</p></div>
    ${btn('tab:2', '查看验证记录' + icon('ArrowRight',15),'records')}</aside></div>`;
}
function compare() {
  return `<div class="comparison"><div class="diff-heads">${[1,2].map(n => `<div><strong>${icon(n===1?'History':'FileCheck2',17)}${version(n)}</strong>
    <span>${n === 1 ? '初稿' : '最新'}</span><time>${time(n)}</time>${btn('read:' + n, '单独查看' + icon('ArrowUpRight',14),'quiet')}</div>`).join('')}</div>
    <div class="scroll diff" tabindex="0">${diffRows().filter(([type]) => !changedOnly || type !== 'same').map(([type,left,right]) => `<div class="pair ${type}">${[left, right ?? left].map((body,i) => `<div class="cell ${body ? '' : 'gap'}" data-version="${i+1}">${body && type !== 'same' ? `<span class="sign">${i ? '+' : '−'}</span>` : ''}${body}</div>`).join('')}</div>`).join('')}</div></div>`;
}
function diffRows() {
  return [
    ['same', '<h2>SuperCards 项目目录结构与用途说明</h2>'],
    ['same', '<h3>阅读范围</h3>'],
    ['edit', '按 <code>main</code> 分支整理项目目录。', '按 <code>main</code> 分支的当前工作树整理，包含本地未提交内容。'],
    ['add', '', note],
    ['same', '<h3>从哪里开始</h3>'],
    ['same', '先读 <code>README.md</code>，再通过知识库索引查看玩法与设计。'],
    ['edit', '从 <code>src/</code> 了解游戏实现。', '从 <code>src/main.ts</code> 跟读游戏初始化流程。'],
    ['add', '', '从 <code>index.html</code> 打开浏览器版，需保留同级的 <code>dist/</code>。'],
    ['same', '<h3>目录总览</h3>'],
    ['same', '共 14 个一级目录和 8 个根文件。'],
    ...allItems.map(([name, desc]) => ['same', `<div class="diff-file">${fileIcon(name)}<code>${name}</code>${desc}</div>`])
  ];
}
function source() {
  return `<article class="secondary"><div class="kicker">${icon('GitBranch')} 代码依据</div><h2>只读整理，未修改项目文件</h2>
    ${scope()}<p>本次交付为目录说明，没有可供比较的代码改动。${revision === 2 ? note : ''}</p>
    <h3>正文引用</h3>${shortcuts(true)}<h3>交付目录</h3>${table()}</article>`;
}
function logs() {
  return `<article class="secondary"><div class="kicker">${icon('Activity')}诊断与日志</div>
    <h2>验证记录 <small>3 / 3</small></h2><p>仅核对目录说明和文件入口，未启动游戏或运行测试。</p>
    ${evidence()}<h3>提交记录</h3>${meta()}${scope()}<div class="note">${icon('Info')} 检查明细为设计示例，不代表实际运行结果。</div></article>`;
}
let fontSize = 16;
function render(focus, restore = false) {
  for (const pane of $$('[data-position]',shell)) readingOffsets.set(pane.dataset.position,pane.scrollTop);
  const offsets = restore ? ['.file-pane .tree', '#content', '.text-page', '.report', '.proof'].map(key => [key,$(key)?.scrollTop || 0]) : [];
  root.dataset.design = design;
  root.classList.toggle('wide', maximized && !closed);
  toolbar();
  shell.className = closed ? 'closed' : 'window';
  if (closed) {
    shell.innerHTML = btn('reopen', icon('FileText') + '重新查看交付', 'primary');
    return $('.primary',shell).focus();
  }
  const layout = [reader, book, explorer, audit, revision === 2 ? compare : reader, book][design - 1];
  const body = [layout, combined() ? reviewPane : source, logs, compare][view]();
  const full = (view === 0 && layout !== reader) || view === 3 || (combined() && view === 1);
  shell.innerHTML = `${header()}<section id="content" class="${full ? 'full' : 'scroll'}" role="tabpanel" aria-labelledby="t${view}" ${full ? '' : 'tabindex="0"'}>${body}</section>${footer()}`;
  for (const [key,offset] of offsets) if ($(key)) $(key).scrollTop = offset;
  if (combined()) {
    const pane = $('.text-page, .code-scroll, .diff, .basis-scroll',shell);
    if (pane) {
      pane.dataset.position = view === 1 ? `review-${review.basis ? 'basis' : review.file}` : view === 3 ? `compare-${changedOnly}` : `book-${revision}`;
      pane.scrollTop = readingOffsets.get(pane.dataset.position) || 0;
    }
  }
  if ($('.text-page')) {
    const page = $('.text-page');
    const sections = $$('[data-chapter]');
    const sync = () => {
      const end = page.scrollHeight - page.clientHeight - page.scrollTop < 2;
      activeChapter = end ? chapters.length - 1 : Math.max(0, sections.findLastIndex(s => s.offsetTop <= page.scrollTop + 45));
      $$('.index .toc button').forEach((el,i) => el.setAttribute('aria-current', i === activeChapter ? 'location' : 'false'));
    };
    page.addEventListener('scroll', sync, {passive:true});
    sync();
  }
  if (focus) actionElement(focus)?.focus({preventScroll:restore});
}
const actionElement = key => $(`[data-do="${key}"]`);
function show(title, html, kind = '') {
  popup.className = kind;
  popup.innerHTML = `<header><h2 id="caption">${title}</h2>${ib('dismiss','X','关闭浮层')}</header><div class="inside">${html}</div>`;
  if (!popup.open) popup.showModal();
  else $('button', popup).focus();
}
function overview() {
  const theme = root.dataset.theme;
  const mosaic = concepts.map((name,i) => `<button class="tile" data-do="design:${i + 1}" aria-label="${name}"><div class="preview"><iframe src="?frame=1&amp;theme=${theme}#${i+1}" inert tabindex="-1" aria-hidden="true" title="${name}缩略图"></iframe></div>
    <div class="legend"><em>0${i+1}</em><b>${name}</b><span>${features[i]}</span>${icon('ArrowUpRight')}</div></button>`).join('');
  show('五版对照', `<div class="mosaic">${mosaic}<div class="guide-card"><b>选择方案查看交互</b><p>按数字键 1 至 5 随时切换，按 T 切换主题。</p><p>历史版本、检查明细及截图外的内容为示例。</p></div></div>`, 'all');
}
function notify(text) {
  const toast = $('#toast');
  clearTimeout(timer);
  toast.textContent = text;
  toast.classList.add('on');
  timer = setTimeout(() => toast.classList.remove('on'), 1800);
}
function directory(items = files, level = 0) {
  return items.map(([name,desc,,children]) => '    '.repeat(level) + name + '  ' + desc + (children ? '\n' + directory(children,level + 1) : '')).join('\n');
}
async function copy(what) {
  const tree = 'SuperCards/\n' + directory(files,1);
  const values = {head, path, tree, file: filePath(selection),
    document: ['SuperCards 项目目录结构与用途说明' + (revision === 2 ? '（补充版）' : ''), path, 'main · ' + head,
    revision === 2 ? '按当前工作树整理，包含本地未提交内容。' + note : '', '从哪里开始', ...entries.slice(0, revision === 2 ? 4 : 3).map(([name,desc]) => desc + '  ' + name),
    '目录总览', tree, extra().replaceAll('</h3>','\n').replaceAll('</p>','\n').replace(/<[^>]*>/g,'')].join('\n')};
  try {
    await navigator.clipboard.writeText(values[what]);
    if (popup.open) {
      if (!$('[role=status]', popup)) $('.inside',popup).insertAdjacentHTML('beforeend','<p role="status">已复制</p>');
    }
    else notify('已复制到剪贴板');
  } catch { show('手动复制', `<textarea readonly aria-label="复制内容"></textarea>`); $('textarea').value = values[what]; $('textarea').select(); }
}
function changeDesign(n, initial = false) {
  design = n === 6 || concepts[n - 1] ? n : 6;
  popup.close();
  if (!isFrame) history.replaceState(null,'','#' + design);
  revision = 2;
  changedOnly = closed = false;
  activeChapter = view = 0;
  selection = 'src/';
  openFolders = new Set(['src/']);
  render(initial ? null : 'design:' + design);
}
function run(action) {
  const [what, key] = action.split(':');
  if (what.startsWith('rv-')) return reviewAction(what, key);
  switch (what) {
    case 'design': return changeDesign(+key);
    case 'theme':
      root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
      toolbar();
      return actionElement('theme').focus();
    case 'overview': return overview();
    case 'guide': return show('关于预览', `<p>根据截图中的交付弹窗设计。第 1 版、检查明细、目录补充内容和版本差异均为示例，未连接项目或会话。</p>
      <p>数字键 1 至 5 切换原方案，6 返回整合版。T 切换深浅主题，Esc 关闭当前窗口。交付选项卡支持左右方向键。</p>`);
    case 'dismiss': return popup.close();
    case 'maximize': maximized = !maximized; root.classList.toggle('wide', maximized); $('.controls').outerHTML = controls(); return actionElement('maximize').focus();
    case 'close': closed = true; return render();
    case 'reopen': closed = false; return render('tab:' + view);
    case 'tab': view = +key; return render(action);
    case 'history': return show('历史交付', `<div class="versions">${[2,1].map(n => btn('rev:' + n,
      `<span>${icon(n===2?'FileCheck2':'History',18)}${version(n)} · ${n===2?'补充版':'初稿'}<small>2026/12/30 ${time(n)}</small></span>${revision===n ? icon('Check') : icon('ChevronRight')}`,'','',`aria-pressed="${revision===n}"`)).join('')}</div>
      ${combined() ? btn('rv-compare', icon('GitCompareArrows') + '对照第 1 版与第 2 版', 'primary compare-history') : ''}<p class="muted">仅用于演示版本切换，旧版内容为示例。</p>`);
    case 'rev':
      popup.close(); revision = +key; view = 0; changedOnly = false;
      return render('tab:0');
    case 'copy': return copy(key);
    case 'resume': return show('继续任务 · 会话预览', `<p class="muted">SuperCards　/　原任务会话</p><h3>${task}</h3><div class="meta">${identity()}</div>
      <label for="draft">补充要求</label><textarea id="draft" placeholder="在原会话继续讨论…" autofocus></textarea><p class="muted">这是设计预览，离开后草稿不保留，也不会发送消息。</p>`);
    case 'filter': changedOnly = !changedOnly; return render('filter');
    case 'read': {
      const current = revision; revision = +key;
      show(version() + ' · 交付正文', reader(), 'reading'); revision = current; return;
    }
    case 'summary': return show('交付正文',reader(),'reading');
    case 'entry': {
      const [name, description, glyph, text] = entries[+key];
      return show(name, `<h3>${icon(glyph,19)} ${description}</h3><p>${text}</p><p class="muted">文件入口示例，未读取本地文件。</p>`);
    }
    case 'files': return show('选择目录或文件', `<div class="tree">${tree(true)}</div>`);
    case 'fold': openFolders.clear(); break;
    case 'toggle':
      if (openFolders.has(key)) openFolders.delete(key); else openFolders.add(key);
      if (popup.open) {
        const container = $('.inside .tree');
        container.innerHTML = tree(!popup.classList.contains('reading'));
        $(`[data-do="${action}"]`,container)?.focus({preventScroll:true}); return;
      }
      break;
    case 'item':
      if (design === 3 && !view) {
        popup.close(); selection = key;
        if (filePath(key) !== key) openFolders.add(filePath(key).split('/')[0] + '/');
        if (allItems.find(row => row[0] === key)[3]) openFolders.add(key);
        render('item:' + key, true);
        $('.file-pane .chosen')?.scrollIntoView({block:'nearest'}); return;
      }
      selection = key;
      return show('用途说明',fileDetails(key),'reading');
    case 'font':
      fontSize = Math.max(14,Math.min(22, fontSize + Number(key)));
      $('.paper').style.setProperty('--size', (fontSize / 16) + 'rem'); $('#size').value = fontSize; return;
    case 'chapters': return show('文档目录', contents());
    case 'chapter': {
      popup.close();
      const section = $(`[data-chapter="${key}"]`);
      $('.text-page').scrollTo({top: section.offsetTop - 24,behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'});
      return;
    }
  }
  render(action, true);
}
popup.addEventListener('close', () => {
  // 释放总览里的五个页面，防止隐藏的文件树影响下一次定位。
  if (!popup.open) popup.replaceChildren();
});
document.addEventListener('click', e => {
  const button = e.target.closest('[data-do]');
  if (button) run(button.dataset.do);
  if (e.target === popup) {
    const {top,left,bottom,right} = popup.getBoundingClientRect();
    if (e.clientX < left || e.clientX > right || e.clientY < top || e.clientY > bottom) popup.close();
  }
});
document.addEventListener('keydown', e => {
  if (e.altKey || e.ctrlKey || e.metaKey || isFrame) return;
  if (popup.open && !popup.classList.contains('all')) return;
  if (/^[1-6]$/.test(e.key)) return changeDesign(Number(e.key));
  if (e.key.toLowerCase() === 't') {
    run('theme');
    if (popup.open) overview();
    return;
  }
  if (popup.open) return;
  if (e.key === 'Escape' && !closed) return run(maximized ? 'maximize' : 'close');
  if (!e.target.matches('[role=tab]')) return;
  const order = tabOrder(), index = order.indexOf(view);
  const next = {ArrowRight:order[(index+1)%order.length],ArrowLeft:order[(index+order.length-1)%order.length],Home:0,End:order.at(-1)}[e.key];
  if (next !== undefined) { e.preventDefault(); run('tab:' + next); }
});
document.addEventListener('error', e => {
  if (e.target.matches?.('.bot-avatar img')) e.target.parentElement.innerHTML = '<span class="bot-avatar-face"></span>';
}, true);
window.addEventListener('hashchange', () => changeDesign(validDesign()));
if (!isFrame) {
  $('.workbench').innerHTML = `<div class="worktop">${icon('Layers3',22)} AMO Studio <span>任务看板　 /　 SuperCards</span></div>
    <div class="sidebar">${['LayoutDashboard','MessageSquareText','Folder','Clock3','Settings2'].map(name=>icon(name,21)).join('')}</div>
    ${['待办','进行中','待验收','已完成'].map((column,i)=>`<div class="column"><b>${column}</b>${Array.from({length:5},(_,n)=>`<div style="--lines:${(n+i)%3}"><i></i><i></i><i></i></div>`).join('')}</div>`).join('')}`;
}
changeDesign(validDesign(), true);
