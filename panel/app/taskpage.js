/* Volvox · 以任务为中心
 * 项目是工作室，任务是独立作战室：
 *   侧栏 = 当前项目的任务（等你批准 / 正在进行 / 已完成）
 *   点任务 = 任务页（对话 + 本任务产出 + 子任务 / 改动），布局每个任务各存一份
 *   没选任务 = 项目首页（派新任务、进行中的任务、最新成片、进度清单）
 */
'use strict';

/* ---------------- 任务模型 ---------------- */
// 两个接口给的格式不一样：一个是列表，一个是 {agent: 个数}
const helperAgents = sum => { const x = sum?.children_by_agent; return Array.isArray(x) ? x : Object.keys(x || {}); };
const TM = {
  // 工作台里开的任务：{ key, project, title, prompt, agents, terms, created, tg, adopted, done }
  local() { return S.local || (S.local = {}); },
  short(x, n = 14) {
    x = String(x || '').replace(/<\/?pasted_content[^>]*>/g, '').replace(/\[Image[^\]]*\]/g, '').replace(/\s+/g, ' ').trim();
    const first = x.split(/[。！？\n；;]|，(?=.{12})/)[0].trim() || x;
    return first.length > n ? first.slice(0, n - 1) + '…' : first;
  },
  create({ project, prompt = '', title, agents, terms = [], parallel = false, model = '', effort = '', parKey = '' }) {
    const key = 'wb:' + uid();
    this.local()[key] = { key, project: project || S.project, title: title || this.short(prompt) || AGENTS[agents[0]]?.name || '新任务', prompt,
      agents, terms, created: Date.now() / 1000, parallel, tg: null, model, effort, ...(parKey ? { parKey } : {}) };
    save();
    return key;
  },
  // 把工作台终端对上任务记录（Claude 用会话 ID；Codex / Gemini 按项目 + 开始时间）
  link() {
    for (const t of Object.values(this.local())) if (t.tg && /^(Claude|Codex|Gemini)$/.test(t.title)) { const k = this.summary(t); if (k?.title) t.title = this.short(k.title); }
    // 一个任务可能有好几段对话（换新对话 / 接着聊 / 换人接着做），tg 只记第一段：后面几段的编号也记进 tids。
    // 不记的话，侧栏会把后面那几段当成「别处开的任务」再列一条（两条都显示在干活）。tids 跟着工作台状态存，终端归档了也还认得
    for (const t of Object.values(this.local())) {
      for (const id of t.terms) {
        const term = S.terms.find(x => x.id === id);
        const tid = term?.session_id ? tidOf(term) : TERM_TID[id];
        if (tid && tid !== t.tg && !(t.tids || []).includes(tid)) (t.tids = t.tids || []).push(tid);
      }
    }
    const used = new Set(Object.values(this.local()).flatMap(t => [t.tg, ...(t.tids || [])]).filter(Boolean));
    for (const t of Object.values(this.local())) {
      if (t.tg) continue;
      const pool = [...(S.pinfo[t.project]?.tasks || []), ...S.tasks.filter(k => k.project === t.project)];
      for (const id of t.terms) {
        const term = S.terms.find(x => x.id === id);
        if (!term) continue;
        let hit = null;
        if (term.session_id) hit = pool.find(k => k.id === tidOf(term)) || S.tasks.find(k => k.id === tidOf(term)) || Object.values(S.pinfo).flatMap(x => x?.tasks || []).find(k => k.id === tidOf(term));
        else if (TERM_TID[term.id] && !used.has(TERM_TID[term.id])) hit = { id: TERM_TID[term.id] };   // 后台按文件夹 + 时间认出来的那段对话
        else { if (term.alive) resolveTermTid(term); hit = pool.find(k => !used.has(k.id) && k.agent === term.agent && Math.abs((k.t0 || 0) - (term.created || 0)) < 240); }   // 问后台的同时先按时间猜
        if (hit) { t.tg = hit.id; used.add(hit.id); if (/^(Claude|Codex|Gemini)$/.test(t.title) && hit.title) t.title = this.short(hit.title); break; }
      }
    }
  },
  // 第一次用新版：把已有的工作台终端各自变成一个任务
  migrate() {
    const inTask = new Set(Object.values(this.local()).flatMap(t => t.terms));
    for (const term of S.terms) {
      if (inTask.has(term.id) || (S.removed || []).includes(term.id) || term.agent === 'shell' && !term.alive) continue;
      const pr = S.projects.find(p => inProject(term, p.path));
      if (!pr || (!term.alive && Date.now() / 1000 - (term.ended || 0) > 86400 * 3)) continue;
      const key = 'wb:' + term.id;
      this.local()[key] = { key, project: pr.path, title: this.short(term.title.replace(/^(Claude|Codex|Gemini) · /, '')) || term.title, prompt: '',
        agents: [term.agent], terms: [term.id], created: term.created || Date.now() / 1000, tg: null };
    }
  },
  summary(t) { return t.tg ? (S.pinfo[t.project]?.tasks || []).find(k => k.id === t.tg) || S.tasks.find(k => k.id === t.tg) : null; },
  // 这段对话（任务记录 ID）属于工作台里的哪个任务：第一段（tg）或后来换的新对话（tids）都算
  owner(id, project) { return id ? Object.values(this.local()).find(x => (x.tg === id || (x.tids || []).includes(id)) && (!project || x.project === project)) || null : null; },
  // 这个项目的全部任务：工作台的 + 别处开的（cmux、Codex 桌面版）
  list(project) {
    const local = Object.values(this.local()).filter(t => t.project === project);
    const linked = new Set(local.flatMap(t => [t.tg, ...(t.tids || [])]).filter(Boolean));   // 后来换的新对话也算已认领，不再单列一条
    const hidden = new Set(S.hiddenTasks || []);
    const ext = (S.pinfo[project]?.tasks || []).filter(k => !linked.has(k.id) && !hidden.has(k.id) && k.agent !== 'grok')
      .map(k => ({ key: 'tg:' + k.id, project, title: this.short(k.title), prompt: k.title, agents: [k.agent], terms: [], created: k.t0, tg: k.id, external: true }));
    return [...local, ...ext];
  },
  get(key) {
    if (this.local()[key]) return this.local()[key];
    if (key?.startsWith('tg:')) return this.list(S.project).find(t => t.key === key) || null;
    return null;
  },
  // 这个任务的对话用了多少上下文（%）；取它几个终端里最高的
  // 换过新对话的任务：从最近一次「换新对话」开出来的那段算起
  liveTerms(t) {
    const f = (t.handoffs || []).filter(x => x.fresh).pop();
    const i = f ? t.terms.indexOf(f.term) : -1;
    return i > 0 ? t.terms.slice(i) : t.terms;
  },
  context(t) {
    let best = null;
    for (const id of this.liveTerms(t)) {
      const term = S.terms.find(x => x.id === id);
      const c = term?.session_id ? S.ctx?.[tidOf(term)] : null;
      if (c && (!best || c.pct > best.pct)) best = { ...c, term };
    }
    if (!best && t.tg && S.ctx?.[t.tg] && !(t.handoffs || []).some(x => x.fresh)) best = { ...S.ctx[t.tg], term: t.terms.map(id => S.terms.find(x => x.id === id)).find(x => x?.alive) };
    return best;
  },
  status(t) {
    const terms = t.terms.map(id => S.terms.find(x => x.id === id)).filter(Boolean);
    const sts = terms.map(termStatus);
    const sum = this.summary(t);
    const needI = sts.findIndex(s => s.need);
    if (needI >= 0) return { group: 'need', cls: 'wait', text: (sts[needI].setup ? '第一次启动，等你确认：' : '等你批准：') + (sts[needI].doing || ''), term: terms[needI] };
    if (t.done) return { group: 'done', cls: 'done', text: '已标记完成' };
    const runI = sts.findIndex(s => s.cls === 'run');
    if (runI >= 0) return { group: 'run', cls: 'run', text: sts[runI].starting ? sts[runI].text : sts[runI].doing ? '正在：' + sts[runI].doing : '在干活', term: terms[runI] };
    if (!terms.length && t.terms.length && Date.now() / 1000 - (t.created || 0) < 20) return { group: 'run', cls: 'run', text: '正在启动…' };
    if (sum?.running_children) return { group: 'run', cls: 'run', text: `${sum.running_children} 个子任务在跑` };
    if (t.done) return { group: 'done', cls: 'done', text: '已标记完成' };
    const alive = terms.filter(x => x.alive);
    const last = Math.max(0, ...terms.map(x => x.last_output || 0), sum?.t1 || 0);
    if (alive.length && Date.now() / 1000 - last < 3 * 3600) return { group: 'run', cls: 'idle', text: '等你说下一句' };
    if (sum?.status === 'running' && Date.now() / 1000 - (sum.t1 || 0) < 900) return { group: 'run', cls: 'run', text: sum.last_text ? TM.short(sum.last_text, 30) : '在干活' };
    return { group: 'done', cls: 'done', text: last ? ago(last) + '前结束' : '' };
  },
};

/* ---------------- 侧栏 ---------------- */
let taskSideSig = '';
function renderTaskSide(force) {
  const side = $('#side');
  if (S.atOverview || S.atDirect || isHub(S.project)) { if (force) side._ovsig = ''; return Overview.side(); }
  if (side.classList.contains('ovside')) { side.classList.remove('ovside'); force = true; }
  const p = S.projects.find(x => x.path === S.project);
  if (!p) { side.replaceChildren(h('div', { class: 'side-empty' }, S.setup?.roots?.length ? '还没有项目：点「新建项目」开第一个（或者项目文件夹所在的外接盘没挂上）' : '还没选项目文件夹', S.setup?.roots?.length ? null : h('button', { class: 'btn', style: { marginTop: '10px' }, onclick: () => Setup.open() }, '开始设置'))); return; }
  TM.link();
  const cur = S.cur[S.project] || null;
  const tasks = TM.list(S.project).map(t => ({ t, st: TM.status(t), sum: TM.summary(t) }));
  const sig = JSON.stringify([S.project, projType(S.project), cur, S.side.doneAll, S.side.tinyOpen, tasks.map(x => [x.t.key, x.t.title, x.st, x.sum?.children_n, x.sum?.outputs_n, x.t.terms.length])]);
  if (!force && sig === taskSideSig) return;
  taskSideSig = sig;
  const scroll = $('.side-list', side)?.scrollTop || 0;
  const group = g => tasks.filter(x => x.st.group === g).sort((a, b) => (b.t.created || 0) - (a.t.created || 0));
  const card = ({ t, st, sum }) => {
    const agents = [...new Set([...t.agents, ...helperAgents(sum).map(a => ({ 'claude-sub': 'claude' }[a] || a))])].filter(a => AGENTS[a]).slice(0, 3);
    const term = st.term || t.terms.map(id => S.terms.find(x => x.id === id)).find(Boolean);
    return h('div', { class: 'tkc ' + st.cls + (t.key === cur ? ' on' : ''), title: t.prompt || t.title, onclick: () => openTask(t.key), oncontextmenu: e => { e.preventDefault(); e.stopPropagation(); taskMenu(t, e); } },
      h('span', { class: 'tkc-logos' + (t.parallel ? ' par' : '') }, ...(t.parallel ? t.agents : [t.agents[0]]).map(a => logoImg(a, 'logo xl'))),
      h('div', { class: 'tkc-b' },
        h('div', { class: 'tkc-1' }, h('span', { class: 'tkc-t' }, t.title), h('span', { class: 'dot ' + st.cls })),
        // 两行：第一行标题 + 状态点；第二行状态 · 子任务 · 产出（像 Linear 的列表，一眼扫完）
        h('div', { class: 'tkc-2 tkc-m' }, h('span', { class: 'tkc-st' }, st.text),
          t.parallel ? h('span', { class: 'tag par' }, `并行对比 ×${t.agents.length}`) : null,
          t.external ? h('span', { class: 'tag', title: '这个对话是在工作台外面开的（' + ({ claude: '终端', codex: 'Codex', gemini: 'Gemini' }[t.agents[0]] || '') + ' 里）' }, { claude: '终端', codex: 'Codex', gemini: 'Gemini' }[t.agents[0]]) : null,
          (() => { const c = TM.context(t); return c && CtxGuard.level(c.pct) ? h('span', { class: 'ctx-tag ' + CtxGuard.level(c.pct), title: '对话太长了，可以在任务页点「浓缩接力」' }, `上下文 ${c.pct}%`) : null; })(),
          sum?.children_n ? h('span', { class: 'm-kids' }, `${sum.children_n} 子任务`) : null,
          sum?.outputs_n ? h('span', { class: 'm-outs' }, `${sum.outputs_n} 产出`) : null,
          agents.length > 1 && !t.parallel ? h('span', { class: 'tkc-help' }, ...agents.slice(1).map(a => logoImg(a, 'logo sm'))) : null),
        st.group === 'need' && term ? h('div', { class: 'tc-acts' },
          termStatus(term).setup ? h('button', { class: 'btn', onclick: e => { e.stopPropagation(); openTask(t.key).then(() => TermView.focus(term.id)); } }, '去终端里选')
            : isDangerTerm(term) ? h('button', { class: 'btn', onclick: e => { e.stopPropagation(); openTask(t.key); } }, '有风险，去看看')
            : h('button', { class: 'pri', onclick: e => { e.stopPropagation(); answer(term, true); } }, '↵ 允许'),
          termStatus(term).setup ? null : h('button', { class: 'btn ghost', onclick: e => { e.stopPropagation(); answer(term, false); } }, '拒绝')) : null));
  };
  const need = group('need'), run = group('run');
  const trivial = x => !x.sum?.outputs_n && !x.sum?.children_n && (x.sum ? (x.sum.rounds_n || 0) <= 1 && (x.sum.tokens || 0) < 150000 : !!x.t.prompt && x.t.prompt.length < 16);
  const allDone = group('done'), done = allDone.filter(x => !trivial(x)), tiny = allDone.filter(trivial);
  const doneShown = S.side.doneAll ? done : done.slice(0, 6);
  side.replaceChildren(
    h('button', { class: 'ovs-nav back', onclick: () => goOverview(), title: '回到第 ① 层：全部项目和总调度' }, h('span', {}, '← 全部项目总览'), h('em', {}, topCount())),
    h('div', { class: 'proj-pill', role: 'button', tabindex: 0, onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); goOverview(); } }, title: '你现在在这个项目里；点一下回全部项目（⌘K 快速切换）', onclick: () => goOverview() },
      h('span', { class: 'pp-ic' }, icon('folder')),
      h('div', { class: 'pp-b' }, h('div', {}, h('b', {}, p.name), h('span', { class: 'proj-type t-' + projType(p.path) }, TYPE_NAME[projType(p.path)] || '其他')), h('em', {}, prettyPath(p.path))),
      h('span', { class: 'pp-ch' }, '⌄')),
    h('div', { class: 'side-sec lvl' }, '本项目的任务'),
    h('div', { class: 'side-nav' + (!cur ? ' on' : ''), onclick: () => openTask(null) }, icon('overview'), h('span', {}, '项目首页'), h('em', {}, { video: '成片 · 进度', post: '成图 · 进度', software: '预览 · 改动', data: '结论 · 进度', research: '报告 · 进度' }[projType(p.path)] || '文件 · 进度')),
    h('button', { class: 'new-task', onclick: () => Composer.open() }, '＋ 派个新任务', h('kbd', {}, '⌘L')),
    h('div', { class: 'side-list' },
      need.length ? h('div', { class: 'side-sec need' }, '等你处理', h('em', {}, need.length)) : null, ...need.map(card),
      h('div', { class: 'side-sec' }, '正在进行', h('em', {}, run.length)), ...(run.length ? run.map(card) : [h('div', { class: 'side-sub' }, '没有在进行的任务。点上面「派个新任务」，或在项目首页说一句。')]),
      done.length ? h('div', { class: 'side-sec' }, '已完成', h('em', {}, done.length)) : null, ...doneShown.map(card),
      done.length > 6 ? h('div', { class: 'side-sec more', onclick: () => { S.side.doneAll = !S.side.doneAll; renderTaskSide(true); save(); } }, h('span', {}, S.side.doneAll ? '收起 ▴' : `还有 ${done.length - 6} 个 ▾`)) : null,
      tiny.length ? h('div', { class: 'side-sec more', title: '一两句话、没做出文件的短对话', onclick: () => { S.side.tinyOpen = !S.side.tinyOpen; renderTaskSide(true); save(); } }, h('span', {}, (S.side.tinyOpen ? '收起' : '随手问的') + ` ${tiny.length} 个 ` + (S.side.tinyOpen ? '▴' : '▾'))) : null,
      ...(S.side.tinyOpen ? tiny.map(card) : [])),
    Daemon.foot('关了窗口任务也照跑'));
  const sl = $('.side-list', side); if (sl) sl.scrollTop = scroll;
  native('badge', { count: S.terms.filter(x => termStatus(x).need).length });
}

