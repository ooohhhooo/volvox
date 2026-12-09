/* Volvox · 主程序 · 侧栏、项目切换、项目首页顶栏、底部产出条（已废弃，⌘J 不再切它）
 * 从 app.js 拆出来的一段（2026-12-07 结构整理，代码原样搬过来）。加载顺序和注意事项见 app.js 开头。
 */
'use strict';

/* ---------------- 侧栏 ---------------- */
function renderSide(force) { return renderTaskSide(force); }
function focusTerm(t) {
  const owner = Object.values(S.local || {}).find(x => x.terms.includes(t.id));
  if (owner && (owner.project !== S.project || S.cur[S.project] !== owner.key)) {
    (owner.project !== S.project ? switchProject(owner.project, owner.key) : openTask(owner.key)).then(() => focusTerm(t));
    return;
  }
  const w = W();
  if (!w) return;
  const id = leaves(w.root).find(k => w.panes[k].kind === 'term' && tabsOf(w.panes[k]).includes(t.id));
  if (id) { w.panes[id].term = t.id; if (w.zoom && w.zoom !== id) w.zoom = null; render(); setFocus(id); save(); return; }
  if (!t.alive) {
    const tp = termPaneTarget();
    if (tp) { addTab(tp, t.id); render(); setFocus(tp); reviveInto(t, tp, true); return; }
    const e = leaves(w.root).find(k => w.panes[k].kind === 'empty') || splitPane(w.focus || leaves(w.root)[0], 'row', { kind: 'empty' }); reviveInto(t, e); return;
  }
  const tp = termPaneTarget();
  let pid;
  if (tp) { addTab(tp, t.id); pid = tp; }
  else if ((pid = leaves(w.root).find(k => w.panes[k].kind === 'empty'))) w.panes[pid] = { kind: 'term', term: t.id, tabs: [t.id] };
  else pid = splitPane(w.focus || leaves(w.root)[0], 'row', { kind: 'term', term: t.id, tabs: [t.id] });
  render(); setFocus(pid); save();
}

