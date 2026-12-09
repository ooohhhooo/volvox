/* Volvox · 主程序 · 终端格子（标签页、开 / 接回终端、TermView）、往终端里填字、打开文件
 * 从 app.js 拆出来的一段（2026-12-07 结构整理，代码原样搬过来）。加载顺序和注意事项见 app.js 开头。
 */
'use strict';

/* ---------------- 终端 ---------------- */
/* 一个终端格子可以放好几个终端，像浏览器标签页 */
const tabsOf = p => (p?.tabs?.length ? p.tabs : p?.term ? [p.term] : []);
function addTab(paneId, termId) {
  const p = W().panes[paneId];
  p.tabs = [...new Set([...tabsOf(p), termId])];
  p.term = termId;
}
function closeTab(paneId, termId) {
  const p = W().panes[paneId];
  const tabs = tabsOf(p).filter(x => x !== termId);
  if (!tabs.length) { closePane(paneId); return; }
  p.tabs = tabs;
  if (p.term === termId) p.term = tabs[tabs.length - 1];
  render(); save(); renderSide(true);
}
function termPaneTarget() {
  const w = W();
  if (w.panes[w.focus]?.kind === 'term') return w.focus;
  if (w.panes[w.lastTerm]?.kind === 'term') return w.lastTerm;
  return leaves(w.root).find(id => w.panes[id].kind === 'term') || null;
}
async function createTerm(agent, opt = {}) {
  const path = opt.project || S.project;
  const perm = opt.perm !== undefined ? (opt.perm || undefined) : (PERM.supports(agent).length ? PERM.def(agent) : undefined);   // 权限档：没指定就用这一家的默认（自动判断）
  const fast = opt.fast !== undefined ? !!opt.fast : !!S.fast?.[agent];   // 快速档（只有 Codex 能开）
  const pc = opt.pc !== undefined ? opt.pc : S.pc?.[agent];   // 操作电脑：true / false / 不填 = 跟它自己的设置
  const t = await termApi('/api/terms', { agent, ...(opt.kind ? { kind: opt.kind } : {}), cwd: opt.cwd || path, project: path, model: opt.model || undefined, effort: opt.effort || undefined, perm, fast: fast || undefined, ...(pc === true || pc === false ? { pc } : {}), title: opt.title || (AGENTS[agent].name + (agent === 'claude' ? ' · 总调度' : '')) });
  S.terms.unshift(t);
  return t;
}
async function newTerm(agent, paneId, opt = {}) {
  try {
    if (!W()) { await startTask('', [agent]); return null; }
    const t = await createTerm(agent, opt);
    const w = W();
    const cur = TM.get(S.cur[S.project]);
    if (cur && !cur.external && !cur.terms.includes(t.id)) cur.terms.push(t.id);
    // 放哪：指定的空格子 → 当前终端格子里加一个标签 → 任何空格子 → 从旁边分出一格
    if (paneId && w.panes[paneId]?.kind === 'empty') w.panes[paneId] = { kind: 'term', term: t.id, tabs: [t.id] };
    else if (w.panes[w.focus]?.kind === 'empty') { paneId = w.focus; w.panes[paneId] = { kind: 'term', term: t.id, tabs: [t.id] }; }
    else if (!opt.split && termPaneTarget()) { paneId = termPaneTarget(); addTab(paneId, t.id); }
    else if ((paneId = leaves(w.root).find(id => w.panes[id].kind === 'empty'))) w.panes[paneId] = { kind: 'term', term: t.id, tabs: [t.id] };
    else paneId = splitPane(w.focus || leaves(w.root)[0], 'row', { kind: 'term', term: t.id, tabs: [t.id] });
    render(); setFocus(paneId); save(); renderSide(true);
    return paneId;
  } catch (e) { toast('开终端失败：' + e.message, 'err'); return null; }
}
// 这段对话是不是正在工作台外面（cmux、别的终端）开着：同一段对话两边同时接，会写乱，还会在任务列表里多出一个
async function openElsewhere(sid) {
  if (!sid) return false;
  try {
    const r = await api('/api/ws/session-live?sid=' + encodeURIComponent(sid));
    const mine = new Set(S.terms.filter(x => x.alive && x.pid).map(x => x.pid));
    return (r.procs || []).some(p => !mine.has(p.pid) && !mine.has(p.ppid));
  } catch (e) { return false; }
}
async function okToResume(sid) {
  if (!await openElsewhere(sid)) return true;
  return ask('这段对话正在别的窗口里开着', '比如 cmux 或另一个终端。在这里再接一份，两边同时说话会把对话写乱。建议回那个窗口接着聊，或者先把那边关掉再来。', '仍然在这里接', true);
}
/* 接回已结束的终端（所有「接着聊」都走这里），返回接回后的终端 ID。
 * Codex / Gemini 的终端启动时没有对话编号：直接 revive 会新开一段空白对话（前面聊的全忘，页面还在读旧那段 → 新话显示不出来）。
 * 所以先查到它原来那段对话，用「接着那段」开一个终端顶替它：任务、格子、排队栏里的旧 ID 都换成新的。 */
