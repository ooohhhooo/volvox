/* Volvox · 主程序 · 模式切换、顶栏额度、浮层预览、⌘P / ⌘K、菜单命令、外观
 * 从 app.js 拆出来的一段（2026-12-07 结构整理，代码原样搬过来）。加载顺序和注意事项见 app.js 开头。
 */
'use strict';

/* ---------------- 模式 ---------------- */
function setMode(m, quiet) {
  S.mode = m;
  $$('#modes button').forEach(b => b.classList.toggle('on', b.dataset.mode === m));
  $$('.mode').forEach(s => s.classList.toggle('on', s.id === 'mode-' + m));
  if (m === 'tasks') mountTasks();
  bigscreenPause(m !== 'tasks');
  if (m === 'quota') QuotaView.mount($('#mode-quota'));
  if (m === 'toolbox') Toolbox.mount($('#mode-toolbox'));
  if (m === 'hot') Hot.mount($('#mode-hot'));
  if (m === 'work') requestAnimationFrame(() => TermView.fitAll());
  if (!quiet) save();
  reportNoDrag();
}

/* ---------------- 顶栏额度 ---------------- */
/* 顶栏中间：实时遥测条——谁在干什么；有事等你时变琥珀 */
function renderPills() { return Inbox.pill(); }
function resetIn(t) {
  if (!t) return '';
  const d = t - Date.now() / 1000;
  if (d <= 0) return '即将重置';
  if (d < 3600) return Math.ceil(d / 60) + ' 分后';
  if (d < 86400) return Math.round(d / 3600) + ' 时后';
  return '周' + '日一二三四五六'[new Date(t * 1000).getDay()];
}
function renderQuota() {
  const el = $('#quota');
  const rows = [];
  for (const a of ['claude', 'codex', 'gemini', 'grokbuild']) {
    const q = S.quota[a];
    const ws = (q?.windows || []).filter(x => x.minutes);
    if (!ws.length) continue;
    const tight = ws.slice().sort((x, y) => y.used - x.used)[0];
    rows.push({ a, left: Math.max(0, Math.round(100 - tight.used)), tight, q });
  }
  if (!rows.length) { el.replaceChildren(); return; }
  const worst = rows.slice().sort((x, y) => x.left - y.left)[0];
  const lvl = n => n < 20 ? 'bad' : n < 40 ? 'warn' : 'ok';
  const sig = JSON.stringify(rows.map(r => [r.a, r.left, resetIn(r.tight.resets)]));
  if (el._sig === sig) return;
  el._sig = sig;
  el.replaceChildren(h('button', { class: 'qz ' + lvl(worst.left), style: { '--brand': AGENTS[worst.a].color, '--p': worst.left + '%' }, onclick: () => setMode('quota') },
    h('span', { class: 'qz-ring' }),
    h('span', { class: 'qz-t' }, h('b', {}, AGENTS[worst.a].name + ' ' + worst.left + '%'), h('em', {}, resetIn(worst.tight.resets))),
    h('span', { class: 'qz-dots' }, ...rows.map(r => h('i', { class: lvl(r.left), style: { '--brand': AGENTS[r.a].color } }))),
    h('div', { class: 'qz-pop' }, h('div', { class: 'qz-h' }, '额度 · 剩下多少', h('em', {}, '⌘3 看详细')),
      ...rows.map(r => h('div', { class: 'qz-row ' + lvl(r.left) }, logoImg(r.a, 'logo sm'), h('span', {}, AGENTS[r.a].name),
        h('span', { class: 'qz-bar' }, h('i', { style: { width: r.left + '%', background: AGENTS[r.a].color } })), h('b', {}, r.left + '%'), h('em', {}, r.tight.label + ' · ' + resetIn(r.tight.resets)))),
      S.quota.chatcut?.extra?.available_value ? h('div', { class: 'qz-row' }, logoImg('chatcut', 'logo sm'), h('span', {}, 'ChatCut'), h('span', { class: 'qz-bar' }), h('b', {}, Math.round(+S.quota.chatcut.extra.available_value)), h('em', {}, '积分')) : null,
      (() => {   // 豆包语音：剩多少字（四个角色的声音用它）
        const x = S.quota.doubao?.extra; if (!x?.total_value) return null;
        const left = Math.round(+x.available_value / Math.max(1, +x.total_value) * 100);
        return h('div', { class: 'qz-row ' + lvl(left), title: x.login || x.balance }, logoImg('doubao', 'logo sm'), h('span', {}, '豆包语音'),
          h('span', { class: 'qz-bar' }, h('i', { style: { width: left + '%', background: AGENTS.doubao.color } })), h('b', {}, (+x.available_value / 1e4).toFixed(1)), h('em', {}, '万字' + (x.estimate ? ' · 估算' : '')));
      })())));
}

