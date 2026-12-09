/* Volvox · 新项目方案确认卡（效果图 1b）
 * 总调度说新事情时，在回复里带一段 ```volvox-plan {json}```；这里认出来，变成一张能改的卡片：
 *   项目名（可改）· 类型 · 放在哪 · 4 个里程碑 · 建好后第一个任务（派给谁、说什么，可改）
 *   「建好并进入项目 ⌘↵」= 建文件夹 + 把里程碑写进 进度.md + 开第一个任务 + 跳到第 ② 层项目页
 * 显示在总览（发话框下面）和总调度任务页的右侧栏顶上。
 */
'use strict';

const PlanCard = {
  RE: /```volvox-plan\s*([\s\S]*?)```/,
  edits: {},   // 用户在卡上改过的：key → { name, type, first, agent }
  // 总调度最近一次回复里的方案（还没建、没被关掉的）
  current() {
    const hub = Overview.hubTask?.();
    const d = hub?.tg && TaskPage.cache[hub.tg];
    if (!d) return null;
    const says = (d.steps || []).filter(s => s.kind === 'say');
    for (let i = says.length - 1; i >= Math.max(0, says.length - 3); i--) {
      const txt = says[i].detail || says[i].text || '';
      const m = txt.match(this.RE);
      if (!m) continue;
      let plan; try { plan = JSON.parse(m[1].trim()); } catch (e) { return null; }
      if (!plan?.name) return null;
      const key = hub.tg + '@' + Math.round(says[i].t || 0);
      if ((S.plans || {})[key]) return null;   // 建过 / 关掉过
      return { key, plan, hub };
    }
    return null;
  },
  // 发话框下面 / 右侧栏顶上的卡片；没有方案时返回 null
  card(where) {
    const cur = this.current();
    if (!cur) return null;
    const { key, plan } = cur;
    const e = this.edits[key] || (this.edits[key] = { name: plan.name, type: TYPE_NAME[plan.type] ? plan.type : 'library', first: plan.first || '', done: plan.done || '', agent: WORKERS().includes(plan.agent) ? plan.agent : 'claude' });
    const name = h('input', { class: 'pc-name', value: e.name, spellcheck: 'false', oninput: ev => { e.name = ev.target.value; path.textContent = this.where(e.name); }, onkeydown: ev => { if (ev.key === 'Enter' && (ev.metaKey || !ev.isComposing)) { ev.preventDefault(); this.create(cur); } } });
    const path = h('code', { class: 'pc-path' }, this.where(e.name));
    const types = h('div', { class: 'pc-types' }, ...Object.entries(TYPE_NAME).map(([k, v]) => h('button', { class: 'proj-type t-' + k + (e.type === k ? ' on' : ''), onclick: () => { e.type = k; types.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.textContent === v)); } }, v)));
    const first = h('textarea', { class: 'pc-first', rows: 2, oninput: ev => { e.first = ev.target.value; }, onkeydown: ev => { if (ev.key === 'Enter' && ev.metaKey) { ev.preventDefault(); this.create(cur); } } });
    first.value = e.first;
    const done = h('textarea', { class: 'pc-first pc-done', rows: 2, placeholder: '做成什么样算完成？（总调度验收时会逐条对照）', oninput: ev => { e.done = ev.target.value; } });
    done.value = e.done || '';
    const who = h('div', { class: 'pc-who' }, ...WORKERS().map(a => h('button', { class: e.agent === a ? 'on' : '', onclick: () => { e.agent = a; who.querySelectorAll('button').forEach((b, i) => b.classList.toggle('on', WORKERS()[i] === a)); } }, logoImg(a, 'logo sm'), AGENTS[a].name)));
    const ms = (plan.milestones || plan.steps || []).slice(0, 6);
    return h('section', { class: 'plan-card ' + where },
      h('div', { class: 'pc-h' }, h('span', { class: 'pc-badge' }, '✦ 总调度拟好了新项目方案'), h('em', {}, '改好了点「建好并进入项目」，或者在对话框里继续提意见')),
      h('div', { class: 'pc-grid' },
        h('label', {}, '项目名'), h('div', { class: 'pc-row' }, name, path),
        h('label', {}, '类型'), types,
        plan.goal ? h('label', {}, '目标') : null, plan.goal ? h('p', { class: 'pc-goal' }, plan.goal) : null,
        ms.length ? h('label', {}, '里程碑') : null, ms.length ? h('ol', { class: 'pc-ms' }, ...ms.map(x => h('li', {}, x))) : null,
        h('label', {}, '怎样算完成'), done,
        h('label', {}, '第一个任务'), h('div', { class: 'pc-firstbox' }, who, first)),
      h('div', { class: 'pc-foot' },
        h('button', { class: 'btn ghost', title: '不建这个项目，卡片收起（对话还在）', onclick: () => this.dismiss(key) }, '先不建'),
        h('button', { class: 'btn ghost', onclick: () => { Overview.openHub(); } }, '在对话里继续改'),
        h('button', { class: 'hc-go pc-go', onclick: () => this.create(cur) }, '建好并进入项目', h('kbd', {}, '⌘↵'))));
  },
  where(n) { return prettyPath(HUB() || '') + '/' + (n || '…'); },
  dismiss(key) { (S.plans = S.plans || {})[key] = 'dismissed'; save(); this.repaint(); },
  repaint() { if (S.atOverview) Overview.render(); TaskRail.refresh(); },
  async create(cur) {
    const { key, plan } = cur, e = this.edits[key];
    const n = (e.name || '').trim();
    if (!n) { toast('先起个项目名', 'err'); return; }
    const btn = $('.pc-go'); if (btn) { btn.disabled = true; btn.firstChild.textContent = '正在建…'; }
    let r;
    try { r = await api('/api/ws/newproject', { name: n, type: e.type, goal: plan.goal || '' }); } catch (x) { r = { ok: false, error: x.message }; }
    if (!r.ok) { toast(r.error || '没建成', 'err'); if (btn) { btn.disabled = false; btn.firstChild.textContent = '建好并进入项目'; } return; }
    // 里程碑写进 进度.md 的「待办」
    const ms = (plan.milestones || plan.steps || []).filter(Boolean);
    if (ms.length) {
      const f = r.path + '/进度.md';
      try {
        const cur = (await api('/api/ws/text?path=' + encodeURIComponent(f))).text || '';
        const list = ms.map(x => `- [ ] ${String(x).replace(/^[-*\d.、\s]+/, '')}`).join('\n');
        await api('/api/ws/write', { path: f, text: cur.replace('- [ ] 把要做的事拆成具体步骤', list) });
      } catch (x) {}
    }
    // 完成标准也写进 进度.md：之后每个任务、每次验收都对照它
    const doneText = (e.done || '').trim();
    if (doneText) {
      const f = r.path + '/进度.md';
      try {
        const cur = (await api('/api/ws/text?path=' + encodeURIComponent(f))).text || '';
        await api('/api/ws/write', { path: f, text: cur.trimEnd() + '\n\n## 完成标准（怎样算做完）\n' + doneText.split('\n').filter(x => x.trim()).map(x => '- ' + x.replace(/^[-*\d.、\s]+/, '')).join('\n') + '\n' });
      } catch (x) {}
    }
    (S.plans = S.plans || {})[key] = 'created:' + r.path;
    save();
    try { const p = await api('/api/ws/projects'); S.projects = p.projects; S.roots = p.roots || S.roots; } catch (x) {}
    await switchProject(r.path, null);
    toast(`项目「${n}」建好了` + (ms.length ? `，${ms.length} 个里程碑写进了 进度.md` : ''), 'ok');
    const say = (e.first || '').trim() + (doneText ? `\n\n（做成什么样算完成：${doneText.replace(/\n+/g, '；')}。做完按这个逐条自查）` : '');
    if (say) await startTask(say, [e.agent]);
  },
};