// 对话页整页重画时（比如刚打开、数据刚加载完）：你正在输入框里打字的话，新输入框接着拿到光标、文字和光标位置不变。
// 以前这一刻按回车会落空（回车打在了已经被换掉的旧输入框上）
function keepInput() {
  const a = document.activeElement;
  if (!a?.classList?.contains('hub-input')) return () => {};
  const v = a.value, s0 = a.selectionStart, s1 = a.selectionEnd;
  return () => { const i = $('.hub-input'); if (!i || i === a) return; if (!i.value && v) { i.value = v; i.dispatchEvent(new Event('input')); } i.focus(); try { i.setSelectionRange(s0, s1); } catch (e) {} };
}
async function reviveTerm(term, extra = {}) {   // extra.perm：换权限档时带上新的
  if (!term) return null;
  const perm = extra.perm || term.perm;
  const model = 'model' in extra ? extra.model : term.model;
  const effort = 'effort' in extra ? extra.effort : term.effort, fast = 'fast' in extra ? extra.fast : term.fast, pc = 'pc' in extra ? extra.pc : term.pc;
  if (!term.session_id && (term.agent === 'codex' || term.agent === 'gemini')) {
    let tid = TERM_TID[term.id];
    if (!tid) { try { tid = (await api('/api/ws/termsession?term=' + encodeURIComponent(term.id))).tid; } catch (e) {} }
    const sid = tid && tid.startsWith(term.agent + ':') ? tid.slice(term.agent.length + 1) : '';
    if (sid) {
      const nt = await termApi('/api/terms', { agent: term.agent, cwd: term.cwd, project: term.project, task: term.task, title: term.title, resume: sid,
        ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(perm ? { perm } : {}), ...(fast ? { fast: true } : {}), ...(pc === true || pc === false ? { pc } : {}) });
      replaceTermId(term.id, nt.id, tid);
      await refreshTerms();
      return nt.id;
    }
  }
  await termApi(`/api/terms/${term.id}/revive`, { ...(extra.perm ? { perm: extra.perm } : {}), ...('model' in extra ? { model: extra.model || '' } : {}), ...('effort' in extra ? { effort: extra.effort || '' } : {}), ...('fast' in extra ? { fast: !!extra.fast } : {}), ...('pc' in extra ? { pc: extra.pc } : {}) });
  await refreshTerms();
  return term.id;
}
function replaceTermId(oldId, newId, tid) {
  for (const t of Object.values(S.local || {})) {
    if ((t.terms || []).includes(oldId)) { t.terms = t.terms.map(x => x === oldId ? newId : x); if (!t.tg && tid) t.tg = tid; }
    (t.handoffs || []).forEach(x => { if (x.term === oldId) x.term = newId; });
  }
  for (const w of Object.values(S.ws || {})) for (const p of Object.values(w?.panes || {})) {
    if (p.term === oldId) p.term = newId;
    if (p.tabs) p.tabs = p.tabs.map(x => x === oldId ? newId : x);
  }
  if (tid) TERM_TID[newId] = tid;
  if (Chat.queue[oldId]) { Chat.queue[newId] = Chat.queue[oldId]; delete Chat.queue[oldId]; }
  save();
}
async function reviveInto(t, paneId, keep) {
  if (t.session_id && S.terms.some(x => x.alive && x.id !== t.id && x.session_id === t.session_id)) { toast('这段对话已经在工作台的另一个终端里开着了', 'err'); return; }
  if (t.session_id && !await okToResume(t.session_id)) return;
  try {
    const id = await reviveTerm(t);
    if (!keep) W().panes[paneId] = { kind: 'term', term: id, tabs: [id] };
    render(); setFocus(paneId); save();
  } catch (e) { toast('接不上：' + e.message, 'err'); }
}
async function resumeTask(task, paneId) {
  const [agent, sid] = task.id.split(':');
  // 别处开的对话：接上后变成工作台里的任务，进它自己的任务页
  const cur = TM.get(S.cur[S.project]);
  // 工作台里已经有终端开着这段对话：直接去那个终端，不再多开一份
  const open = S.terms.find(x => x.alive && x.session_id === sid);
  if (open) {
    const owner = Object.values(S.local).find(x => x.terms.includes(open.id));
    // 总调度 / 直接聊开着的：去那一页（以前只会在工作台格子里找，找不到就停在原地，提示却说「带你过去」）
    if (owner && isHub(owner.project)) { Hub.open(); toast('这段对话正在总调度里开着，带你过去'); return; }
    if (owner && Direct.isChat(owner)) { Direct.open(owner.key); toast('这段对话正在直接聊里开着，带你过去'); return; }
    if (owner) { if (owner.project !== S.project) await switchProject(owner.project, owner.key); else await openTask(owner.key); }
    const w = W(), pid = w && Object.keys(w.panes).find(id => w.panes[id].term === open.id || (w.panes[id].tabs || []).includes(open.id));
    if (pid) setFocus(pid);
    toast(owner || pid ? '这段对话已经在工作台里开着，带你过去' : '这段对话已经在 Volvox 里开着（不在工作台的格子里），这里不再多开一份');
    return;
  }
  if (!await okToResume(sid)) return;
  // 工作台里已经有接着这段对话的任务：直接回到那个任务（终端还活着就不再开新的），不再多建一个
  const had = TM.owner(task.id, S.project);   // 换新对话后的那几段（tids）也算：回到原任务，不再多建一个
  if (had && (!W() || cur?.external || cur?.key !== had.key)) {
    const live = had.terms.map(id => S.terms.find(x => x.id === id)).find(x => x?.alive);
    if (!live) {
      try {
        const t = await termApi('/api/terms', { agent, resume: sid, cwd: task.dir && task.dir !== '/Users' ? task.dir : S.project, project: S.project, title: (had.title || task.title || '').slice(0, 30), task: task.id });
        S.terms.unshift(t); had.terms.unshift(t.id); dropLayout(had.key);   // 删布局时连格子一起释放
      } catch (e) { toast('接不上：' + e.message, 'err'); return; }
    }
    if (cur?.external && cur.key) dropLayout(cur.key);
    await openTask(had.key);
    return;
  }
  if (!W() || cur?.external) {
    try {
      const t = await termApi('/api/terms', { agent, resume: sid, cwd: task.dir && task.dir !== '/Users' ? task.dir : S.project, project: S.project, title: (task.title || '').slice(0, 30), task: task.id });
      S.terms.unshift(t);
      const key = 'wb:' + uid();
      S.local[key] = { key, project: S.project, title: cur?.title || TM.short(task.title), prompt: cur?.prompt || task.title, agents: [agent], terms: [t.id], created: Date.now() / 1000, tg: task.id };
      if (cur?.key) dropLayout(cur.key);
      await openTask(key);
      toast('已在这里接着这个对话');
    } catch (e) { toast('接不上：' + e.message, 'err'); }
    return;
  }
  try {
    const t = await termApi('/api/terms', { agent, resume: sid, cwd: task.dir && task.dir !== '/Users' ? task.dir : S.project, project: S.project, title: task.title.slice(0, 30), task: task.id });
    S.terms.unshift(t);
    const w = W();
    if (paneId && w.panes[paneId]?.kind === 'empty') w.panes[paneId] = { kind: 'term', term: t.id };
    else paneId = splitPane(w.focus || leaves(w.root)[0], 'row', { kind: 'term', term: t.id });
    render(); setFocus(paneId); save(); renderSide();
  } catch (e) { toast('接不上：' + e.message, 'err'); }
}
// 屏幕上出现了审批 / 选择题（各家的写法）：这时任何自动按的回车都会替用户做选择
const APPROVAL_RE = /Allow [A-Z]\w* to|Do you want to (proceed|make|create|overwrite|run|allow)|Would you like to (run|make|apply|allow|proceed)|Run this command\?|Implement this plan\?|plan approval|\([○●]\)|^\s*[❯›>]\s*1[.)]\s/m;
const SETUP_RE = /Do you trust|trust (the|this) (files|folder|contents|directory)|Review hooks|hooks? needs? review|Sign in with|Log ?in (with|to)|Please (log|sign) in|Select (a )?(login|theme)|Choose (the )?text style|Press Enter to continue/i;
function termStatus(t) {
  if (!S.online.term) return { cls: 'down', text: '后台小助手已断开', offline: true };   // 不是 done：断线时不知道终端还在不在跑，别当成「做完了」
  if (!t) return { cls: 'done', text: '找不到这个终端' };
  if (!t.alive) return { cls: 'done', text: '已结束 · 点「接着聊」继续' };
  if (t.kind === 'cx') {   // 程序模式（Codex / Claude / Gemini / Grok Build）：忙不忙、要不要批准都是它明说的，不看屏幕
    if (t.waiting) return { cls: 'wait', text: '等你批准', need: true, doing: t.waiting.hint || t.waiting.question };
    if (S.delg?.[t.id]) return { cls: 'wait', text: '等你决定要不要删', need: true, delg: S.delg[t.id], doing: S.delg[t.id].cmd };
    if (t.status?.busy) return { cls: 'run', text: '在干活', doing: t.doing };
    if (t.cx_error) return { cls: 'idle', text: '出错了：' + String(t.cx_error).slice(0, 80) + ' · 可以接着说', doing: t.cx_error };   // 没有终端画面可看：错误得写出来
    return { cls: 'idle', text: '等你说下一句' };
  }
  const live = t.session_id ? S.live[t.session_id] : null;
  const now = Date.now() / 1000;
  const setup = S.blocked?.[t.id] || (SETUP_RE.test((t.waiting?.question || '') + ' ' + (t.waiting?.hint || '')) ? (t.waiting.question || t.waiting.hint) : null);
  if (setup && now - (t.last_output || 0) > 1.2) return { cls: 'wait', text: '等你处理：' + (AGENTS[t.agent]?.name || '') + ' 第一次在这个文件夹启动，要你确认', need: true, setup: true, doing: setup };
  if (t.waiting) return { cls: 'wait', text: '等你批准', need: true, doing: t.waiting.hint || t.waiting.question };
  if (S.delg?.[t.id]) return { cls: 'wait', text: '等你决定要不要删', need: true, delg: S.delg[t.id], doing: S.delg[t.id].cmd };   // 删除保护拦下了一条删除
  if (live?.status === 'approval' && now - (t.last_output || 0) > 1.5) return { cls: 'wait', text: '等你批准', need: true, doing: live.doing };
  if (!t.last_output || now - (t.created || 0) < 3 && now - (t.last_output || 0) > 2) return { cls: 'run', text: '正在启动 ' + (AGENTS[t.agent]?.name || '') + '…', starting: true };
  if (t.agent === 'claude' && live) {
    // Claude 有状态通知（钩子）：开始干活 = running，一轮做完 = completed / waiting
    // 钩子说在干活，但屏幕底部已经没有「esc to interrupt」、也安静了 3 秒：它其实停了
    // （12-05 实测：在审批卡上点「拒绝」后 Claude 不发「做完了」，Volvox 一直以为它在忙，下一句永远排着队）
    if (live.status === 'running' && !(t.status?.busy === false && now - (t.last_output || 0) > 3)) return { cls: 'run', text: '在干活', doing: live.doing };
    if (live.status === 'running') return { cls: 'idle', text: '等你说下一句' };
    return { cls: 'idle', text: '等你说下一句' };
  }
  // 其他家：屏幕底部认得出就按它（Codex / Grok 闲着也在刷动画）；认不出才看「界面停下来不再输出 = 在等你」
  if (t.status?.busy === true) return { cls: 'run', text: '在干活', doing: live?.doing };
  if (t.status?.busy === false && t.agent === 'grokbuild') return { cls: 'idle', text: '等你说下一句' };   // Grok 闲着时动画不停，输出永远不安静
  if (now - (t.last_output || 0) < 4) return { cls: 'run', text: '在干活', doing: live?.doing };
  return { cls: 'idle', text: '等你说下一句' };
}

