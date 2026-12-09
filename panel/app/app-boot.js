/* Volvox · 主程序 · 定时刷新、拖文件进来、视频缩略图划动、启动（boot() 在最后）
 * 从 app.js 拆出来的一段（2026-12-07 结构整理，代码原样搬过来）。加载顺序和注意事项见 app.js 开头。
 */
'use strict';

/* ---------------- 轮询 ---------------- */
const notified = {};
const TERM_FAIL_MAX = 3;
// 后台小助手此刻确实连得上（刚有一次请求失败也算不稳）：自动动作（自动浓缩、排队补发、自动换新对话）只在这时做
function termUp() { return !!S.online.term && !S.termFail; }
async function refreshTerms() {
  const asked = Date.now();
  try {
    const r = await termApi('/api/terms');
    const prev = new Map(S.terms.map(t => [t.id, t]));
    S.terms = r.terms; S.online.term = true; S.termFail = 0;
    S.terms.forEach(fixWait);
    if (Array.isArray(r.terms)) TermView.sweep(asked);   // 后台已经没有的终端视图释放掉（xterm / WebGL / 连接）
    try { Direct.adoptFeishu(); } catch (e) {}   // 飞书机器人在后台开的对话：认领成任务 / 直接聊
    for (const t of S.terms) {
      const was = prev.get(t.id);
      if (!was || !t.alive) continue;
      const name = (AGENTS[t.agent]?.name || '终端') + ' · ' + t.title;
      // Claude 的提醒已经由菜单栏（钩子）发了，这里只管 Codex / Gemini / 普通终端
      if (t.agent !== 'claude' && t.waiting && !was.waiting) native('notify', { title: name, body: '在等你批准：' + (t.waiting.hint || t.waiting.question), id: t.id });
      const busy = x => x.kind === 'cx' ? !!x.status?.busy : x.last_output && Date.now() / 1000 - x.last_output < 4;   // 程序模式：它明说忙不忙（想得久、跑长命令时也没输出）
      if (busy(was)) notified[t.id] = notified[t.id] || Date.now();
      if (!busy(t) && notified[t.id]) {
        const ran = (Date.now() - notified[t.id]) / 1000;
        delete notified[t.id];
        if (ran > 45 && t.agent !== 'claude' && !t.waiting) native('notify', { title: name, body: `停下来了（跑了 ${Math.round(ran / 60) || 1} 分钟），去看看结果`, id: t.id });
      }
    }
  } catch (e) {
    // 守护偶尔一次没回应不算断线：连续 3 次（约 3 个轮询周期）都不通才算；没到 3 次之前也不做任何自动动作（termUp() 为假）
    S.termFail = (S.termFail || 0) + 1;
    if (S.termFail >= TERM_FAIL_MAX) S.online.term = false;
  }
}
async function refreshLive() {
  try {
    const st = await api('/api/state');
    S.online.monitor = true;
    S.quota = st.quota || {};
    S.ctx = st.context || {};
    const live = {};
    for (const t of st.tasks || []) live[t.id] = t;
    const before = Object.values(S.live).filter(t => ['approval', 'waiting'].includes(t.status)).length;
    S.live = live;
    const after = Object.values(live).filter(t => ['approval', 'waiting'].includes(t.status)).length;
    if (after > before) native('attention');
    renderQuota();
  } catch (e) { S.online.monitor = false; }
}
async function refreshTasks() {
  let next;
  try { next = (await api('/api/tasks')).tasks || []; } catch (e) { return; }
  const prev = new Map(S.tasks.map(t => [t.id, t.children_n]));
  S.tasks = next;
  if (!prev.size || S.mode !== 'work') return;
  const w = W();
  if (!w) return;
  for (const t of next) {
    const before = prev.get(t.id);
    if (before == null || t.children_n <= before) continue;
    const pid = leaves(w.root).find(id => { const p = w.panes[id]; if (p.kind !== 'term') return false; const term = S.terms.find(x => x.id === p.term); return term?.session_id && t.id === tidOf(term); });
    if (pid) dispatchPulse(pid, t.id);
  }
}
async function dispatchPulse(pid, taskId) {
  const f = frames.get(pid);
  if (!f) return;
  let kid = null;
  try { const d = await api('/api/tasks/' + encodeURIComponent(taskId)); kid = (d.children || []).slice().sort((a, b) => (b.t0 || 0) - (a.t0 || 0))[0]; } catch (e) {}
  const agent = { 'claude-sub': 'claude', codex: 'codex', gemini: 'gemini', chatcut: 'chatcut', grok: 'grok' }[kid?.agent] || 'claude';
  f.classList.remove('dispatch'); void f.offsetWidth; f.classList.add('dispatch');
  setTimeout(() => f.classList.remove('dispatch'), 1100);
  const chip = $('.ph-chip', f);
  chip?.classList.add('pulse'); setTimeout(() => chip?.classList.remove('pulse'), 900);
  // 同一屏里有这家 Agent 的终端就飞过去，没有就飞到顶上的「在跑」
  const w = W();
  const target = leaves(w.root).map(id => frames.get(id)).find(fr => fr && fr !== f && fr.classList.contains('a-' + agent)) || $('#pills') || $('#titlebar');
  fly($('.pane-head', f), target, '派给 ' + (AGENTS[agent]?.name || '子代理') + (kid?.title ? '：' + kid.title.slice(0, 24) : ''), { logo: agent, toCenter: true, ms: 760, cls: 'dispatch-chip' });
}
setInterval(async () => {
  for (const [id, text] of Object.entries(S.pending || {})) {
    const t = fixWait(S.terms.find(x => x.id === id));
    if (!t?.alive) { delete S.pending[id]; continue; }
    if (!termUp()) continue;   // 后台小助手断了 / 不稳：先不替用户打字，等连回来
    if (S.blocked?.[id] || t.waiting || t.kind === 'cx' && t.status?.busy || Date.now() / 1000 - (t.last_output || 0) < 2) continue;   // 程序模式：等它这一轮做完再说
    delete S.pending[id];
    let ok = false;
    try { ok = await typeInto(id, text); } catch (e) {}
    if (ok === true) toast('设置好了，已把你的话发给 ' + (AGENTS[t.agent]?.name || '它'), 'ok');
    else if (ok === false && !S.pending[id]) { native('copy', { text }); toast('这句没发出去，已复制到剪贴板：「' + text.slice(0, 40) + (text.length > 40 ? '…' : '') + '」', 'err'); }
  }
}, 3000);
// 装了新版本：没有正在打的字就自己刷新，有的话提示按 ⌘R
let BUILD = 0, buildWarned = false;
setInterval(async () => {
  try {
    const b = (await api('/api/ws/build')).build;
    if (!BUILD) { BUILD = b; return; }
    if (b === BUILD) return;
    const typing = [...document.querySelectorAll('textarea, input[type=text], input:not([type])')].some(x => x.value && x.value.trim() && x.offsetParent);
    if (!typing && !document.querySelector('#overlay.on')) location.reload();
    else if (!buildWarned) { buildWarned = true; toast('Volvox 更新了：打完这段字后按 ⌘R 刷新一下', 'ok'); }
  } catch (e) {}
}, 20000);
async function refreshBlocked() { try { const r = await api('/api/ws/blocked'); S.blocked = r.blocked || {}; S.delg = r.delg || {}; } catch (e) {} }
// Codex 钩子确认、Grok 信任文件夹由后台自动答掉后，终端守护按「最近的输出」判断，还会以为在等：
// 后台看终端末尾说已经不卡了，就当没在等
const AUTO_Q = /Review hooks|hooks? needs? review|Do you trust the contents|trust this folder|project you created|Yes,\s*proceed|Update\s*now/i;   // 后台会自动答的启动问题（屏幕上答完后的残留不算卡住）
function fixWait(t) { if (t?.kind !== 'cx' && t?.waiting && AUTO_Q.test(t.waiting.question || '') && S.blocked && !S.blocked[t.id]) t.waiting = null; return t; }
/* 定时刷新：上一轮还没回来就不叠加新的一轮；窗口看不见时放慢（hiddenMs）或暂停（0） */
const Pollers = [];
function every(fn, ms, hiddenMs = 0) {
  const p = { fn, ms, hiddenMs, busy: false, last: 0 };
  p.run = async (force) => {
    const gap = document.hidden ? p.hiddenMs : p.ms;
    if (p.busy || (!force && (!gap || Date.now() - p.last < gap - 60))) return;
    p.busy = true; p.last = Date.now();
    try { await p.fn(); } catch (e) {} finally { p.busy = false; }
  };
  Pollers.push(p);
  setInterval(() => p.run(), Math.min(ms, hiddenMs || ms));
  return p;
}
// 窗口重新露出来：马上补一轮，不用等下一个周期
document.addEventListener('visibilitychange', () => { if (!document.hidden) for (const p of Pollers) p.run(true); });
async function tick() {
  await Promise.all([refreshTerms(), refreshLive(), refreshBlocked()]);
  S.terms.forEach(fixWait);
  CtxGuard.check();
  renderPills();
  try { PERM.refresh(); } catch (e) {}
  if (document.hidden) return;   // 看不见时只更新状态（提醒、角标照常），不重画界面
  if (S.mode === 'work') {
    renderSide();
    const t = TM.get(S.cur[S.project]);
    if (t) { const hs = JSON.stringify([t.title, TM.status(t), TM.summary(t)?.tokens]); if (hs !== Dispatch._hs) { Dispatch._hs = hs; renderWsbar(); } }
    try { Dispatch.tick(); } catch (e) {}   // 输入框上面「发给谁 · 待命 / 在干活」跟着变
    const w = W();
    if (w) for (const id of leaves(w.zoom ? leaf(w.zoom) : w.root)) { const f = frames.get(id); if (f) updateHeader(f, id, w.panes[id]); }
  }
  if (typeof Coach !== 'undefined' && Coach.st.on) Coach.sync();
}