/* ---------------- 打开任务 / 项目首页 ---------------- */
function wsKey(key) { return S.project + '::' + key; }
// 扔掉当前项目里一个任务的布局：先把它那些格子（DOM、查看器、对话视图的轮询）释放掉，再删布局。
// 以前只删布局，格子留在 frames 里，之后谁也找不到它们、永远不收
function dropLayout(key) {
  const w = S.ws[wsKey(key)];
  if (w) for (const id of Object.keys(w.panes || {})) disposeFrame(id);
  delete S.ws[wsKey(key)];
}
const recentTasks = [];   // 最近打开过的任务（布局键「项目::任务」），最近的在前；releaseOld 按它留格子
async function openTask(key, opt = {}) {
  UI_NAV++;
  Peek?.close?.(true);
  if (S.atHub) Hub.leave();
  if (S.atDirect) Direct.leave();
  if (!key && isHub(S.project)) return goOverview();
  S.atOverview = false;
  S.cur[S.project] = key || null;
  // 记下最近打开的任务；换任务后稍等一下，把太久没看的任务的格子收掉（换项目时 switchProject 也会收）
  if (key) { const k = wsKey(key); recentTasks.splice(0, recentTasks.length, k, ...recentTasks.filter(x => x !== k).slice(0, 9)); }
  clearTimeout(openTask.rel); openTask.rel = setTimeout(releaseOld, 1500);
  if (key) {
    const t = TM.get(key);
    if (!t) { S.cur[S.project] = null; return openTask(null); }
    if (!S.ws[wsKey(key)]) S.ws[wsKey(key)] = TaskPage.layout(t);
    else TaskPage.toRail(S.ws[wsKey(key)]);
    if (t.tg && !TaskPage.cache[t.tg]) TaskPage.load(t);
    TaskPage.autoMode(t);
    S.seen = S.seen || {};
    for (const id of t.terms) S.seen[id] = Date.now() / 1000;
  }
  setMode('work', true);
  render(); renderTaskSide(true); renderWsbar(); Dispatch.render();
  gmEnter(key ? $('.trail') : $('#home'));
  const w = W();
  if (w) { const c = leaves(w.root).find(id => w.panes[id].role === 'conv') || w.focus; setFocus(c); }
  native('title', { text: (key ? TM.get(key)?.title + ' — ' : '') + base(S.project) });
  save();
}

