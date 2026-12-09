/* Volvox · 派活（总调度方案 v2）的界面部分
 * Runs：对话里的派活卡（谁做的、换过谁、回执、改了哪些文件、并回 / 丢弃）和比稿对比卡。
 * Routing：设置里的分工表（顺序可改）、模式（省额度 / 均衡 / 极致质量）、Grok Bot 云端定时任务。
 * Fresh：什么时候该换新对话（原因写清楚）+ 一键交接（先写交接单，再开新对话接上）。
 */
'use strict';

const DISPATCH_AGENT = { claude: 'Claude', fable: 'Fable 5.2', codex: 'Codex', gemini: 'Gemini', grokbuild: 'Grok Build' };
const logoOf = a => logoImg(a === 'fable' ? 'claude' : a, 'logo sm');

/* ================= 派活卡 ================= */
const Runs = {
  cache: {}, logs: {}, open: new Set(),
  async load(terms) {
    const key = (terms || []).filter(Boolean).sort().join(',');
    if (!key) return [];
    const c = this.cache[key];
    if (c && Date.now() - c.at < 1800) return c.runs;
    try { this.cache[key] = { at: Date.now(), runs: (await api('/api/ws/dispatch/runs?terms=' + encodeURIComponent(key))).runs || [] }; }
    catch (e) { this.cache[key] = { at: Date.now(), runs: c?.runs || [] }; }
    return this.cache[key].runs;
  },
  sig(runs) { return (runs || []).map(r => [r.id, r.status, r.merged, r.discarded, (r.summary || '').length, r.agent]).join('|'); },
  dur(r) { const s = Math.round(((r.t1 || Date.now() / 1000) - r.t0)); return s < 60 ? s + ' 秒' : Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒'; },
  stName: { running: '在做', succeeded: '做完了', failed: '失败', timeout: '超时停下', cancelled: '已取消' },
  // 这一轮里的派活：普通的一张张卡，比稿的合成一张对比卡
  cards(runs, o) {
    const out = [], batches = {};
    for (const r of runs) { if (r.batch) (batches[r.batch] = batches[r.batch] || []).push(r); else out.push(this.card(r, o)); }
    for (const rs of Object.values(batches)) out.push(this.batch(rs, o));
    return out;
  },
  head(r) {
    return h('div', { class: 'dr-h' }, logoOf(r.agent), h('b', {}, (r.label ? r.label + ' · ' : '') + (DISPATCH_AGENT[r.agent] || r.agent)), h('em', {}, r.model && r.model !== '默认' ? r.model : ''),
      h('span', { class: 'dr-st ' + r.status }, r.status === 'running' ? h('i', { class: 'hub-dots' }, h('b'), h('b'), h('b')) : null, this.stName[r.status] || r.status),
      h('em', {}, this.dur(r)), r.tokens ? h('em', {}, fmtTok(r.tokens) + ' token') : null);
  },
  card(r, o) {
    const open = this.open.has(r.id);
    return h('div', { class: 'dr ' + r.status },
      h('div', { class: 'dr-top', onclick: () => { open ? this.open.delete(r.id) : this.open.add(r.id); o.repaint?.(true); } },
        h('span', { class: 'dr-tag' }, '派活'), this.head(r), h('span', { class: 'dr-t' }, (open ? '▾ ' : '▸ ') + (r.title || ''))),
      r.fallback?.length ? h('div', { class: 'dr-fb' }, '自动换过：' + r.fallback.map(f => `${DISPATCH_AGENT[f.agent] || f.agent}（${f.why}）`).join('；')) : null,
      r.summary ? h('div', { class: 'dr-sum' + (open ? ' open' : '') }, Chat.md(r.summary)) : r.error ? h('div', { class: 'dr-err' }, r.error) : null,
      this.files(r, o), this.actions(r, o),
      open ? this.detail(r, o) : null);
  },
  files(r, o) {
    if (!r.changed?.length) return null;
    return h('div', { class: 'chat-files' }, h('span', {}, r.worktree ? `在独立工作区改了 ${r.changed.length} 个文件` + (r.diff?.add != null ? `（+${r.diff.add} −${r.diff.del}）` : '') : r.out_dir ? `做出 ${r.changed.length} 个文件` : `改了 ${r.changed.length} 个文件`),
      ...r.changed.slice(0, 8).map(f => h('button', { class: 'chat-file', title: f, onclick: () => (r.worktree && !r.merged ? this.show(r, 'patch') : o.onFile ? o.onFile(f) : Peek.open(f)) }, base(f))),
      r.changed.length > 8 ? h('span', {}, `+${r.changed.length - 8}`) : null);
  },
  actions(r, o) {
    const b = (t, fn, cls = 'btn ghost', title = '') => h('button', { class: cls, title, onclick: e => { e.stopPropagation(); fn(); } }, t);
    const a = [];
    if (r.status === 'running') a.push(b('取消', () => this.act('cancel', r, o)));
    if (r.worktree && !r.merged && !r.discarded && r.status === 'succeeded' && r.changed?.length) {
      a.push(b('并回项目', () => this.act('merge', r, o), 'hc-go sm', '把独立工作区里的改动并进项目（有冲突时不动项目）'));
      a.push(b('看改动', () => this.show(r, 'patch')));
      a.push(b('丢弃', () => this.act('discard', r, o), 'btn ghost', '不要这份改动（独立工作区删掉，项目不受影响；删了这张卡上就不能再并回）'));
    }
    if (r.merged) a.push(h('em', { class: 'dr-ok' }, '✓ 已并回项目'));
    if (r.discarded) a.push(h('em', {}, '已丢弃'));
    if (r.out_dir) a.push(b('打开产出文件夹', () => native('reveal', { path: r.out_dir })));
    a.push(b('完整日志', () => this.show(r, 'log')));
    return h('div', { class: 'dr-a' }, ...a);
  },
  detail(r) {
    return h('div', { class: 'dr-d' },
      h('div', {}, h('b', {}, '要做的：'), r.title),
      r.acceptance?.length ? h('div', {}, h('b', {}, '怎样算完成：'), r.acceptance.join('；')) : null,
      h('div', {}, h('b', {}, '类型：'), r.task_type || '—', h('b', {}, '　候选顺序：'), (r.candidates || []).map(x => DISPATCH_AGENT[x] || x).join(' → ')),
      h('div', {}, h('b', {}, r.write ? '能改文件' : '只读'), r.worktree ? '　· 在独立工作区里做' : r.out_dir ? '　· 产出写到独立目录' : ''),
      h('button', { class: 'btn ghost', onclick: () => this.show(r, 'prompt') }, '看派出去的原话'));
  },
  batch(rs, o) {
    rs = rs.slice().sort((a, b) => (a.label || '').localeCompare(b.label || ''));
    const done = rs.every(r => r.status !== 'running');
    const chosen = rs.find(r => r.merged);
    return h('div', { class: 'dr-batch' },
      h('div', { class: 'dr-bh' }, h('span', { class: 'dr-tag' }, '比稿'), h('b', {}, `${rs.length} 家各做了一遍：${rs[0].title || ''}`),
        h('em', {}, chosen ? `已采用 ${chosen.label || DISPATCH_AGENT[chosen.agent]}` : done ? '都做完了，选一个' : '还有人在做')),
      h('div', { class: 'dr-cols', style: { '--n': rs.length } }, ...rs.map(r => h('div', { class: 'dr-col ' + r.status + (r.merged ? ' chosen' : '') },
        this.head(r),
        r.summary ? h('div', { class: 'dr-sum open' }, Chat.md(r.summary)) : r.error ? h('div', { class: 'dr-err' }, r.error) : h('div', { class: 'dr-wait' }, '在做…'),
        r.changed?.length ? h('div', { class: 'dr-mini' }, `${r.changed.length} 个文件` + (r.diff?.add != null ? ` · +${r.diff.add} −${r.diff.del}` : '')) : null,
        h('div', { class: 'dr-a' },
          r.status === 'succeeded' && !chosen && (r.worktree || r.out_dir) ? h('button', { class: 'hc-go sm', onclick: () => this.adopt(r, rs, o) }, '采用这个') : null,
          r.worktree ? h('button', { class: 'btn ghost', onclick: () => this.show(r, 'patch') }, '看改动') : null,
          r.out_dir ? h('button', { class: 'btn ghost', onclick: () => native('reveal', { path: r.out_dir }) }, '产出') : null,
          h('button', { class: 'btn ghost', onclick: () => this.show(r, 'log') }, '日志'))))),
      done && !chosen && rs.some(r => r.worktree && !r.discarded) ? h('div', { class: 'dr-a' }, h('button', { class: 'btn ghost', title: '几家的改动都丢弃（会先问你一句）', onclick: () => this.dropAll(rs, o) }, '都不要')) : null);
  },
  who(r) { return (r.label ? r.label + ' · ' : '') + (DISPATCH_AGENT[r.agent] || r.agent); },
  // 比稿「都不要」：以前点一下就把几家的独立工作区全删了，现在先说清丢的是谁的、丢了会怎样，默认停在「先留着」
  async dropAll(rs, o) {
    const left = rs.filter(r => r.worktree && !r.discarded);
    if (!left.length) return;
    if (!await ask(`${left.length} 家的改动都不要了？`, '这些改动只在它们各自的独立工作区里。丢弃会把下面几家的独立工作区一起删掉，项目本身不受影响。', '都丢弃', true,
      { safe: true, cancelText: '先留着', rows: left.map(r => [this.who(r), `${r.changed?.length || 0} 个文件`]), note: '删掉后 Volvox 只留一份补丁记录（「看改动」里还能看），不保证以后还能并回项目。拿不准就先留着。' })) return;
    let ok = 0;
    for (const r of left) if (await this.act('discard', r, o, true)) ok++;
    if (ok === left.length) toast(`${ok} 家的改动都丢弃了`, 'ok');
  },
  // 动手前问一句，文案照后台真实行为写（dispatch.py 的 cancel / merge / discard）：
  // 取消 = 停掉进程、不换别家接着做，已经改的东西留在原地（独立工作区 / 产出文件夹 / 直接在项目里改的就留在项目里）；
  // 并回 = 3 方合并写进项目（不提交、不暂存），后台没有撤回，并完独立工作区就删；丢弃 = 删独立工作区，只留补丁记录
  sure(action, r) {
    const who = this.who(r), n = r.changed?.length || 0;
    if (action === 'cancel') {
      const stop = '它会被停掉，不能接着做，也不会换别家重做。';
      if (r.worktree) return ask(`让 ${who} 停下这件活？`, stop, '停下它', true, { safe: true, cancelText: '让它继续做', note: '已经改的东西留在它的独立工作区里，不会进项目；取消以后这张卡上不能再「并回项目」。' });
      if (r.out_dir) return ask(`让 ${who} 停下这件活？`, stop, '停下它', true, { safe: true, cancelText: '让它继续做', note: '已经做出来的文件留在它的产出文件夹里。' });
      if (r.write) return ask(`让 ${who} 停下这件活？`, stop, '停下它', true, { safe: true, cancelText: '让它继续做', rows: [[r.project, '它直接在这个项目里改']], note: '已经改了的文件会留在项目里，Volvox 不会自动改回去。' });
      return ask(`让 ${who} 停下这件活？`, stop, '停下它', true, { safe: true, cancelText: '让它继续做', note: '这件活是只读的，不会留下改动。' });
    }
    if (action === 'merge') return ask(`把 ${who} 的改动并回项目？`, `会把它在独立工作区里改的 ${n} 个文件写进项目。不提交，也不放进 git 暂存区；和项目现在的内容有冲突时整份不动。`, '并回项目', false,
      { safe: true, cancelText: '先不并', rows: [[r.git_top || r.project, '改动会写进这里']], note: '并回之后 Volvox 没有「撤回」，它的独立工作区也会删掉。拿不准就先点「看改动」。' });
    return ask('丢弃这份改动？', `${who} 改的 ${n} 个文件只在它的独立工作区里。丢弃会把独立工作区删掉，项目本身不受影响。`, '丢弃', true, { safe: true, cancelText: '先留着', note: '删掉后这张卡上就不能再并回项目了。' });
  },
  async adopt(r, rs, o) {
    // 独立工作区里一个改动都没统计到（产出多半写在 .gitignore 忽略的目录里，git 看不见）：
    // 不能走「并回 + 删掉其他几版」——会并回 0 个文件，再把别的工作区连同它们的产出一起删掉
    if (r.worktree && !r.changed?.length) {
      native('reveal', { path: r.worktree });
      toast(`${r.label || DISPATCH_AGENT[r.agent]} 这一版在独立工作区里没统计到改动（产出多半在 .gitignore 忽略的目录里），没法自动并回：已打开它的工作区文件夹，把要的文件放进项目；其他几版都没动`, 'err');
      return;
    }
    if (r.worktree) {
      if (!await ask(`采用 ${r.label || DISPATCH_AGENT[r.agent]} 的这一版？`, '它的改动会并进项目；其他几版的独立工作区会删掉（项目不受影响）。', '采用')) return;
      if (await this.act('merge', r, o, false, true) === false) return;   // 上面已经问过了，不再问第二遍
      for (const x of rs) if (x !== r && x.worktree && !x.discarded) await this.act('discard', x, o, true);
    } else { native('reveal', { path: r.out_dir }); toast('这一版的产出在打开的文件夹里，挑好的放进项目', 'ok'); }
  },
  async act(action, r, o, quiet, asked) {
    if (!quiet && !asked && !await this.sure(action, r)) return false;
    try {
      await api('/api/ws/dispatch', { action, id: r.id });
      if (!quiet) toast({ merge: '已并回项目（没有放进 git 暂存区）', discard: '已丢弃', cancel: '已取消' }[action], 'ok');
    } catch (e) { toast(e.message, 'err'); return false; }
    this.cache = {}; o?.repaint?.(true);
    return true;
  },
  async show(r, kind) {
    let text = '';
    try { text = (await api(`/api/ws/dispatch/log?id=${r.id}&kind=${kind}`)).text; } catch (e) { text = e.message; }
    const ov = $('#overlay');
    ov.classList.add('on');
    ov.replaceChildren(h('div', { class: 'q-box dr-log' },
      h('div', { class: 'cp-h' }, h('b', {}, { log: '完整日志', patch: '改动（补丁）', prompt: '派出去的原话' }[kind]), h('span', {}, `${DISPATCH_AGENT[r.agent] || r.agent} · ${r.id}`)),
      h('pre', { class: 'dr-pre' + (kind === 'patch' ? ' patch' : '') }, ...(kind === 'patch' ? text.split('\n').map(l => h('span', { class: l.startsWith('+') && !l.startsWith('+++') ? 'add' : l.startsWith('-') && !l.startsWith('---') ? 'del' : '' }, l + '\n')) : [text])),
      h('div', { class: 'q-foot' }, h('button', { class: 'btn ghost', onclick: () => Chat.copy(text) }, '复制'), h('span', { style: { flex: 1 } }), h('button', { class: 'btn', onclick: () => ov.classList.remove('on') }, '关闭'))),
      h('div', { class: 'q-bg', onclick: () => ov.classList.remove('on') }));
  },
};

/* ================= 分工表 ================= */
const Routing = {
  async open() {
    let d;
    try { d = await api('/api/ws/dispatch/config'); } catch (e) { toast('读不到分工表：' + e.message, 'err'); return; }
    let st = null;
    try { st = await api('/api/ws/dispatch/agents'); } catch (e) {}
    const cfg = JSON.parse(JSON.stringify(d.config));
    const agents = Object.keys(d.agents);
    const lv = Object.fromEntries((st?.agents || []).map(a => [a.id, a]));
    const ov = $('#overlay');
    ov.classList.add('on');
    const modeDesc = { eco: '只在绿灯的家里挑；Fable 只留给最难的活；不比稿', balanced: '按长板派活，黄灯的只留给它不可替代的活；重要成果换一家复核', quality: '黄灯也照用；核心任务两家比稿；Fable 黄灯也优先用' };
    // ask() 用的是同一个浮层，问完浮层就空了：把分工表重新画回来（没保存的修改都在 cfg 里，不会丢）
    const back = () => { ov.classList.add('on'); draw(); };
    const draw = () => ov.replaceChildren(h('div', { class: 'q-box st rt' },
      h('div', { class: 'cp-h' }, h('b', {}, '总调度 · 分工表'), h('span', {}, '派活时 Volvox 按这张表 + 各家实时额度挑人；限流、额度用完、崩溃会自动换下一家')),
      h('div', { class: 'st-sec' }, h('div', { class: 'st-h' }, h('b', {}, '各家现在'), h('em', {}, '绿 >30% · 黄 15–30% · 红 <15%（Fable 5.2 是 Claude 包月里单独的一份周额度）')),
        h('div', { class: 'rt-lv' }, ...agents.map(a => h('span', { class: 'rt-a ' + (lv[a]?.level || 'unknown') }, logoOf(a), DISPATCH_AGENT[a], h('em', {}, lv[a]?.remaining_pct != null ? `剩 ${lv[a].remaining_pct}%` : '—'))))),
      h('div', { class: 'st-sec' }, h('div', { class: 'st-h' }, h('b', {}, '模式'), h('em', {}, modeDesc[cfg.mode])),
        h('div', { class: 'ph-seg rt-mode' }, ...Object.entries(d.modes).map(([k, n]) => h('button', { class: cfg.mode === k ? 'on' : '', onclick: () => { cfg.mode = k; draw(); } }, n)))),
      h('div', { class: 'st-sec' }, h('div', { class: 'st-h' }, h('b', {}, '谁擅长什么'), h('em', {}, '每一行：首选 → 备选；模型两三个月一换代，觉得不对就改')),
        h('div', { class: 'rt-tbl' }, ...cfg.types.map(t => h('div', { class: 'rt-row' }, h('span', { class: 'rt-n' }, t.name),
          ...[0, 1, 2].map(i => h('select', { onchange: e => { const v = e.target.value; const o = t.order.slice(); o[i] = v; t.order = o.filter((x, j) => x && o.indexOf(x) === j); draw(); } },
            h('option', { value: '' }, i ? '—' : '（必选）'), ...agents.map(a => h('option', { value: a, selected: t.order[i] === a }, DISPATCH_AGENT[a])))))))),
      h('div', { class: 'st-sec' }, h('div', { class: 'st-h' }, h('b', {}, 'Grok Bot 云端定时任务'), h('em', {}, '在 Grok Bot 里建好一个 Routine 并打开「外部触发」，把地址和密钥填这里；总调度就能触发它（Mac 合盖也能跑，结果留在 Grok Bot 里）')),
        ...cfg.cloud.map((r, i) => h('div', { class: 'rt-cloud' },
          h('input', { class: 'np-input', placeholder: '名字（如：每日 X 话题巡检）', value: r.name, oninput: e => { r.name = e.target.value; } }),
          h('input', { class: 'np-input', placeholder: 'https://… 触发地址', value: r.url, oninput: e => { r.url = e.target.value; } }),
          h('input', { class: 'np-input', type: 'password', placeholder: '密钥（Bearer，可空）', value: r.key, oninput: e => { r.key = e.target.value; } }),
          h('input', { class: 'np-input', type: 'password', placeholder: '签名密钥 whsec_…（可空）', value: r.secret, oninput: e => { r.secret = e.target.value; } }),
          h('input', { class: 'np-input', placeholder: '它做什么（给总调度看）；会不会扣储值', value: r.note || '', oninput: e => { r.note = e.target.value; } }),
          h('button', { class: 'ph-btn', onclick: async () => {
            // 空行直接去掉；填过东西的先问一句（密钥去掉并保存后，这里找不回）
            if ((r.name || r.url || r.key || r.secret || r.note) && !await ask(`去掉云端任务「${r.name || r.url || '还没起名字'}」？`, '这一行填的名字、触发地址和密钥会从分工表里去掉：点「保存」后生效，点「取消」就当没去掉。\n保存之后总调度就触发不了它，密钥在 Volvox 里也找不回来，要用得去 Grok Bot 里重新复制。Grok Bot 里的 Routine 本身不受影响。', '去掉', true, { safe: true, cancelText: '先留着' })) return back();
            cfg.cloud.splice(i, 1); back();
          } }, '去掉'))),
        h('div', { class: 'su-row' }, h('button', { class: 'btn', onclick: () => { cfg.cloud.push({ name: '', url: '', key: '', secret: '', note: '' }); draw(); } }, '＋ 添加云端任务'),
          h('button', { class: 'btn ghost', onclick: () => native('openURL', { url: 'grokbot://' }) }, '打开 Grok Bot'))),
      h('div', { class: 'q-foot' }, h('button', { class: 'btn ghost', onclick: async () => { if (await ask('恢复默认分工表？', '「谁擅长什么」回到 Volvox 的默认顺序（模式和云端任务不变）。', '恢复默认')) { try { cfg.types = (await api('/api/ws/dispatch', { action: 'config', config: { mode: d.config.mode, cloud: d.config.cloud, types: [] } })).config.types; } catch (e) { toast('没恢复成：' + e.message, 'err'); } } back(); } }, '恢复默认'),   // 只动「谁擅长什么」：模式和云端任务按已保存的原样送回去，这个弹窗里还没保存的修改留着等你点「保存」
        h('span', { style: { flex: 1 } }), h('button', { class: 'btn ghost', onclick: () => ov.classList.remove('on') }, '取消'),
        h('button', { class: 'btn', onclick: async () => {
          try { await api('/api/ws/dispatch', { action: 'config', config: cfg }); toast('分工表存好了：下次派活就按这个', 'ok'); ov.classList.remove('on'); }
          catch (e) { toast('没存上：' + e.message, 'err'); }
        } }, '保存'))),
      h('div', { class: 'q-bg', onclick: () => ov.classList.remove('on') }));
    draw();
  },
};

/* ================= 什么时候换新对话 + 一键交接 ================= */
const Fresh = {
  busy: {},
  // 该不该换：原因写清楚（空数组 = 不用换）
  // 按「正在看的这一段」算（同一个任务名下可能挂着好几段对话）
  ctxOf(term) { return term?.session_id ? S.ctx?.[tidOf(term)] || null : null; },
  reasons(t, hub, compacts, term) {
    if (!t) return [];
    const c = term ? this.ctxOf(term) : TM.context(t);
    const out = [];
    const at = hub ? 45 : 60;
    if (c?.pct >= at) out.push(`上下文已用 ${c.pct}%`);
    if (compacts >= 2) out.push(`已经自动压缩过 ${compacts} 次（细节在变少）`);
    const days = (Date.now() / 1000 - (t.created || Date.now() / 1000)) / 86400;
    if (days >= 3 && (c?.pct || 0) >= 25) out.push(`开了 ${Math.floor(days)} 天`);
    return out;
  },
  banner(act, compacts) {
    const rs = this.reasons(act.t, act.hub, compacts, act.term);
    if (!rs.length || !act.t) return null;
    const running = this.busy[act.t.key];
    return h('div', { class: 'chat-fresh' },
      h('span', {}, h('b', {}, '建议换新对话：'), rs.join('；')),
      h('button', { class: 'hc-go sm', disabled: !!running, title: '先让它把交接单写进文件，再开一段新对话接上；旧对话留着', onclick: () => this.start(act) }, running ? '正在交接…' : '换新对话'));
  },
  async start(act, auto) {
    const t = act.t;
    if (!t || this.busy[t.key]) return;
    const term = act.term?.alive ? act.term : (act.hub ? Chat.liveTerm(t) : null);   // 让正在看的这一段写交接单，别找错终端
    if (!term) { toast('这一段的终端没开着：在下面说一句接上后再换', 'err'); return; }
    if (!auto && !await ask('换新对话？',
      '会带过去：进度.md、项目大脑、交接单、改过的文件。\n不会带过去：没写进文件的讨论细节——所以先让它把交接单写下来（大约一分钟）。\n旧对话留着，随时能看、能接着聊。', '换新对话')) return;
    const proj = act.project || t.project;
    const path = `${proj}/.volvox/handoff/${t.key.replace(/[^\w-]/g, '_')}-${(d => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`)(new Date())}.md`;
    this.busy[t.key] = true; act.repaint?.(true);
    toast(auto ? '总调度对话用得比较满了：正在写交接单，写完自动换新对话' : '正在让它写交接单…', 'ok');
    try {
      await Chat.deliver(t, `（Volvox：要换新对话了）请把这段对话的交接单写到 ${path}（新建这个文件），用这几个小标题：## 目标 / ## 已定的事 / ## 做了什么（带文件路径）/ ## 没做完的 / ## 踩过的坑 / ## 用户的偏好。只写结论，不写过程。同时更新项目的 进度.md（如果有）。写完只回复「交接单写好了」。`, { term });
      const t0 = Date.now();
      let ok = false;
      while (Date.now() - t0 < 8 * 60 * 1000) {
        await new Promise(r => setTimeout(r, 4000));
        const tt = S.terms.find(x => x.id === term.id);
        let exists = false;
        try { exists = !!(await api('/api/ws/text?limit=200&path=' + encodeURIComponent(path))).text; } catch (e) {}
        if (exists && termStatus(tt).cls === 'idle') { ok = true; break; }
      }
      if (!ok) throw new Error('等了 8 分钟交接单还没写好，先不换（可以在终端里看看它在做什么）');
      if (act.hub) {
        const ag = term.agent;   // 写交接单的这 8 分钟里你可能换了总调度：按原来那家处理
        t.done = true;
        if ((S.hubs || {})[ag] === t.key) delete S.hubs[ag];
        save();
        for (const id of t.terms) { try { await termApi(`/api/terms/${id}/kill`, {}); } catch (e) {} }   // 旧的那段结束掉（不然程序模式的进程要等闲置 20 分钟才停）
        const msg = `（接着上一段总调度对话）交接单在 ${path}，先读它，再接着工作；读完用两三句话说现状。`;
        if (Overview.hubAgent() === ag) await Hub.send(msg);
        else { native('copy', { text: msg }); toast(`${AGENTS[ag]?.name || ag} 的总调度换好新对话了；你现在看的是别家，接力那句已复制，切回去发给它就行`, 'ok'); }
      } else {
        const nt = await createTerm(term.agent, { project: t.project, title: t.title, kind: term.kind });   // 程序模式的对话换新也还是程序模式
        t.terms.push(nt.id);
        (t.handoffs = t.handoffs || []).push({ t: Date.now() / 1000, from: term.agent, to: term.agent, term: nt.id, fresh: true });
        const w = W(), pid = act.paneId && w?.panes[act.paneId];
        if (pid?.kind === 'term') { pid.tabs = [...new Set([...(pid.tabs || [pid.term]), nt.id])]; pid.term = nt.id; pid.summary = true; }
        save(); render(); renderTaskSide(true); renderWsbar(); Dispatch.render();
        await typeInto(nt.id, `（Volvox 交接单：接着这个任务的上一段对话）交接单在 ${path}。先读它和项目里的 进度.md，用两三句话说你理解的现状和下一步，然后等我说话。`);
      }
      toast('已经换成新对话：交接单在 .volvox/handoff/ 里，旧对话留在标签里', 'ok');
    } catch (e) { toast('没换成：' + e.message, 'err'); }
    this.busy[t.key] = false; act.repaint?.(true);
  },
  // 总调度：到点（45%）且空闲时自动换
  autoHub(act, compacts) {
    const t = act.t;
    if (!t || t.autoFresh || this.busy[t.key] || Hub.sending || !termUp()) return;
    const term = act.term || Chat.liveTerm(t), c = this.ctxOf(term) || TM.context(t);
    if (!(c?.pct >= 45) || !term || termStatus(term).cls !== 'idle') return;
    t.autoFresh = Date.now(); save();
    this.start(act, true);
  },
};