/* ---------------- ⌘P 快速打开 / ⌘K 切项目 ---------------- */
/* ---------------- 浮层预览（任务页右侧产出库里点文件时用） ----------------
 * 像访达的「快速查看」：浮在对话区上面，布局一点不动；右边产出库一直露着，点别的文件直接换内容。
 * × / Esc / 点浮层外面的空白 → 收起；「放进格子」才固定成一格。 */
const Peek = {
  path: null, el: null,
  // 停在工作区右侧，约一半宽；左边的对话格让出位置（body.peek-open 给工作区加右边距），不盖住对话
  host() {
    // 项目首页（还没进任务）时 #grid 是 0 宽：以前浮层按它算位置，整个跑到屏幕左边外面去了。取看得见的那个
    const el = S.atHub || S.atDirect ? $('.hub-page') : $('#grid');
    return el && el.getBoundingClientRect().width > 50 ? el : $('#main');
  },
  width() {
    const g = this.host()?.getBoundingClientRect();
    const W = g?.width || innerWidth;
    // 拖过左边缘就按拖的宽度（记在本机）；对话那边至少留 360
    let saved = 0; try { saved = +localStorage.getItem('volvox.peekW') || 0; } catch (e) {}
    if (saved) return Math.round(Math.min(W - 360, Math.max(380, saved)));
    return Math.round(Math.min(900, Math.max(440, W * (W < 1000 ? 0.6 : 0.52))));
  },
  // 左边缘拖动改宽度；双击回默认
  grip(frame) {
    const g = h('div', { class: 'pv-grip', title: '拖动改宽度 · 双击回默认宽度' });
    g.addEventListener('dblclick', () => { try { localStorage.removeItem('volvox.peekW'); } catch (e) {} this.resize(); });
    g.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.preventDefault(); g.setPointerCapture(e.pointerId); document.body.classList.add('pv-resizing');
      const R = (this.host()?.getBoundingClientRect().right ?? innerWidth);
      const mv = ev => { try { localStorage.setItem('volvox.peekW', Math.round(R - ev.clientX)); } catch (er) {} this.resize(); };
      const up = () => { g.removeEventListener('pointermove', mv); g.removeEventListener('pointerup', up); document.body.classList.remove('pv-resizing'); requestAnimationFrame(() => TermView.fitAll()); };
      g.addEventListener('pointermove', mv); g.addEventListener('pointerup', up);
    });
    return g;
  },
  resize() {
    if (!this.frame) return;
    document.body.style.setProperty('--peek-w', this.width() + 'px');
    Object.assign(this.frame.style, this.box());
  },
  box() {
    const host = this.host(), g = host?.getBoundingClientRect();
    const pw = parseFloat(document.body.style.getPropertyValue('--peek-w')) || this.width();
    const R = (g?.right ?? innerWidth) - 8, T = (g?.top ?? 60) + 8, B = (g?.bottom ?? innerHeight) - 8;
    return { left: (R - pw + 8) + 'px', top: T + 'px', width: (pw - 8) + 'px', height: Math.max(240, B - T) + 'px' };
  },
  open(path) {
    if (!path) return;
    if (this.el && this.path === path) return;
    this.close(true);
    const box = this.box();
    const body = h('div', { class: 'pane-body' });
    const frame = h('div', { class: 'pane pv-frame pv-float', style: box },
      h('div', { class: 'pane-head' }, h('span', { class: 'ph-icon' }, Viewers.iconFor(path)), h('b', { class: 'ph-title', title: path }, base(path)),
        h('span', { class: 'ph-sub' }, relRoot(dirOf(path))),
        (() => {   // 右侧产出库被浮层占了位置：这里能直接换着看这个任务的其他产出
          const t = TM.get(S.cur[S.project]);
          const outs = t ? TaskPage.outputs(t).slice(0, 40) : [];
          if (outs.length < 2) return null;
          return h('select', { class: 'pv-switch', title: '换着看这个任务的其他产出', onchange: e => { if (e.target.value) this.open(e.target.value); } },
            h('option', { value: '' }, `产出库（${outs.length}）`), ...outs.map(f => h('option', { value: f.path, selected: f.path === path }, base(f.path))));
        })(),
        h('button', { class: 'ph-btn pv-dock', title: '固定成一格，和对话并排一直看着', onclick: () => this.dock() }, '放进格子'),
        h('button', { class: 'ph-btn ph-pin' + (Refs.has(path) ? ' on' : ''), title: '钉成参考：在所有项目的任务页右侧栏都能一键打开', onclick: e => { Refs.toggle(path); e.currentTarget.classList.toggle('on', Refs.has(path)); } }, icon('pin')),
        h('button', { class: 'ph-btn', title: '在访达中显示', onclick: () => native('reveal', { path }) }, icon('reveal')),
        h('button', { class: 'ph-btn', title: '收起（Esc）', onclick: () => this.close() }, icon('x'))),
      body);
    document.body.style.setProperty('--peek-w', this.width() + 'px');
    document.body.classList.add('peek-open');
    Object.assign(frame.style, this.box());
    frame.append(this.grip(frame));
    const cb = typeof Coach !== 'undefined' ? Coach.peekBar(path, () => this.close()) : null;
    if (cb) frame.append(cb);
    document.body.append(frame);
    requestAnimationFrame(() => TermView.fitAll());
    Viewers.mount({ kind: 'view', viewer: Viewers.pick(path), path }, body, { id: 'peek', project: S.project, frame });
    this.el = [frame]; this.frame = frame; this.path = path;
    this.esc = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.close(); } };
    this.fit = () => { document.body.style.setProperty('--peek-w', this.width() + 'px'); const b = this.box(); this.el?.forEach(x => Object.assign(x.style, b)); };
    // 和对话并排：点对话、打字都不收起；只有 Esc、× 或者去了别的任务 / 项目才收起
    document.addEventListener('keydown', this.esc, true);
    window.addEventListener('resize', this.fit);
    TaskRail.refresh();
    if (typeof Coach !== 'undefined') Coach.sync();
  },
  close(silent) {
    if (!this.el) return;
    this.frame._dispose?.();
    this.el.forEach(x => x.remove());
    this.el = null; this.path = null;
    document.removeEventListener('keydown', this.esc, true);
    document.body.classList.remove('peek-open');
    requestAnimationFrame(() => TermView.fitAll());
    window.removeEventListener('resize', this.fit);
    if (!silent) TaskRail.refresh();
    if (typeof Coach !== 'undefined') Coach.sync();
  },
  dock() { const p = this.path; this.close(true); openFile(p); },
};