/* ---------------- 任务页 ---------------- */
const TaskPage = {
  cache: {},          // 任务记录（/api/tasks/<id>）：产出、子任务、轮次
  async load(t) {
    if (!t?.tg) return null;
    try { this.cache[t.tg] = await api('/api/tasks/' + encodeURIComponent(t.tg)); } catch (e) { return null; }
    // 交接 / 接着做之后，同一个任务换到了新的对话：那几段对话的产出也要算进来（12-09 用户在产出库看不到交接后渲的视频）
    const more = this.tids(t).filter(id => id !== t.tg && Date.now() - (this.moreAt[id] || 0) > 15000);
    await Promise.all(more.map(id => { this.moreAt[id] = Date.now(); return api('/api/tasks/' + encodeURIComponent(id)).then(x => { this.cache[id] = x; }).catch(() => {}); }));
    // 第一次有了产出或子任务：把右边展开
    const w = S.ws[wsKey(t.key)];
    const d = this.cache[t.tg];
    if (w?.slim && ((d.children || []).length || this.outputs(t).length)) {
      w.slim = false;
      if (w.root.t === 'split') w.root.r = w.root.dir === 'row' ? 0.5 : 0.62;
      if (S.cur[S.project] === t.key) { render(); toast('有产出了，右边展开'); }
      save();
    }
    if (S.cur[S.project] === t.key) { this.refreshRail(); renderWsbar(); TaskRail.refresh(); }
    return this.cache[t.tg];
  },
  moreAt: {},
  // 这个任务跑过的所有对话编号：记下的那段 + 它各个终端现在的对话
  tids(t) {
    const out = t?.tg ? [t.tg] : [];
    for (const id of t?.terms || []) { const tid = tidOf(S.terms.find(x => x.id === id)); if (tid && !out.includes(tid)) out.push(tid); }
    return out;
  },
  outputs(t) {
    const files = {};
    const add = (path, kind, when, agent) => { if (/\/\.agentbar\/|tool-results|\/tmp\//.test(path)) return; const o = files[path]; if (!o || when > o.t) files[path] = { path, kind, t: when, agent }; };
    if (t?.tg && this.cache[t.tg]) {
      for (const id of this.tids(t)) for (const f of this.cache[id]?.outputs || []) add(f.path, f.kind, f.t, f.agent);
    }
    // 陪练任务刚写出的文件（还没进后台会话日志前也立刻在产出库里显示，避免卡在等待）
    if (typeof Coach !== 'undefined' && t?.project && Coach._dirFiles?.[t.project]?.length && Coach.task()?.key === t.key) {
      for (const f of Coach._dirFiles[t.project]) add(f.path, f.kind, f.t, f.agent);
    }
    return Object.values(files).filter(f => f.kind !== 'mention' || ['video', 'image', 'audio'].includes(Viewers.kindOf(f.path))).sort((a, b) => b.t - a.t);
  },
  // 第一次打开一个任务：左对话、右上产出、右下子任务 / 改动
  layout(t) {
    const ids = { c: 'p' + uid(), s: 'p' + uid(), p: 'p' + uid() };
    const conv = t.terms.length ? { kind: 'term', term: t.adopted || t.terms[0], tabs: t.parallel ? [t.adopted || t.terms[0]] : [...t.terms], role: 'conv' }
      : { kind: 'view', viewer: 'convo', task: t.key, role: 'conv', title: '对话记录' };
    const panes = {
      [ids.c]: conv,
      [ids.s]: { kind: 'view', viewer: 'taskstage', task: t.key, role: 'stage', path: S.project },
      [ids.p]: { kind: 'view', viewer: 'taskpanel', task: t.key, role: 'panel', path: S.project, title: '子任务 · 改动' },
    };
    let left = leaf(ids.c);
    if (t.parallel && !t.adopted && t.terms.length > 1) {
      // 同一件事派给几家：几列并排
      const cols = t.terms.map((id, i) => { const pid = i ? 'p' + uid() : ids.c; panes[pid] = { kind: 'term', term: id, tabs: [id], role: 'conv', group: t.key, groupIdx: i + 1, groupN: t.terms.length }; return pid; });
      const even = list => list.length === 1 ? leaf(list[0]) : { t: 'split', dir: 'row', r: 1 / list.length, a: leaf(list[0]), b: even(list.slice(1)) };
      left = even(cols);
      delete panes[ids.p];
      return { root: { t: 'split', dir: 'col', r: 0.62, a: left, b: leaf(ids.s) }, panes, focus: ids.c, lastTerm: ids.c, lastViewer: ids.s, slim: true, rail2: true };
    }
    const sum = TM.summary(t);
    const busy = (sum?.outputs_n || 0) + (sum?.children_n || 0) > 0;
    delete panes[ids.p];
    return { root: { t: 'split', dir: 'row', r: 0.5, a: left, b: leaf(ids.s) }, panes, focus: ids.c, lastTerm: ids.c, lastViewer: ids.s, slim: !busy, rail2: true };
  },
  // 打开对话就看到最近的记录：没在跑的任务默认「对话」（停在最新一轮），在跑 / 等你批准的看终端
  autoMode(t) {
    const w = S.ws[wsKey(t.key)];
    if (!w) return;
    const st = TM.status(t);
    for (const id of leaves(w.root)) {
      const p = w.panes[id];
      if (p.kind !== 'term' || p.group) continue;
      const term = S.terms.find(x => x.id === p.term);
      if (!term || term.agent === 'shell') continue;
      // 默认看对话（像总调度那样）；你点过「终端」的格子保持终端；第一次启动卡在设置问题上时看终端
      const want = term.kind === 'cx' || (!p.forceTerm && !(st.group === 'need' && !t.tg));   // 程序模式没有终端画面：一直看对话
      if (!!p.summary !== want) p.summary = want;
    }
  },
  // 旧布局里的「子任务 · 改动」格：侧栏都有了，去掉它（只做一次）
  toRail(w) {
    if (!w || w.rail2) return;
    w.rail2 = true;
    const id = Object.keys(w.panes).find(k => w.panes[k].role === 'panel' && w.panes[k].viewer === 'taskpanel');
    if (!id || leaves(w.root).length < 2) return;
    const f = findParent(w.root, id);
    if (!f?.parent) return;
    const sib = f.parent.a === f.node ? f.parent.b : f.parent.a;
    Object.keys(f.parent).forEach(k => delete f.parent[k]);
    Object.assign(f.parent, sib);
    delete w.panes[id];
    disposeFrame(id);
    if (w.focus === id) w.focus = leaves(w.root)[0];
    if (w.root.t === 'split' && w.root.dir === 'row' && w.root.r < 0.5) w.root.r = 0.5;
  },
  stageId() { const w = W(); return w && leaves(w.root).find(id => w.panes[id].role === 'stage'); },
  refreshRail() { const sid = this.stageId(); const f = sid && frames.get(sid); if (f) { f._hsig = null; const r = $('.t-rail', f); if (r) r.replaceWith(this.rail(TM.get(S.cur[S.project]), sid)); } },
  // 产出轨：只放本任务的产出；同名不同版本串成版本链
  rail(t, sid) {
    const outs = this.outputs(t).filter(f => ['video', 'image', 'doc', 'audio', 'code'].includes(Viewers.kindOf(f.path)));
    const vkey = p => base(p).replace(/[-_ ]?v\d+(?=\.[^.]+$)/i, '').toLowerCase();
    const groups = new Map();
    for (const f of outs) { const k = dirOf(f.path) + '/' + vkey(f.path); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(f); }
    const cur = W()?.panes[sid]?.path;
    const chip = (f, vers) => {
      const k = Viewers.kindOf(f.path);
      const visual = k === 'video' || k === 'image';
      return h('button', { class: 'rail-it' + (cur === f.path ? ' on' : ''), title: f.path, draggable: 'true', ondragstart: e => e.dataTransfer.setData('text/x-agent-path', f.path),
        onclick: () => openFile(f.path, { pane: sid }) },
        visual ? h('img', { src: thumb(f.path, 200), loading: 'lazy' }) : h('span', { class: 'rail-ic' }, Viewers.iconFor(f.path)),
        h('div', { class: 'rail-cap' }, h('b', {}, base(f.path)), h('em', {}, (vers?.length > 1 ? `${vers.length} 个版本 · ` : '') + ago(f.t))),
        vers?.length > 1 && k === 'video' ? h('span', { class: 'rail-cmp', title: '最新两版卷帘对比', onclick: e => { e.stopPropagation(); openFile(vers[0].path, { pane: sid, compare: vers[1].path }); } }, '⇆') : null);
    };
    return h('div', { class: 't-rail' }, h('span', { class: 'rail-l' }, `本任务产出 ${outs.length}`),
      ...(outs.length ? [...groups.values()].slice(0, 14).map(list => chip(list[0], list)) : [h('span', { class: 'rail-empty' }, t?.tg ? '这个任务还没做出文件' : '等 Agent 开始干活，产出会出现在这里')]),
      h('button', { class: 'rail-all', onclick: () => openTask(null) }, '本项目全部产出 →'));
  },
  // 任务页顶栏
  header(t) {
    const st = TM.status(t), sum = TM.summary(t), d = t.tg && this.cache[t.tg];
    const helpers = [...new Set(helperAgents(sum).map(a => ({ 'claude-sub': 'claude' }[a] || a)))].filter(a => AGENTS[a]);
    return [
      h('button', { class: 'tp-back', title: '回项目首页', onclick: () => openTask(null) }, '‹ ', base(S.project)),
      h('span', { class: 'tp-logos' }, ...(t.parallel ? t.agents : [t.agents[0]]).map(a => logoImg(a, 'logo lg'))),
      h('b', { class: 'tp-title', title: t.prompt || t.title }, t.title),
      h('span', { class: 'ph-live ' + st.cls }, { run: '在跑', wait: '等你', idle: '等你说', done: '完成', down: '已断开' }[st.cls] + (d?.rounds?.length ? ` · 第 ${d.rounds.length} 轮` : '')),
      helpers.length ? h('span', { class: 'tp-help', title: '这个任务派活给了谁' }, '帮手', ...helpers.map(a => logoImg(a, 'logo sm'))) : null,
      h('span', { class: 'tp-meta' }, [sum?.tokens ? fmtTok(sum.tokens) + ' token' : '', sum?.children_n ? sum.children_n + ' 个子任务' : ''].filter(Boolean).join(' · ')),
      (() => {
        const c = TM.context(t);
        if (!c) return null;
        const lvl = CtxGuard.level(c.pct);
        return h('span', { class: 'ctx ' + lvl, role: 'button', onclick: e => { if (!e.target.closest('.ctx-go')) CtxGuard.settings(e.currentTarget); }, title: `这段对话已经用了上下文的 ${c.pct}%（窗口 ${fmtTok(c.size || 0)}）。太满了 Agent 会变迟钝、忘事；「浓缩接力」= 让它把前面的对话压缩成摘要，腾出空间接着做` },
          h('span', { class: 'ctx-l' }, '上下文'), h('span', { class: 'ctx-bar' }, h('i', { style: { width: Math.min(100, c.pct) + '%' } })), h('b', {}, c.pct + '%'),
          c.term?.alive ? h('button', { class: 'ctx-go', onclick: () => compactTask(t, c) }, '↻ 浓缩接力') : null);
      })(),
      h('div', { class: 'ws-actions' },
        (t.prompt || t.external) && !t.parallel ? h('select', { class: 'tp-redo', title: '用同样的需求让另一家重做一遍', onchange: e => { if (e.target.value) { redoWith(t, e.target.value); e.target.value = ''; } } },
          h('option', { value: '' }, '换一家重做…'), ...WORKERS().filter(a => a !== t.agents[0]).map(a => h('option', { value: a }, AGENTS[a].name))) : null,
        t.tg ? h('button', { onclick: () => openOrch(t.tg), title: '在「全部任务」大屏里看这个任务：人脑、子任务泳道、每一步' }, '大屏里看 ⌘2') : null,
        !t.external ? h('button', { onclick: () => { t.done = !t.done; save(); renderTaskSide(true); renderWsbar(); } }, t.done ? '重新打开' : '标记完成') : null,
        !t.external && !isHub(t.project) ? h('button', { class: 'ws-undo-btn', id: 'ws-undo-btn', title: '把这个任务改过、删掉的文字类文件恢复成派活前的样子', onclick: () => undoTask(t) }, '↺ 撤销本任务改动') : null,
        !t.external ? h('button', { class: 'danger-txt', title: '从工作台里去掉这个任务（结束它的终端；做出来的文件不动）', onclick: () => removeTask(t) }, '删除这个任务') : null)];
  },
};
async function undoTask(t) {
  let r;
  try { r = await api('/api/ws/undo-task', { key: t.key, project: t.project }); } catch (e) { r = { ok: false, error: e.message }; }
  if (!r.ok) { toast(r.error || '没法撤销', 'err'); return; }
  const n = r.changed.length + r.deleted.length + r.created.length;
  if (!n) { toast('从派活到现在，项目里的文字类文件没有变化，不用撤销' + (r.unsaved.length ? `（另有 ${r.unsaved.length} 个改过的文件不在快照里，没法恢复）` : '')); return; }
  // 只撤销这个任务的 Agent 自己写过 / 改过的文件（从它的对话记录里认）。项目里同一时间别人改的、新建的不动。
  // 以前按整个项目对比，派活期间你自己或别的任务新建的文件也会被一起挪走（自动测试里真碰上了）
  let d = null;
  if (t.tg) { try { d = await api('/api/tasks/' + encodeURIComponent(t.tg)); TaskPage.cache[t.tg] = d; } catch (e) { d = TaskPage.cache[t.tg] || null; } }
  const nf = s => String(s).normalize('NFC');
  const root = nf(t.project).replace(/\/+$/, '') + '/';
  const mine = new Set([...(d?.outputs || []), ...(d?.children || []).flatMap(k => k.outputs || [])]
    .filter(f => f.kind === 'write' || f.kind === 'edit').map(f => nf(f.path)).filter(p => p.startsWith(root)).map(p => p.slice(root.length)));
  const pick = arr => mine.size ? arr.filter(x => mine.has(nf(x))) : arr;
  // 被删掉的文件一律纳入恢复：真 Agent 是用命令行 rm 删的，对话记录里没有「写 / 改」这一类记录，按 mine 过滤就会漏掉。
  // 恢复只是把快照里的旧版本放回去（不会删任何东西），所以不怕放多；界面上会逐个列出来
  const sel = { changed: pick(r.changed), deleted: r.deleted, created: pick(r.created) };
  const others = [...r.changed, ...r.created].filter(x => mine.size && !mine.has(nf(x)));
  if (mine.size && !sel.changed.length && !sel.deleted.length && !sel.created.length) {
    toast(`这个任务写过的文件都没变化，不用撤销（项目里另有 ${others.length} 个文件是别处改的，没动）`); return;
  }
  const live = t.terms.map(id => S.terms.find(x => x.id === id)).filter(x => x?.alive && termStatus(x).cls === 'run');
  const list = (name, arr) => arr.length ? `${name} ${arr.length} 个：${arr.slice(0, 6).join('、')}${arr.length > 6 ? ' 等' : ''}。` : '';
  const ok = await ask(`撤销「${t.title}」的改动？`,
    `恢复成 ${new Date(r.snapshot_t * 1000).toLocaleString('zh-CN', { hour12: false })} 派活前的样子。` + list('改过的', sel.changed) + list('删掉的（会恢复）', sel.deleted) + list('新建的（挪进「撤销时移走」文件夹，不删）', sel.created) +
    (others.length ? ` 另有 ${others.length} 个不是这个任务写的（你自己或别的任务改的）：${others.slice(0, 4).join('、')}${others.length > 4 ? ' 等' : ''}，保持原样。` : '') +
    (r.complete ? '' : ' ⚠ 派活时项目太大，快照没拍全：没拍到的文件不会动。') + (r.unsaved.length ? ` 另有 ${r.unsaved.length} 个改过的文件不在快照里，保持原样。` : '') +
    (mine.size ? '' : ' 注意：没从对话记录里认出它写了哪些文件，所以按整个项目对比，这段时间别的任务或你自己改的文件也会一起回去。') +
    ' 确认之后又被改过的会跳过；视频、图片这类大文件不在快照里。' + (live.length ? ' 它还在干活，最好先点「停下」。' : ''),
    '确定撤销', true, {
      safe: true,
      cancelText: '先不撤',
      note: '新建的文件会挪进项目的「撤销时移走」文件夹，不会删除；被覆盖的当前版本也会先备份在那里，想反悔随时能找回来。聊天记录不受影响。',
    });
  if (!ok) return false;
  const confirm = { t: r.now_t, ...sel };
  const a = await api('/api/ws/undo-task', { key: t.key, project: t.project, apply: true, confirm }).catch(e => ({ ok: false, error: e.message }));
  if (!a.ok) { toast('没撤销成：' + (a.error || ''), 'err'); return false; }
  toast(`已撤销：恢复 ${a.restored.length} 个文件` + (a.moved.length ? `，新建的 ${a.moved.length} 个挪到了「撤销时移走」` : '') + (a.backed ? `；撤销前的 ${a.backed} 个版本也存在那里` : '') + (a.skipped_n ? `；${a.skipped_n} 个刚又被改过或不在确认清单里，没动` : ''), a.skipped_n ? '' : 'ok');
  TaskPage.refreshRail();
  if (typeof Coach !== 'undefined' && Coach.task()?.key === t.key) Coach.markReverted();
  return true;
}
async function compactTask(t, c, auto = false) {
  const term = c.term;
  if (!term?.alive) { if (!auto) toast('这个任务的终端没开着', 'err'); return false; }
  if (!termUp()) { if (!auto) toast('后台小助手没连上，现在不能浓缩', 'err'); return false; }   // 断线 / 不稳时绝不往终端里打 /compact
  if (termStatus(term).cls === 'run') { if (!auto) toast('它正在干活，等这一步做完再浓缩', 'err'); return false; }
  if (!auto && !await ask('浓缩接力：把前面的对话压缩成摘要？', `会在 ${AGENTS[term.agent]?.name || ''} 里执行 /compact：前面的细节压成一段摘要，上下文腾出来，接着做这个任务。压缩要花一点额度和几十秒。现在用了 ${c.pct}%。`, '开始浓缩')) return;
  const ok = await typeInto(term.id, '/compact');
  if (ok !== false) toast(auto ? `「${t.title}」上下文到了 ${c.pct}%，已自动浓缩` : '已经让它浓缩了，几十秒后上下文会降下来', 'ok');
  CtxGuard.done[t.key] = Date.now();
  return ok !== false;
}

/* ---------------- 上下文阈值：到了提醒（可选自动浓缩） ---------------- */
const CtxGuard = {
  warned: {}, done: {},
  cfg() { return S.ctxCfg || (S.ctxCfg = { at: 80, auto: false }); },
  level(pct) { const at = this.cfg().at; return pct >= at + (100 - at) / 2 ? 'bad' : pct >= at ? 'warn' : ''; },
  // 定时检查所有工作台任务（tick 里调用）
  check() {
    const { at, auto } = this.cfg();
    const hits = [];
    const up = termUp();
    for (const t of Object.values(S.local || {})) {
      if (t.done) continue;
      const c = TM.context(t);
      if (!c || !c.term?.alive) continue;
      if (c.pct < at - 10) { delete this.warned[t.key]; continue; }
      if (c.pct < at) continue;
      hits.push({ t, c });
      if (Date.now() - (this.done[t.key] || 0) < 5 * 60 * 1000) continue;   // 刚浓缩过，等它降下来
      if (auto) { if (up && termStatus(c.term).cls !== 'run') compactTask(t, c, true); continue; }   // 断线期间不自动浓缩
      if (this.warned[t.key]) continue;
      this.warned[t.key] = c.pct;
      toast(`「${t.title}」的上下文用到 ${c.pct}% 了（你设的提醒线是 ${at}%）。顶上「待你拍板」里可以一键浓缩`, 'err');
      native('notify', { title: '上下文快满了', body: `「${t.title}」用到 ${c.pct}%，可以浓缩接力`, id: 'ctx-' + t.key });
    }
    this.hits = hits;
  },
  settings(anchor) {
    $('#pj-menu')?.remove();
    const r = anchor.getBoundingClientRect();
    const cfg = this.cfg();
    const m = h('div', { id: 'pj-menu', class: 'more-pop on ctx-pop', style: { position: 'fixed', top: (r.bottom + 6) + 'px', left: Math.max(8, r.left - 60) + 'px' }, onclick: e => e.stopPropagation() },
      h('b', {}, '上下文提醒线'),
      h('em', {}, '对话用掉的上下文超过这条线：提醒你（或自动浓缩）。所有任务共用'),
      h('div', { class: 'ctx-steps' }, ...[60, 70, 75, 80, 85, 90].map(v => h('button', { class: cfg.at === v ? 'on' : '', onclick: () => { cfg.at = v; save(); this.warned = {}; m.remove(); renderWsbar(); renderTaskSide(true); toast(`提醒线改成 ${v}%`, 'ok'); } }, v + '%'))),
      h('label', { class: 'ctx-auto' }, h('input', { type: 'checkbox', checked: cfg.auto, onchange: e => { cfg.auto = e.target.checked; save(); toast(cfg.auto ? '到线自动浓缩：等它手上这一步做完再做，做完告诉你' : '到线只提醒，不自动浓缩', 'ok'); } }), '到线自动浓缩（等它空下来再做，做完告诉你）'),
      h('em', {}, 'Claude Code、Codex 自己快满时也会自动压缩；这里是提前一点、由你掌控。'));
    document.body.append(m);
    setTimeout(() => document.addEventListener('click', () => m.remove(), { once: true }), 0);
  },
};
// 左边任务卡右键：打开 / 大屏里看 / 标记完成 / 删除
function taskMenu(t, e) {
  $('#pj-menu')?.remove();
  const go = f => () => { m.remove(); f(); };
  const m = h('div', { id: 'pj-menu', class: 'more-pop on', style: { position: 'fixed', top: Math.min(e.clientY + 4, innerHeight - 180) + 'px', left: Math.min(e.clientX + 4, innerWidth - 200) + 'px' }, onclick: ev => ev.stopPropagation() },
    h('button', { onclick: go(() => openTask(t.key)) }, '打开'),
    t.tg ? h('button', { onclick: go(() => openOrch(t.tg)) }, '大屏里看') : null,
    !t.external ? h('button', { onclick: go(() => { t.done = !t.done; save(); renderTaskSide(true); renderWsbar(); }) }, t.done ? '重新打开' : '标记完成') : null,
    !t.external ? h('button', { class: 'danger-txt', onclick: go(() => removeTask(t)) }, '删除这个任务…')
      : h('button', { onclick: go(() => { (S.hiddenTasks = S.hiddenTasks || []).push(t.tg); save(); renderTaskSide(true); toast('已从列表里去掉（对话记录还在）'); }) }, '从列表里去掉'));
  document.body.append(m);
  setTimeout(() => document.addEventListener('click', () => m.remove(), { once: true }), 0);
}
async function removeTask(t) {
  const alive = t.terms.map(id => S.terms.find(x => x.id === id)).filter(x => x?.alive);
  if (!await ask(`删除这个任务：「${t.title}」？`, (alive.length ? `它的 ${alive.length} 个终端会被结束。` : '') + '做出来的文件不会动；对话记录也还留在电脑上，⌘2「全部任务」里还能找到。', '删除', true)) return;
  for (const x of t.terms) {
    try { await termApi(`/api/terms/${x}/kill`, {}); } catch (e) {}
    setTimeout(() => termApi(`/api/terms/${x}/forget`, {}).catch(() => {}), 1500);
  }
  const w = S.ws[wsKey(t.key)];
  if (w) for (const id of Object.keys(w.panes)) disposeFrame(id);
  delete S.ws[wsKey(t.key)];
  delete S.local[t.key];
  (S.removed = S.removed || []).push(...t.terms);
  if (t.tg && !Object.values(S.local).some(x => x.tg === t.tg)) (S.hiddenTasks = S.hiddenTasks || []).push(t.tg);
  save();
  await openTask(null);
  toast('已删除任务');
}
async function redoWith(t, agent) {
  const prompt = t.prompt || t.title;
  const term = await createTerm(agent, { title: AGENTS[agent].name + ' · ' + TM.short(prompt) });
  const key = TM.create({ project: S.project, prompt, title: TM.short(prompt) + '（' + AGENTS[agent].name + ' 重做）', agents: [agent], terms: [term.id] });
  await openTask(key);
  typeInto(term.id, prompt).catch(e => toast('没派出去：' + e.message, 'err'));
}

/* 新任务：开终端 → 建任务 → 进去（或者后台）→ 把话打进去 */
async function startTask(text, agents, opt = {}) {
  text = (text || '').trim();
  agents = agents?.length ? agents : ['claude'];
  const terms = [];
  const proj = opt.project || S.project;   // 开在哪个项目（不改你当前所在的项目）
  // 几家同时做同一件事：各自在自己的地方改（git 项目开独立副本，别的项目各写各的输出文件夹），不互相覆盖
  const par = agents.length > 1 && !isHub(proj) && !opt.shared;
  const parKey = par ? 'par-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) : '';
  const notes = {};
  for (const a of agents) {
    let cwd;
    if (par) { try { const r = await api('/api/ws/par/create', { key: parKey, project: proj, agent: a }); cwd = r.cwd; notes[a] = r.note; } catch (e) { toast(`${AGENTS[a].name} 的独立副本没开成，会直接改项目里的文件：` + e.message, 'err'); } }
    terms.push(await createTerm(a, { project: proj, cwd, ...(opt.kind ? { kind: opt.kind } : {}), model: agents.length === 1 && canModel(a) ? opt.model : '', effort: agents.length === 1 && canEffort(a) ? opt.effort : '', title: opt.title || (agents.length > 1 ? AGENTS[a].name + ' · ' : '') + (TM.short(text) || AGENTS[a].name) }));
  }
  const key = TM.create({ project: proj, prompt: opt.prompt || text, title: opt.title, agents, terms: terms.map(x => x.id), parallel: agents.length > 1, model: opt.model || '', effort: opt.effort || '', parKey });
  if (opt.onKey) opt.onKey(key);
  // 派活前给项目里的文字类文件拍快照，之后能「撤销本任务改动」（总调度不拍）
  const snap = isHub(proj) ? null : api('/api/ws/snapshot-task', { key, project: proj }).catch(() => null);
  if (opt.stay || proj !== S.project || opt.background && S.cur[S.project]) { renderTaskSide(true); if (!opt.quiet) toast(`已开新任务「${TM.get(key).title}」，在左边「正在进行」里`, 'ok'); }
  else await openTask(key);
  // 这个项目有关联资料文件夹：告诉 Agent 在哪（只加在发出去的话后面，任务标题不变）
  const kids = S.projects.find(x => x.path === proj)?.children || [];
  const say = text && kids.length ? text + `（这个项目还有关联资料文件夹：${kids.join('、')}，需要时可以去里面找。）` : text;
  // 先把你这句画进对话里（等终端起来、拍快照的这几秒，页面上看得到它在发）
  if (text) Chat.sent(key, say);
  // 撤销用的快照：通常 1 秒内；外置盘忙时会很久，最多等 10 秒就先派活
  if (snap) await Promise.race([snap, new Promise(r => setTimeout(r, 10000))]);
  if (text) await Rewind.snap(TM.get(key));
  let fail = null;
  if (text) await Promise.all(terms.map((x, i) => typeInto(x.id, notes[agents[i]] ? say + `\n\n（Volvox：${notes[agents[i]]}）` : say)))
    .then(rs => { if (rs.every(r => r === false)) fail = new Error('终端没收下这句话'); })
    .catch(e => { fail = e; toast('没派出去：' + e.message, 'err'); });
  if (fail && opt.onFail) opt.onFail(fail, text);   // 调用方把话还给用户（绝不丢字）
  return key;
}
/* 并行对比：采纳一家，其他收起 */
function adopt(termId) {
  const t = TM.get(S.cur[S.project]);
  if (!t) return;
  t.adopted = termId;
  dropLayout(t.key);   // 旧布局的格子一起释放（以前这里是个什么都不做的空循环）
  S.ws[wsKey(t.key)] = TaskPage.layout(t);
  save(); render(); renderTaskSide(true); renderWsbar();
  toast('已采纳 ' + AGENTS[S.terms.find(x => x.id === termId)?.agent]?.name + ' 的方案，接着在左边跟它说', 'ok');
}

/* ---------------- 项目首页 ---------------- */
const NOISE = /\/(frames?|抽帧|截帧|thumbs?|cache|\.cache|tmp|node_modules|__pycache__|\.agentbar|\.git|\.claude|\.codex|dist|build|out-tsc)\//i;
const fmtT = x => { x = Math.max(0, x || 0); const m = Math.floor(x / 60), s = Math.floor(x % 60); return m + ':' + String(s).padStart(2, '0'); };

/* 自己的播放器：深色底控 + 声音波形（点波形跳过去），不用浏览器默认的灰条 */
function miniPlayer(path, opt = {}) {
  const v = h('video', { src: raw(path), preload: 'metadata', poster: thumb(path, 960), playsinline: true });
  const big = h('button', { class: 'mp-big', title: '播放' }, icon('play'));
  const playBtn = h('button', { class: 'mp-btn', title: '播放 / 暂停' }, icon('play'));
  const time = h('span', { class: 'mp-time' }, '0:00 / –');
  const wave = h('div', { class: 'mp-wave', title: '点哪里跳到哪里' });
  const head = h('i', { class: 'mp-head' });
  const fs = h('button', { class: 'mp-btn', title: '全屏' }, icon('max'));
  const toggle = () => { v.paused ? v.play() : v.pause(); };
  let bars = [];
  const draw = () => {
    const p = v.duration ? v.currentTime / v.duration : 0;
    head.style.left = (p * 100) + '%';
    const k = Math.round(p * bars.length);
    bars.forEach((el, i) => el.classList.toggle('on', i < k));
    time.textContent = fmtT(v.currentTime) + ' / ' + (v.duration ? fmtT(v.duration) : '–');
  };
  const seek = e => { const r = wave.getBoundingClientRect(); if (v.duration) { v.currentTime = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * v.duration; draw(); } };
  wave.addEventListener('pointerdown', e => { seek(e); wave.setPointerCapture(e.pointerId); const mv = ev => seek(ev); wave.addEventListener('pointermove', mv); wave.addEventListener('pointerup', () => wave.removeEventListener('pointermove', mv), { once: true }); });
  v.addEventListener('timeupdate', draw);
  v.addEventListener('loadedmetadata', draw);
  v.addEventListener('play', () => { playBtn.replaceChildren(icon('pause')); big.classList.add('gone'); });
  v.addEventListener('pause', () => { playBtn.replaceChildren(icon('play')); });
  playBtn.onclick = toggle; big.onclick = toggle; v.onclick = toggle;
  fs.onclick = () => v.requestFullscreen?.();
  api('/api/ws/wave?path=' + encodeURIComponent(path)).then(r => {
    const pk = r.peaks?.length ? r.peaks : Array.from({ length: 120 }, () => .12);
    bars = pk.map(x => h('i', { style: { height: Math.max(10, Math.round(x * 100)) + '%' } }));
    wave.replaceChildren(...bars, head); draw();
  }).catch(() => {});
  return h('div', { class: 'mp' + (opt.cls ? ' ' + opt.cls : '') }, h('div', { class: 'mp-screen' }, v, big),
    h('div', { class: 'mp-bar' }, playBtn, time, wave, fs));
}

/* 文档 / 代码卡片：直接显示开头几行，不是一个空图标 */
const snipCache = {};
function snippet(path) {
  const pre = h('pre', { class: 'ov-snip' + (/\.md$/i.test(path) ? ' md' : '') });
  const fill = txt => { pre.textContent = txt; };
  if (snipCache[path] !== undefined) fill(snipCache[path]);
  else api('/api/ws/text?limit=2400&path=' + encodeURIComponent(path)).then(r => {
    const lines = (r.text || '').split('\n').map(x => /\.md$/i.test(path) ? x.replace(/^#+\s*/, '').replace(/\*\*/g, '').replace(/^\s*[-*] \[[ xX]\]\s*/, '· ') : x).filter(x => x.trim()).slice(0, 8);
    snipCache[path] = lines.join('\n'); fill(snipCache[path]);
  }).catch(() => fill(''));
  return pre;
}

const Home = {
  agents: ['claude'], multi: false,
  async render() {
    const el = $('#home');
    const p = S.projects.find(x => x.path === S.project);
    const info = S.pinfo[S.project];
    if (!p) { el.replaceChildren(); return; }
    if (S.setup?.agents && !this.agents.some(a => Setup.isReady(a))) this.agents = [Setup.defaultAgent()];
    const type = projType(p.path);
    const tasks = TM.list(S.project).map(t => ({ t, st: TM.status(t), sum: TM.summary(t) }));
    const live = tasks.filter(x => x.st.group !== 'done').slice(0, 3);
    let recent = (info?.agent_outputs || []).filter(f => f.exists !== false && !NOISE.test(f.path) && (f.kind !== 'mention' || ['video', 'image'].includes(f.kind_)));
    const byAgents = recent.length > 0;
    if (!recent.length) recent = (info?.recent || []).filter(f => !NOISE.test(f.path) && ['video', 'image', 'doc'].includes(f.kind)).slice(0, 8).map(f => ({ path: f.path, t: f.mtime, kind_: f.kind }));
    let marks = {};
    try { marks = (await api('/api/ws/marks?project=' + encodeURIComponent(S.project))).marks || {}; } catch (e) {}
    // 同一个东西的几版（xx-v1 / xx_v2 / xx v3）叠成一张卡；定稿的排前面
    const vkey = f => dirOf(f.path) + '/' + base(f.path).replace(/[-_ ]?v\d+(?=\.[^.]+$)/i, '').toLowerCase();
    const stacks = new Map();
    for (const f of recent) { const k = vkey(f); if (!stacks.has(k)) stacks.set(k, []); stacks.get(k).push(f); }
    const stackList = [...stacks.values()].map(list => { const star = list.find(f => marks[f.path]); return { top: star || list[0], n: list.length, star: !!star, list }; })
      .sort((a, b) => b.star - a.star || (b.top.t || 0) - (a.top.t || 0));
    const starredVideo = Object.keys(marks).find(p => Viewers.kindOf(p) === 'video');
    const latestVideo = type === 'software' ? null : (starredVideo ? { path: starredVideo, star: true } : null) || recent.find(f => (f.kind_ || Viewers.kindOf(f.path)) === 'video') || (info?.recent || []).find(f => f.kind === 'video' && !NOISE.test(f.path));
    const eg = { video: '「把第 4 段字幕放大两号重渲」', post: '「按小红书规格出 3 版封面」', software: '「跑一遍测试，把失败的修好」', data: '「按年级交叉分析这批数据，出一页结论」', research: '「查一下最近一个月这个话题的主要观点，列出处」' }[type] || '「整理一下这个文件夹里的资料」';
    const input = h('textarea', { class: 'hc-input', rows: 2, placeholder: `给 ${p.name} 派一件新活，例如：${eg}，或者把文件、截图拖进来…` });
    const go = h('button', { class: 'hc-go' }, this.agents.length > 1 ? `并行对比 ${this.agents.length} 家` : '开新任务', h('kbd', {}, '⌘↵'));
    const send = () => {
      const v = input.value.trim();
      if (!v) { input.focus(); return; }
      const notReady = S.setup?.agents ? this.agents.find(a => !Setup.isReady(a)) : null;
      if (notReady) { toast(Setup.whyNotReady(notReady) + '（你写的字还在框里）', 'err'); return; }
      if (!S.online.term) { toast('后台小助手没在运行，现在发不出去（你写的字还在框里；点左下角重启）', 'err'); return; }
      const lost = () => { input.value = input.value || v; native('copy', { text: v }); toast('这句没派出去，已放回输入框，也复制到了剪贴板', 'err'); };
      startTask(v, this.agents, { model: this.agents.length === 1 ? this.model : '', effort: this.agents.length === 1 ? this.effort : '', onFail: lost }).catch(e => { toast('没派出去：' + e.message, 'err'); lost(); });
      this.model = ''; this.modelTouched = false; this.effort = ''; this.effortTouched = false;
    };
    go.onclick = send;
    let adv = null;
    const syncAgents = () => { $('.hc-agents', el)?.replaceWith(chips()); go.firstChild.textContent = this.agents.length > 1 ? `并行对比 ${this.agents.length} 家` : '开新任务'; adv?._draw(input.value); };
    adv = Advisor.bar(this, syncAgents);
    let advT = 0;
    input.addEventListener('input', () => { clearTimeout(advT); advT = setTimeout(() => adv._draw(input.value), 180); });
    input.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || !e.shiftKey) && !e.isComposing) { e.preventDefault(); send(); } });
    const chips = () => h('div', { class: 'hc-agents' }, h('span', { class: 'dp-l' }, `给 ${p.name} 派给`), ...WORKERS().map(a => {
      const ok = !S.setup?.agents || Setup.isReady(a);
      const badge = ok ? null : !S.setup.agents[a]?.installed ? '没装' : !S.setup.agents[a]?.loggedIn ? '没登录' : '没接上';
      return h('button', {
        class: 'dp-agent' + (this.agents.includes(a) ? ' on' : ''),
        title: ok ? '点选；也可多选，让几家同做一件事对比' : Setup.whyNotReady(a),
        ...(ok ? {} : { 'aria-disabled': 'true', 'data-why': Setup.whyNotReady(a), 'data-fix': 'settings', 'data-fixlabel': '去设置' }),
        onclick: e => {
          if (!ok) return;
          if (this.multi || e.metaKey || e.shiftKey) this.agents = this.agents.includes(a) ? this.agents.filter(x => x !== a) : [...this.agents, a];
          else this.agents = [a];
          if (!this.agents.length) this.agents = [a];
          go.firstChild.textContent = this.agents.length > 1 ? `并行对比 ${this.agents.length} 家` : '开新任务';
          $('.hc-agents', el).replaceWith(chips()); adv?._draw(input.value);
        },
      }, logoImg(a), AGENTS[a].name, badge ? h('small', { style: { marginLeft: '4px', fontSize: '10px', color: 'var(--wait)' } }, badge) : null);
    }),
      h('button', { class: 'btn ghost' + (this.multi ? ' on' : ''), style: { padding: '2px 8px', fontSize: '11.5px' }, onclick: () => { this.multi = !this.multi; $('.hc-agents', el).replaceWith(chips()); } }, this.multi ? '✓ 多选对比中' : '多选对比'),
      h('span', { class: 'hc-hint' }, this.agents.length > 1 ? '同一句话几家各做一遍，并排比结果' : '点选一家，或点「多选对比」并行比结果'));
    // 进度.md：有待办就列待办（可派成任务）；没有待办就显示文档开头；没有文件才让 Claude 写一份
    let todos = [], progText = null;
    try {
      const r = await api('/api/ws/text?path=' + encodeURIComponent(S.project + '/进度.md'));
      progText = r.text;
      todos = [...r.text.matchAll(/^\s*[-*] \[([ xX])\]\s+(.+)$/gm)].map(m => ({ done: m[1] !== ' ', text: m[2].replace(/\*\*/g, '') }));
      todos = [...todos.filter(x => !x.done), ...todos.filter(x => x.done).slice(-4)].slice(0, 14);
    } catch (e) {}
    const progLines = progText ? progText.split('\n').filter(x => x.trim() && !/^\s*[-*] \[[ xX]\]/.test(x)).slice(0, 16) : [];
    const recs = recipes(type, info);
    const outCard = st => {
      const f = st.top || st;
      const k = Viewers.kindOf(f.path);
      const tk = TM.list(S.project).find(x => x.tg === f.task);
      return h('div', { class: 'ov-out', 'data-scrub': k === 'video' ? f.path : null, title: f.path, onclick: () => { if (tk) { openTask(tk.key).then(() => openFile(f.path, { pane: TaskPage.stageId() })); } else Quick.preview(f.path); } },
        (k === 'video' || k === 'image') ? h('img', { src: thumb(f.path, 320), loading: 'lazy' }) : (k === 'doc' || k === 'code') ? snippet(f.path) : h('div', { class: 'ov-ic' }, Viewers.iconFor(f.path)),
        h('div', { class: 'ov-cap' }, f.agent ? logoImg(f.agent === 'claude-sub' ? 'claude' : f.agent, 'logo sm') : null, h('span', {}, base(f.path)), h('em', {}, f.task_title ? TM.short(f.task_title, 8) : ago(f.t))),
        st.n > 1 ? h('span', { class: 'ov-stack', title: st.list.map(x => base(x.path)).join('\n') }, `${st.n} 版`) : null,
        (k === 'video' || k === 'image') ? h('span', { class: 'ov-drag' }, dragOut(f.path, '⠿')) : null,
        st.star || marks[f.path] ? h('span', { class: 'ov-star', title: marks[f.path]?.note ? '版本说明：' + marks[f.path].note : '' }, '★ 定稿') : null,
        marks[f.path]?.note ? h('em', { class: 'ov-vnote', title: marks[f.path].note }, marks[f.path].note) : null);
    };
    // 软件项目的主角：正在跑的预览 + 最近改动
    const swCard = () => {
      const box = h('div', { class: 'sw' }, h('div', { class: 'cv-empty sm' }, '正在看最近改了什么…'));
      Promise.all([api('/api/ws/ports?project=' + encodeURIComponent(S.project)).catch(() => ({})), api('/api/ws/changes?path=' + encodeURIComponent(S.project)).catch(() => ({}))]).then(([pr, ch]) => {
        const ports = pr.ports || [];
        const files = ch.git ? ch.files.filter(f => !NOISE.test(f.path)) : (info?.recent || []).filter(f => !NOISE.test(f.path) && ['code', 'doc'].includes(f.kind)).slice(0, 10).map(f => ({ path: f.path, t: f.mtime }));
        box.replaceChildren(
          ports.length ? h('div', { class: 'sw-ports' }, ...ports.map(x => h('button', { class: 'sw-port', title: '在浏览器里打开', onclick: () => native('openURL', { url: 'http://127.0.0.1:' + x.port }) }, h('i', { class: 'dot run' }), `localhost:${x.port}`, h('em', {}, x.command || ''), '打开 ↗'))) : h('div', { class: 'sw-none' }, '没有正在跑的网页预览（帮手启动本机预览后，链接会出现在这里）'),
          h('div', { class: 'sec' }, ch.git ? `还没提交的改动（${files.length}）` : '最近改过的文件'),
          files.length ? h('div', { class: 'sw-files' }, ...files.slice(0, 12).map(f => h('div', { class: 'sw-f', title: f.path, onclick: () => Quick.preview(f.path) },
            h('span', { class: 'sw-code c-' + (f.code || 'M').replace('?', 'N') }, { M: '改', A: '新', D: '删', '?': '新', R: '移' }[(f.code || 'M')[0]] || '改'),
            h('span', { class: 'sw-n' }, base(f.path)), h('em', { class: 'sw-d' }, f.path.replace(S.project + '/', '').split('/').slice(0, -1).join('/')),
            f.add ? h('span', { class: 'sw-add' }, '+' + f.add) : null, f.del ? h('span', { class: 'sw-del' }, '−' + f.del) : null, f.t ? h('em', {}, ago(f.t)) : null))) : h('div', { class: 'sw-none' }, '工作区是干净的'),
          ch.commits?.length ? h('div', { class: 'sw-log' }, ...ch.commits.slice(0, 4).map(c => h('div', {}, h('code', {}, c.id), h('span', {}, c.msg), h('em', {}, ago(+c.t))))) : null);
      });
      return box;
    };
    const mainHead = type === 'software' ? h('div', { class: 'hcard-h' }, icon('code'), h('b', {}, '预览 · 最近改动'))
      : h('div', { class: 'hcard-h' }, icon('video'), h('b', {}, latestVideo ? (latestVideo.star ? '★ 定稿 · ' : '最新成片 · ') + base(latestVideo.path) : '最新成果'),
          latestVideo ? h('button', { class: 'btn ghost', onclick: () => startTask(`看一下 @${latestVideo.path} ，按时间码列出要改的地方`, ['gemini']) }, '让 Gemini 审它') : null,
          recent.length ? h('button', { class: 'btn ghost pkg-btn', title: '把定稿的成片、封面、字幕、文案复制到一个「交付包」文件夹', onclick: () => Package.open(stackList, marks) }, '导出交付包') : null);
    el.replaceChildren(h('div', { class: 'home' },
      h('div', { class: 'hc' }, chips(), h('div', { class: 'hc-row' }, input, go), adv,
        recs.length ? h('div', { class: 'recipes' }, h('span', { class: 'dp-l' }, (TYPE_NAME[type] || '') + '项目常用'), ...recs.map(([a, label, text]) => h('button', { class: 'recipe', title: '点一下把这句话填进上面的框里，改完再发（不会直接派出去）', onclick: () => {
          input.value = text; input.focus();
          if (Setup.isReady(a)) { this.agents = [a]; syncAgents(); }
          else adv?._draw(text);
        } }, logoImg(a, 'logo sm'), label))) : null),
      live.length ? h('div', { class: 'home-live' }, ...live.map(({ t, st, sum }) => h('div', { class: 'hl ' + st.cls, onclick: () => openTask(t.key) },
        h('span', { class: 'tkc-logos' + (t.parallel ? ' par' : '') }, ...(t.parallel ? t.agents : [t.agents[0]]).map(a => logoImg(a, 'logo lg'))),
        h('div', { class: 'hl-b' }, h('b', {}, t.title), h('span', {}, st.text + (sum?.outputs_n ? ` · ${sum.outputs_n} 产出` : ''))),
        st.group === 'need' && st.term && !termStatus(st.term).setup && !isDangerTerm(st.term) ? h('button', { class: 'pri', onclick: e => { e.stopPropagation(); answer(st.term, true); } }, '↵ 允许') : h('span', { class: 'hl-go' }, st.group === 'need' && st.term && isDangerTerm(st.term) ? '有风险，去看 →' : t.parallel ? '看对比 →' : '进入 →')))) : null,
      h('div', { class: 'home-cols' },
        h('div', { class: 'home-card' },
          mainHead,
          type === 'software' ? swCard() : latestVideo ? miniPlayer(latestVideo.path) : null,
          recent.length ? h('div', { class: 'sec' }, byAgents ? `Agent 最近做出来的（${recent.length}）` : '项目里最近的文件（还没有 Agent 产出）') : null,
          h('div', { class: 'home-outs' }, ...stackList.slice(0, 8).map(outCard))),
        h('div', { class: 'home-col-r' },
        p.children?.length ? h('div', { class: 'home-card kids' },
          h('div', { class: 'hcard-h' }, icon('folder'), h('b', {}, '关联资料'), h('em', { class: 'hk-sub' }, '归在这个项目下面的文件夹，⌘P 能搜到里面的文件')),
          ...p.children.map(c => h('div', { class: 'hk-row' }, icon('folder'), h('b', { title: c }, base(c)),
            h('button', { class: 'btn ghost', onclick: () => native('reveal', { path: c }) }, '在访达打开'),
            h('button', { class: 'btn ghost', onclick: () => switchProject(c, null) }, '进去看'),
            h('button', { class: 'btn ghost', title: '不再归在这个项目下面，单独算一个项目', onclick: () => Projects.unparent(c) }, '取消关联')))) : null,
        Brain.card(S.project),
        (() => {
          const defAg = Setup.defaultAgent(), defName = AGENTS[defAg]?.name || '帮手';
          const progTitle = (type === 'video' || type === 'post') ? '作品进度 · 进度.md' : '项目进度 · 进度.md';
          return h('div', { class: 'home-card prog' },
            h('div', { class: 'hcard-h' }, icon('doc'), h('b', {}, progTitle), progText != null ? h('button', { class: 'btn ghost', onclick: () => Quick.preview(S.project + '/进度.md') }, '打开编辑') : null),
            ProgressWriter.busy(S.project) ? h('div', { class: 'prog-busy' }, h('span', { class: 'spin' }), ProgressWriter.busy(S.project)) : null,
            todos.length ? h('div', { class: 'todos' }, ...todos.map(td => h('div', { class: 'todo' + (td.done ? ' done' : '') }, h('span', { class: 'todo-ck' }, td.done ? '✓' : ''), h('span', { class: 'todo-t' }, td.text),
              td.done ? null : h('button', { class: 'todo-go', onclick: () => startTask(`完成 进度.md 里的这一项：「${td.text}」。做完后在 进度.md 里把它勾上。`, [defAg]) }, '派成任务 →'))))
              : progLines.length ? h('div', { class: 'prog-text', onclick: () => Quick.preview(S.project + '/进度.md') }, ...progLines.map(x => /^#+\s/.test(x) ? h('b', {}, x.replace(/^#+\s*/, '')) : h('span', {}, x.replace(/\*\*/g, '').replace(/^\s*[-*]\s+/, '· '))))
              : h('div', { class: 'side-sub' }, `这个项目还没有 进度.md。可以让 ${defName} 帮你写一份：`, h('button', { class: 'recipe', onclick: () => ProgressWriter.one(S.project) }, logoImg(defAg, 'logo sm'), '写一份进度清单')),
            progText != null && !todos.length && progLines.length ? h('div', { class: 'prog-hint' }, '进度.md 里没有「- [ ] 待办」格式的条目，所以不能一键派活。', h('button', { class: 'recipe', onclick: () => ProgressWriter.one(S.project, 'todo') }, logoImg(defAg, 'logo sm'), '整理成待办'))
              : null);
        })()))));
  },
};

/* ---------------- 顶栏中间：待你拍板（全部项目一个口径） ---------------- */
const Inbox = {
  sig: '', idx: 0,
  taskOf(term) {
    const t = Object.values(S.local || {}).find(x => x.terms.includes(term.id));
    const proj = t?.project || S.projects.find(pr => inProject(term, pr.path))?.path;
    return { t, proj, title: t?.title || term.title.replace(/^(Claude|Codex|Gemini) · /, '') };
  },
  lists() {
    const now = Date.now() / 1000;
    const need = [], run = [], fresh = [];
    const open = new Set(TM.get(S.cur[S.project])?.terms || []);   // 正开着看的任务不算「没看」
    S.seen = S.seen || {}; for (const id of open) S.seen[id] = now;
    for (const x of S.terms) {
      if (x.agent === 'shell') continue;
      const st = termStatus(x);
      if (st.need) need.push(x);
      else if (Direct.isChatTerm(x)) continue;   // 直接聊是聊天，不算「在干活 / 刚做完」（只在等你批准时提醒）
      else if (x.alive && st.cls === 'run') run.push(x);
      else if (x.alive && !(S.removed || []).includes(x.id) && (x.last_output || 0) > now - 7200 && (x.last_output || 0) - (x.created || 0) > 20 && (S.seen?.[x.id] || 0) < (x.last_output || 0) - 5) fresh.push(x);
    }
    // 工作台外面（cmux、别的终端）正在跑的对话：也算「在干活」，不然顶上会说「都在待命」
    const mine = new Set(S.terms.filter(x => x.alive && x.session_id).map(x => tidOf(x)));
    const ext = (S.tasks || []).filter(k => !String(k.dir || '').includes('/Volvox/chats') && k.status === 'running' && now - (k.t1 || 0) < 600 && !mine.has(k.id) && ['claude', 'codex', 'gemini', 'grokbuild'].includes(k.agent));
    return { need, run, fresh, ext };
  },
  go(term) {
    const { t, proj } = this.taskOf(term);
    $('#inbox-pop')?.remove();
    if (t && Direct.isChat(t)) { setMode('work'); Direct.open(t.key); return; }
    if (t && isHub(t.project)) { setMode('work'); Hub.open(); return; }   // 总调度：去总调度对话页（程序模式没有终端格可看）
    setMode('work');
    (proj && proj !== S.project ? switchProject(proj, t ? t.key : undefined) : t ? openTask(t.key) : Promise.resolve()).then(() => { if (!t) focusTerm(term); });
  },
  pill() {
    let el = $('#pills');
    if (!el) { el = h('div', { class: 'tb-ticker', id: 'pills' }); $('.tb-crumb')?.replaceWith(el); }
    const { need, run, fresh, ext } = this.lists();
    const sig = JSON.stringify([ext.map(x => x.id + x.title), need.map(x => x.id), run.map(x => x.id), fresh.map(x => x.id), (CtxGuard.hits || []).map(x => x.t.key + x.c.pct), S.online.term, this.idx % Math.max(1, run.length)]);
    if (sig === this.sig) return;
    this.sig = sig;
    let cls, main;
    const ctxN = (CtxGuard.hits || []).filter(x => !CtxGuard.cfg().auto).length;
    if (!need.length && ctxN) { cls = 'need'; main = [h('i', { class: 'ib-dot' }), h('b', {}, `待你拍板 ${ctxN}`), h('span', {}, '有任务上下文快满了，可以浓缩接力')]; }
    else if (need.length) { cls = 'need'; main = [h('i', { class: 'ib-dot' }), h('b', {}, `待你拍板 ${need.length}`), h('span', {}, need.map(x => AGENTS[x.agent]?.name).join('、') + (need.every(x => termStatus(x).setup) ? ' 在等你确认设置' : ' 在等你批准'))]; }
    else if (fresh.length) { cls = 'fresh'; main = [h('i', { class: 'ib-dot' }), h('b', {}, `刚做完 ${fresh.length}`), h('span', {}, this.taskOf(fresh[0]).title)]; }
    else if (run.length) { const x = run[this.idx % run.length]; const st = termStatus(x); cls = 'run'; main = [logoImg(x.agent, 'logo sm'), h('b', {}, `${run.length} 个在干活`), h('span', {}, this.taskOf(x).title + (st.doing ? '：' + st.doing : ''))]; }
    else if (ext.length) { const k = ext[this.idx % ext.length]; cls = 'run'; main = [logoImg(k.agent, 'logo sm'), h('b', {}, `${ext.length} 个在干活`), h('span', {}, TM.short(k.title, 18) + (S.lang === 'en' ? ' (outside Volvox)' : '（工作台外）'))]; }
    else { cls = 'idle'; main = [h('span', { class: 'dot ' + (S.online.term ? 'idle' : 'fail') }), h('span', {}, S.online.term ? '都在待命，没有要你处理的事' : '后台小助手没连上')]; }
    const busy = run.length + ext.length;
    if (busy && cls !== 'run') main.push(h('em', { class: 'ib-run' }, `· ${busy} 在干活`));
    el.replaceChildren(h('button', { class: 'tick ' + cls, title: '全部项目里要你处理的事', onclick: e => { e.stopPropagation(); this.open(); } }, ...main, h('span', { class: 'ib-ch' }, '⌄')));
    reportNoDrag();
  },
  open() {
    if ($('#inbox-pop')) { $('#inbox-pop').remove(); return; }
    const { need, run, fresh } = this.lists();
    const row = (x, kind) => {
      const st = termStatus(x), { title, proj } = this.taskOf(x);
      const setup = kind === 'need' && st.setup;
      const danger = kind === 'need' && (setup || isDangerTerm(x));
      return h('div', { class: 'ib-row ' + kind, onclick: () => this.go(x) },
        logoImg(x.agent, 'logo lg'),
        h('div', { class: 'ib-b' }, h('b', {}, title), h('span', {}, (proj ? base(proj) + ' · ' : '') + (kind === 'need' ? (x.waiting?.hint || st.doing || '在等你批准') : kind === 'fresh' ? ago(x.last_output) + '前做完，你还没看' : st.doing ? '正在：' + st.doing : '在干活'))),
        kind === 'need' ? h('div', { class: 'ib-acts' }, danger ? h('button', { class: 'btn', onclick: e => { e.stopPropagation(); this.go(x); } }, setup ? '去终端里选' : '有风险，去看') : h('button', { class: 'pri', onclick: e => { e.stopPropagation(); answer(x, true); setTimeout(() => { $('#inbox-pop')?.remove(); }, 300); } }, '↵ 允许'),
          setup ? null : h('button', { class: 'btn ghost', onclick: e => { e.stopPropagation(); answer(x, false); } }, '拒绝')) : h('span', { class: 'ib-go' }, '打开 →'));
    };
    const sec = (name, list, kind) => list.length ? [h('div', { class: 'ib-sec' }, name, h('em', {}, list.length)), ...list.map(x => row(x, kind))] : [];
    const ctxHits = (CtxGuard.hits || []).filter(x => !CtxGuard.cfg().auto);
    const ctxRows = ctxHits.length ? [h('div', { class: 'ib-sec' }, `上下文快满了（提醒线 ${CtxGuard.cfg().at}%）`, h('em', {}, ctxHits.length)),
      ...ctxHits.map(({ t, c }) => h('div', { class: 'ib-row need', onclick: () => { $('#inbox-pop')?.remove(); switchProject(t.project, t.key); } }, logoImg(c.term?.agent || 'claude', 'logo lg'),
        h('div', { class: 'ib-b' }, h('b', {}, t.title), h('span', {}, `${base(t.project)} · 上下文用了 ${c.pct}%`)),
        h('div', { class: 'ib-acts' }, h('button', { class: 'pri', onclick: e => { e.stopPropagation(); $('#inbox-pop')?.remove(); compactTask(t, c); } }, '↻ 浓缩接力'))))] : [];
    const downRow = !S.online.term ? h('div', { class: 'ib-row need', onclick: e => e.stopPropagation() },
      h('span', { class: 'dot fail', style: { margin: '0 6px' } }),
      h('div', { class: 'ib-b' }, h('b', {}, '后台小助手没在运行'), h('span', {}, '现在发不出去新消息，重启一下就好')),
      h('div', { class: 'ib-acts' }, h('button', { class: 'pri', onclick: () => { pop.remove(); Daemon.restart(); } }, '重启'))) : null;
    const pop = h('div', { id: 'inbox-pop', class: 'ib-pop', onclick: e => e.stopPropagation() },
      downRow,
      ...sec('等你处理', need, 'need'), ...ctxRows, ...sec('刚做完 · 还没看', fresh, 'fresh'), ...sec('正在干活', run, 'run'),
      !downRow && !need.length && !fresh.length && !run.length ? h('div', { class: 'cv-empty sm' }, '全部项目都没有要你处理的事') : null,
      fresh.length ? h('button', { class: 'ib-clear', onclick: () => { for (const x of fresh) S.seen[x.id] = Date.now() / 1000; save(); this.sig = ''; this.pill(); pop.remove(); } }, '把「刚做完」都标成看过') : null);
    document.body.append(pop);
    setTimeout(() => document.addEventListener('click', () => pop.remove(), { once: true }), 0);
  },
};
setInterval(() => { if (document.hidden) return; Inbox.idx++; Inbox.sig = ''; Inbox.pill(); }, 4000);

/* ---------------- ⌘L：随时派新任务（不打断你正在看的） ---------------- */
const Composer = {
  agents: ['claude'], multi: false,
  open(draft = '') {
    if (S.mode !== 'work') setMode('work', true);
    if (S.setup?.agents && !this.agents.some(a => Setup.isReady(a))) this.agents = [Setup.defaultAgent()];
    const ov = $('#overlay');
    const input = h('textarea', { class: 'q-input cp-input', rows: 3, placeholder: '派一件新活：说清楚要做什么。发出后在左边「正在进行」里能看到。' });
    input.value = draft;
    const draw = () => $('.cp-agents', ov)?.replaceWith(agentsRow());
    const agentsRow = () => h('div', { class: 'cp-agents' }, h('span', { class: 'dp-l' }, '派给'), ...WORKERS().map(a => {
      const ok = !S.setup?.agents || Setup.isReady(a);
      const badge = ok ? null : !S.setup.agents[a]?.installed ? '没装' : !S.setup.agents[a]?.loggedIn ? '没登录' : '没接上';
      return h('button', {
        class: 'dp-agent' + (this.agents.includes(a) ? ' on' : ''),
        ...(ok ? {} : { 'aria-disabled': 'true', 'data-why': Setup.whyNotReady(a), 'data-fix': 'settings', 'data-fixlabel': '去设置' }),
        onclick: e => {
          if (!ok) return;
          if (this.multi || e.metaKey || e.shiftKey) this.agents = this.agents.includes(a) ? this.agents.filter(x => x !== a) : [...this.agents, a];
          else this.agents = [a];
          if (!this.agents.length) this.agents = [a];
          draw(); $('.adv', ov)?._draw?.(input.value); input.focus();
        },
      }, logoImg(a), AGENTS[a].name, badge ? h('small', { style: { marginLeft: '4px', fontSize: '10px', color: 'var(--wait)' } }, badge) : null);
    }),
      h('button', { class: 'btn ghost' + (this.multi ? ' on' : ''), style: { padding: '2px 8px', fontSize: '11.5px' }, title: '打开后可以直接点选多个帮手，并行做同一件事对比', onclick: () => { this.multi = !this.multi; draw(); } }, this.multi ? '✓ 多选对比中' : '多选对比'),
      h('span', { class: 'hc-hint' }, this.agents.length > 1 ? `并行对比 ${this.agents.length} 家` : '也可按住 ⌘ 多选'));
    const send = async () => {
      const v = input.value.trim(); if (!v) return;
      const bad = S.setup?.agents ? this.agents.find(a => !Setup.isReady(a)) : null;
      if (bad) { toast(Setup.whyNotReady(bad), 'err'); return; }
      if (!S.online.term) { toast('后台小助手没在运行，请先重启', 'err'); return; }
      Quick.close();
      const model = this.agents.length === 1 ? this.model : '', effort = this.agents.length === 1 ? this.effort : '';
      this.model = ''; this.modelTouched = false; this.effort = ''; this.effortTouched = false;
      // 没派出去（开终端失败 / 终端没收下）：把话放回 ⌘L 框里重新打开，不让它丢
      const back = () => { toast('这句没派出去，已放回 ⌘L 的输入框', 'err'); this.open(v); };
      try { await startTask(v, this.agents, { background: true, model, effort, onFail: back }); } catch (e) { toast('没派出去：' + e.message, 'err'); back(); }
    };
    const adv = Advisor.bar(this, () => { draw(); adv._draw(input.value); });
    let advT = 0;
    input.addEventListener('input', () => { clearTimeout(advT); advT = setTimeout(() => adv._draw(input.value), 180); });
    input.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || !e.shiftKey) && !e.isComposing) { e.preventDefault(); send(); } if (e.key === 'Escape') Quick.close(); });
    ov.replaceChildren(h('div', { class: 'q-box cp' }, h('div', { class: 'cp-h' }, h('b', {}, '派个新任务'), h('span', {}, '项目：' + base(S.project))), agentsRow(), input, adv,
      h('div', { class: 'q-foot' }, h('span', {}, h('kbd', {}, '↵'), '派出'), h('span', {}, h('kbd', {}, '⇧↵'), '换行'), h('span', {}, h('kbd', {}, 'Esc'), '取消'), h('button', { class: 'hc-go sm', onclick: send }, '派出'))),
      h('div', { class: 'q-bg', onclick: () => Quick.close() }));
    ov.classList.add('on');
    setTimeout(() => input.focus(), 10);
  },
};

