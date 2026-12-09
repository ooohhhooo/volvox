/* Volvox · 项目大脑：项目内共享记忆 + 共享 Skill（项目首页右栏的一张卡）
 * 数据在项目里：.volvox/memory.json → 渲染进 AGENTS.md 标记区块；Skill 在 .agents/skills（Claude 用 .claude/skills 软链接）。
 * 各家 Agent 干活时用 taskmem 的 project_memory_write 加条目；这里看、改、删、加。
 * 界面上不写技术名：Skill 叫「固定做法」，AGENTS.md / .agents/skills / KB 这些放在悬停提示（title）里；也不写「三家」（装了几家因人而异）。
 */
const Brain = {
  cache: {},
  KIND_ORDER: ['decision', 'todo', 'dead_end', 'artifact', 'note'],
  async load(path) {
    try { this.cache[path] = await api('/api/ws/brain?path=' + encodeURIComponent(path)); this.cache[path]._t = Date.now(); } catch (e) { this.cache[path] = { error: e.message, _t: Date.now() }; }
    return this.cache[path];
  },
  async act(path, body) {
    try { this.cache[path] = await api('/api/ws/brain', { path, ...body }); this.cache[path]._t = Date.now(); this.paint(path); return true; }
    catch (e) { toast(e.message, 'err'); return false; }
  },
  // 项目首页调用：先放一张卡占位，异步填内容
  card(path) {
    const el = h('div', { class: 'home-card brain', 'data-path': path });
    this.el = el; this.path = path;
    if (this.cache[path]) { this.paint(path); if (Date.now() - (this.cache[path]._t || 0) > 15000) this.load(path).then(() => this.paint(path)); }
    else { el.append(h('div', { class: 'hcard-h' }, h('b', {}, '项目大脑'), h('em', { class: 'hk-sub' }, '读取中…'))); this.load(path).then(() => this.paint(path)); }
    return el;
  },
  paint(path) {
    const el = this.el; if (!el || el.dataset.path !== path) return;
    const d = this.cache[path] || {};
    el.innerHTML = '';
    const head = h('div', { class: 'hcard-h' },
      h('i', { class: 'br-ic', html: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M6 2.5a2.2 2.2 0 0 0-2.2 2.2v.2A2.3 2.3 0 0 0 2.5 7c0 .8.4 1.5 1 1.9-.3.4-.4.8-.4 1.3 0 1.2 1 2.2 2.2 2.2.2.9 1 1.6 2 1.6V2.9A2 2 0 0 0 6 2.5Z"/><path d="M10 2.5a2.2 2.2 0 0 1 2.2 2.2v.2A2.3 2.3 0 0 1 13.5 7c0 .8-.4 1.5-1 1.9.3.4.4.8.4 1.3 0 1.2-1 2.2-2.2 2.2-.2.9-1 1.6-2 1.6V2.9a2 2 0 0 1 1.3-.4Z"/></svg>' }),
      h('b', {}, '项目大脑'), h('em', { class: 'hk-sub', title: '记忆写在项目文件夹的 AGENTS.md 里，固定做法（技术上叫 Skill）放在 .agents/skills；各家 Agent 开工时自己会读' }, '各家 Agent 在这个项目里共用的记忆和固定做法'));
    el.append(head);
    if (d.error) { el.append(h('div', { class: 'side-sub' }, '读不到：' + d.error)); return; }
    // ---- 共享记忆
    const ent = d.entries || [], kinds = d.kinds || {};
    const memHead = h('div', { class: 'br-sec' }, h('span', {}, `共享记忆 · ${ent.filter(e => !e.done).length} 条`),
      h('span', { class: 'br-size', title: `记忆不能太长，太长了各家 Agent 读不全。现在 ${((d.bytes || 0) / 1024).toFixed(1)}KB，最多 ${Math.round((d.limit || 20000) / 1000)}KB（写在项目的 AGENTS.md 里；Gemini 单个文件上限 24KB）` }, h('i', { style: { width: Math.min(100, (d.bytes || 0) / (d.limit || 20000) * 100) + '%' } }), `篇幅已用 ${Math.min(100, Math.round((d.bytes || 0) / (d.limit || 20000) * 100))}%`));
    el.append(memHead);
    const list = h('div', { class: 'br-list' });
    for (const k of this.KIND_ORDER) {
      const rows = ent.filter(e => e.kind === k).sort((a, b) => (a.done ? 1 : 0) - (b.done ? 1 : 0) || b.t - a.t);
      if (!rows.length) continue;
      list.append(h('div', { class: 'br-kind k-' + k }, kinds[k] || k));
      for (const e of rows) list.append(this.row(path, e, kinds));
    }
    if (!ent.length) list.append(h('div', { class: 'br-empty' }, '还没有条目。Agent 干活时会把值得长期记住的事记下来，也可以在下方手动补充。'));
    el.append(list);
    // 加一条
    const sel = h('select', { class: 'br-sel' }, ...this.KIND_ORDER.map(k => h('option', { value: k }, kinds[k] || k)));
    const inp = h('input', { class: 'br-in', placeholder: '加一条：比如「视频统一 1080p 竖版导出」', maxlength: 300 });
    const add = async () => { const v = inp.value.trim(); if (!v) return; if (await this.act(path, { action: 'add', kind: sel.value, text: v })) toast('已记进项目记忆（各家 Agent 下次开工就能看到）'); };
    inp.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) add(); });
    el.append(h('div', { class: 'br-add' }, sel, inp, h('button', { class: 'btn', onclick: add }, '记一条')));
    // ---- 共享 Skill（界面上叫「固定做法」）
    const sk = d.skills || [];
    el.append(h('div', { class: 'br-sec' }, h('span', { title: '一份写清「什么时候用、怎么做」的说明，各家 Agent 遇到这类事就照着做。技术上叫 Skill，放在项目的 .agents/skills 文件夹里' }, `固定做法 · ${sk.length} 个`),
      h('span', { class: 'br-acts' }, h('button', { class: 'btn ghost', onclick: () => this.newSkill(path) }, '+ 新建'), h('button', { class: 'btn ghost', title: '把这台电脑上已经装好的 Skill（全局的）复制一份到这个项目', onclick: e => this.copySkill(path, e.currentTarget) }, '从已有的复制'))));
    const sl = h('div', { class: 'br-skills' });
    for (const s of sk) sl.append(h('div', { class: 'br-skill', title: s.desc },
      h('b', {}, s.name), h('span', {}, s.desc || '（没写说明）'),
      h('em', { class: s.claude ? 'ok' : 'warn', title: s.claude ? 'Claude 通过 .claude/skills 软链接读取；Codex 和 Gemini 直接读 .agents/skills' : 'Claude 的软链接没建好（可能有同名的 Claude 专属 Skill）' }, s.claude ? '已共用' : 'Claude 还读不到'),
      h('button', { class: 'br-x', title: '从这个项目删掉', onclick: async () => { if (await ask(`从这个项目删掉固定做法「${s.name}」？`, '只删项目里的这份，电脑上别处的不受影响；删错了能找回（文件挪进了项目的 .volvox/已删除的Skill 文件夹）。', '删掉', true)) await this.act(path, { action: 'skill_del', name: s.name }); } }, '×')));
    if (!sk.length) sl.append(h('div', { class: 'br-empty' }, '还没有这个项目专属的固定做法。可以新建一个（写清什么时候用、怎么做），或者把电脑上已有的复制进来，各家 Agent 在这个项目里都会照着做。'));
    el.append(sl);
    el.append(h('div', { class: 'br-foot', title: '记忆写在项目文件夹的 AGENTS.md 里，固定做法（Skill）放在 .agents/skills' }, '只在这个项目里生效，不影响别的项目和全局设置。'));
  },
  row(path, e, kinds) {
    const when = new Date((e.t || 0) * 1000).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
    const txt = h('span', { class: 'br-t' }, e.text);
    const r = h('div', { class: 'br-row' + (e.done ? ' done' : '') },
      e.kind === 'todo' ? h('button', { class: 'br-ck', title: e.done ? '标回未完成' : '标记完成', onclick: () => this.act(path, { action: 'done', id: e.id, done: !e.done }) }, e.done ? '✓' : '') : h('i', { class: 'br-dot k-' + e.kind }),
      txt, h('em', {}, `${e.by || '?'} · ${when}`),
      h('span', { class: 'br-ops' },
        h('button', { onclick: () => {
          const ip = h('input', { class: 'br-in', value: e.text, maxlength: 300 });
          const save = async () => { const v = ip.value.trim(); if (v && v !== e.text) await this.act(path, { action: 'edit', id: e.id, text: v }); else this.paint(path); };
          ip.addEventListener('keydown', ev => { if (ev.key === 'Enter' && !ev.isComposing) save(); if (ev.key === 'Escape') this.paint(path); });
          ip.addEventListener('blur', save); txt.replaceWith(ip); ip.focus();
        } }, '改'),
        h('button', { onclick: async () => { if (await ask('删掉这条项目记忆？', '各家 Agent 以后都看不到这条了。', '删掉', true)) await this.act(path, { action: 'del', id: e.id }); } }, '删')));
    return r;
  },
  newSkill(path) {
    const name = h('input', { class: 'br-in', placeholder: '名字：小写字母和 -，例如 video-export' });
    const desc = h('input', { class: 'br-in', placeholder: '什么时候用：例如「导出成片时用：统一 1080p、检查响度」' });
    const body = h('textarea', { class: 'br-in br-ta', title: '以后想改：在项目的 .agents/skills 文件夹里', placeholder: '具体怎么做（步骤、注意事项、要用的文件）。可以先空着，以后再补。' });
    const box = h('div', { class: 'br-form' }, name, desc, body,
      h('div', { class: 'br-acts' }, h('button', { class: 'btn', onclick: async () => { if (await this.act(path, { action: 'skill_new', name: name.value.trim(), desc: desc.value.trim(), body: body.value })) toast('建好了：各家 Agent 在这个项目里遇到这类事会照着做'); } }, '创建'),
        h('button', { class: 'btn ghost', onclick: () => this.paint(path) }, '取消')));
    this.el.querySelector('.br-skills').before(box); name.focus();
  },
  async copySkill(path, anchor) {
    document.querySelector('.br-pop')?.remove();
    let all = [];
    try { all = (await api('/api/ws/brain-global')).skills; } catch (e) { return toast(e.message, 'err'); }
    const have = new Set((this.cache[path]?.skills || []).map(s => s.name));
    const q = h('input', { class: 'br-in', title: '这台电脑上各家 Agent 已经装好的 Skill（全局的）', placeholder: `搜电脑上已有的做法（共 ${all.length} 个）` });
    const lst = h('div', { class: 'br-pop-list' });
    const draw = () => { const k = q.value.trim().toLowerCase(); lst.innerHTML = '';
      for (const s of all.filter(s => !k || (s.name + s.desc).toLowerCase().includes(k)).slice(0, 60))
        lst.append(h('button', { class: 'br-pop-it', disabled: have.has(s.name), onclick: async () => { pop.remove(); if (await this.act(path, { action: 'skill_copy', src: s.path })) toast(`已把「${s.name}」复制进项目`); } },
          h('b', {}, s.name), h('em', {}, s.source), h('span', {}, have.has(s.name) ? '项目里已有' : s.desc))); };
    q.addEventListener('input', draw);
    const pop = h('div', { class: 'br-pop' }, q, lst); document.body.append(pop); draw();
    const r = anchor.getBoundingClientRect(); pop.style.top = Math.min(innerHeight - 440, r.bottom + 6) + 'px'; pop.style.left = Math.max(12, r.right - 420) + 'px';
    setTimeout(() => document.addEventListener('mousedown', function off(e) { if (!pop.contains(e.target)) { pop.remove(); document.removeEventListener('mousedown', off); } }), 0);
    q.focus();
  },
};
