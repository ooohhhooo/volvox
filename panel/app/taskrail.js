/* Volvox · 任务页右侧栏（三种外观共用；定稿图 设计评审/调度大屏/全站游戏风/v2 的 ③④）
 *   派出去的子任务：按家汇总（加起来 = 总数），在跑的排最前，点一下展开每一步
 *   产出库：全部 / 图片 / 文档 / 代码 / 视频 / 改过的，两列缩略图，同名多版本合成一张
 *   项目大脑 · 这次用到的：读了几次项目记忆、新记了几条、用了哪些 Skill
 * 看终端、看产出的时候它一直在右边；窄窗口（< 1280px）或手动收起时折成一条竖标签。
 */
'use strict';
const trlTxt = x => String(x || '').replace(/<\/?pasted_content[^>]*>/g, '').replace(/\[Image[^\]]*\]/g, '[图]').replace(/\s+/g, ' ').trim();
const trlHm = t => t ? new Date(t * 1000).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) : '';

const TaskRail = {
  MIN_W: 1280,   // 窗口比这窄就把侧栏折成竖标签（三处判断都用它）
  el: null, open: new Set(), allKids: false, filter: 'all', timer: null,
  KIDS: [['claude-sub', '子代理', 'claude'], ['codex', 'Codex', 'codex'], ['gemini', 'Gemini', 'gemini']],
  en() { return S.lang === 'en'; },
  L(zh, en) { return S.lang === 'en' ? en : zh; },
  task() { return !S.atOverview && W() ? TM.get(S.cur[S.project]) : null; },
  shown() { return !!this.task() && !S.railOff && innerWidth >= TaskRail.MIN_W; },

  // render() 每次重画格子后调用：把侧栏挂到 #grid 最右边
  attach(grid) {
    const t = this.task();
    document.body.classList.toggle('has-trail', !!t && !S.railOff && innerWidth >= TaskRail.MIN_W);
    if (!t) return;
    if (S.railOff || innerWidth < TaskRail.MIN_W) {
      grid.append(h('button', { class: 'trl-tab', title: this.L('展开右侧栏：子任务、产出、项目大脑', 'Show the side rail'), onclick: () => { S.railOff = false; save(); render(); } },
        h('span', {}, this.L('子任务 · 产出', 'Subtasks · Outputs')), h('em', {}, '‹')));
      return;
    }
    if (!this.el) this.el = h('aside', { class: 'trail' });
    grid.append(this.el);
    this.draw();
    clearInterval(this.timer);
    this.timer = setInterval(() => { if (this.el?.isConnected && S.mode === 'work' && !document.hidden) this.draw(); }, 8000);
  },
  refresh() { if (this.el?.isConnected) this.draw(); },

  draw() {
    const t = this.task();
    if (!t || !this.el) return;
    if (this.el.contains(document.activeElement) && document.activeElement.matches('input, textarea')) return;
    const d = t.tg ? TaskPage.cache[t.tg] : null;
    // 数据没变就不重画（缩略图不重新加载，滚动位置也不跳）
    const sid = TaskPage.stageId(), outs = TaskPage.outputs(t), b = Brain.cache[t.project || S.project];
    const sig = JSON.stringify([t.key, (d?.children || []).map(k => [k.id, k.status, k.tokens, k.title]), outs.length, outs.slice(0, 3).map(f => f.path + f.t), this.filter, this.allKids, [...this.open], S.refs, b?._t, sid && W()?.panes[sid]?.path, S.lang, PlanCard.current()?.key, PlanCard.current() && JSON.stringify(PlanCard.edits), Peek.path]);
    if (sig === this._sig && this.el.childElementCount) return;
    if (this._sig && JSON.parse(this._sig)[9] !== JSON.parse(sig)[9]) Dispatch.render();
    this._sig = sig;
    const keep = this.el.querySelector('.trl-lib')?.scrollTop || 0, keepK = this.el.querySelector('.trl-kids')?.scrollTop || 0;
    this.el.replaceChildren(...(isHub(t.project) ? [PlanCard.card('rail')] : []).filter(Boolean), this.kids(t, d), this.lib(t, d), ...(S.refs?.length ? [this.refs()] : []), this.brain(t, d));
    const lib = this.el.querySelector('.trl-lib'); if (lib) lib.scrollTop = keep;
    const kl = this.el.querySelector('.trl-kids'); if (kl) kl.scrollTop = keepK;
  },
  head(zh, en, right) {
    return h('div', { class: 'trl-h' }, h('b', {}, this.L(zh, en)), this.en() ? null : h('i', { class: 'hud-en' }, ({ '派出去的子任务': 'SQUAD', '产出库': 'OUTPUTS', '钉住的参考': 'PINNED', '项目大脑 · 这次用到的': 'BRAIN' })[zh] || ''), right || null);
  },

  /* ---------- 派出去的子任务 ---------- */
  kids(t, d) {
    const all = (d?.children || []).slice();
    const st = k => ({ running: 0, waiting: 0 }[k.status] ?? 1);
    all.sort((a, b) => st(a) - st(b) || (b.t0 || 0) - (a.t0 || 0));
    const n = a => all.filter(k => k.agent === a).length;
    const known = this.KIDS.map(x => x[0]), other = all.filter(k => !known.includes(k.agent)).length;
    const sum = h('div', { class: 'trl-sum' },
      ...this.KIDS.map(([a, zh, logo]) => h('span', { style: { '--a': AGENTS[logo]?.color || 'var(--ink-3)' } }, h('b', {}, n(a)), a === 'claude-sub' ? this.L(zh, 'Sub-agents') : zh)),
      h('span', { style: { '--a': 'var(--ink-3)' }, title: this.L('ChatCut 生成、Grok 等', 'ChatCut, Grok, etc.') }, h('b', {}, other), this.L('其他', 'Other')));
    const list = this.allKids ? all : all.slice(0, 4);
    const row = k => {
      const a = { 'claude-sub': 'claude' }[k.agent] || k.agent;
      const c = { running: 'run', completed: 'done', failed: 'fail' }[k.status] || 'idle';
      const name = k.agent === 'claude-sub' ? this.L('子代理', 'Sub-agent') : AGENTS[a]?.name || k.agent;
      const open = this.open.has(k.id);
      return h('div', { class: 'trl-kid ' + c + (open ? ' open' : ''), onclick: () => { open ? this.open.delete(k.id) : this.open.add(k.id); this.draw(); } },
        h('i', { class: 'cdot', style: { '--a': AGENTS[a]?.color || 'var(--ink-3)' } }),
        h('div', { class: 'trl-kb' },
          h('b', { title: trlTxt(k.title) }, trlTxt(k.title) || name + this.L(' 子任务', ' subtask'), kidGuess(k)),
          h('span', {}, [name, k.round ? this.L(`第 ${k.round} 轮`, `round ${k.round}`) : '', k.tokens ? fmtTok(k.tokens) + ' token' : ''].filter(Boolean).join(' · ')),
          open && k.outcome ? h('div', { class: 'trl-out' }, this.L('结论：', 'Result: ') + trlTxt(k.outcome)) : null,
          open ? h('div', { class: 'trl-steps' }, ...(k.steps || []).filter(x => x.kind !== 'mark').slice(-12).map(x => h('div', {}, h('em', {}, trlHm(x.t)), h('span', {}, x.text)))) : null),
        h('span', { class: 'ph-live ' + c }, { run: this.L('在跑', 'Live'), done: this.L('完成', 'Done'), fail: this.L('出错', 'Failed'), idle: '—' }[c]));
    };
    return h('section', { class: 'trl-sec trl-k' },
      this.head('派出去的子任务', 'Subtasks', h('span', { class: 'trl-r' },
        all.length > 4 ? h('button', { class: 'trl-more', onclick: () => { this.allKids = !this.allKids; this.draw(); } }, this.allKids ? this.L('收起', 'Less') : this.L(`全部 ${all.length} 个 ›`, `All ${all.length} ›`)) : h('em', {}, all.length ? this.L(`共 ${all.length} 个`, `${all.length} total`) : ''),
        h('button', { class: 'trl-fold', title: this.L('收起右侧栏', 'Hide the side rail'), onclick: () => { S.railOff = true; save(); render(); } }, '⇥'))),
      all.length ? sum : null,
      h('div', { class: 'trl-kids' + (this.allKids ? ' all' : '') }, ...(list.length ? list.map(row) : [h('div', { class: 'trl-empty' }, d ? this.L('还没派活给别的 Agent', 'No subtasks yet') : this.L('它派给 Codex / Gemini / 子代理的活会列在这里', 'Work handed to Codex / Gemini / sub-agents shows up here'))])));
  },

  /* ---------- 产出库 ---------- */
  lib(t, d) {
    const outs = TaskPage.outputs(t);
    const kind = f => (f.kind === 'write' || f.kind === 'edit') && !['image', 'video', 'audio'].includes(Viewers.kindOf(f.path)) && Viewers.kindOf(f.path) !== 'doc' && Viewers.kindOf(f.path) !== 'code' ? 'other' : Viewers.kindOf(f.path);
    const F = [['all', '全部', 'All'], ['image', '图片', 'Images'], ['doc', '文档', 'Docs'], ['code', '代码', 'Code'], ['video', '视频', 'Video'], ['changed', '改过的', 'Changed']];
    const pick = k => k === 'all' ? outs : k === 'changed' ? outs.filter(f => f.kind === 'write' || f.kind === 'edit') : outs.filter(f => kind(f) === k);
    if (!F.some(([k]) => k === this.filter) || (this.filter !== 'all' && !pick(this.filter).length)) this.filter = 'all';
    const vkey = p => dirOf(p) + '/' + base(p).replace(/[-_ ]?v\d+(?=\.[^.]+$)/i, '').toLowerCase();
    const groups = new Map();
    for (const f of pick(this.filter)) { const k = vkey(f.path); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(f); }
    const sid = TaskPage.stageId(), cur = Peek.path || (sid && W()?.panes[sid]?.path);
    const card = list => {
      const f = list[0], k = Viewers.kindOf(f.path), visual = k === 'image' || k === 'video';
      const a = { 'claude-sub': 'claude' }[f.agent] || f.agent || 'claude';
      const ext = (base(f.path).split('.').pop() || '').toUpperCase().slice(0, 4);
      const th = h('div', { class: 'trl-th' + (visual ? '' : ' doc') });
      if (visual) th.style.backgroundImage = `url("${thumb(f.path, 300)}")`;
      else th.append(snippet(f.path));
      th.append(h('em', { class: 'trl-ext' }, ext));
      if (list.length > 1) th.append(h('em', { class: 'trl-ver' }, this.L(`${list.length} 版`, `v${list.length}`)));
      return h('button', { class: 'trl-card' + (cur === f.path ? ' on' : ''), title: f.path, draggable: 'true',
        ondragstart: e => e.dataTransfer.setData('text/x-agent-path', f.path),
        onclick: () => Peek.open(f.path) },
        th, h('div', { class: 'trl-cap' }, h('i', { class: 'cdot', style: { '--a': AGENTS[a]?.color || 'var(--ink-3)' } }), h('b', {}, base(f.path)), h('em', {}, ago(f.t))));
    };
    const cards = [...groups.values()].slice(0, 60).map(card);
    return h('section', { class: 'trl-sec trl-o' },
      this.head('产出库', 'Outputs', h('em', {}, this.L(`共 ${outs.length} 个`, `${outs.length} total`))),
      h('div', { class: 'trl-flt' }, ...F.map(([k, zh, en]) => { const n = pick(k).length; return k !== 'all' && !n ? null : h('button', { class: this.filter === k ? 'on' : '', onclick: () => { this.filter = k; this.draw(); } }, this.L(zh, en), k === 'all' ? null : h('em', {}, n)); })),
      h('div', { class: 'trl-lib' }, ...(cards.length ? cards : [h('div', { class: 'trl-empty' }, t.tg ? this.L('这个任务还没做出文件', 'No files yet') : this.L('等 Agent 开始干活，产出会出现在这里', 'Outputs appear here once the agent starts'))])));
  },

  /* ---------- 钉住的参考（跨项目） ---------- */
  refs() {
    const sid = TaskPage.stageId(), cur = sid && W()?.panes[sid]?.path;
    return h('section', { class: 'trl-sec trl-ref' },
      this.head('钉住的参考', 'Pinned references', h('em', {}, this.L('所有项目通用', 'All projects'))),
      h('div', { class: 'trl-refs' }, ...S.refs.map(r => { const k = Viewers.kindOf(r.path), visual = k === 'image' || k === 'video';
        return h('div', { class: 'trl-refit' + (cur === r.path ? ' on' : '') },
          h('button', { class: 'trl-refb', title: r.path, onclick: () => Peek.open(r.path) },
            visual ? h('img', { src: thumb(r.path, 120), loading: 'lazy' }) : h('span', { class: 'trl-refic' }, Viewers.iconFor(r.path)), h('b', {}, base(r.path))),
          h('button', { class: 'trl-refx', title: this.L('取消钉住', 'Unpin'), onclick: () => Refs.toggle(r.path) }, '✕')); })));
  },

  /* ---------- 项目大脑 · 这次用到的 ---------- */
  brain(t, d) {
    const p = t.project || S.project;
    if (isHub(p)) return h('section', { class: 'trl-sec trl-b' }, this.head('项目大脑', 'Project brain'), h('div', { class: 'trl-empty' }, this.L('总调度不在具体项目里，没有项目记忆。', 'The hub is not inside a project, so there is no project memory.')));
    const b = Brain.cache[p];
    if (!b || Date.now() - (b._t || 0) > 30000) Brain.load(p).then(() => this.refresh());
    const mem = (b?.entries || []).filter(e => !e.done), sk = b?.skills || [];
    const used = new Set(); let mr = 0, mw = 0;
    // 只认真正的工具调用：Skill 工具、读了 skills/<名字>/ 下的文件、taskmem 的 project_memory_* 工具（光在文字里提到不算）
    for (const s of d?.steps || []) {
      const tool = s.tool || '', x = (s.text || '') + ' ' + (s.detail || '');
      if (tool === 'Skill') { const m = x.match(/用技能\s+([\w-]+)/); if (m) used.add(m[1]); }
      if (/^(Read|read_file|read_many_files|view)$/.test(tool)) for (const k of sk) if (x.includes('skills/' + k.name + '/')) used.add(k.name);
      if (/project_memory_read/.test(tool)) mr++;
      if (/project_memory_write/.test(tool)) mw++;
    }
    const line = used.size || mr || mw
      ? [mr ? this.L(`读了项目记忆 ${mr} 次`, `read memory ${mr}×`) : '', mw ? this.L(`新记了 ${mw} 条`, `wrote ${mw}`) : '', used.size ? this.L('用了 Skill ', 'skills: ') : ''].filter(Boolean).join(' · ')
      : this.L('这次还没用到项目记忆和 Skill', 'No project memory or skills used yet');
    return h('section', { class: 'trl-sec trl-b' },
      this.head('项目大脑 · 这次用到的', 'Project brain · this task', h('button', { class: 'trl-more', title: this.L('在项目首页管理共享记忆和 Skill', 'Manage on the project home'), onclick: () => openTask(null) }, this.L('管理 ›', 'Manage ›'))),
      h('div', { class: 'trl-bu' }, line, ...[...used].map(n => h('code', {}, n))),
      h('div', { class: 'trl-bs' }, this.L(`共享记忆 ${mem.length} 条 · Skill ${sk.length} 个`, `${mem.length} memories · ${sk.length} skills`)));
  },
};

// 窗口变窄 / 变宽时，侧栏跟着折叠或展开
addEventListener('resize', () => { const want = !!TaskRail.task() && !S.railOff && innerWidth >= TaskRail.MIN_W; if (want !== document.body.classList.contains('has-trail')) render(); });