/* ---------------- 项目切换 ---------------- */
const recentProjects = [];
// 收掉不常看的格子：只留「当前任务 + 最近打开过的 3 个任务」的格子（以前留最近 2 个项目的全部任务，当前项目的格子永远不收，
// 同一个项目里点过的任务越多占得越多）。正在屏上的格子不动；普通终端格子不收（只是个壳，终端视图另外管），对话视图格子要收（它在后台轮询）。
// 另外，布局已经被删掉的格子（换人接着做、接回对话、别的窗口改过）谁也不会再显示：一并释放
function releaseOld() {
  const keep = new Set([S.project + '::' + (S.cur[S.project] || ''), ...recentTasks.slice(0, 3)]);
  const live = new Set();
  for (const [p, w] of Object.entries(S.ws)) {
    const panes = w.panes || {};
    for (const id of Object.keys(panes)) live.add(id);
    if (keep.has(p)) continue;   // 布局按「项目::任务」存
    for (const [id, pane] of Object.entries(panes)) if ((pane.kind !== 'term' || pane.summary) && frames.has(id) && !frames.get(id).isConnected) disposeFrame(id);
  }
  for (const [id, f] of [...frames]) if (!live.has(id) && !f.isConnected) disposeFrame(id);
}
let UI_NAV = 0;   // 用户每次自己换页 +1：启动慢的时候，别在用户已经点进别处以后再跳回首页
let navSeq = 0;   // 每次切项目 +1：慢的旧请求回来时发现已经不是最新一次，就不再打开旧任务
async function switchProject(path, task) {
  const nav = ++navSeq;
  Peek?.close?.(true);
  if (S.atHub) Hub.leave();
  if (S.atDirect) Direct.leave();
  if (!path) return;
  S.atOverview = false;
  S.project = path;
  recentProjects.splice(0, recentProjects.length, path, ...recentProjects.filter(p => p !== path));
  setTimeout(releaseOld, 1500);
  // 项目资料还在路上：先把上一页（比如总览）清掉，换成「正在打开」，不让旧页面挂在新项目的标题下面
  { const home = $('#home'); if (home?.firstElementChild && !home.querySelector('.home-loading')) home.replaceChildren(h('div', { class: 'home-loading' }, h('i', { class: 'hl-bar' }), h('span', {}, (S.lang === 'en' ? 'Opening ' : '正在打开 ') + base(path) + '…'))); }
  if (isHub(path)) {}
  else if (!S.pinfo[path]) { try { const info = await api('/api/ws/project?path=' + encodeURIComponent(path)); S.pinfo[path] = info; } catch (e) {} }
  else loadProjectInfo(path);
  // 等资料的时候用户又切去了别的项目 / 总览 / 总调度 / 日常聊天：这次就到此为止（资料已经存进缓存，下次打开秒开）
  if (nav !== navSeq || S.project !== path || S.atOverview || S.atHub || S.atDirect) return;
  await openTask(task !== undefined ? task : (S.cur[path] || null));
}
async function loadProjectInfo(path) {
  try {
    S.pinfo[path] = await api('/api/ws/project?path=' + encodeURIComponent(path));
    if (path === S.project && !S.atOverview) { renderWsbar(); renderSide(true); if (!W() && !S.atHub && !S.atDirect && !$('#home textarea:focus')) Home.render(); }
  } catch (e) {}
}
function renderWsbar() {
  const bar = $('#wsbar');
  const lvl = (n, text, cls) => h('span', { class: 'lvl-badge l' + n }, ['①', '②', '③'][n - 1] + ' ' + text);
  const crumb = (text, fn, title) => h('button', { class: 'crumb', title, onclick: fn }, text);
  const sep = () => h('span', { class: 'crumb-sep' }, '›');
  bar.classList.remove('task');
  if (S.atDirect) { Direct.bar(bar); reportNoDrag(); return; }
  if (S.atHub) { Hub.bar(bar); reportNoDrag(); return; }
  // ① 总览
  if (S.atOverview) {
    const acts = S.projects.map(p => Projects.activity(p));
    const run = acts.filter(a => a.run).length, need = acts.filter(a => a.need).length;
    const hub = HUB();
    const noRoot = { 'aria-disabled': 'true', 'data-why': '先选好放项目的文件夹，才知道项目建在哪。点左边亮着的「选个文件夹」。', 'data-fix': 'pick-root', 'data-fixlabel': '去选文件夹' };
    const openRootMenu = anchor => {
      const prev = $('#root-menu');
      if (prev) { prev.remove(); if (typeof Coach !== 'undefined') Coach.sync(); return; }
      const r = anchor.getBoundingClientRect();
      const errEl = h('div', { class: 'np-err' });
      const manualBox = h('div', { class: 'root-manual', style: { display: 'none' } });
      const inp = h('input', { placeholder: '粘贴或输入文件夹路径，比如 ~/Documents/AI项目', onkeydown: e => { if (e.key === 'Enter' && !e.isComposing) useManual(); } });
      const useManual = async () => {
        errEl.textContent = '';
        const v = inp.value.trim();
        if (!v) { errEl.textContent = '先填一个文件夹路径'; inp.focus(); return; }
        const ok = await Setup.setRoots([...(S.setup?.roots || []), v], false);
        if (ok) { menu.remove(); toast('项目文件夹选好了', 'ok'); }
        else errEl.textContent = '找不到这个文件夹，检查一下路径有没有写错';
      };
      manualBox.append(h('div', { class: 'root-manual-row' }, inp, h('button', { class: 'hc-go sm', onclick: useManual }, '使用')), errEl);
      const suggest = S.setup?.suggest || '~/Volvox';
      const menu = h('div', { class: 'root-menu', id: 'root-menu', style: { top: (r.bottom + 6) + 'px', left: Math.max(8, Math.min(r.left, innerWidth - 372)) + 'px' }, onclick: e => e.stopPropagation() },
        h('button', { class: 'root-menu-i', id: 'root-new-btn', onclick: async e => {
          const btn = e.currentTarget; btn.disabled = true;
          const bEl = $('b', btn); if (bEl) bEl.textContent = '正在建文件夹…';
          const ok = await Setup.setRoots([suggest], true);
          menu.remove();
          if (ok) toast(`文件夹建好了：${prettyPath(suggest)}`, 'ok');
          if (typeof Coach !== 'undefined') Coach.sync();
        } }, h('b', {}, '新建一个专用文件夹 ', h('span', { class: 'tag-rec' }, '推荐')),
          h('span', {}, '建在 ', h('code', {}, prettyPath(suggest)), '，从空文件夹开始，干净清楚')),
        h('button', { class: 'root-menu-i', onclick: () => {
          if (Setup.isNative()) { menu.remove(); native('pickFolder', { purpose: 'root' }); }
          else { manualBox.style.display = 'grid'; inp.focus(); if (typeof Coach !== 'undefined') Coach.sync(); }
        } }, h('b', {}, '用电脑上已有的文件夹…'),
          h('span', {}, Setup.isNative() ? '会弹出选文件夹的窗口；里面现有的子文件夹直接变成项目' : '输入一个已有文件夹路径；里面的子文件夹会直接变成项目')),
        manualBox);
      document.body.append(menu);
      const close = ev => { if (!menu.contains(ev.target) && ev.target !== anchor && !anchor.contains(ev.target)) { menu.remove(); document.removeEventListener('click', close, true); if (typeof Coach !== 'undefined') Coach.sync(); } };
      setTimeout(() => document.addEventListener('click', close, true), 0);
      if (typeof Coach !== 'undefined') Coach.sync();
    };
    const rootChip = h('button', {
      class: 'root-chip' + (hub ? '' : ' none'), id: 'root-chip',
      title: hub ? '项目都放在这个文件夹里，点一下可以换或新加' : '先选一个放项目的文件夹',
      onclick: e => { e.stopPropagation(); openRootMenu(e.currentTarget); },
    }, icon('folder'), hub ? (prettyPath(hub) + '/ ▾') : '还没选放项目的文件夹 · 选个文件夹 ▾');
    bar.replaceChildren(lvl(1, '总览'), h('b', { class: 'ws-name' }, S.lang === 'en' ? 'All projects' : '全部项目'),
      h('span', { class: 'ws-path' }, [`${topCount()} 个项目`, run ? `${run} 个在干活` : '', need ? `${need} 个等你处理` : ''].filter(Boolean).join(' · ')),
      h('span', { class: 'root-chip-wrap' }, rootChip),
      h('div', { class: 'ws-actions' },
        hub ? h('button', { onclick: () => native('reveal', { path: hub }) }, '在访达打开') : h('button', noRoot, '在访达打开'),
        h('button', { onclick: () => NewProject.addExisting() }, '添加已有文件夹'),
        hub ? h('button', { onclick: () => NewProject.open() }, '＋ 新建项目') : h('button', noRoot, '＋ 新建项目')));
    reportNoDrag(); return;
  }
  const p = projOf(S.project);
  if (!p) { bar.replaceChildren(); return; }
  const t = TM.get(S.cur[S.project]);
  // 总调度（属于第 ① 层）
  if (p.hub) {
    bar.replaceChildren(lvl(1, '总览'), crumb('⌂ 全部项目', () => goOverview()), sep(), h('b', { class: 'ws-name hub' }, '✦ 平台总调度 · ' + AGENTS[Overview.hubAgent()].name),
      h('span', { class: 'ws-path' }, '运行在 ' + prettyPath(p.path) + '/（能看到全部 ' + topCount() + ' 个项目）'),
      t ? h('span', { class: 'ph-live ' + TM.status(t).cls }, { run: '在干活', wait: '等你', idle: '等你说', done: '完成', down: '已断开' }[TM.status(t).cls]) : null,
      h('div', { class: 'ws-actions' }, h('button', { onclick: () => goOverview() }, '← 返回项目卡片墙')));
    reportNoDrag(); return;
  }
  // ③ 任务
  if (t) {
    const parts = TaskPage.header(t).filter(x => !x?.classList?.contains('tp-back'));
    bar.replaceChildren(lvl(3, '任务'), crumb('⌂ 总览', () => goOverview()), sep(), crumb(p.name, () => openTask(null), '回这个项目的首页'), sep(), ...parts);
    const acts = $('.ws-actions', bar);
    if (acts) {
      const all = [...acts.children];
      // 把「撤销本任务改动」提出来常驻在任务页右上角，不再藏在「更多 ▾」里
      const undoBtn = all.find(x => x.classList?.contains('ws-undo-btn'));
      const more = all.filter(x => x !== undoBtn);
      // 菜单挂到页面最外层（固定定位）：挂在路径条里会被右侧栏盖住、点不到（壁纸主题下各自是独立的叠放层）
      $$('.more-pop.float').forEach(x => x.remove());
      const pop = h('div', { class: 'more-pop float', onclick: e => { if (e.target.closest('select')) e.stopPropagation(); } }, ...more);
      const close = () => { pop.classList.remove('on'); pop.remove(); };
      const btn = h('button', { class: 'more-btn', onclick: e => {
        e.stopPropagation();
        if (pop.classList.contains('on')) { close(); return; }
        const r = e.currentTarget.getBoundingClientRect();
        Object.assign(pop.style, { position: 'fixed', top: (r.bottom + 6) + 'px', right: Math.max(8, innerWidth - r.right) + 'px', left: 'auto' });
        document.body.append(pop); pop.classList.add('on');
        setTimeout(() => document.addEventListener('click', close, { once: true }), 0);
      } }, '更多 ▾');
      acts.replaceChildren(...[undoBtn, h('button', { class: 'back-proj', onclick: () => openTask(null) }, '← 回项目首页'), h('span', { class: 'more-wrap' }, btn, pop)].filter(Boolean));
    }
    bar.classList.add('task'); reportNoDrag(); return;
  }
  // ② 项目
  const prog = S.pinfo[S.project]?.progress;
  const type = projType(p.path);
  bar.replaceChildren(lvl(2, '项目'), crumb('⌂ 总览', () => goOverview()), sep(), h('b', { class: 'ws-name' }, p.name),
    h('button', { class: 'type-sel t-' + type, title: '项目类型（决定首页显示什么）。在总览的项目卡片左上角可以改', onclick: () => goOverview() }, (TYPE_NAME[type] || '其他') + '项目'),
    h('span', { class: 'ws-path', title: '在访达中显示', onclick: () => native('reveal', { path: p.path }) }, prettyPath(p.path)),
    prog && (prog.todo + prog.done) ? h('span', { class: 'ws-prog', title: '进度.md' }, h('i', { style: { width: Math.round(prog.done / (prog.todo + prog.done) * 100) + '%' } }), `${prog.done}/${prog.todo + prog.done}`) : null,
    h('div', { class: 'ws-actions' },
      h('button', { onclick: () => Quick.open() }, '全部文件 ⌘P'),
      h('button', { onclick: () => native('reveal', { path: p.path }) }, '在访达打开')));
  reportNoDrag();
}

