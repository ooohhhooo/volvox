/* Volvox · 主程序 · 格子树、格子渲染（标题栏、等你批准、空格子启动台）
 * 从 app.js 拆出来的一段（2026-12-07 结构整理，代码原样搬过来）。加载顺序和注意事项见 app.js 开头。
 */
'use strict';

/* ---------------- 格子树 ---------------- */
// 路径给人看：家目录 → ~/，外接盘 → 外置盘/（不写死某一台电脑的路径）
function prettyPath(p) {
  p = String(p || '');
  const home = S.setup?.home || '';
  // macOS 的 /var、/tmp 实际在 /private 下：主目录和路径两边写法不一样时也认
  for (const hm of [home, home.replace(/^\/private(?=\/)/, ''), home && !home.startsWith('/private/') ? '/private' + home : '']) {
    if (hm && (p === hm || p.startsWith(hm + '/'))) return '~' + p.slice(hm.length);
  }
  const m = p.match(/^\/Volumes\/[^/]+(\/.*)?$/);
  return m ? '外置盘' + (m[1] || '') : p;
}
// 项目文件夹里的路径：去掉项目文件夹前缀（「某项目/子文件夹」）
function relRoot(p) {
  p = String(p || '');
  for (const r of S.roots || []) { const b = r.replace(/\/$/, '') + '/'; if (p.startsWith(b)) return p.slice(b.length); }
  return prettyPath(p);
}
// 项目文件夹的名字（给提示文案用），比如「外置盘/Claude」「~/Volvox」
function rootLabel() { return S.roots?.[0] ? prettyPath(S.roots[0]) : '项目文件夹'; }
// 项目类型只认一个来源：项目详情（最新）> 项目列表
function projType(path) { return S.pinfo[path]?.type || S.projects.find(x => x.path === path)?.type || 'library'; }
function W() { if (S.atOverview) return null; const k = S.cur[S.project]; return k ? S.ws[S.project + '::' + k] : null; }   // null = 项目首页
function leaf(id) { return { t: 'leaf', id }; }
function findParent(node, id, parent = null) {
  if (node.t === 'leaf') return node.id === id ? { node, parent } : null;
  return findParent(node.a, id, node) || findParent(node.b, id, node);
}
function leaves(node, out = []) {
  if (!node) return out;
  if (node.t === 'leaf') out.push(node.id); else { leaves(node.a, out); leaves(node.b, out); }
  return out;
}
function splitPane(id, dir, newPane, after = true) {
  const w = W();
  const nid = 'p' + uid();
  w.panes[nid] = newPane;
  const f = findParent(w.root, id);
  if (!f) { w.root = { t: 'split', dir, r: 0.5, a: w.root, b: leaf(nid) }; return nid; }
  const replacement = { t: 'split', dir, r: 0.5, a: after ? leaf(id) : leaf(nid), b: after ? leaf(nid) : leaf(id) };
  if (!f.parent) w.root = replacement;
  else if (f.parent.a === f.node) f.parent.a = replacement; else f.parent.b = replacement;
  return nid;
}
function closePane(id) {
  const w = W();
  const pane = w.panes[id];
  if (!pane) return;
  const f = findParent(w.root, id);
  if (!f) return;
  if (!f.parent) { w.panes[id] = { kind: 'empty' }; render(); save(); return; }   // 最后一格：清空不删
  const sib = f.parent.a === f.node ? f.parent.b : f.parent.a;
  Object.keys(f.parent).forEach(k => delete f.parent[k]);
  Object.assign(f.parent, sib);
  delete w.panes[id];
  disposeFrame(id);
  if (w.focus === id) w.focus = leaves(w.root)[0];
  render(); save();
}
function setFocus(id) {
  const w = W();
  if (!w || !w.panes[id]) return;
  w.focus = id;
  const p = w.panes[id];
  if (p.kind === 'term' && w.lastTerm !== id) { w.lastTerm = id; setTimeout(() => Dispatch.render()); }
  else if (p.kind === 'view') w.lastViewer = id;
  $$('.pane').forEach(el => el.classList.toggle('focus', el.dataset.id === id));
  if (p.kind === 'term') TermView.focus(p.term);
  save();
}

function inProject(t, path) {
  if (!path) return false;
  if (t.project) return t.project === path;
  return t.cwd === path || (t.cwd || '').startsWith(path + '/');
}