const Quick = {
  close() { $('#overlay').classList.remove('on'); $('#overlay').replaceChildren(); if (S.mode === 'work') { const w = W(); if (w?.panes[w.focus]?.kind === 'term') TermView.focus(w.panes[w.focus].term); } },
  // empty(q)：一条结果都没有时在列表里写什么（文字或节点）；不给就留空
  shell(placeholder, onInput, onPick, empty) {
    const ov = $('#overlay');
    const input = h('input', { class: 'q-input', placeholder, spellcheck: 'false' });
    const list = h('div', { class: 'q-list' });
    const count = h('span', { class: 'q-count' });
    let items = [], sel = 0;
    const draw = () => {
      count.textContent = input.value.trim() ? items.length + ' 个结果' : '';
      const words = input.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const mark = el => { if (!words.length || !el || el.nodeType !== 1 || !el.classList.contains('qi-name')) return el; const t = el.textContent; const re = new RegExp('(' + words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'ig'); el.innerHTML = esc(t).replace(re, '<mark>$1</mark>'); return el; };
      for (const it of items) it.view.forEach(mark);
      list.replaceChildren(...items.map((it, i) => {
        const row = h('div', { class: 'q-item' + (i === sel ? ' sel' : ''), onclick: () => { onPick(it); } }, ...it.view);
        return row;
      }));
      if (!items.length && empty) list.replaceChildren(h('div', { style: { padding: '26px 18px', textAlign: 'center', font: '500 12.5px/1.8 var(--sans)', color: 'var(--ink-3)' } }, empty(input.value.trim())));   // 空着像坏了：说清为什么没有、接下来怎么做
      list.children[sel]?.scrollIntoView({ block: 'nearest' });
    };
    let timer;
    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(async () => { items = await onInput(input.value); sel = 0; draw(); }, 90); });
    input.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') { sel = Math.min(items.length - 1, sel + 1); draw(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { sel = Math.max(0, sel - 1); draw(); e.preventDefault(); }
      else if (e.key === 'Enter' && items[sel]) { onPick(items[sel], e); e.preventDefault(); }
      else if (e.key === 'Escape') this.close();
    });
    ov.replaceChildren(h('div', { class: 'q-box' }, h('div', { class: 'q-head' }, icon('search'), input, count), list,
      h('div', { class: 'q-foot' }, h('span', {}, h('kbd', {}, '↵'), '打开'), h('span', {}, h('kbd', {}, '⌘↵'), '发给终端'), h('span', {}, h('kbd', {}, '↑↓'), '选择'), h('span', {}, h('kbd', {}, 'Esc'), '关闭'))),
      h('div', { class: 'q-bg', onclick: () => this.close() }));
    ov.classList.add('on');
    setTimeout(() => input.focus(), 10);
    onInput('').then(r => { items = r; draw(); });
  },
  open() {
    const scope = S.project;
    this.shell('找文件：输入名字或文件夹（空格分开多个词）', async q => {
      if (!q.trim()) {
        return (S.recent || []).slice(0, 12).map(p => ({ path: p, view: [h('span', { class: 'qi-ic' }, Viewers.iconFor(p)), h('span', { class: 'qi-name' }, base(p)), h('span', { class: 'qi-dir' }, relRoot(dirOf(p))), h('em', {}, '最近')] }));
      }
      const r = await api('/api/ws/search?q=' + encodeURIComponent(q));
      return r.results.map(f => ({ path: f.path, view: [h('span', { class: 'qi-ic' }, Viewers.iconFor(f.path)), h('span', { class: 'qi-name' }, f.name),
        h('span', { class: 'qi-dir' }, relRoot(dirOf(f.path))), h('em', {}, (f.project === scope ? '本项目 · ' : '') + ago(f.mtime))] }));
    }, (it, e) => { this.close(); if (e?.metaKey) sendToTerminal('@' + it.path + ' '); else openFile(it.path); },
    q => q ? '没找到这个名字的文件。换个词，或者只输名字的一部分试试。'
      : !S.projects.length ? [h('div', {}, '还没有项目，所以还没有文件可找。先新建一个项目，再回来按名字找文件。'), h('button', { class: 'btn', style: { marginTop: '10px' }, onclick: () => { this.close(); NewProject.open(''); } }, '新建项目')]
      : '还没打开过文件。直接输入文件名搜索；打开过的文件以后会列在这里。');
  },
  // 弹出一个大预览（项目首页里点文件时用）
  preview(path) {
    const ov = $('#overlay');
    const body = h('div', { class: 'pane-body' });
    const frame = h('div', { class: 'pane pv-frame' }, h('div', { class: 'pane-head' }, h('span', { class: 'ph-icon' }, Viewers.iconFor(path)), h('b', {}, base(path)),
      h('span', { class: 'ph-sub' }, relRoot(dirOf(path))),
      h('button', { class: 'ph-btn ph-pin' + (Refs.has(path) ? ' on' : ''), title: '钉成参考：在所有项目的任务页右侧栏都能一键打开', onclick: e => { Refs.toggle(path); e.currentTarget.classList.toggle('on', Refs.has(path)); } }, icon('pin')),
      h('button', { class: 'ph-btn', title: '在访达中显示', onclick: () => native('reveal', { path }) }, icon('reveal')),
      h('button', { class: 'ph-btn', title: '关闭（Esc）', onclick: () => this.close() }, icon('x'))), body);
    ov.replaceChildren(frame, h('div', { class: 'q-bg', onclick: () => this.close() }));
    ov.classList.add('on');
    Viewers.mount({ kind: 'view', viewer: Viewers.pick(path), path }, body, { id: 'preview', project: S.project, frame });
    const esc = e => { if (e.key === 'Escape') this.close(); };
    document.addEventListener('keydown', esc);
    const prevClose = this.close;
    // 不管怎么关（Esc、点 ×、点背景）都把 Esc 监听一起摘掉，免得残留下来把之后别的浮层关掉
    this.close = () => { document.removeEventListener('keydown', esc); frame._dispose?.(); this.close = prevClose; prevClose.call(this); };
  },
  projects() {
    this.shell('切换项目：输入名字找，或者新建', async q => {
      const ql = q.trim().toLowerCase();
      const head = [
        { act: 'new', view: [h('span', { class: 'qi-ic new' }, icon('plus')), h('span', { class: 'qi-name' }, ql ? `新建项目「${q.trim()}」` : '新建项目'), h('span', { class: 'qi-dir' }, `在 ${rootLabel()}/ 下建一个文件夹`), h('em', {}, '⇧⌘N')] },
        { act: 'add', view: [h('span', { class: 'qi-ic' }, icon('folder')), h('span', { class: 'qi-name' }, '添加已有文件夹'), h('span', { class: 'qi-dir' }, '桌面、下载、Obsidian 里的文件夹也能当项目'), h('em', {}, '')] },
      ];
      return [...head, ...S.projects.filter(p => !ql || p.name.toLowerCase().includes(ql)).map(p => ({ path: p.path, view: [h('span', { class: 'proj-type t-' + (p.type || 'library') }, TYPE_NAME[p.type] || '其他'), h('span', { class: 'qi-name' }, p.name), h('span', { class: 'qi-dir' }, p.progress?.title || ''), h('em', {}, ago(p.mtime))] }))];
    }, it => {
      this._lastQ = $('.q-input')?.value?.trim() || '';
      this.close();
      if (it.act === 'new') { NewProject.open(Quick._lastQ || ''); }
      else if (it.act === 'add') NewProject.addExisting();
      else switchProject(it.path);
    });
  },
};