/* ---------------- 从访达拖文件进来 ---------------- */
function droppedPaths(dt) {
  const uris = (dt.getData('text/uri-list') || '').split(/\r?\n/).filter(u => u.startsWith('file://'));
  return uris.map(u => decodeURIComponent(u.replace(/^file:\/\//, '')).replace(/\/$/, ''));
}
document.addEventListener('dragover', e => { if ([...e.dataTransfer.types].some(t => t === 'Files' || t === 'text/uri-list')) e.preventDefault(); });
document.addEventListener('drop', e => {
  if (e.dataTransfer.types.includes('text/x-agent-path')) return;
  e.preventDefault();   // 不让网页自己去打开这个文件
  const paths = droppedPaths(e.dataTransfer);
  if (!paths.length) { toast('拖进来的文件读不到路径，用 ⌘P 找它'); return; }
  const pane = e.target.closest?.('.pane');
  const w = W();
  const p = pane && w?.panes[pane.dataset.id];
  if (p?.kind === 'term') { sendToTerminal(paths.map(x => '@' + x).join(' ') + ' ', pane.dataset.id); return; }
  if (e.target.closest?.('#dispatch')) { const i = $('.dp-input'); if (i) { i.value += (i.value ? ' ' : '') + paths.map(x => '@' + x).join(' ') + ' '; i.focus(); } return; }
  openFile(paths[0], pane ? { pane: pane.dataset.id } : {});
});

/* ---------------- 视频缩略图：鼠标左右划 = 扫一遍内容 ---------------- */
document.addEventListener('mousemove', e => {
  const card = e.target.closest?.('[data-scrub]');
  if (!card) return;
  let img = card._sprite;
  if (!img) {
    img = card._sprite = h('div', { class: 'scrub' });
    img.style.backgroundImage = `url("/fs/sprite?path=${encodeURIComponent(card.dataset.scrub)}")`;
    card.append(img);
  }
  const r = card.getBoundingClientRect();
  const i = Math.min(11, Math.max(0, Math.floor((e.clientX - r.left) / r.width * 12)));
  img.style.backgroundPosition = `${(i / 11) * 100}% 0`;
  img.style.setProperty('--p', ((e.clientX - r.left) / r.width * 100) + '%');
}, { passive: true });

/* ---------------- 启动 ---------------- */
async function boot() {
  const nav0 = UI_NAV;
  // 在工作台里再点「工作台」= 回第 ① 层总览
  $$('#modes button').forEach(b => b.addEventListener('click', () => { if (b.dataset.mode === 'work' && S.mode === 'work') goOverview(); else setMode(b.dataset.mode); }));
  $('#openSearch').addEventListener('click', () => Quick.open());
  window.addEventListener('resize', () => { reportNoDrag(); TermView.fitAll(); });
  document.addEventListener('keydown', e => {   // 浏览器里调试时也能用快捷键（应用里由菜单接管）
    if (window.webkit?.messageHandlers?.workbench) return;
    if (!e.metaKey) return;
    const map = { ',': 'settings', l: 'dispatch', '=': 'font-up', '-': 'font-down', p: 'quick-open', k: 'switch-project', t: 'new-claude', w: 'close-pane', d: e.shiftKey ? 'split-down' : 'split-right', 1: 'mode-work', 2: 'mode-tasks', 3: 'mode-quota', 4: 'mode-toolbox', 5: 'mode-hot', b: 'toggle-side' };
    const c = map[e.key.toLowerCase()];
    if (c) { e.preventDefault(); app.command(c); }
  });
  let saved = {};
  try { saved = await api('/api/ws/state'); } catch (e) {}
  Object.assign(S.side, saved.side || {});
  S.strip = saved.strip !== false;
  S.recent = saved.recent || [];
  S.ws = saved.v === 3 ? (saved.ws || {}) : {};   // 第 3 版起布局按任务存；旧的按项目存的不要了
  S.local = saved.local || {};
  S.cur = saved.cur || {};
  S.removed = saved.removed || [];
  S.seen = saved.seen || {};
  S.hiddenTasks = saved.hiddenTasks || [];
  S.routeHint = saved.routeHint || {};
  S.perms = saved.perms || {}; S.fast = saved.fast || {}; S.pc = saved.pc || {};   // 新对话的默认权限档 / 快速档 / 操作电脑
  { const first = {};
    for (const t of Object.values(S.local || {}).sort((a, b) => (a.created || 0) - (b.created || 0))) {
      if (!t.tg) continue;
      const k = t.project + '::' + t.tg, keep = first[k];
      if (!keep) { first[k] = t; continue; }
      keep.terms = [...new Set([...(keep.terms || []), ...(t.terms || [])])];
      for (const [p, ck] of Object.entries(S.cur || {})) if (ck === t.key) S.cur[p] = keep.key;
      delete S.ws?.[t.project + '::' + t.key]; delete S.local[t.key];
    } }
  // 记下读到的版本；基准用后台原样（上面合并重复任务也算我这边的改动）
  await Setup.load();   // 家目录、项目文件夹、各家 Agent 状态（路径显示和首次引导要用）
  Sync.rev = saved._rev || 0;
  Sync.base = JSON.parse(JSON.stringify(Object.fromEntries(Object.keys(statePayload()).map(f => [f, saved[f]]))));
  S.hubs = saved.hubs || (saved.hubKey ? { claude: saved.hubKey } : {});
  S.hubAgent = saved.hubAgent || 'claude';
  S.hubModels = saved.hubModels || (saved.hubModel ? { claude: saved.hubModel } : {});
  S.hubEfforts = saved.hubEfforts || {};
  S.ctxCfg = saved.ctxCfg || null;
  S.railOff = !!saved.railOff;
  S.plans = saved.plans || {};
  S.refs = saved.refs || [];
  S.chats = saved.chats || [];   // 直接聊的列表
  S.chatModels = saved.chatModels || {}; S.chatEfforts = saved.chatEfforts || {};
  S.home = saved.home || 'hub'; S.lastView = saved.lastView || '';   // 打开 Volvox 时先进哪一页   // 直接聊：每家上次选的模型 / 思考强度
  S.planHint = saved.planHint || {};
  S.lang = new URLSearchParams(location.search).get('lang') || saved.lang || 'zh';
  await I18N.init(S.lang);
  native('lang', { lang: S.lang });   // 原生菜单跟着换语言
  // 顶栏「中 / EN」
  const lb = h('button', { class: 'lang-btn', title: S.lang === 'en' ? '切换到中文（⇧⌘E）' : '切换语言 / Switch to English（⇧⌘E）', onclick: () => I18N.set(S.lang === 'en' ? 'zh' : 'en') }, (() => { const g = document.createElement('i'); g.className = 'lang-globe'; g.innerHTML = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3"><circle cx="8" cy="8" r="6.2"/><path d="M1.8 8h12.4M8 1.8c1.8 1.9 2.6 4 2.6 6.2S9.8 12.3 8 14.2M8 1.8C6.2 3.7 5.4 5.8 5.4 8s.8 4.3 2.6 6.2"/></svg>'; return g; })(), h('span', { class: S.lang === 'zh' ? 'on' : '' }, '中'), h('span', { class: S.lang === 'en' ? 'on' : '' }, 'EN'));
  lb.classList.add('no-i18n');
  $('#openSearch')?.before(lb);
  setTheme(new URLSearchParams(location.search).get('theme') || saved.theme || 'dark', true);
  $('#openSearch')?.before(apSeg());
  // 主题（壁纸 + 磨砂玻璃）：?skin= 可临时指定，便于截图对比
  $('#openSearch')?.before(Skin.button());
  S.skinClear = new URLSearchParams(location.search).get('clear') || saved.skinClear || 'balanced';
  await Skin.init(new URLSearchParams(location.search).get('skin') ?? saved.skin);
  S.font = saved.font || 13;

  $('#app').classList.toggle('side-off', !!S.side.collapsed);
  await Promise.all([refreshTerms(), refreshLive(), refreshTasks(), (async () => {
    try { const r = await api('/api/ws/projects'); S.projects = r.projects; S.roots = r.roots || []; S.hiddenProjects = r.hidden || []; } catch (e) { S.projects = []; }
  })(), (async () => {   // 终端后台支持哪些新功能（派活时选模型、程序模式…）：先拿到再开页面，总调度第一句才知道走不走程序模式；老版本要重启后才有
    try { S.termFeatures = (await (await fetch(TERM_HTTP + '/health')).json()).features || []; } catch (e) { S.termFeatures = []; }
  })()]);
  TM.migrate();
  TM.link();
  const first = saved.project && S.projects.some(p => p.path === saved.project) ? saved.project : S.projects[0]?.path;
  const home = S.home || 'hub', last = home === 'last';
  setMode(last ? saved.mode || 'work' : 'work', true);
  if (first) S.project = first;
  if (UI_NAV === nav0) StartPage.go(last ? (S.lastView || 'overview') : home, first);
  if (last && saved.mode && saved.mode !== 'work') setMode(saved.mode, true);
  if (!NOSAVE) restoreTerminals();
  // 新人陪练（方向 A）+ 顶栏常驻「新手陪练」「设置」入口
  Coach.boot();
  if (S.atOverview && S.mode === 'work') Overview.render();
  // 各家能选的模型（Codex / Gemini 问它们自己；第一次要十几秒）
  Schedules.load().then(() => { if (S.atOverview && S.mode === 'work' && !$('.ov-input:focus')) Overview.render(); });
  api('/api/ws/models').then(m => { S.models = m; if (S.atOverview && S.mode === 'work' && !$('.ov-input:focus')) Overview.render(); }).catch(() => {});
  Viewers.loadPlugins();
  setTimeout(() => Sources.check(), 90000); setInterval(() => Sources.check(), 15 * 60000);
  setTimeout(() => IdleTerms.check(), 120000); setInterval(() => IdleTerms.check(), 10 * 60000);   // 开着好久没用的终端：提醒你关   // 刚启动时各来源还没读完，等一会儿再看
  reportNoDrag();
  every(tick, 2000, 6000);            // 终端状态：看不见时 6 秒一次（提醒还要靠它）
  every(refreshTasks, 6000, 30000);
  // 项目首页 30 秒刷新：在打字、有视频在播时不刷（paused 不是 HTML 属性，要看元素的 .paused）；总览 / 总调度 / 直接聊时首页不在屏上，也不刷
  every(() => { if (S.mode === 'work' && !S.atOverview && !S.atHub && !S.atDirect && !W() && !$('#home textarea:focus') && ![...$$('#home video')].some(v => !v.paused)) return loadProjectInfo(S.project); }, 30000);
  every(async () => { try { const r = await api('/api/ws/projects'); S.projects = r.projects; S.roots = r.roots || S.roots; S.hiddenProjects = r.hidden || []; renderSide(); if (S.atOverview && S.mode === 'work' && !$('.ov-input:focus, .pj-search:focus')) Overview.render(); } catch (e) {} }, 60000);
  document.body.classList.add('ready', 'boot');
  setTimeout(() => document.body.classList.remove('boot'), 1200);
  native('booted');   // 开机动画在等这句：工作台好了才往下播
}

/* 开机恢复：上次摆在格子里、现在已经结束的 Agent 终端，按原对话接回来（最多 4 个，免得 8G 内存吃紧） */
async function restoreTerminals() {
  const w = W();
  if (!w) return;
  const dead = leaves(w.root).map(id => w.panes[id]).filter(p => p.kind === 'term')
    .map(p => S.terms.find(t => t.id === p.term)).filter(t => t && !t.alive && t.orphaned && t.agent !== 'shell').slice(0, 4);
  // 对话正在工作台外面（cmux、别的终端）开着的，不自动接（两边同时接会写乱）；终端底部会提示
  for (const t of [...dead]) if (t.session_id && await openElsewhere(t.session_id)) dead.splice(dead.indexOf(t), 1);
  const back = [];
  for (const t of dead) {
    try { back.push(await reviveTerm(t)); } catch (e) {}
  }
  if (dead.length) {
    await refreshTerms();
    for (const id of back) TermView.revived(id);
    toast(`已接回上次的 ${dead.length} 个终端`);
    for (const [id, f] of frames) { const b = $('.term-end', f); if (b && S.terms.find(t => t.id === W().panes[id]?.term)?.alive) b.remove(); }
  }
}

boot();