/* ---------------- 渲染格子 ---------------- */
const frames = new Map();   // 格子 ID → DOM（切项目/重排时复用，终端不断开）
function disposeFrame(id) {
  const f = frames.get(id);
  if (f) { f._dispose?.(); f.remove(); frames.delete(id); }
}
function render() {
  const grid = $('#grid');
  const w = W();
  document.body.classList.toggle('at-home', !w);
  document.body.classList.toggle('at-overview', !!S.atOverview);
  if (S.atOverview || !w) document.body.classList.remove('has-trail');
  Skin.follow(S.atDirect && S.atDirect !== 'all' ? Direct.agent() : S.atHub ? '*' : null);   // 角色主题：直接聊换成正在对话的那位，总调度换成四人版
  if (S.atDirect) { for (const [id, f] of frames) f.remove(); grid.replaceChildren(); document.body.classList.remove('has-trail'); Direct.render(); return; }   // 直接聊
  if (S.atHub) { for (const [id, f] of frames) f.remove(); grid.replaceChildren(); document.body.classList.remove('has-trail'); Hub.render(); return; }   // 总调度对话页
  if (S.atOverview) { for (const [id, f] of frames) f.remove(); grid.replaceChildren(); Overview.render(); return; }
  if (!w) { for (const [id, f] of frames) f.remove(); grid.replaceChildren(); Home.render(); return; }
  const build = (node) => {
    if (node.t === 'leaf') return frameFor(node.id);
    const box = h('div', { class: 'split ' + node.dir });
    const a = h('div', { class: 'cell' }), b = h('div', { class: 'cell' });
    a.style.flex = node.r + ' 1 0'; b.style.flex = (1 - node.r) + ' 1 0';
    a.append(build(node.a)); b.append(build(node.b));
    const g = h('div', { class: 'gutter' });
    g.addEventListener('pointerdown', e => {
      e.preventDefault();
      g.setPointerCapture(e.pointerId);
      box.classList.add('dragging');
      const rect = box.getBoundingClientRect();
      const move = ev => {
        const r = node.dir === 'row' ? (ev.clientX - rect.left) / rect.width : (ev.clientY - rect.top) / rect.height;
        node.r = Math.min(0.85, Math.max(0.15, r));
        a.style.flex = node.r + ' 1 0'; b.style.flex = (1 - node.r) + ' 1 0';
      };
      const up = () => { g.removeEventListener('pointermove', move); box.classList.remove('dragging'); TermView.fitAll(); save(); };
      g.addEventListener('pointermove', move);
      g.addEventListener('pointerup', up, { once: true });
    });
    g.addEventListener('dblclick', () => { node.r = 0.5; render(); save(); });
    box.append(a, g, b);
    return box;
  };
  // 放大某一格时只显示它；任务还没产出 / 子任务时只显示对话，右边收成一个按钮
  let root = w.zoom && w.panes[w.zoom] ? leaf(w.zoom) : w.root;
  const slim = !w.zoom && w.slim && w.root.t === 'split';
  if (slim) root = w.root.a;
  const tree = build(root);
  // 不在当前项目里的格子先收起来（不销毁，终端保持连接）
  const keep = new Set(leaves(root));
  for (const [id, f] of frames) if (!keep.has(id)) f.remove();
  grid.replaceChildren(tree);
  grid.querySelectorAll('.chat-pane').forEach(b => b._restore?.());   // 对话视图放回后恢复滚动位置
  if (slim && !TaskRail.shown()) {
    const t = TM.get(S.cur[S.project]), sum = t && TM.summary(t);
    grid.append(h('button', { class: 'slim-tab', title: '展开本任务的产出、子任务、改过的文件', onclick: () => { w.slim = false; w.root.r = w.root.dir === 'row' ? 0.5 : 0.62; render(); save(); } },
      icon('video'), h('span', {}, '产出'), h('b', {}, sum?.outputs_n || 0), icon('gallery'), h('span', {}, '子任务'), h('b', {}, sum?.children_n || 0), h('em', {}, '‹ 展开')));
  }
  if (!w.zoom) TaskRail.attach(grid); else document.body.classList.remove('has-trail');
  grid.classList.toggle('zoomed', !!w.zoom);
  $$('.pane').forEach(el => el.classList.toggle('focus', el.dataset.id === w.focus));
  requestAnimationFrame(() => TermView.fitAll());
}

function frameFor(id) {
  const w = W();
  const pane = w.panes[id];
  let f = frames.get(id);
  const sig = JSON.stringify(pane);
  if (f && f._sig === sig) { updateHeader(f, id, pane); return f; }
  if (f) disposeFrame(id);
  f = h('div', { class: 'pane', 'data-id': id });
  f._sig = sig;
  const head = h('div', { class: 'pane-head' });
  const body = h('div', { class: 'pane-body' });
  f.append(head, body);
  f.addEventListener('pointerdown', () => { if (W()?.focus !== id) setFocus(id); }, true);
  // 拖文件进来：在这一格打开
  f.addEventListener('dragover', e => { if (e.dataTransfer.types.includes('text/x-agent-path')) { e.preventDefault(); f.classList.add('drop'); } });
  f.addEventListener('dragleave', () => f.classList.remove('drop'));
  f.addEventListener('drop', e => {
    f.classList.remove('drop');
    const p = e.dataTransfer.getData('text/x-agent-path');
    if (!p) return;
    e.preventDefault();
    if (pane.kind === 'term') sendToTerminal('@' + p + ' ', id); else openFile(p, { pane: id });
  });
  frames.set(id, f);
  if (pane.kind === 'term' && pane.summary) Viewers.mount({ kind: 'view', viewer: 'convo', task: Chat.taskOfTerm(pane.term)?.key || S.cur[S.project], term: pane.term }, body, { id, project: S.project, frame: f });
  else if (pane.kind === 'term') TermView.mount(f, body, pane.term, id);
  else if (pane.kind === 'view') Viewers.mount(pane, body, { id, project: S.project, frame: f });
  else mountEmpty(body, id);
  if (pane.role === 'stage') f.append(TaskPage.rail(TM.get(S.cur[S.project]), id));
  if (pane.group) f.append(h('div', { class: 'adopt' }, h('span', {}, `并行 ${pane.groupIdx}/${pane.groupN}：同一件事，各做一遍`), h('button', { class: 'btn-brand', onclick: () => adopt(pane.term) }, '采纳这个方案')));
  updateHeader(f, id, pane);
  return f;
}