/* ---------------- 菜单命令（Swift 主菜单 → 这里）---------------- */
const app = window.app = {
  command(c) {
    const w = W();
    // 底部产出条（⌘J）已经废弃：#strip 被 CSS 永久隐藏，切了也看不见。原生菜单那一项还没撤时，点了什么都不做
    if (c === 'toggle-strip') return;
    if (c.startsWith('mode-')) return setMode({ work: 'work', tasks: 'tasks', quota: 'quota', toolbox: 'toolbox', hot: 'hot' }[c.slice(5)] || 'work');
    if (S.mode !== 'work' && !['quick-open', 'switch-project'].includes(c)) setMode('work');
    switch (c) {
      case 'new-claude': return newTerm('claude');
      case 'new-codex': return newTerm('codex');
      case 'new-gemini': return newTerm('gemini');
      case 'new-grokbuild': return WORKERS().includes('grokbuild') ? newTerm('grokbuild') : toast(S.termFeatures?.includes('grokbuild') ? '还没装 Grok Build：点右上角「设置」看怎么装' : '后台小助手还是旧版本，重启一次后才能开 Grok Build 终端', 'err');
      case 'new-shell': return newTerm('shell');
      case 'quick-open': return Quick.open();
      case 'switch-project': return Quick.projects();
      case 'close-pane': return w && (w.panes[w.focus]?.role && w.panes[w.focus].role !== 'stage' ? null : closePane(w.focus));
      case 'split-right': if (w) { const n = splitPane(w.focus, 'row', { kind: 'empty' }); render(); setFocus(n); save(); } return;
      case 'split-down': if (w) { const n = splitPane(w.focus, 'col', { kind: 'empty' }); render(); setFocus(n); save(); } return;
      case 'zoom-pane': return toggleZoom();
      case 'next-pane': case 'prev-pane': {
        const ids = leaves(w.root); const i = ids.indexOf(w.focus);
        return setFocus(ids[(i + (c === 'next-pane' ? 1 : ids.length - 1)) % ids.length]);
      }
      case 'next-project': case 'prev-project': {
        const list = S.projects; const i = list.findIndex(p => p.path === S.project);
        return switchProject(list[(i + (c === 'next-project' ? 1 : list.length - 1)) % list.length].path);
      }
      case 'toggle-side': S.side.collapsed = !S.side.collapsed; $('#app').classList.toggle('side-off', S.side.collapsed); requestAnimationFrame(() => TermView.fitAll()); return save();
      case 'reveal': { const p = w?.panes[w.focus]; return native('reveal', { path: p?.path || S.project }); }
      case 'toggle-theme': if (S.skin) Skin.clear(true); return setTheme(S.theme === 'dark' ? 'light' : 'dark');
      case 'pick-theme': return Skin.open($('.skin-btn'));
      case 'toggle-lang': return I18N.set(S.lang === 'en' ? 'zh' : 'en');
      case 'save': return Viewers.saveFocused(w?.focus);
      case 'settings': return Setup.settings();
      case 'onboarding': return Coach.st.graduated ? Coach.restart() : Coach.resume();
      case 'demo': {
        const on = document.body.classList.toggle('demo');
        toast(on ? '演示模式：只显示当前项目，路径和文件夹名打码（⇧⌘H 关掉）' : '已退出演示模式');
        reportNoDrag(); return;
      }
      case 'dispatch': return Composer.open();
      case 'all-projects': return Projects.open();
      case 'new-project': return NewProject.open();
      case 'font-up': return setFont(S.font + 1);
      case 'font-down': return setFont(S.font - 1);
      case 'font-reset': return setFont(13);
      case 'find': { const p = w?.panes[w.focus]; if ((S.atHub || S.atDirect || p?.summary) && Chat.find()) return; if (p?.kind === 'term') TermView.find(p.term); else if (p?.kind !== 'view') Quick.open(); return; }
    }
  },
  native(kind, data) {
    if (kind === 'folderPicked') { NewProject.picked(data); return; }
    if (kind === 'rootPicked') { Setup.rootPicked(data); return; }
    if (kind === 'trashed') { Projects.trashed(data); return; }
    if (kind === 'openPath') {
      // 访达里双击的文件：属于哪个项目就切过去，然后打开
      const pr = S.projects.slice().sort((a, b) => b.path.length - a.path.length).find(x => data === x.path || data.startsWith(x.path + '/'));
      setMode('work', true);
      (pr && pr.path !== S.project ? switchProject(pr.path, S.cur[pr.path]) : Promise.resolve()).then(() => openFile(data));
      return;
    }
    if (kind === 'fsChanged') {
      const dirs = data || [];
      if (dirs.some(d => d.startsWith(S.project))) { clearTimeout(app._fsT); app._fsT = setTimeout(() => loadProjectInfo(S.project), 900); }
      Viewers.fsChanged(dirs);
    }
  },
  sendToTerminal, openFile, toast, api, termApi,
  get project() { return S.project; },
};