/* ---------------- 新建项目 / 添加已有文件夹 ---------------- */
const NewProject = {
  type: 'video',
  open(initial = '') {
    const ov = $('#overlay');
    const name = h('input', { class: 'np-input', placeholder: '比如：第 8 期 AI 科普、小红书-春节专题', maxlength: 60, value: initial });
    const goal = h('textarea', { class: 'np-input', rows: 3, placeholder: '一句话说这个项目要做什么（可以不填）。比如：做一条 3 分钟视频，讲清楚大模型为什么会胡说八道' });
    const parentSel = h('select', { class: 'np-input' }, h('option', { value: '' }, `新的独立项目（在 ${rootLabel()}/ 下面建文件夹）`),
      ...S.projects.filter(x => !x.parent).map(x => h('option', { value: x.path, selected: !S.atOverview && x.path === S.project && false }, '放进「' + x.name + '」里（建成它的子文件夹）')));
    const hasReady = Setup.anyReady(), defAg = Setup.defaultAgent(), defName = AGENTS[defAg]?.name || '帮手';
    const plan = h('input', { type: 'checkbox', checked: hasReady, disabled: !hasReady, onchange: () => { goBtn.textContent = plan.checked ? `创建，并让 ${defName} 规划` : '创建项目'; } });
    const goBtn = h('button', { class: 'hc-go sm' }, hasReady ? `创建，并让 ${defName} 规划` : '创建项目');
    const err = h('div', { class: 'np-err' });
    const types = () => h('div', { class: 'np-types' }, ...Object.entries(TYPE_NAME).map(([k, v]) => h('button', { class: 'proj-type t-' + k + (this.type === k ? ' on' : ''), onclick: () => { this.type = k; $('.np-types', ov).replaceWith(types()); } }, v)));
    const create = async () => {
      err.textContent = '';
      const n = name.value.trim();
      if (!n) { err.textContent = '先起个项目名'; name.focus(); return; }
      let r;
      try { r = await api('/api/ws/newproject', { name: n, type: this.type, goal: goal.value.trim(), parent: parentSel.value }); } catch (e) { r = { ok: false, error: e.message }; }
      if (!r.ok) { err.textContent = r.error; return; }
      if (r.parent) {
        Quick.close(); await refreshProjects(); await switchProject(r.path, null);
        toast(`建好了：「${base(r.path)}/${n}」，要做的事记进了「${base(r.path)}」的 进度.md`, 'ok');
        if (plan.checked && hasReady) startTask(`在本项目的「${n}」子文件夹里做一件新事${goal.value.trim() ? '：' + goal.value.trim() : ''}。请先规划：拆成 5–8 个具体步骤，写进本项目 进度.md 里「${n}」这一节（用 - [ ] 格式）。先别开始做，规划完告诉我。`, [defAg], { model: defAg === 'claude' && canModel('claude') ? 'claude-sonnet-5-5' : '' });
        return;
      }
      Quick.close();
      try { S.projects = (await api('/api/ws/projects')).projects; } catch (e) {}
      await switchProject(r.path, null);
      toast(`项目「${n}」建好了，在 ${rootLabel()}/${n}`, 'ok');
      if (plan.checked && hasReady) {
        const g = goal.value.trim();
        startTask(`这是一个新的${TYPE_NAME[this.type] || ''}项目「${n}」${g ? '，目标：' + g : ''}。请先帮我规划：拆成 5–8 个具体步骤，写进 进度.md 的「待办」（用 - [ ] 格式）；需要的子文件夹也建好。先别开始做，规划完告诉我。`, [defAg]);
      }
    };
    [name, goal].forEach(i => i.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || i === name) && !e.isComposing) { e.preventDefault(); create(); } if (e.key === 'Escape') Quick.close(); }));
    ov.replaceChildren(h('div', { class: 'q-box np' },
      h('div', { class: 'cp-h' }, h('b', {}, '新建项目'), h('span', {}, `会在 ${rootLabel()}/ 下面建一个同名文件夹，里面放一份 进度.md`)),
      h('label', { class: 'np-l' }, '项目名'), name,
      h('label', { class: 'np-l' }, '类型', h('em', {}, '决定打开时默认显示什么，之后能改')), types(),
      h('label', { class: 'np-l' }, '要做什么'), goal,
      h('label', { class: 'np-l' }, '放在哪里', h('em', {}, '和已有项目相关（它的资料、某一期、某个版本）就放进那个项目里，不另起一个项目')), parentSel,
      h('label', { class: 'np-check' }, plan, hasReady ? `建好后让 ${defName} 帮我拆成待办（会开一个任务，先规划不动手）` : '建好后自动拆待办（还没有登录并接上的帮手，先只建文件夹）'),
      err,
      h('div', { class: 'q-foot' }, h('button', { class: 'btn ghost', onclick: () => { Quick.close(); NewProject.addExisting(); } }, '或者：添加已有文件夹…'), h('span', { style: { flex: 1 } }), h('button', { class: 'btn', onclick: () => Quick.close() }, '取消'), goBtn)),
      h('div', { class: 'q-bg', onclick: () => Quick.close() }));
    goBtn.onclick = create;
    ov.classList.add('on');
    setTimeout(() => name.focus(), 10);
  },
  // 不在 Claude/ 里的文件夹（桌面、下载、Obsidian…）也能当项目
  addExisting() {
    if (window.webkit?.messageHandlers?.workbench) { native('pickFolder'); return; }
    const p = prompt('文件夹的完整路径：');
    if (p) this.picked(p);
  },
  async picked(path) {
    let r;
    try { r = await api('/api/ws/addproject', { path }); } catch (e) { r = { ok: false, error: e.message }; }
    if (!r.ok) { toast(r.error, 'err'); return; }
    try { S.projects = (await api('/api/ws/projects')).projects; } catch (e) {}
    await switchProject(r.path, null);
    toast(r.already ? '这个文件夹本来就在项目列表里' : `已添加项目「${base(r.path)}」`, 'ok');
  },
};