/* ---------------- 底部产出条 ---------------- */
const Strip = {
  seen: {},
  filter: 'all',
  texts: new Map(),
  // 代码、文档卡片：显示文件开头几行，一眼认出是哪个
  preview(path) {
    const el = h('div', { class: 'sprev' }, '');
    const got = this.texts.get(path);
    if (got != null) el.textContent = got;
    else api('/api/ws/text?path=' + encodeURIComponent(path)).then(r => {
      const t = r.text.split('\n').filter(l => l.trim()).slice(0, 7).map(l => l.slice(0, 40)).join('\n');
      this.texts.set(path, t); el.textContent = t;
    }).catch(() => { el.textContent = base(path); });
    return el;
  },
  render() {
    const el = $('#strip');
    el.classList.toggle('hidden', !S.strip);
    const info = S.pinfo[S.project];
    if (!S.strip || !info) { el.replaceChildren(); return; }
    const kindOf = f => Viewers.kindOf(f.path);
    const media = f => ['video', 'image', 'audio'].includes(kindOf(f));
    // Agent 产出：写过 / 改过的文件，或者命令里生成的视频图片音频；近 7 天
    let outs = (info.agent_outputs || []).filter(f => f.exists !== false && !/\/\.agentbar\//.test(f.path)
      && (f.kind !== 'mention' || media(f)) && Date.now() / 1000 - (f.t || 0) < 86400 * 7);
    let fallback = false;
    if (!outs.length) {
      fallback = true;
      outs = (info.recent || []).filter(f => ['video', 'image', 'doc', 'audio', 'code'].includes(f.kind)).slice(0, 30)
        .map(f => ({ path: f.path, t: f.mtime, agent: null, task: null }));
    }
    const counts = { all: outs.length, video: 0, image: 0, doc: 0, code: 0 };
    for (const f of outs) { const k = kindOf(f); if (k in counts) counts[k]++; else if (k === 'audio') counts.video++; }
    const want = this.filter;
    const shown = outs.filter(f => want === 'all' || kindOf(f) === want || (want === 'video' && kindOf(f) === 'audio'));
    // 按对话分组，最近的在前
    const groups = new Map();
    for (const f of shown.sort((a, b) => (b.t || 0) - (a.t || 0))) {
      const key = f.task || '_';
      if (!groups.has(key)) groups.set(key, { title: f.task_title, agent: f.agent, t: f.t, items: [] });
      groups.get(key).items.push(f);
    }
    const now = Date.now() / 1000;
    const seen0 = this.seen[S.project];
    this.seen[S.project] = new Set(outs.map(f => f.path));
    const AG = { 'claude-sub': 'claude', claude: 'claude', codex: 'codex', gemini: 'gemini', chatcut: 'chatcut', grok: 'grok' };
    const card = f => {
      const k = kindOf(f);
      const visual = k === 'video' || k === 'image';
      const isNew = now - (f.t || 0) < 900;
      const who = AG[f.agent];
      return h('div', { class: 'sitem ' + (visual ? 'vis ' + extOf(f.path) : 'doc') + (isNew ? ' new' : '') + (seen0 && !seen0.has(f.path) ? ' arrive' : ''), draggable: 'true', 'data-scrub': k === 'video' ? f.path : null,
        title: f.path + (who ? '\n' + AGENTS[who].name + (f.kind === 'write' ? ' 写的' : f.kind === 'edit' ? ' 改的' : ' 生成的') : ''),
        onclick: () => openFile(f.path), ondragstart: e => e.dataTransfer.setData('text/x-agent-path', f.path) },
        visual ? h('img', { src: thumb(f.path, 320), loading: 'lazy', draggable: 'false', onerror: e => e.target.replaceWith(h('div', { class: 'noimg' }, icon(k === 'video' ? 'video' : 'image'))) })
          : this.preview(f.path),
        k === 'video' ? h('span', { class: 's-play' }, icon('video')) : null,
        visual && who ? h('span', { class: 's-who' }, logoImg(who)) : null,
        h('div', { class: 'scap' }, h('span', {}, base(f.path)), h('em', {}, isNew ? 'NEW' : ago(f.t))));
    };
    const tabs = [['all', '全部'], ['video', '视频'], ['image', '图片'], ['doc', '文档'], ['code', '代码']].filter(([k]) => k === 'all' || counts[k]);
    el.classList.toggle('compact', outs.length <= 3 && !outs.some(f => ['video', 'image'].includes(kindOf(f))));
    el.replaceChildren(
      h('div', { class: 'strip-side' },
        h('div', { class: 'strip-title' }, fallback ? '最近改动' : 'Agent 产出'),
        h('div', { class: 'strip-sub' }, fallback ? '还没有 Agent 产出' : `近 7 天 · ${outs.length} 个`),
        h('div', { class: 'strip-tabs' }, ...tabs.map(([k, n]) => h('button', { class: want === k ? 'on' : '', onclick: () => { this.filter = k; this.render(); } }, n, h('em', {}, counts[k]))))),
      h('div', { class: 'strip-row' }, ...[...groups.values()].slice(0, 12).flatMap(g => {
        const who = AG[g.agent];
        const head = fallback ? null : h('div', { class: 'sgroup', title: g.title || '' },
          who ? logoImg(who, 'logo lg') : null,
          h('b', {}, g.title || '其他'),
          h('span', {}, `${who ? AGENTS[who].name : ''} · ${g.items.length} 个 · ${ago(g.t)}`));
        return [head, ...g.items.slice(0, 16).map(card)];
      }),
      shown.length ? null : h('div', { class: 'strip-empty' }, '这一类还没有')));
  },
};