function setFont(n) {
  S.font = Math.max(10, Math.min(22, n || 13));
  document.documentElement.style.setProperty('--term-font', S.font + 'px');
  for (const v of TermView.map.values()) { v.term.options.fontSize = S.font; TermView.fit(v, true); }
  Viewers.setFont?.(S.font);
  save();
}
// 全部任务：游戏风用调度大屏（iframe，Three.js 人脑），浅色 / 深色用原来的列表 + 流程图
function mountTasks() {
  const el = $('#mode-tasks');
  if (!$('.bs-frame', el)) { const fr = h('iframe', { class: 'bs-frame', src: '/bs/index.html', allowtransparency: 'true' }); fr.addEventListener('load', bigscreenLook); el.replaceChildren(fr); }
  else bigscreenLook();
}
// 在大屏里选中某个任务（大屏还没加载完就等它好了再选）
function bigscreenSelect(id) {
  if (!id) return;
  const fr = $('.bs-frame');
  const go = () => { try { fr.contentWindow.selectTask?.(id); return !!fr.contentWindow.selectTask; } catch (e) { return false; } };
  if (fr && go()) return;
  let n = 0; const t = setInterval(() => { const f = $('.bs-frame'); if ((f && (() => { try { if (f.contentWindow.selectTask && f.contentWindow.document.querySelector('.it')) { f.contentWindow.selectTask(id); return true; } } catch (e) {} return false; })()) || ++n > 40) clearInterval(t); }, 250);
}
// 主题壁纸下，大屏中间的大脑后面垫一块磨砂镜片：把壁纸局部模糊、压暗（深色）/ 提亮（浅色），大脑就不会和壁纸人物的头发、花瓣搅在一起
// 镜片只能放在外层页面（iframe 里拿不到壁纸）；位置由大屏量好了发过来
function holoLens(d) {
  const el = $('#mode-tasks'); if (!el || !(d.r > 8)) return;
  let ln = $('.bs-lens', el); if (!ln) { ln = h('div', { class: 'bs-lens' }); el.prepend(ln); }
  Object.assign(ln.style, { left: (d.x - d.r) + 'px', top: (d.y - d.r) + 'px', width: d.r * 2 + 'px', height: d.r * 2 + 'px' });
}
function bigscreenPause(v) { $('.bs-frame')?.contentWindow?.postMessage({ type: 'volvox-pause', v }, location.origin); }
window.addEventListener('message', e => {
  if (e.origin !== location.origin) return;
  if (e.data?.type === 'volvox-open-file' && typeof e.data.path === 'string') { setMode('work'); openFile(e.data.path); return; }
  if (e.data?.type === 'volvox-holo') { holoLens(e.data); return; }
  if (e.data?.type !== 'volvox-open-task') return;
  TasksView.takeover({ id: e.data.id, project: e.data.project });
});