const TermView = {
  map: new Map(),   // 终端 ID → { term, fit, ws, el, paneId }
  theme: {
    background: '#121418', foreground: '#d9d9e0', cursor: '#f2f2f5', cursorAccent: '#121418',
    selectionBackground: 'rgba(130,160,255,.32)',
    black: '#1d1d22', red: '#f87171', green: '#4ade80', yellow: '#fbbf24', blue: '#7aa2ff', magenta: '#c4a1ff', cyan: '#67e8f9', white: '#d9d9e0',
    brightBlack: '#5b5b66', brightRed: '#fca5a5', brightGreen: '#86efac', brightYellow: '#fde68a', brightBlue: '#a5bfff', brightMagenta: '#ddd0ff', brightCyan: '#a5f3fc', brightWhite: '#ffffff',
  },
  // 游戏风：深蓝底、青色光标，颜色和面板同一套
  gameTheme: {
    background: '#060C18', foreground: '#DCE7F3', cursor: '#6FE7FF', cursorAccent: '#060C18',
    selectionBackground: 'rgba(111,231,255,.28)',
    black: '#0E1C36', red: '#FF5A6E', green: '#3DF2A8', yellow: '#FFC145', blue: '#4FA3FF', magenta: '#B07CFF', cyan: '#6FE7FF', white: '#DCE7F3',
    brightBlack: '#56688A', brightRed: '#FF8A9A', brightGreen: '#7BFFC6', brightYellow: '#FFD98A', brightBlue: '#8CC4FF', brightMagenta: '#CDB0FF', brightCyan: '#A8F3FF', brightWhite: '#FFFFFF',
  },
  cur() { return this.gameTheme; },
  retheme() { for (const v of this.map.values()) v.term.options.theme = this.cur(); },
  mount(frame, body, termId, paneId) {
    if (S.terms.find(x => x.id === termId)?.kind === 'cx') {
      body.replaceChildren(h('div', { class: 'term-end' }, h('span', {}, '这段对话走的是程序模式，没有终端画面：在「对话」里看，批准和停下也在那里点')));
      frame._dispose = () => {};
      return;
    }
    let v = this.map.get(termId);
    if (!v) {
      const T = window.Terminal?.Terminal || window.Terminal;
      const term = new T({
        fontFamily: '"SF Mono", Menlo, "PingFang SC", monospace', fontSize: S.font || 13, lineHeight: 1.22, letterSpacing: 0,
        cursorBlink: true, cursorStyle: 'bar', scrollback: 2000, allowProposedApi: true, macOptionIsMeta: true,   // 回滚 2000 行：开过的终端都常驻内存，5000 行太占（完整记录在后台日志里）
        theme: this.cur(), drawBoldTextInBrightColors: false, minimumContrastRatio: 1,
      });
      const fit = new (window.FitAddon.FitAddon)();
      term.loadAddon(fit);
      try { const u = new (window.Unicode11Addon.Unicode11Addon)(); term.loadAddon(u); term.unicode.activeVersion = '11'; } catch (e) {}
      try { term.loadAddon(new (window.WebLinksAddon.WebLinksAddon)((ev, url) => native('openURL', { url }))); } catch (e) {}
      let search = null;
      try { search = new (window.SearchAddon.SearchAddon)(); term.loadAddon(search); } catch (e) {}
      const el = h('div', { class: 'xterm-host' });
      v = { term, fit, el, ws: null, termId, retry: 0, search, born: Date.now() };
      term.open(el);
      this.useGL(v);
      // ⌘C 复制选中的字（xterm 的选区不是网页选区，系统菜单复制不到）
      term.attachCustomKeyEventHandler(ev => {
        if (ev.type === 'keydown' && ev.metaKey && ev.key === 'c' && term.hasSelection()) { native('copy', { text: term.getSelection() }); return false; }
        if (ev.type === 'keydown' && ev.metaKey && ['k', 'p', 't', 'w', 'd', '1', '2', '3', 'b', 'j', '[', ']', 'l', '=', '-', '0', 's', 'f', 'h'].includes(ev.key.toLowerCase())) return false;
        return true;
      });
      // 回放旧输出时，xterm 会自动「回答」里面的终端查询（颜色、光标位置…），这些回答不能当成键盘输入发给终端
      term.onData(d => { if (Date.now() < (v.muteUntil || 0)) return; this.send(v, JSON.stringify({ t: 'i', d })); });
      term.onResize(({ cols, rows }) => this.send(v, JSON.stringify({ t: 'r', c: cols, r: rows })));
      this.map.set(termId, v);
      this.connect(v);
    }
    v.paneId = paneId;
    body.replaceChildren(v.el);
    // 没拿到 WebGL（名额满了，或之前藏起来时让给了别人）：等这一轮重画完、确定在屏上了，再从没显示的终端那里要一个名额
    // （重画过程中别的格子会暂时离开页面，这时去要会抢走正在显示的终端的名额）
    if (!v.gl) requestAnimationFrame(() => { if (!v.gl && v.el.isConnected && this.map.get(termId) === v) this.useGL(v, true); });
    const tt = S.terms.find(x => x.id === termId);
    if (tt?.alive && !tt.last_output) {
      const boot = h('div', { class: 't-boot' }, h('span', { class: 'spin' }), `正在启动 ${AGENTS[tt.agent]?.name || '终端'}…`, h('em', {}, '第一次打开要几秒；你的话会在它准备好后自动发出'));
      body.append(boot);
      const off = v.term.onWriteParsed(() => { if (v.term.buffer.active.length > 3 || v.term.buffer.active.getLine(0)?.translateToString().trim()) { boot.remove(); off.dispose(); } });
      setTimeout(() => boot.remove(), 30000);
    }
    const ro = new ResizeObserver(() => this.fit(v));
    ro.observe(v.el);
    frame._dispose = () => ro.disconnect();   // 关格子不关终端（终端在后台照跑）
    // 已结束的终端：底部给「接着聊」
    const t = S.terms.find(x => x.id === termId);
    if (t && !t.alive) body.append(this.endBar(t, paneId));
  },
  endBar(t, paneId) {
    // 这段对话正在别处（cmux、别的终端）跑：别在这里再开一份（同一段对话两边同时写会乱）
    const k = t.session_id && (S.tasks || []).find(x => x.id === tidOf(t));
    if (k && k.status === 'running' && Date.now() / 1000 - (k.t1 || 0) < 600)
      return h('div', { class: 'term-end elsewhere' }, h('span', {}, '这段对话正在别的窗口里跑，这里的终端已关；等那边停了再在这里接着聊'),
        h('button', { class: 'pri', onclick: () => openOrch(k.id) }, '大屏里看'));
    return h('div', { class: 'term-end' }, h('span', {}, '这个终端已经结束了' + (t.session_id ? '，对话还在' : '')),
      h('button', { class: 'pri', onclick: () => reviveInto(t, paneId) }, t.session_id ? '接着聊（原对话）' : '重新打开'));
  },
  connect(v) {
    if (v.ws && v.ws.readyState <= 1) return;
    const ws = new WebSocket(`${TERM_WS}/ws/${v.termId}?token=${encodeURIComponent(TERM_TOKEN)}`);
    ws.binaryType = 'arraybuffer';
    v.ws = ws;
    ws.onopen = () => {
      const t = S.terms.find(x => x.id === v.termId);
      if (t?.last_output) v.muteUntil = Date.now() + 1500;
      v.retry = 0; this.fit(v, true);
      if (t?.alive && t.last_output) setTimeout(() => {
        if (!v.el.isConnected || v.ws !== ws) return;
        this.send(v, JSON.stringify({ t: 'r', c: Math.max(20, v.term.cols - 1), r: v.term.rows }));
        setTimeout(() => { this.fit(v, true); v.term.scrollToBottom(); }, 180);
      }, 700);
      setTimeout(() => v.term.scrollToBottom(), 400);
    };
    ws.onmessage = e => {
      if (typeof e.data === 'string') {
        try {
          const m = JSON.parse(e.data);
          if (m.t === 'exit') refreshTerms().then(() => { const f = frames.get(v.paneId); if (f) { const b = $('.pane-body', f); if (!$('.term-end', b)) { const t = S.terms.find(x => x.id === v.termId); if (t) b.append(this.endBar(t, v.paneId)); } } });
        } catch (er) {}
        return;
      }
      if (Date.now() < (v.muteUntil || 0)) v.muteUntil = Math.max(v.muteUntil, Date.now() + 600);
      v.term.write(new Uint8Array(e.data));
    };
    ws.onclose = () => {
      if (v.ws === ws) v.ws = null;   // 已经换了新连接时，旧连接关掉不能把新的清掉
      if (this.map.get(v.termId) !== v) return;   // 这个终端视图已经释放
      const t = S.terms.find(x => x.id === v.termId);
      // 终端已结束、或者后台已经没有这个终端（删了 / 归档了）：不再重连（以前删掉的终端每 15 秒连一次，回 404）。
      // 终端后台重启、之后又出现时，refreshTerms 里的 sweep 会重新连上
      if (!t || !t.alive) return;
      const wait = Math.min(15000, 600 * 2 ** v.retry++);
      clearTimeout(v.retryT);
      v.retryT = setTimeout(() => { v.retryT = null; if (this.map.get(v.termId) === v) this.connect(v); }, wait);
    };
  },
  // WebGL 画得快，但一个页面能开的 WebGL 有限（最多 6 个）：没在屏上的终端先让出来，给要显示的用；都在屏上就用普通画法
  useGL(v, steal = false) {
    if (v.gl || !window.WebglAddon) return;
    const withGL = [...this.map.values()].filter(x => x.gl && x !== v);
    if (withGL.length >= 6) {
      const idle = steal && withGL.find(x => !x.el.isConnected);
      if (!idle) return;
      this.dropGL(idle);
    }
    try {
      const gl = new (window.WebglAddon.WebglAddon)();
      gl.onContextLoss(() => { if (v.gl === gl) v.gl = null; try { gl.dispose(); } catch (e) {} });
      v.term.loadAddon(gl); v.gl = gl;
    } catch (e) { v.glFail = true; }   // 这台机器 / 这个终端开不了 WebGL：记下，fitAll 不再反复去试
  },
  dropGL(v) { const gl = v.gl; v.gl = null; if (gl) try { gl.dispose(); } catch (e) {} },
  // 释放一个终端视图：xterm（连同 2000 行回滚）、WebGL、WebSocket 全部还回去。只在后台已经没有这个终端时调用
  dispose(termId) {
    const v = this.map.get(termId);
    if (!v) return;
    this.map.delete(termId);
    clearTimeout(v.retryT); v.retryT = null;
    const ws = v.ws; v.ws = null;
    if (ws) { ws.onopen = ws.onmessage = ws.onclose = null; try { ws.close(); } catch (e) {} }
    const hadGL = !!v.gl;
    this.dropGL(v);
    try { v.term.dispose(); } catch (e) {}
    // 收起来备用的格子（别的项目 / 任务里的）还装着这个终端：一起扔掉，下次显示时重建，不会留个空白格
    const f = frames.get(v.paneId);
    if (f && !f.isConnected && f.contains(v.el)) disposeFrame(v.paneId);
    v.el.remove();
    // 让出来的 WebGL 名额：给正在显示、还在用普通画法的终端
    if (hadGL) for (const x of this.map.values()) if (!x.gl && x.el.isConnected) { this.useGL(x); break; }
  },
  // 每次拿到终端列表后对一遍：后台已经没有的终端（删了 / 归档了）释放掉；还活着但没连上的（终端后台重启过）重新连。
  // since = 这次列表请求发出的时间：在它之后才建的视图不算（列表可能是建之前生成的）；正在屏上显示的先不动，等它不显示了再释放
  sweep(since) {
    const have = new Map(S.terms.map(t => [t.id, t]));
    const now = Date.now();
    for (const v of [...this.map.values()]) {
      const t = have.get(v.termId);
      if (!t) { if (!v.el.isConnected && (v.born || 0) < since) this.dispose(v.termId); continue; }
      if (t.alive && !v.ws && !v.retryT) this.connect(v);
      // 不在屏上的终端连续 20 秒：让出 WebGL（每个上下文都占着画布缓冲 + 字形纹理，是图形内存的大头）。
      // 不在离开的那一刻就放：重画时格子会短暂离开页面，立刻放会来回重建。再显示时 mount / fitAll 会把名额要回来
      if (v.el.isConnected) v.offAt = 0;
      else if (v.gl) { if (!v.offAt) v.offAt = now; else if (now - v.offAt > 20000) { this.dropGL(v); v.offAt = 0; } }
    }
  },
  send(v, s) { if (v.ws && v.ws.readyState === 1) v.ws.send(s); },
  fit(v, force) {
    if (!v.el.isConnected || !v.el.offsetWidth) return;
    try {
      const before = v.term.cols + 'x' + v.term.rows;
      v.fit.fit();
      if (force || before !== v.term.cols + 'x' + v.term.rows) this.send(v, JSON.stringify({ t: 'r', c: v.term.cols, r: v.term.rows }));
    } catch (e) {}
  },
  // 顺带补 WebGL：切回缓存着的格子时不会再走 mount()，之前藏起来时被别人拿走的名额要在这里要回来（都在重画完以后调，不会抢到正在显示的）
  fitAll() {
    for (const v of this.map.values()) {
      this.fit(v);
      if (!v.gl && !v.glFail && v.el.isConnected) this.useGL(v, true);
    }
  },
  focus(termId) { const v = this.map.get(termId); if (v) setTimeout(() => v.term.focus(), 0); },
  // ⌘F：格子顶上出一个搜索框，回车找下一个，⇧回车找上一个
  find(termId) {
    const v = this.map.get(termId);
    if (!v?.search) return;
    const host = v.el.parentElement;
    let box = $('.t-find', host);
    if (!box) {
      const inp = h('input', { placeholder: '在终端输出里找…', spellcheck: 'false' });
      const cnt = h('em', {});
      const opts = { decorations: { matchBackground: '#FDE04755', activeMatchBackground: '#FDE047', matchOverviewRuler: '#FDE047', activeMatchColorOverviewRuler: '#FDE047' } };
      const go = back => { const q = inp.value; if (!q) return; back ? v.search.findPrevious(q, opts) : v.search.findNext(q, opts); };
      try { v.search.onDidChangeResults?.(r => { cnt.textContent = r.resultCount ? `${r.resultIndex + 1}/${r.resultCount}` : '没找到'; }); } catch (e) {}
      inp.addEventListener('input', () => go(false));
      inp.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); go(e.shiftKey); } if (e.key === 'Escape') { box.remove(); v.search.clearDecorations(); v.term.focus(); } });
      box = h('div', { class: 't-find' }, icon('search'), inp, cnt, h('button', { onclick: () => { box.remove(); v.search.clearDecorations(); v.term.focus(); } }, '✕'));
      host.append(box);
    }
    setTimeout(() => $('input', box).focus(), 0);
  },
  revived(termId) { const v = this.map.get(termId); if (v) { v.retry = 0; this.connect(v); } },
};