/* ---------------- 全部项目：每个项目一张卡（进度、在跑的任务、最近动静），点了进项目 ---------------- */
async function refreshProjects() {
  try { const r = await api('/api/ws/projects'); S.projects = r.projects; S.roots = r.roots || S.roots; S.hiddenProjects = r.hidden || []; } catch (e) {}
}
const Projects = {
  q: '',
  menu(p, anchor) {
    $('#pj-menu')?.remove();
    const inRoot = (S.roots || []).some(r => p.path.startsWith(r.replace(/\/$/, '') + '/') && !p.path.slice(r.length + 1).includes('/'));
    const r = anchor.getBoundingClientRect();
    const m = h('div', { id: 'pj-menu', class: 'more-pop on', style: { position: 'fixed', top: (r.bottom + 6) + 'px', left: Math.max(8, r.right - 190) + 'px' }, onclick: e => e.stopPropagation() },
      h('button', { onclick: () => { m.remove(); native('reveal', { path: p.path }); } }, '在访达打开'),
      h('button', { onclick: () => { m.remove(); this.pickParent(p); } }, '归到某个项目下面…'),
      h('button', { onclick: () => { m.remove(); this.hide(p); } }, '从工作台隐藏（文件夹不动）'),
      inRoot ? h('button', { class: 'danger-txt', onclick: () => { m.remove(); this.trash(p); } }, '删除项目（移到废纸篓）…') : null);
    document.body.append(m);
    setTimeout(() => document.addEventListener('click', () => m.remove(), { once: true }), 0);
  },
  // 归到某个大项目下面：不再单独算项目，成为它的「关联资料」
  pickParent(p) {
    const ov = $('#overlay');
    const q = h('input', { class: 'np-input', placeholder: '找大项目…' });
    const list = h('div', { class: 'pkg-list' });
    const draw = () => {
      const s = q.value.trim().toLowerCase();
      list.replaceChildren(...S.projects.filter(x => x.path !== p.path && !x.parent && (!s || x.name.toLowerCase().includes(s) || (x.progress?.title || '').toLowerCase().includes(s))).map(x =>
        h('button', { class: 'pkg-it', onclick: async () => {
          const r = await api('/api/ws/parent', { child: p.path, parent: x.path }).catch(e => ({ ok: false, error: e.message }));
          if (!r.ok) { toast(r.error || '没成功', 'err'); return; }
          Quick.close(); await refreshProjects();
          if (S.project === p.path) switchProject(x.path, null); else if (S.atOverview) Overview.render(); else if (!W() && !S.atHub && !S.atDirect) Home.render();
          renderTaskSide(true);
          toast(`「${p.name}」归到了「${x.name}」下面：在「${x.name}」首页的「关联资料」里`, 'ok');
        } }, h('span', { class: 'proj-type t-' + projType(x.path) }, TYPE_NAME[projType(x.path)] || '其他'), h('div', {}, h('b', {}, x.name), h('em', {}, x.progress?.title || prettyPath(x.path))))));
    };
    q.addEventListener('input', draw);
    q.addEventListener('keydown', e => { if (e.key === 'Escape') Quick.close(); });
    ov.replaceChildren(h('div', { class: 'q-box np pkg' },
      h('div', { class: 'cp-h' }, h('b', {}, `把「${p.name}」归到哪个项目下面？`), h('span', {}, '文件夹不动。归进去以后它不再单独算项目，大项目里找文件、派活都能用到它')),
      q, list, h('div', { class: 'q-foot' }, h('span', { style: { flex: 1 } }), h('button', { class: 'btn', onclick: () => Quick.close() }, '取消'))),
      h('div', { class: 'q-bg', onclick: () => Quick.close() }));
    ov.classList.add('on'); draw(); setTimeout(() => q.focus(), 20);
  },
  async unparent(childPath) {
    await api('/api/ws/parent', { child: childPath, parent: '' }).catch(() => {});
    await refreshProjects(); renderTaskSide(true); if (!W() && !S.atOverview && !S.atHub && !S.atDirect) Home.render();
    toast(`「${base(childPath)}」又单独算一个项目了`, 'ok');
  },
  async hide(p, on = true) {
    try { await api('/api/ws/pin', { path: p.path, hide: true, on }); } catch (e) { toast('没成功：' + e.message, 'err'); return; }
    await refreshProjects();
    if (on && S.project === p.path) goOverview(); else if (S.atOverview) Overview.render();
    renderTaskSide(true);
    toast(on ? `已隐藏「${p.name}」；总览上方「已隐藏」里能恢复` : `「${p.name}」恢复显示了`, 'ok');
  },
  async trash(p) {
    if (!window.webkit?.messageHandlers?.workbench) { toast('删除项目只能在工作台应用里做', 'err'); return; }
    let info;
    try { info = await api('/api/ws/can-trash?path=' + encodeURIComponent(p.path)); } catch (e) { info = { ok: false, error: e.message }; }
    if (!info.ok) { toast(info.error || '不能删', 'err'); return; }
    const live = S.terms.filter(t => t.alive && inProject(t, p.path));
    const ok = await ask(`把项目「${p.name}」移到废纸篓？`,
      `${prettyPath(p.path)}，里面 ${info.files.toLocaleString()} 个文件（${fmtSize(info.bytes)}）。` +
      (live.length ? `这个项目里还有 ${live.length} 个终端开着，会先结束（对话记录不丢）。` : '') +
      '删了以后可以在废纸篓里「放回原处」。', '移到废纸篓', true, { safe: true, cancelText: '先不删' });
    if (!ok) return;
    for (const t of live) { try { await termApi(`/api/terms/${t.id}/kill`, {}); } catch (e) {} }
    native('trash', { path: p.path });
  },
  async trashed({ path, ok, error }) {
    if (!ok) { toast('没删成：' + (error || ''), 'err'); return; }
    const name = base(path);
    for (const [k, t] of Object.entries(S.local || {})) if (t.project === path) delete S.local[k];
    save();
    await refreshProjects();
    if (S.project === path || !S.projects.some(x => x.path === S.project)) { S.project = S.projects[0]?.path || HUB(); goOverview(); }
    else if (S.atOverview) Overview.render();
    renderTaskSide(true);
    toast(`「${name}」已移到废纸篓，可以在废纸篓里放回原处`, 'ok');
  },
  card(p, a, redraw = () => Overview.render()) {
          const pr = p.progress || {};
          const tot = (pr.todo || 0) + (pr.done || 0);
          const type = projType(p.path);
          const typeSel = h('select', { class: 'pj-type t-' + type, title: '项目类型：决定首页显示什么。按里面的文件自动认的，认错了在这里改', onclick: e => e.stopPropagation(),
            onchange: async e => { e.stopPropagation(); await api('/api/ws/type', { path: p.path, type: e.target.value }); p.type = e.target.value; if (S.pinfo[p.path]) S.pinfo[p.path].type = e.target.value; toast(`「${p.name}」改成${TYPE_NAME[e.target.value]}项目`); redraw(); if (p.path === S.project) { renderTaskSide(true); renderWsbar(); if (!W()) Home.render(); } } },
            ...Object.entries(TYPE_NAME).map(([k, v]) => h('option', { value: k, selected: type === k }, v)));
          return h('div', { class: 'pj-card' + (p.path === S.project ? ' cur' : '') + (a.need ? ' need' : a.run ? ' run' : ''), role: 'button', tabindex: 0,
            onclick: () => { Quick.close(); switchProject(p.path, null); }, onkeydown: e => { if (e.key === 'Enter') { Quick.close(); switchProject(p.path, null); } },
            oncontextmenu: e => { e.preventDefault(); e.stopPropagation(); Projects.menu(p, { getBoundingClientRect: () => ({ bottom: e.clientY - 6, right: e.clientX + 190, left: e.clientX }) }); } },
            h('div', { class: 'pj-top' }, typeSel, p.path === S.project ? h('span', { class: 'pj-here' }, '当前') : null, h('em', { class: 'pj-ago', title: '这个文件夹最近一次有文件变动' }, ago(p.mtime) + (ago(p.mtime) === '刚刚' ? '' : '前') + '有动静'),
              h('button', { class: 'pj-more', title: '更多：在访达打开 / 隐藏 / 删除（也可以在卡片上点右键）', onclick: e => { e.stopPropagation(); Projects.menu(p, e.currentTarget); } }, '⋯')),
            h('b', { class: 'pj-name' }, p.name),
            pr.title && pr.title.replace(/\s*[·\-—]\s*(项目)?进度$/, '') !== p.name ? h('div', { class: 'pj-title' }, pr.title.replace(/\s*[·\-—]\s*(项目)?进度$/, '')) : null,
            ProgressWriter.running[p.path] ? h('div', { class: 'pj-intro' }, h('span', { class: 'spin' }), ' 正在写 进度.md…') : pr.status ? h('div', { class: 'pj-status' }, h('i', {}), pr.status) : pr.intro ? h('div', { class: 'pj-intro' }, pr.intro) : !p.progress ? h('div', { class: 'pj-intro muted' }, '还没有 进度.md') : null,
            tot ? h('div', { class: 'pj-bar', title: `进度.md 待办：完成 ${pr.done} / ${tot}` }, h('span', {}, h('i', { style: { width: Math.round(pr.done / tot * 100) + '%' } })), h('em', {}, `${pr.done}/${tot}`)) : null,
            pr.latest ? h('div', { class: 'pj-latest', title: '进度.md 里最近一次更新' }, '最近：' + pr.latest) : null,
            p.children?.length ? h('div', { class: 'pj-kids', title: '归在这个项目下面的资料文件夹' }, '关联：' + p.children.map(base).join('、')) : null,
            h('div', { class: 'pj-foot' },
              a.need ? h('span', { class: 'pj-chip need' }, `${a.need} 个等你处理`) : null,
              a.run ? h('span', { class: 'pj-chip run' }, `${a.run} 个在干活`) : null,
              !a.need && !a.run && a.idle ? h('span', { class: 'pj-chip' }, `${a.idle} 个对话开着`) : null,
              !a.need && !a.run && !a.idle ? h('span', { class: 'pj-chip muted' }, '没有进行中的任务') : null,
              h('span', { class: 'pj-go' }, '进入 →')));
  },

  activity(p) {
    const terms = S.terms.filter(t => t.alive && t.agent !== 'shell' && inProject(t, p.path));
    const sts = terms.map(termStatus);
    const need = sts.filter(s => s.need).length;
    const run = sts.filter(s => s.cls === 'run').length;
    const now = Date.now() / 1000;
    const ext = (S.tasks || []).filter(k => k.project === p.path && k.status === 'running' && now - (k.t1 || 0) < 900 && !terms.some(t => t.session_id && k.id === tidOf(t))).length;
    return { need, run: run + ext, idle: sts.filter(s => s.cls === 'idle').length };
  },
  open() {
    if (S.mode !== 'work') setMode('work', true);
    const ov = $('#overlay');
    const grid = h('div', { class: 'pj-grid' });
    const search = h('input', { class: 'pj-search', placeholder: '找项目…', value: this.q, spellcheck: 'false' });
    const draw = () => {
      const q = this.q.trim().toLowerCase();
      const list = S.projects.filter(p => !q || p.name.toLowerCase().includes(q) || (p.progress?.title || '').toLowerCase().includes(q))
        .map(p => ({ p, a: this.activity(p) }))
        .sort((x, y) => (y.p.path === S.project) - (x.p.path === S.project) || (y.a.need + y.a.run > 0) - (x.a.need + x.a.run > 0) || (y.p.pinned ? 1 : 0) - (x.p.pinned ? 1 : 0) || (y.p.mtime || 0) - (x.p.mtime || 0));
      grid.replaceChildren(
        h('button', { class: 'pj-card pj-new', onclick: () => { Quick.close(); NewProject.open(this.q.trim()); } }, h('span', { class: 'pj-plus' }, '＋'), h('b', {}, '新建项目'), h('em', {}, `在 ${rootLabel()}/ 下建一个文件夹`)),
        ...list.map(({ p, a }) => this.card(p, a, draw)));
    };
    search.addEventListener('input', () => { this.q = search.value; draw(); });
    search.addEventListener('keydown', e => { if (e.key === 'Escape') Quick.close(); if (e.key === 'Enter') { const c = $('.pj-card:not(.pj-new)', grid); c?.click(); } });
    ov.replaceChildren(h('div', { class: 'q-box pj' },
      h('div', { class: 'pj-head' }, h('b', {}, '全部项目'), h('span', {}, `${topCount()} 个 · ${rootLabel()}/ 下每个文件夹是一个项目`), search, h('button', { class: 'btn ghost', onclick: () => { Quick.close(); NewProject.addExisting(); } }, '添加已有文件夹…'), h('button', { class: 'pj-x', title: '关闭（Esc）', onclick: () => Quick.close() }, '✕')),
      grid), h('div', { class: 'q-bg', onclick: () => Quick.close() }));
    ov.classList.add('on');
    draw();
    setTimeout(() => search.focus(), 20);
  },
};