// 项目个数：只数顶层项目（归到别的项目下面的不单算），和总览的分类标签口径一致
function topCount() { return (S.projects || []).filter(p => !p.parent).length; }

// 跨项目钉住的参考：存在工作台状态里，所有项目的任务页右侧栏都能一键打开
const Refs = {
  has(p) { return (S.refs || []).some(r => r.path === p); },
  toggle(p) {
    S.refs = S.refs || [];
    if (this.has(p)) { S.refs = S.refs.filter(r => r.path !== p); toast('取消钉住：' + base(p)); }
    else { S.refs.unshift({ path: p, t: Date.now() / 1000 }); S.refs = S.refs.slice(0, 12); toast('钉成参考了：所有项目的任务页右侧栏都能一键打开', 'ok'); }
    save(); TaskRail.refresh();
  },
};
// 入场动效只在真的走到一个新页面时播一次（定时刷新、打字搜索时不重播）
function gmEnter(...els) {
  for (const el of els) { if (!el) continue; el.classList.remove('gm-in'); void el.offsetWidth; el.classList.add('gm-in'); clearTimeout(el._gmT); el._gmT = setTimeout(() => el.classList.remove('gm-in'), 900); }
}
// 外观：浅色 / 深色（都是 HUD 风格）；用了壁纸主题时，明暗跟着主题走，这里亮的是主题的明暗
function setTheme(t, quiet) {
  S.theme = t === 'light' ? 'light' : 'dark';   // 以前的「游戏风」已经是全站风格，存的 game 当深色
  if (!S.skin) document.documentElement.dataset.theme = S.theme;
  native('theme', { mode: S.skin ? (document.documentElement.dataset.theme || S.theme) : S.theme });
  Viewers.setTheme();
  TermView.retheme?.();
  for (const fr of $$('.mode-frame')) { const u = new URL(fr.src); u.searchParams.set('theme', S.theme); fr.src = u.toString(); }
  apMark();
  bigscreenLook();
  if (!quiet) save();
}
function apMark() { const m = document.documentElement.dataset.theme || S.theme; $$('.ap-seg span').forEach(x => x.classList.toggle('on', x.dataset.ap === m)); }
function apSeg() {
  const pick = t => {
    const cur = document.documentElement.dataset.theme || S.theme;
    if (t === cur && !S.skin) return;
    if (S.skin) { if (t === cur) return; Skin.clear(true); toast(S.lang === 'en' ? 'Theme turned off' : '已关掉壁纸主题'); }
    setTheme(t);
  };
  return h('div', { class: 'ap-seg no-i18n', title: S.lang === 'en' ? 'Appearance' : '外观' },
    ...[['light', '浅色', 'Light'], ['dark', '深色', 'Dark']].map(([k, zh, en]) =>
      h('span', { 'data-ap': k, class: (document.documentElement.dataset.theme || S.theme) === k ? 'on' : '', onclick: () => pick(k) }, S.lang === 'en' ? en : zh)));
}
// 把当前配色告诉「全部任务」的大屏（iframe 里拿不到外面的 CSS 变量）
function bigscreenLook() {
  const fr = $('.bs-frame'); if (!fr?.contentWindow) return;
  const cs = getComputedStyle(document.documentElement), v = k => cs.getPropertyValue(k).trim();
  fr.contentWindow.postMessage({ type: 'volvox-look', light: document.documentElement.dataset.theme === 'light', skin: !!S.skin,
    vars: { pan: v('--bg-pane'), line: v('--gm-line'), line2: v('--gm-line2'), ink: v('--ink'), ink2: v('--ink-2'), ink3: v('--ink-3'), cy: v('--cy'), oncy: v('--on-cy'), chip: v('--hud-chip'), elev: v('--bg-elevated') } }, location.origin);
}

/* 顶栏可拖动窗口：把按钮的位置告诉原生层，其余地方按住能拖 */
function reportNoDrag() {
  const rects = $$('#titlebar button, #titlebar select, #titlebar .q, #titlebar input').map(el => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; });
  native('noDrag', { rects, height: 44 });
}