/* 一个小胶囊从 from 飞到目标格子（框选 → 终端、派活 → 子任务） */
function fly(from, to, label, opt = {}) {
  if (!from || !to || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const a = from.getBoundingClientRect(), b = to.getBoundingClientRect();
  const chip = h('div', { class: 'fly' + (opt.cls ? ' ' + opt.cls : '') }, opt.logo ? logoImg(opt.logo, 'logo sm') : null, h('span', {}, label));
  document.body.append(chip);
  const w = chip.offsetWidth, ht = chip.offsetHeight;
  const x0 = a.left + a.width / 2 - w / 2, y0 = a.top + a.height / 2 - ht / 2;
  const x1 = opt.toCenter ? b.left + b.width / 2 - w / 2 : b.left + 18, y1 = opt.toCenter ? b.top + b.height / 2 - ht / 2 : b.bottom - ht - 18;
  const mx = (x0 + x1) / 2, my = Math.min(y0, y1) - 70;
  chip.animate([
    { transform: `translate(${x0}px,${y0}px) scale(.6)`, opacity: 0 },
    { transform: `translate(${x0}px,${y0 - 10}px) scale(1)`, opacity: 1, offset: .15 },
    { transform: `translate(${mx}px,${my}px) scale(1.04)`, opacity: 1, offset: .55 },
    { transform: `translate(${x1}px,${y1}px) scale(1)`, opacity: 1, offset: .9 },
    { transform: `translate(${x1}px,${y1}px) scale(.9)`, opacity: 0 },
  ], { duration: opt.ms || 620, easing: 'cubic-bezier(.34,1.2,.64,1)' }).onfinish = () => chip.remove();
}

/* 往终端里填一句话（不回车，让你补一句再发） */
async function sendToTerminal(text, paneId, from) {
  // 在直接聊 / 总调度对话里（侧边预览打开的文件）：填进这段对话的输入框，别塞进项目里的终端
  if ((S.atHub || (S.atDirect && S.atDirect !== 'all')) && $('.hub-input')) {
    const i = $('.hub-input');
    i.value = (i.value.trim() ? i.value.trimEnd() + ' ' : '') + text; i.focus(); i.setSelectionRange(i.value.length, i.value.length); i.dispatchEvent(new Event('input'));
    return true;
  }
  const w = W();
  let pid = paneId && w.panes[paneId]?.kind === 'term' ? paneId : null;
  if (!pid && w.lastTerm && w.panes[w.lastTerm]?.kind === 'term') pid = w.lastTerm;
  if (!pid) pid = leaves(w.root).find(id => w.panes[id].kind === 'term');
  if (!pid) { toast('先开一个终端，再把它发过去', 'err'); return false; }
  const termId = w.panes[pid].term;
  // 对话视图里看不到终端：填进底部输入框（你看一眼再回车），别塞进看不见的终端
  if (w.panes[pid].summary && $('.dp-input')) {
    const i = $('.dp-input');
    if (from) { fly(from, $('#dispatch'), text.length > 46 ? text.slice(0, 44) + '…' : text, { cls: 'pin' }); await new Promise(r => setTimeout(r, 420)); }
    i.value = (i.value.trim() ? i.value.trimEnd() + ' ' : '') + text; i.focus(); i.setSelectionRange(i.value.length, i.value.length); i.dispatchEvent(new Event('input'));
    return true;
  }
  try {
    const f = frames.get(pid);
    if (from && f) { fly(from, f, text.length > 46 ? text.slice(0, 44) + '…' : text, { cls: 'pin' }); await new Promise(r => setTimeout(r, 520)); }
    await termApi(`/api/terms/${termId}/input`, { text, enter: false });
    setFocus(pid);
    f?.classList.add('flash'); setTimeout(() => f?.classList.remove('flash'), 700);
    return true;
  } catch (e) { toast('发不过去：' + e.message, 'err'); return false; }
}

/* ---------------- 打开文件 ---------------- */
// 这一格退回上一个内容
function paneBack(id) {
  const w = W(), p = w?.panes[id];
  if (!p?.hist?.length) return;
  const hist = p.hist.slice(), last = hist.pop();
  w.panes[id] = { ...last, hist };
  if (last.path && last.viewer !== 'taskstage') w.lastViewer = id;
  render(); setFocus(id); save();
  Dispatch.render();
}
function paneLabel(p) { return p.viewer === 'taskstage' ? '本任务产出' : p.title || (p.path ? base(p.path) : Viewers.get(p.viewer)?.name || '上一个'); }
function openFile(path, opt = {}) {
  if (!path) return;
  const proj = S.projects.find(p => path === p.path || path.startsWith(p.path + '/'));
  // 在任务页里打开（产出库、钉住的参考、指定了格子）：文件就地在当前任务里看，不跳到文件所在的项目——
  // 任务的产出常常存在别的项目文件夹里，跳过去就回不到原来的任务了
  const inTask = !!(opt.pane || (W() && TaskPage.stageId()));
  if (proj && proj.path !== S.project && !opt.stay && !inTask) { switchProject(proj.path).then(() => openFile(path, { ...opt, stay: true })); return; }
  const viewer = opt.viewer || Viewers.pick(path);
  const w = W();
  if (!w) { Quick.preview(path); return; }
  const pane = { kind: 'view', viewer, path };
  let target = opt.pane && w.panes[opt.pane] && w.panes[opt.pane].kind !== 'term' ? opt.pane : null;
  if (!target && !opt.viewer && TaskPage.stageId()) target = TaskPage.stageId();
  // 任务页里预览格被关掉了：在对话旁边重新开一格当预览格（不占用别的格子）
  if (!target && S.cur[S.project] && TM.get(S.cur[S.project]) && !TaskPage.stageId()) {
    pane.role = 'stage'; pane.task = S.cur[S.project];
    const conv = leaves(w.root).find(id => w.panes[id].role === 'conv');
    target = splitPane(conv || w.focus || leaves(w.root)[0], 'row', pane);
  }
  if (target && w.panes[target]?.role) { pane.role = w.panes[target].role; pane.task = w.panes[target].task; }
  if (opt.compare) { pane.compare = opt.compare; pane.wipe = 50; }
  if (!target && w.panes[w.focus]?.kind === 'view' && !w.panes[w.focus].pinned) target = w.focus;
  if (!target && w.lastViewer && w.panes[w.lastViewer]?.kind === 'view') target = w.lastViewer;
  if (!target) target = leaves(w.root).find(id => w.panes[id].kind === 'empty');
  if (!target) target = splitPane(w.focus || leaves(w.root)[0], 'row', pane);
  // 记住这一格之前在看什么（最多 10 步），标题栏的「←」能退回去：比如从一个产出文件回到「本任务产出」列表
  const prev = w.panes[target];
  if (prev && prev.kind === 'view' && !(prev.viewer === pane.viewer && prev.path === pane.path)) {
    const { hist, ...rest } = prev;
    pane.hist = [...(hist || []), rest].slice(-10);
  }
  w.panes[target] = pane;
  w.lastViewer = target;
  S.recent = [path, ...(S.recent || []).filter(p => p !== path)].slice(0, 30);
  render(); setFocus(target); save();
  Dispatch.render();   // 底栏的「@ 当前文件」跟着换
}