function paneButtons(id, pane) {
  const btn = (label, title, fn, text) => h('button', { class: 'ph-btn' + (text ? ' has-lbl' : ''), title, onclick: e => { e.stopPropagation(); fn(e); } }, label, text ? h('span', { class: 'lbl' }, text) : null);
  const t = pane.kind === 'term' ? S.terms.find(x => x.id === pane.term) : null;
  return h('div', { class: 'ph-actions' },
    t?.alive && !pane.summary ? btn(icon('search'), '在终端的输出里搜文字（⌘F）', () => TermView.find(pane.term), '搜索') : null,
    t?.alive ? btn(icon('stop'), '让它停下：打断正在做的这一步（等于按 Ctrl+C）。终端不关，停下后可以接着说', async () => {
      if (await ask('让它停下？', '会打断它正在做的这一步（等于按 Ctrl+C），终端不关，停下后可以接着说。', '停下', false, { safe: true, cancelText: '继续让它做' })) {
        termApi(`/api/terms/${t.id}/input`, { text: '\x03', enter: false });
      }
    }, '停下') : null,
    t?.alive ? btn(icon('power'), '强制结束这个终端（对话还在，之后能接着聊）', async () => { if (await ask('强制结束「' + t.title + '」？', '正在做的事会停下。对话记录不丢，之后能接着聊。', '强制结束', true, { safe: true, cancelText: '先留着' })) { await termApi(`/api/terms/${t.id}/kill`, {}); setTimeout(tick, 500); } }, '结束') : null,
    pane.role ? null : btn(icon('splitH'), '左右分格（⌘D）', () => { const n = splitPane(id, 'row', { kind: 'empty' }); render(); setFocus(n); save(); }),
    pane.role ? null : btn(icon('splitV'), '上下分格（⇧⌘D）', () => { const n = splitPane(id, 'col', { kind: 'empty' }); render(); setFocus(n); save(); }),
    btn(icon('max'), '把这一格放大到整个工作区，再点一次还原（⇧⌘↩）', () => toggleZoom(id), '放大'),
    pane.role === 'stage' ? btn(icon('x'), '关掉这一格（⌘W）：全部产出在右边的产出库里，点哪个再打开', () => closePane(id))
      : pane.role ? null : btn(icon('x'), '关闭这一格（⌘W）', () => closePane(id)));
}
function updateHeader(f, id, pane) {
  const head = $('.pane-head', f);
  if (pane.kind === 'term') {
    const t0 = S.terms.find(x => x.id === pane.term);
    const st0 = termStatus(t0);
    const task0 = t0?.session_id ? S.tasks.find(k => k.id === tidOf(t0)) : null;
    const tabSig = tabsOf(pane).map(x => { const tt = S.terms.find(y => y.id === x); return [x, tt?.title, tt?.alive, termStatus(tt).cls]; });
    const structure = JSON.stringify([id, pane.term, pane.summary, tabSig.map(x => [x[0], x[1], x[2]]), pane.group, t0?.title, t0?.agent, t0?.alive, st0.need, t0?.waiting, !!task0?.children_n]);
    const live = JSON.stringify([tabSig, st0.cls, st0.doing, st0.text, task0?.tokens, task0?.children_n, task0?.running_children]);
    if (f._hsig === structure + live) return;
    if (f._hsig?.startsWith(structure) && f._hsig !== structure + live && head.querySelector('.ph-live')) {
      // 只更新会变的几处文字
      f._hsig = structure + live;
      const pl = head.querySelector('.ph-live');
      pl.className = 'ph-live ' + st0.cls; pl.textContent = { run: st0.starting ? '启动中' : 'LIVE', wait: '等你', idle: '等你说', done: '已结束', down: '已断开' }[st0.cls] || st0.text;
      const sub = head.querySelector('.ph-sub');
      if (sub) { const tabs = tabsOf(pane).length > 1; sub.className = 'ph-sub' + (st0.doing && st0.cls === 'run' ? ' doing' : ''); sub.textContent = st0.doing && st0.cls !== 'done' ? '正在：' + st0.doing : tabs || st0.cls === 'done' ? '' : (st0.text || ''); }
      const chip = head.querySelector('.ph-chip');
      if (chip && task0) chip.textContent = `派出去 ${task0.children_n} 个` + (task0.running_children ? ` · ${task0.running_children} 在跑` : '');
      head.querySelectorAll('.ph-tab').forEach((el, i) => { const tt = S.terms.find(y => y.id === tabsOf(pane)[i]); const d = el.querySelector('.dot'); if (d) d.className = 'dot ' + termStatus(tt).cls; });
      f.classList.toggle('need', !!st0.need);
      return;
    }
    f._hsig = structure + live;
  } else {
    const hs = JSON.stringify([id, pane]);
    if (f._hsig === hs) return;
    f._hsig = hs;
  }
  f.classList.remove('a-claude', 'a-codex', 'a-gemini', 'a-shell', 'a-view', 'need');
  if (pane.kind === 'term') {
    const t = S.terms.find(x => x.id === pane.term);
    const st = termStatus(t);
    f.classList.add('a-' + (t?.agent || 'shell'));
    f.classList.toggle('need', !!st.need);
    approveBar(f, t, st);
    const task = t?.session_id ? S.tasks.find(k => k.id === tidOf(t)) : null;
    const tabs = tabsOf(pane);
    const tabStrip = tabs.length > 1 ? h('div', { class: 'ph-tabs' }, ...tabs.map(x => {
      const tt = S.terms.find(y => y.id === x);
      const sx = termStatus(tt);
      return h('div', { class: 'ph-tab' + (x === pane.term ? ' on' : ''), title: (tt?.title || '终端') + ' · ' + sx.text,
        onclick: e => { e.stopPropagation(); if (pane.term !== x) { pane.term = x; render(); setFocus(id); save(); } } },
        logoImg(tt?.agent || 'shell', 'logo sm'), h('span', {}, (tt?.title || '终端').replace(/^(Claude|Codex|Gemini) · /, '')), h('i', { class: 'dot ' + sx.cls }),
        h('button', { class: 'ph-tab-x', title: '收起这个标签（终端照跑，左边还能点回来）', onclick: e => { e.stopPropagation(); closeTab(id, x); } }, '×'));
    })) : null;
    head.replaceChildren(
      ...(tabStrip ? [tabStrip] : [logoImg(t?.agent || 'shell', 'logo lg'), h('b', {}, t?.title || '终端')]),
      pane.group ? h('span', { class: 'ph-group', title: '同一个问题同时派给了几家，并排对比' }, `并行 ${pane.groupIdx}/${pane.groupN}`) : null,
      t && t.agent !== 'shell' && t.kind !== 'cx' && !pane.group ? h('div', { class: 'ph-seg' }, ...[[true, '对话'], [false, '终端']].map(([v, n]) => h('button', { class: !!pane.summary === v ? 'on' : '', title: v ? '对话视图：你说的、它回的、派了谁、改了哪些文件，像聊天一样看；在下面的输入框说话' : '原样的命令行终端，能直接打字、用方向键选', onclick: e => { e.stopPropagation(); pane.summary = v; pane.forceTerm = !v; render(); save(); Dispatch.render(); if (!v) TermView.focus(pane.term); } }, n))) : null,
      h('span', { class: 'ph-sub' + (st.doing && st.cls === 'run' ? ' doing' : '') }, st.doing && st.cls !== 'done' ? '正在：' + st.doing : tabStrip || st.cls === 'done' ? '' : st.text || ''),   // 已结束时右边的状态签已经写了，这里不重复
      task?.children_n ? h('button', { class: 'ph-chip', title: '在旁边一格看这个对话派出去的子任务', onclick: e => { e.stopPropagation(); openOrchPane(task.id, id); } }, `派出去 ${task.children_n} 个` + (task.running_children ? ` · ${task.running_children} 在跑` : '')) : null,
      h('span', { class: 'ph-live ' + st.cls }, { run: st.starting ? '启动中' : 'LIVE', wait: '等你', idle: '等你说', done: '已结束', down: '已断开' }[st.cls] || st.text),
      paneButtons(id, pane));
  } else if (pane.kind === 'view') {
    f.classList.add('a-view');
    const v = Viewers.get(pane.viewer);
    head.replaceChildren(
      pane.hist?.length ? h('button', { class: 'ph-btn ph-back', title: '回到：' + paneLabel(pane.hist[pane.hist.length - 1]), onclick: e => { e.stopPropagation(); paneBack(id); } }, '←') : null,
      h('span', { class: 'ph-icon' }, icon(v?.icon || 'doc')),
      h('b', { title: pane.path || pane.url || '', class: 'ph-title' }, pane.title || (pane.path && pane.viewer !== 'files' && pane.viewer !== 'overview' && pane.viewer !== 'gallery' ? base(pane.path) : pane.url ? pane.url.replace(/^https?:\/\//, '') : v?.name || '查看器')),
      h('span', { class: 'ph-sub' }, pane.viewer === 'files' || pane.viewer === 'overview' || pane.viewer === 'gallery' ? base(pane.path || '') : v?.name || ''),
      pane.path && pane.viewer !== 'files' && pane.viewer !== 'gallery' && pane.viewer !== 'overview' ? h('button', { class: 'ph-btn ph-pin' + (Refs.has(pane.path) ? ' on' : ''), title: Refs.has(pane.path) ? '取消钉住' : '钉成参考：在所有项目的任务页右侧栏都能一键打开（风格样张、参考视频、规范文档…）', onclick: e => { e.stopPropagation(); Refs.toggle(pane.path); e.currentTarget.classList.toggle('on', Refs.has(pane.path)); } }, icon('pin')) : null,
      pane.path ? h('button', { class: 'ph-btn', title: '在访达中显示', onclick: e => { e.stopPropagation(); native('reveal', { path: pane.path }); } }, icon('reveal')) : null,
      paneButtons(id, pane));
  } else {
    f.classList.add('a-view');
    head.replaceChildren(h('span', { class: 'ph-icon' }, icon('plus')), h('b', {}, '空格子'), h('span', { class: 'ph-sub' }, '开一个 Agent，或打开文件'), paneButtons(id, pane));
  }
}
/* 等你批准：格子底部直接给按钮（往终端里按回车 / Esc，和你自己按键一样） */
const DANGER = /\b(rm|rmdir|unlink|shred|sudo|chmod|chown|mv|dd|mkfs|kill|pkill|killall|git\s+(push|reset|clean)|curl[^|]*\|\s*(ba)?sh|drop\s+table|truncate)\b|>\s*\/|删除|覆盖/i;
// 统一的高危判断（侧栏、项目首页、顶栏「待你拍板」、审批条都走这里）：删除保护 S.delg 和高危命令一律算高危
function isDangerTerm(t) {
  if (!t) return false;
  if (S.delg?.[t.id]) return true;
  const st = termStatus(t);
  return DANGER.test((t.waiting?.hint || '') + ' ' + (st.doing || ''));
}
// 高危操作人话摘要 + 折叠原始命令（先说要干什么，命令行收在下面给懂技术的人看）
function humanApprText(t, title, cmd, isDel) {
  const name = AGENTS[t?.agent]?.name || '它';
  const desc = isDel
    ? `${name} 想删除文件，已先替你拦下（文件还在）。点「允许删除…」前会再让你确认删哪些文件、能不能找回。`
    : /\bgit\s+push\b.*(--force|-f\b)/i.test(cmd) ? '这一步会强制覆盖远端代码历史，可能冲掉别人的改动，收不回来。'
      : /\bgit\s+(clean|reset\s+--hard)\b/i.test(cmd) ? '这一步会丢掉还没提交的改动或未跟踪的文件，收不回来。'
        : /\bsudo\b/i.test(cmd) ? '这一步要管理员权限，可能会改动系统设置或系统文件。'
          : '这一步涉及删除、覆盖或不可逆改动；点允许前会再让你确认一次。';
  return h('div', { class: 'appr-human' },
    h('b', {}, title),
    h('dl', { class: 'appr-dl' },
      h('dt', {}, '说明'), h('dd', {}, desc)),
    cmd ? h('details', { class: 'appr-cmd-fold' }, h('summary', {}, '看原始命令（给懂技术的人看）'), h('code', {}, cmd)) : null);
}
// 高危二次确认（按真实后台行为：查快照里有没有这个文件，绝不假装进废纸篓或假装能撤销）
async function confirmDanger(t, cmd, { isDel = false } = {}) {
  const name = AGENTS[t?.agent]?.name || 'AI 帮手';
  const owner = Object.values(S.local || {}).find(x => (x.terms || []).includes(t?.id));
  const proj = owner?.project || S.project || '';
  let pv = null;
  if (cmd) {
    try { pv = await api('/api/ws/del-preview', { project: proj, cwd: t?.cwd || proj, cmd, key: owner?.key || '' }); } catch (e) {}
  }
  const rows = [];
  if (pv?.parsed && pv.rows?.length) {
    for (const r of pv.rows.slice(0, 12)) rows.push([r.name, r.note || '']);
    if (pv.rows.length > 12) rows.push([`还有 ${pv.rows.length - 12} 项…`, '']);
  } else if (cmd) {
    rows.push(['要执行的命令', cmd.length > 160 ? cmd.slice(0, 160) + '…' : cmd]);
  }
  if (pv?.uncertain && pv.rows?.length) rows.unshift(['⚠ 下面只是猜测', '删除范围判断不准，别只看这张表'], ['原始命令', cmd.length > 160 ? cmd.slice(0, 160) + '…' : cmd]);
  const where = pv?.where ? `位置：${prettyPath(pv.where)}` : proj ? `位置：${prettyPath(proj)}` : '';
  const notes = [];
  if (pv?.sudo) notes.push('需要管理员权限（sudo），可能影响系统文件。');
  if (pv?.extra) notes.push(pv.extra);
  if (isDel || /\b(rm|rmdir|unlink|shred|git\s+rm)\b/i.test(cmd || '')) {
    if (!pv || pv.uncertain) notes.push('Volvox 判断不了会删哪些，请看原始命令。原因：' + String(pv?.uncertain || '没能查到预览').replace(/。$/, '') + '。命令行删除不会进废纸篓；能不能恢复也说不准，不要指望一定找得回来。');
    else if (pv?.recoverable === 'all') notes.push('命令行删除不会进废纸篓。不过派活前 Volvox 已经给这些文件拍了快照，删错了可以点任务页右上角「撤销本任务改动」恢复。');
    else if (pv?.recoverable === 'some') notes.push(`命令行删除不会进废纸篓。其中 ${pv.saved}/${pv.files} 个文件在派活前的快照里（能用「撤销本任务改动」恢复），其余删了找不回来。`);
    else notes.push('⚠ 命令行删除不会进废纸篓，且这些文件不在派活前的快照里（或无法准确判断范围），删了就找不回来了。');
  } else if (!notes.length) {
    notes.push('这是高风险操作，执行后可能无法直接撤销。确认看清命令后再放行。');
  }
  const delTitle = isDel || /\b(rm|rmdir|unlink|git\s+rm)\b/i.test(cmd || '');
  const title = delTitle ? `确定让 ${name} 删除这些文件吗？` : `确定让 ${name} 执行这项高风险操作吗？`;
  const ok = await ask(title, where, delTitle ? '确定删除' : '确定允许', true, {
    safe: true,
    cancelText: delTitle ? '先不删' : '先不做',
    rows,
    note: notes.join(' '),
  });
  return { ok, pv, owner };
}
// 允许删除且快照里确有备份时：给一条真实的 10 秒「撤销本任务改动」快捷提示（不撒谎）
function offerSnapshotUndoToast(pv, owner) {
  if (!owner || !pv || !['all', 'some'].includes(pv.recoverable)) return;
  const el = h('div', { class: 'toast ok', role: 'status' },
    h('span', {}, '已放行删除。后悔的话可以用派活前快照恢复：'),
    h('button', { class: 'toast-act', onclick: () => { el.remove(); undoTask(owner); } }, '↺ 撤销本任务改动'));
  $('#toasts')?.append(el);
  setTimeout(() => el.remove(), 10000);
}
/* 按「允许 / 拒绝」：先确认屏幕上还是同一个问题，再往终端按回车或 Esc（和你自己按一样） */
async function answer(t, allow, from, key) {
  if (allow && isDangerTerm(t) && !from?.confirmed) {
    const cmd = S.delg?.[t.id]?.cmd || t.waiting?.hint || termStatus(t).doing || '';
    const { ok, pv, owner } = await confirmDanger(t, cmd, { isDel: !!S.delg?.[t.id] });
    if (!ok) return false;
    const res = await answer(t, true, { ...(from || {}), confirmed: true }, key);
    if (res) offerSnapshotUndoToast(pv, owner);
    return res;
  }
  if (t.kind === 'cx') {   // 程序模式：直接回答它的请求
    const w = t.waiting;
    if (!w) {   // 不是它的请求，是删除保护拦下的删除：一键只能「不删」，要删得在对话里看清楚再点
      if (S.delg?.[t.id] && !allow) return PERM.delgAnswer(t, false, null, S.delg[t.id].sha);
      toast('这一步要在对话里看清楚再决定', 'ok'); return false;
    }
    if (w.cx_kind === 'input' && allow && !(w.choices || []).length) { toast('它在问你问题，去对话里回答', 'ok'); return false; }
    return cxAnswer(t, w.cx_kind === 'input' ? (allow ? '0' : 'decline') : !allow ? 'decline' : key === '2' ? 'session' : 'accept');
  }
  let now;
  try { now = (await termApi('/api/terms')).terms.find(x => x.id === t.id); } catch (e) {}
  const was = JSON.stringify(t.waiting || null), is = JSON.stringify(now?.waiting || null);
  if (t.waiting && was !== is) { toast('问题已经变了，先看一眼终端再决定', 'err'); TermView.focus(t.id); return false; }
  await termApi(`/api/terms/${t.id}/input`, allow ? (key ? { text: key, enter: false } : { text: '', enter: true }) : { text: '\x1b', enter: false });
  const f = [...frames.values()].find(fr => fr.classList.contains('need') && fr.querySelector('.approve')?.dataset.term === t.id);
  if (f && allow) { f.classList.add('granted'); setTimeout(() => f.classList.remove('granted'), 700); }
  setTimeout(tick, 300);
  return true;
}
function approveBar(f, t, st) {
  const body = $('.pane-body', f);
  let bar = $('.approve', body);
  const sig = st.need ? JSON.stringify([t.id, t.waiting, st.doing, !!st.setup]) : '';
  if (!st.need) { bar?.remove(); return; }
  const asking = t.kind !== 'cx' && t.session_id && S.live?.[t.session_id]?.ask;   // 程序模式的选择题就在审批条里答
  if (asking && body.querySelector('.chat-pane')) { bar?.remove(); return; }   // 选择题：对话里已经有可点的卡
  if (bar && bar.dataset.sig === sig) return;
  bar?.remove();
  const cmd = t.waiting?.hint || st.doing || '';
  if (st.delg) { bar = PERM.delgRow(t, st.delg, () => revealTerm(t.id), 'pane'); bar.dataset.sig = sig; bar.dataset.term = t.id; body.append(bar); return; }
  if (st.setup) {
    bar = h('div', { class: 'approve setup', 'data-sig': sig, 'data-term': t.id },
      h('div', { class: 'ap-text' }, h('b', {}, (AGENTS[t.agent]?.name || '它') + ' 第一次在这个文件夹启动，问你一个设置问题'), h('code', { title: cmd }, cmd), h('em', {}, '这类问题工作台不替你选：请在终端里用 ↑↓ 选好再回车。选完后你要说的话会接着发出去。')),
      h('button', { class: 'pri', onclick: () => revealTerm(t.id) }, '去终端里选'));
    body.append(bar);
    return;
  }
  if (t.kind === 'cx' && t.waiting) {
    const isD = isDangerTerm(t);
    bar = h('div', { class: 'approve' + (isD ? ' danger' : ''), 'data-sig': sig, 'data-term': t.id },
      isD ? humanApprText(t, '⚠ 高风险操作，等你批准', cmd, /\b(rm|rmdir|unlink)\b/i.test(cmd))
        : h('div', { class: 'ap-text' }, h('b', {}, cxQ(t, AGENTS[t.agent]?.name || '它')), cmd && t.waiting.cx_kind !== 'input' ? h('details', { class: 'appr-cmd-fold' }, h('summary', {}, '看原始命令'), h('code', {}, cmd)) : null),
      ...cxButtons(t));
    body.append(bar);
    return;
  }
  const danger = isDangerTerm(t);
  const name = AGENTS[t.agent]?.name || '它', plan = PERM.isPlan(t.waiting), opts = PERM.buttons(t, danger, () => revealTerm(t.id));
  if (opts) {
    bar = h('div', { class: 'approve' + (danger ? ' danger' : '') + (plan ? ' plan' : ''), 'data-sig': sig, 'data-term': t.id },
      danger && !plan ? humanApprText(t, '⚠ 高风险操作，等你批准', cmd, /\b(rm|rmdir|unlink)\b/i.test(cmd))
        : h('div', { class: 'ap-text' }, h('b', {}, plan ? `${name} 的方案写好了，照这个做吗？` : waitQ(t, name)), !plan && cmd ? h('details', { class: 'appr-cmd-fold' }, h('summary', {}, '看原始命令'), h('code', {}, cmd)) : null),
      ...opts);
    body.append(bar);
    return;
  }
  bar = h('div', { class: 'approve' + (danger ? ' danger' : ''), 'data-sig': sig, 'data-term': t.id },
    danger ? humanApprText(t, '⚠ 高风险操作，等你批准', cmd, /\b(rm|rmdir|unlink)\b/i.test(cmd))
      : h('div', { class: 'ap-text' }, h('b', {}, t.waiting?.question || st.text), cmd ? h('details', { class: 'appr-cmd-fold' }, h('summary', {}, '看原始命令'), h('code', {}, cmd)) : null),
    danger ? h('button', { class: 'btn', onclick: () => answer(t, false) }, '不允许') : h('button', { class: 'pri', onclick: () => answer(t, true) }, '允许 ↵'),
    danger ? h('button', { class: 'btn-danger-outline', onclick: () => answer(t, true) }, '仍然允许…') : null,
    ['claude', 'codex', 'gemini'].includes(t.agent) && !danger ? h('button', { class: 'btn ghost', title: '允许，并且同一类操作以后不再问（选终端里的第 2 项）', onclick: () => answer(t, true, null, '2') }, '这类都允许') : null,
    danger ? null : h('button', { class: 'btn ghost', onclick: () => answer(t, false) }, '拒绝 Esc'),
    h('button', { class: 'btn ghost', onclick: () => revealTerm(t.id) }, '在终端里选'));
  body.append(bar);
}
// 总调度 / 直接聊页面的「等你批准」：和任务格子里一样能直接点允许 / 拒绝（以前只有「去终端里看」）
// 审批问句翻成中文（读不懂的照原文）
function waitQ(t, name) {
  const q = t.waiting?.question || '';
  if (t.waiting?.blocked) return `${name} 这一步被自动判断拦下了，要你决定：${t.waiting.blocked}`;
  if (/create|write|edit|make this edit|Allow (Edit|Write)|apply/i.test(q)) return `${name} 要改文件，等你批准`;
  if (/run|command|proceed|execution|Bash/i.test(q)) return `${name} 要跑一条命令，等你批准`;
  return q || `${name} 要做一步操作，等你批准`;
}
/* 程序模式（kind: 'cx'，Codex / Claude / Gemini / Grok Build）的审批：按钮把答案直接回给它（不用去终端按键，也没有终端可去） */
function cxQ(t, name) {
  const w = t.waiting || {};
  if (w.cx_kind === 'input') return `${name} 在问你：${w.question}`;
  return `${name}：${w.question || '要做一步操作，等你批准'}`;
}
function cxButtons(t) {
  const w = t.waiting || {};
  const say = (choice, label, cls, tip) => h('button', { class: cls || 'btn ghost', title: tip || '', onclick: e => cxAnswer(t, choice, e.currentTarget) }, label);
  // 「我来说…」：选项里没有你想要的 → 自己写一段（选择题当答案；方案按你的意见改；批准类 = 不做这一步、照你说的来）
  const own = (label, title, ph, tip) => h('button', { class: 'btn ghost', title: tip, onclick: async e => {
    const btn = e.currentTarget, v = await askText(title, '', ph);
    if (v) cxAnswer(t, 'say', btn, v);
  } }, label);
  const name = AGENTS[t.agent]?.name || '它';
  if (w.cx_kind === 'input') return [...(w.choices || []).map((c, i) => say(String(i), c, i ? 'btn ghost' : 'pri')),
    own('我自己写…', w.question || `回答 ${name}`, '选项里没有你要的：直接写你的回答', '选项里没有想要的：自己写回答'), say('decline', '不回答')];
  if (w.cx_kind === 'plan') return [say('accept', '按这个做', 'pri'),
    own('我来说怎么改…', `想让 ${name} 怎么改这个方案？`, '比如：只做第 1、2 条；先别动数据库；换成……', '写下你的意见，它照着改完再给你确认'),
    say('decline', '再改改', null, '不按这个方案做；它会问你想怎么改'), say('cancel', '先别做了', null, '不做，并且这一轮到此为止')];
  const danger = isDangerTerm(t);
  if (danger) {
    const isDel = /\b(rm|rmdir|unlink)\b/i.test(w.hint || '');
    const allowDangerous = h('button', { class: 'btn-danger-outline', onclick: async e => {
      const btn = e.currentTarget;
      const { ok, pv, owner } = await confirmDanger(t, w.hint || '', { isDel });
      if (!ok) return;
      const res = await cxAnswer(t, 'accept', btn);
      if (res) offerSnapshotUndoToast(pv, owner);
    } }, isDel ? '允许删除…' : '仍然允许…');
    return [say('decline', isDel ? '不删' : '不允许', 'btn', '不做这一步，它会接着想别的办法'),
      allowDangerous,
      own('不做，我来说…', `不做这一步，告诉 ${name} 该怎么做`, '比如：别删，挪到归档/；换成只读的命令……', '不做这一步，并告诉它你想让它怎么做'),
      say('cancel', '拒绝并停下', null, '不做，并且这一轮到此为止')].filter(Boolean);
  }
  return [say('accept', '允许', 'pri'), say('session', '这段对话里都允许', null, '同一类操作在这段对话里不再问'),
    say('decline', '拒绝', null, '不做这一步，它会接着想别的办法'),
    own('不做，我来说…', `不做这一步，告诉 ${name} 该怎么做`, '比如：别删，挪到归档/；换成只读的命令……', '不做这一步，并告诉它你想让它怎么做'),
    say('cancel', '拒绝并停下', null, '不做，并且这一轮到此为止')].filter(Boolean);
}
async function cxAnswer(t, choice, btn, text) {
  const btns = [...(btn?.closest('.ha-acts, .approve')?.querySelectorAll('button') || [])];
  btns.forEach(b => { b.disabled = true; });
  try { await termApi(`/api/terms/${t.id}/answer`, { rid: t.waiting?.cx, choice, ...(text ? { text } : {}) }); }
  catch (e) { btns.forEach(b => { b.disabled = false; }); toast('没回答上：' + e.message, 'err'); setTimeout(tick, 300); return false; }
  const f = [...frames.values()].find(fr => fr.querySelector('.approve')?.dataset.term === t.id);
  if (f && choice !== 'decline' && choice !== 'cancel' && choice !== 'say') { f.classList.add('granted'); setTimeout(() => f.classList.remove('granted'), 700); }
  setTimeout(tick, 300);
  return true;
}
function approveRow(t, st, reveal) {
  const name = AGENTS[t.agent]?.name || '它';
  if (t.kind !== 'cx' && t.session_id && S.live?.[t.session_id]?.ask) return h('div', { class: 'hub-status wait' }, `${name} 在问你一个问题，在上面的卡片里选`);
  const cmd = t.waiting?.hint || st.doing || '';
  if (st.delg) return PERM.delgRow(t, st.delg, reveal, 'hub');
  if (st.setup) return h('div', { class: 'hub-status wait' }, `${name} 问了一个设置问题（Volvox 不替你选）：`, h('button', { class: 'btn', onclick: reveal }, '去终端里选'));
  if (t.kind === 'cx' && t.waiting) {
    const isD = isDangerTerm(t);
    return h('div', { class: 'hub-status wait hub-approve' + (isD ? ' danger' : '') },
      isD ? humanApprText(t, '⚠ 高风险操作，等你批准', cmd, /\b(rm|rmdir|unlink)\b/i.test(cmd))
        : [h('span', { class: 'ha-q' }, cxQ(t, name)), cmd && t.waiting.cx_kind !== 'input' ? h('details', { class: 'appr-cmd-fold' }, h('summary', {}, '看原始命令'), h('code', {}, cmd)) : null],
      h('span', { class: 'ha-acts' }, ...cxButtons(t)));
  }
  const danger = isDangerTerm(t);
  const plan = PERM.isPlan(t.waiting), opts = PERM.buttons(t, danger, reveal);
  if (opts) return h('div', { class: 'hub-status wait hub-approve' + (danger ? ' danger' : '') + (plan ? ' plan' : '') },
    danger && !plan ? humanApprText(t, '⚠ 高风险操作，等你批准', cmd, /\b(rm|rmdir|unlink)\b/i.test(cmd))
      : [h('span', { class: 'ha-q' }, plan ? `${name} 的方案写好了，照这个做吗？` : waitQ(t, name)), !plan && cmd ? h('details', { class: 'appr-cmd-fold' }, h('summary', {}, '看原始命令'), h('code', {}, cmd)) : null],
    h('span', { class: 'ha-acts' }, ...opts));
  return h('div', { class: 'hub-status wait hub-approve' + (danger ? ' danger' : '') },
    danger ? humanApprText(t, '⚠ 高风险操作，等你批准', cmd, /\b(rm|rmdir|unlink)\b/i.test(cmd))
      : [h('span', { class: 'ha-q' }, t.waiting?.question || `${name} 要做一步操作，等你批准`), cmd ? h('details', { class: 'appr-cmd-fold' }, h('summary', {}, '看原始命令'), h('code', {}, cmd)) : null],
    h('span', { class: 'ha-acts' },
      danger ? h('button', { class: 'btn', onclick: () => answer(t, false) }, '不允许') : h('button', { class: 'pri', onclick: () => answer(t, true) }, '允许'),
      danger ? h('button', { class: 'btn-danger-outline', onclick: () => answer(t, true) }, '仍然允许…') : null,
      ['claude', 'codex', 'gemini'].includes(t.agent) && !danger ? h('button', { class: 'btn ghost', title: '允许，并且同一类操作以后不再问（选终端里的第 2 项）', onclick: () => answer(t, true, null, '2') }, '这类都允许') : null,
      danger ? null : h('button', { class: 'btn ghost', onclick: () => answer(t, false) }, '拒绝'),
      h('button', { class: 'btn ghost', onclick: reveal }, '去终端看')));
}
// 要在命令行里操作（选设置、方向键选项）：对话视图的格子先切回终端
function revealTerm(termId) {
  if (S.terms.find(x => x.id === termId)?.kind === 'cx') { toast('这段对话走的是程序模式，没有终端画面：批准、停下都在对话里点', 'ok'); return; }
  const w = W();
  const id = w && leaves(w.root).find(k => w.panes[k].kind === 'term' && w.panes[k].term === termId && w.panes[k].summary);
  if (id) { w.panes[id].summary = false; render(); save(); Dispatch.render(); }
  TermView.focus(termId);
}
function toggleZoom(id) {
  const w = W();
  w.zoom = w.zoom ? null : (id || w.focus);
  render();
}

/* 空格子：启动台——开 Agent / 一键常用指令 / 接着聊 / 打开查看器 */
const ROLE = { claude: ['总调度 · 长推理', '⌘T'], codex: ['写代码 · 跑渲染 · 操作电脑', '⇧⌘T'], gemini: ['审片 · 查资料 · 第二意见', '⇧⌘G'], shell: ['本地命令行', '⌥⌘N'] };
function recipes(type, info) {
  const latest = k => (info?.recent || []).find(f => f.kind === k)?.path;
  const v = latest('video'), md = (info?.recent || []).find(f => /\.md$/.test(f.name))?.path;
  const R = {
    video: [['gemini', '审最新成片的节奏和字幕', v && `看一下 @${v} ，按时间码列出节奏拖沓、字幕错别字、画面遮挡的问题`],
      ['claude', '按进度列下一步', '读一下 进度.md 和最近的改动，告诉我这个视频项目下一步该做什么'],
      ['codex', '重渲最新版', v && `把 @${v} 对应的 Remotion 工程重新渲染一遍，渲完告诉我输出路径`]],
    post: [['claude', '按小红书规格检查这组图', '检查这个项目里最新一组图文卡片：尺寸是不是 3:4、字号够不够大、有没有错别字，列出要改的'],
      ['gemini', '审文案', md && `审一下 @${md} 的文案：开头三句能不能留住人、有没有错别字和拗口句`]],
    software: [['claude', '跑一遍测试，修掉失败的', '跑一遍这个项目的测试或启动检查，有失败的就修好，最后告诉我改了什么'],
      ['codex', '看最近改动有没有 bug', '看一下这个项目最近改动的文件，找出可能的 bug，按严重程度列出来']],
    data: [['claude', '找出最重要的 3 个发现', '读这个项目里的数据表，总结最重要的 3 个发现，每条带上数字和出处'],
      ['gemini', '核对看板和表格是否一致', '核对这个项目里看板网页上的数字和表格里的是否一致，列出不一致的地方']],
    research: [['claude', '整理成 5 条结论', md && `把 @${md} 整理成 5 条结论，每条一句话 + 依据`],
      ['gemini', '补充反方观点', md && `读 @${md} ，补充 3 个反方观点或被忽略的风险`]],
    library: [['claude', '给这个文件夹写个导览', '看一下这个项目的文件结构，写一份 README：每个文件夹放什么、最重要的 5 个文件是什么']],
  };
  return (R[type] || R.library).filter(r => r[2]);
}
async function runRecipe(agent, text, paneId, from) {
  const pid = await newTerm(agent, paneId, { title: text.slice(0, 18) });
  if (!pid) return;
  fly(from, frames.get(pid), text.slice(0, 40), { cls: 'dispatch-chip', logo: agent, ms: 650 });
  try { await typeInto(W().panes[pid].term, text); } catch (e) { toast('没派出去：' + e.message, 'err'); }
}
function mountEmpty(body, id) {
  const path = S.project;
  const info = S.pinfo[path];
  const start = agent => h('button', { class: 'start-btn a-' + agent, onclick: () => newTerm(agent, id) },
    logoImg(agent, 'logo xl'), h('div', {}, h('b', {}, AGENTS[agent].name, h('kbd', {}, ROLE[agent][1])), h('span', {}, ROLE[agent][0])));
  const dead = S.terms.filter(t => !t.alive && inProject(t, path)).slice(0, 4);
  const used = new Set(Object.values(W()?.panes || {}).filter(p => p.kind === 'term').flatMap(tabsOf));
  const live = S.terms.filter(t => t.alive && inProject(t, path) && !used.has(t.id));
  const tasks = (info?.tasks || []).filter(t => t.agent === 'claude' || t.agent === 'codex').slice(0, 4);
  const recs = recipes(info?.type, info);
  body.replaceChildren(h('div', { class: 'empty' },
    h('div', { class: 'empty-title' }, '这一格放什么？', h('span', {}, '或者直接在下面的派活栏说一句（⌘L）')),
    h('div', { class: 'start-grid' }, start('claude'), start('codex'), start('gemini'), start('shell')),
    recs.length ? h('div', { class: 'empty-sec' }, h('div', { class: 'sec' }, (TYPE_NAME[info?.type] || '') + '项目常用'),
      h('div', { class: 'recipes' }, ...recs.map(([a, label, text]) => h('button', { class: 'recipe', title: text, onclick: e => runRecipe(a, text, id, e.currentTarget) }, logoImg(a, 'logo sm'), label)))) : null,
    live.length ? h('div', { class: 'empty-sec' }, h('div', { class: 'sec' }, '后台还在跑的终端'),
      ...live.map(t => h('button', { class: 'resume', onclick: () => { W().panes[id] = { kind: 'term', term: t.id }; render(); setFocus(id); save(); } },
        logoImg(t.agent), h('span', {}, t.title), h('em', {}, '接上去看')))) : null,
    (dead.length || tasks.length) ? h('div', { class: 'empty-sec' }, h('div', { class: 'sec' }, '接着之前的对话'),
      ...dead.map(t => h('button', { class: 'resume', onclick: () => reviveInto(t, id) },
        logoImg(t.agent), h('span', {}, t.title), h('em', {}, ago(t.ended || t.last_output) + ' · 接着聊'))),
      ...tasks.filter(k => !dead.some(t => t.session_id && k.id.endsWith(t.session_id))).slice(0, 4 - Math.min(4, dead.length)).map(k => h('button', { class: 'resume', onclick: () => resumeTask(k, id) },
        logoImg(k.agent), h('span', {}, k.title), h('em', {}, ago(k.t1) + ' · 在这里接着聊')))) : null,
    h('div', { class: 'empty-sec' }, h('div', { class: 'sec' }, '或者放一个查看器'),
      h('div', { class: 'viewer-row' }, ...['overview', 'files', 'gallery', 'web'].map(v => {
        const vv = Viewers.get(v);
        return h('button', { class: 'vbtn', onclick: () => { W().panes[id] = { kind: 'view', viewer: v, path: S.project, url: '' }; render(); save(); } }, h('span', {}, icon(vv.icon)), vv.name);
      }), h('button', { class: 'vbtn', onclick: () => Quick.open() }, h('span', {}, icon('search')), '打开文件 ⌘P')))));
}