/* ---------------- 导出交付包：定稿的成片 + 封面 + 字幕 + 文案，复制到 项目/交付包/日期/ ---------------- */
const Package = {
  async open(stacks, marks) {
    const files = [];
    const add = (path, why, on) => { if (path.startsWith(S.project + '/') && !files.some(f => f.path === path)) files.push({ path, why, on }); };
    for (const p of Object.keys(marks || {})) add(p, '定稿', true);
    // 定稿视频旁边同名的字幕 / 文案
    for (const p of Object.keys(marks || {}).filter(p => Viewers.kindOf(p) === 'video')) {
      try {
        const items = (await api('/api/ws/dir?path=' + encodeURIComponent(dirOf(p)))).items || [];
        const stem = base(p).replace(/\.[^.]+$/, '').replace(/[-_ ]?v\d+$/i, '').toLowerCase();
        for (const it of items) if (/\.(srt|ass|vtt|txt|md)$/i.test(it.path) && base(it.path).toLowerCase().startsWith(stem)) add(it.path, '同名字幕 / 文案', true);
      } catch (e) {}
    }
    // 没定稿的：每样东西的最新一版，默认不勾
    for (const st of stacks || []) { const k = Viewers.kindOf(st.top.path); if (['video', 'image', 'doc', 'audio'].includes(k)) add(st.top.path, st.n > 1 ? `最新一版（共 ${st.n} 版）` : '最近做的', !Object.keys(marks || {}).length && k === 'video' && !files.some(f => f.on)); }
    const ov = $('#overlay');
    const name = h('input', { class: 'np-input', value: new Date().toLocaleDateString('zh-CN').replace(/\//g, '-') + ' 交付' });
    const list = h('div', { class: 'pkg-list' }, ...files.slice(0, 40).map(f => {
      const k = Viewers.kindOf(f.path);
      const ck = h('input', { type: 'checkbox', checked: f.on, onchange: e => { f.on = e.target.checked; cnt(); } });
      return h('label', { class: 'pkg-it' }, ck, (k === 'video' || k === 'image') ? h('img', { src: thumb(f.path, 120), loading: 'lazy' }) : h('span', { class: 'pkg-ic' }, Viewers.iconFor(f.path)),
        h('div', {}, h('b', {}, base(f.path)), h('em', {}, f.why + ' · ' + dirOf(f.path).replace(S.project + '/', '').replace(S.project, '（项目根）'))));
    }));
    const go = h('button', { class: 'hc-go sm' }, '复制到交付包');
    const cnt = () => { const n = files.filter(f => f.on).length; go.textContent = n ? `复制 ${n} 个到交付包` : '先勾要交付的文件'; go.disabled = !n; };
    go.onclick = async () => {
      const pick = files.filter(f => f.on).map(f => f.path);
      if (!pick.length) return;
      const r = await api('/api/ws/package', { project: S.project, files: pick, name: name.value }).catch(e => ({ ok: false, error: e.message }));
      if (!r.ok) { toast('没打包成：' + (r.error || ''), 'err'); return; }
      Quick.close();
      toast(`已复制 ${r.files.length} 个文件到 交付包/${base(r.dir)}（原文件不动）`, 'ok');
      native('reveal', { path: r.files[0] || r.dir });
    };
    ov.replaceChildren(h('div', { class: 'q-box np pkg' },
      h('div', { class: 'cp-h' }, h('b', {}, '导出交付包'), h('span', {}, '复制（不是移动）到这个项目的「交付包」文件夹，方便拖去剪映、发布或发给别人')),
      h('label', { class: 'np-l' }, '交付包名字'), name,
      h('label', { class: 'np-l' }, '要放进去的文件', h('em', {}, Object.keys(marks || {}).length ? '已勾上定稿和它的同名字幕 / 文案' : '还没有定稿的：在审片时点「☆ 定稿」，以后这里会自动勾上')),
      files.length ? list : h('div', { class: 'side-sub' }, '这个项目还没有成片 / 图片 / 文档可以打包'),
      h('div', { class: 'q-foot' }, h('span', { style: { flex: 1 } }), h('button', { class: 'btn', onclick: () => Quick.close() }, '取消'), go)),
      h('div', { class: 'q-bg', onclick: () => Quick.close() }));
    ov.classList.add('on');
    cnt();
  },
};


/* ---------------- 写进度清单：在这个项目里开一个任务写 进度.md，人留在原地；也能一次给所有没有的项目补齐 ---------------- */
const ProgressWriter = {
  PROMPT: { write: '看一下这个项目现在的文件和进展，写一份 进度.md：目标、已完成、待办（用 - [ ] 列出来）。只写这一个文件，不要改别的。', todo: '把 进度.md 里还没做的事整理成「- [ ] 待办」清单（不要删已有内容）。只改 进度.md。' },
  running: {},   // 项目 → { key, text }
  busy(project) {
    const r = this.running[project];
    if (!r) return '';
    if (!r.key) return r.text;
    const t = TM.get(r.key);
    const st = t && TM.status(t);
    if (!t || st?.group === 'done' || (st?.cls === 'idle' && Date.now() / 1000 - (t.created || 0) > 30)) { delete this.running[project]; return ''; }
    return r.text;
  },
  // 在 project 里开任务（不跳走），写完自动刷新首页
  async start(project, kind = 'write', opt = {}) {
    const ag = Setup.defaultAgent(), agName = AGENTS[ag]?.name || '帮手';
    const model = ag === 'claude' && canModel('claude') ? 'claude-sonnet-5-5' : '';
    const par = S.projects.find(x => x.path === project)?.parent;
    if (par && kind === 'write') {
      this.running[par] = { key: null, text: `${agName} 正在把「${base(project)}」的进展写进这里…` };
      const key = await startTask(`看一下 ${project} 这个文件夹（它是本项目的关联资料）里的文件和进展，整理进本项目 进度.md 里「${base(project)}」这一节（没有就新加一节）：已完成、待办（用 - [ ] 列出来）。只改 进度.md。`, [ag], { project: par, stay: true, quiet: true, title: '整理「' + base(project) + '」的进度', model });
      this.running[par].key = key;
      return key;
    }
    this.running[project] = { key: null, text: `${agName}` + (kind === 'todo' ? ' 正在把进度整理成待办…' : ' 正在看文件、写 进度.md（一两分钟）…') };
    const key = await startTask(this.PROMPT[kind], [ag], { project, stay: true, quiet: true, title: kind === 'todo' ? '整理成待办' : '写进度清单', model });
    this.running[project].key = key;
    return key;
  },
  async one(project, kind = 'write') {
    if (!Setup.anyReady()) { toast('还没有登录并接上的 AI 帮手，先点右上角「设置」接上一位', 'err'); return; }
    const agName = AGENTS[Setup.defaultAgent()]?.name || '帮手';
    await this.start(project, kind);
    toast(kind === 'todo' ? `${agName} 在整理待办，好了这里会自动刷新` : `${agName} 在写 进度.md，好了这张卡片会自动刷新；想看过程点左边「正在进行」里的任务`, 'ok');
    if (!W() && !S.atOverview && !S.atHub && !S.atDirect) Home.render();
    this.watch(project);
  },
  // 等 进度.md 出现 / 变化，刷新首页和项目列表
  watch(project) {
    const t0 = Date.now();
    let first = null;
    const tick = async () => {
      if (Date.now() - t0 > 15 * 60 * 1000) return;
      let m = null;
      try { m = (await api('/api/ws/text?limit=300&path=' + encodeURIComponent(project + '/进度.md'))).mtime; } catch (e) {}
      if (first === null) first = m || 0;
      if (m && m !== first && !this.busyRun(project)) {
        delete this.running[project];
        await refreshProjects();
        if (S.project === project && !W() && !S.atOverview && !S.atHub && !S.atDirect) Home.render();
        if (S.atOverview) Overview.render();
        toast(`「${base(project)}」的 进度.md 写好了`, 'ok');
        return;
      }
      if (!this.busy(project)) { if (S.project === project && !W() && !S.atOverview && !S.atHub && !S.atDirect) Home.render(); return; }
      setTimeout(tick, 5000);
    };
    setTimeout(tick, 4000);
  },
  busyRun(project) { const r = this.running[project]; const t = r && TM.get(r.key); return t && TM.status(t).cls === 'run'; },
  // 一键补齐：所有还没有 进度.md 的项目，默认 Sonnet 5.5 省额度，同时最多 2 个
  async all() {
    if (!Setup.anyReady()) { toast('还没有登录并接上的 AI 帮手，先点右上角「设置」接上一位', 'err'); return; }
    const missing = S.projects.filter(p => !p.progress && !this.running[p.path]);
    if (!missing.length) { toast('所有项目都有 进度.md 了'); return; }
    const agName = AGENTS[Setup.defaultAgent()]?.name || '帮手';
    const ok = await ask(`给 ${missing.length} 个项目补 进度.md？`, `会在每个项目里开一个 ${agName} 任务，读一遍文件写 进度.md，一次跑 2 个，只写这一个文件。项目：${missing.map(p => p.name).join('、')}。工作台要一直开着。`, '开始补齐');
    if (!ok) return;
    const queue = missing.map(p => p.path);
    const runNext = async () => {
      const p = queue.shift();
      if (!p) return;
      await this.start(p, 'write');
      this.watch(p);
      const wait = () => { if (this.running[p]) setTimeout(wait, 5000); else runNext(); };
      setTimeout(wait, 8000);
    };
    runNext(); runNext();
    toast(`开始补 ${missing.length} 个项目的 进度.md，一次 2 个；写好一个，卡片就会更新`, 'ok');
    if (S.atOverview) Overview.render();
  },
};
