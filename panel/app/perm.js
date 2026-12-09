/* Volvox · 对话的权限档 / 先出方案 / 审批选项 / 「/」命令（12-05，调研：设计评审/对话模式与权限/调研.md）
 *
 * 权限档（开终端时变成各家的启动参数，见 agentterm.perm_flag）：
 *   只看不改 · 每步问我 · 改文件不问 · 自动判断（默认）· 全部放行
 * 对话中途换档：等它这一步做完 → 结束终端 → 带着新参数接回原对话（几秒钟）。
 * 「先出方案」：这一句前面加 /plan，四家都认；它写完方案会停下来等你确认。
 * 审批：终端守护进程从屏幕上读出这一组选项（agentterm.prompt_options），这里翻成中文按钮，按方向键 + 回车选。
 */
'use strict';

const PERM = {
  LIST: [
    { id: 'read', name: '只看不改', desc: '只读文件、查资料，不改任何文件，不跑会改东西的命令' },
    { id: 'ask', name: '每步问我', desc: '改文件、跑命令之前都先问你' },
    { id: 'edits', name: '改文件不问', desc: '项目里的文件直接改；跑命令还会先问你' },
    { id: 'auto', name: '自动判断', desc: '大多数操作直接做；有风险的（删东西、推代码、往外发数据）会拦下来' },
    { id: 'full', name: '全部放行', desc: '什么都不问，直接做。只在你完全信得过这个任务时用' },
  ],
  // 各家实测能做到的档（12-05 在 claude 2.1.337 / codex 0.174 / agy 1.5.25 / grok 1.0.104 上试过）
  SUPPORT: {
    claude: ['read', 'ask', 'edits', 'auto', 'full'],
    codex: ['read', 'ask', 'edits', 'auto', 'full'],
    gemini: ['edits', 'auto', 'full'],
    grokbuild: ['read', 'ask', 'auto', 'full'],
  },
  supports(a) { return this.SUPPORT[a] || []; },
  name(id) { return this.LIST.find(x => x.id === id)?.name || ''; },
  // 新对话默认用哪档：用户在这一家上次选的，没选过就是「自动判断」
  def(a) { const v = S.perms?.[a] || 'auto'; return this.supports(a).includes(v) ? v : 'auto'; },
  // 一个终端现在是哪档：屏幕底部读出来的（终端里按 Shift+Tab 换过也算）优先，其次是开的时候定的
  now(term) {
    if (!term) return null;
    const live = term.alive ? term.status?.mode : null;
    return live || term.perm || null;
  },

  /* ---------- 输入框旁边的两个开关 ---------- */
  // getAgent()：这段对话是哪家；getTerm()：已经开着的终端（新对话时为空）；key：先出方案开关记在哪
  controls(getAgent, getTerm, key) {
    const a = getAgent();
    if (!this.supports(a).length) return [];
    const term = getTerm();
    const cur = term ? this.now(term) : this.def(a);
    const planOn = !!this.plan[key];
    const goal = term?.alive ? term.status?.goal : null;
    return [
      h('button', { class: 'perm-chip' + (cur === 'full' ? ' danger' : cur === 'plan' ? ' plan' : ''), title: '这段对话的权限：动手前问不问你、能改什么（点一下换）',
        onclick: e => this.menu(e.currentTarget, getAgent, getTerm) },
        icon('lock'), h('span', {}, cur === 'plan' ? '在出方案' : cur ? this.name(cur) : '权限：原设置'),
        h('i', { class: 'perm-caret' }, '▾')),
      ...this.mxChips(a, term, key),
      h('button', { class: 'perm-chip plan-tog' + (planOn ? ' on' : ''), title: '打开后，下一句先让它出方案、等你确认再动手（只管下一句）',
        onclick: () => { this.plan[key] = !planOn; this.repaint(); } }, planOn ? '✓ 先出方案' : '先出方案'),
      goal ? h('span', { class: 'perm-goal' + (goal === 'paused' ? ' paused' : ''), title: '它在追一个目标：每轮结束后检查目标达成没有，没达成就接着做' },
        goal === 'paused' ? '目标已暂停' : '◎ 在追目标',
        h('button', { onclick: () => this.cmd(term, '/goal clear') }, '停掉'),
        term.agent === 'codex' && goal === 'active' ? h('button', { onclick: () => this.cmd(term, '/goal pause') }, '暂停') : null,
        term.agent === 'codex' && goal === 'paused' ? h('button', { onclick: () => this.cmd(term, '/goal resume') }, '继续') : null) : null,
    ];
  },
  plan: {},
  // 放进输入框那一排的容器：自己按状态重画（权限档、开关、目标进度变了才重画）
  mount(getAgent, getTerm, key) {
    const el = h('span', { class: 'perm-ctl' });
    el._r = force => {
      if (!el.isConnected && el._sig !== undefined) return;
      const a = getAgent(), term = getTerm();
      const sig = JSON.stringify([a, term?.id, term?.alive, this.now(term), term?.status?.goal, this.plan[key], S.perms?.[a], term?.effort, term?.fast, S.fast?.[a], term?.pc, S.pc?.[a], term?.model, this.preGet(key, 'model', a), this.preGet(key, 'effort', a), S.termFeatures?.length]);
      if (!force && el._sig === sig) return;
      el._sig = sig;
      el.replaceChildren(...this.controls(getAgent, getTerm, key));
    };
    el._r(true);
    return el;
  },
  refresh(force) { document.querySelectorAll('.perm-ctl').forEach(el => { try { el._r?.(force); } catch (e) {} }); },
  repaint() { this.refresh(true); },
  // 发出去之前：开着「先出方案」就在这一句前面加 /plan，然后关掉开关
  wrap(text, key) {
    if (!this.plan[key] || !text || /^\s*!/.test(text)) return text;   // ! 开头是终端命令，前面不能加 /plan
    this.plan[key] = false;
    setTimeout(() => this.repaint(), 0);
    return /^\/plan\b/.test(text) ? text : '/plan ' + text;
  },
  async cmd(term, text) {
    if (!term?.alive) { toast('终端没开着', 'err'); return; }
    try { await typeInto(term.id, text); } catch (e) { toast('没发出去：' + e.message, 'err'); }
  },

  menu(anchor, getAgent, getTerm) {
    $('#perm-menu')?.remove();
    const a = getAgent(), t0 = getTerm(), term = t0 ? (S.terms.find(x => x.id === t0.id) || t0) : null, cur = term ? this.now(term) : this.def(a);
    const r = anchor.getBoundingClientRect();
    const sup = this.supports(a);
    const m = h('div', { id: 'perm-menu', class: 'perm-menu', style: { left: Math.max(8, Math.min(r.left, innerWidth - 340)) + 'px', bottom: (innerHeight - r.top + 6) + 'px' }, onclick: e => e.stopPropagation() },
      h('div', { class: 'perm-menu-h' }, term ? `这段对话的权限（${AGENTS[a].name}）` : `新对话用哪档（${AGENTS[a].name}，以后默认也用这档）`),
      ...this.LIST.map(p => {
        const ok = sup.includes(p.id);
        return h('button', { class: 'perm-opt' + (p.id === cur ? ' on' : '') + (p.id === 'full' ? ' danger' : ''), disabled: !ok,
          onclick: async () => { m.remove(); await this.pick(a, term, p.id); } },
          h('b', {}, (p.id === cur ? '● ' : '') + p.name + (p.id === 'auto' ? '（推荐）' : '')),
          h('em', {}, ok ? p.desc : `${AGENTS[a].name} 没有这一档`));
      }),
      ...this.extraMenu(a, term, () => m),
      h('div', { class: 'perm-menu-f' }, term ? '换档会把它停下、带着新设置接回原对话（几秒钟，聊过的都在）。' : '除「全部放行」外，删文件前都会先问你。',
        h('button', { class: 'perm-rules-link', onclick: () => { m.remove(); this.rules(term?.cwd || S.project); } }, '看「以后都不问」的规则 →')));
    document.body.append(m);
    setTimeout(() => document.addEventListener('click', () => m.remove(), { once: true }), 0);
  },
  // 权限菜单下半截：操作电脑（它本身就是权限）。思考强度、快速档在旁边的模型 / 思考按钮里
  extraMenu(a, term, getM) {
    const out = [];
    const pcOk = a === 'claude' || a === 'codex', pcCur = term ? (term.pc ?? null) : (S.pc?.[a] ?? null);
    out.push(h('div', { class: 'perm-menu-h sub' }, '操作电脑（看屏幕、点鼠标、打字）'),
      pcOk ? h('div', { class: 'perm-row' }, ...[[null, '跟它自己的设置'], [true, '允许'], [false, '不允许']].map(([v, name]) =>
        h('button', { class: 'perm-pill' + (v === pcCur ? ' on' : ''), onclick: async () => {
          getM().remove(); if (v === pcCur) return;
          if (v === true && !await ask('允许它操作电脑？', `${AGENTS[a].name} 可以看你的屏幕、点鼠标、在别的 App 里打字。每个 App 第一次用时会问你（卡片上点允许 / 拒绝）。` + (a === 'claude' ? '\nClaude 第一次用要先在它的终端里输入 /mcp，选 computer-use → Enable（只要一次）；还要在「系统设置 → 隐私与安全性」里给终端「屏幕录制」和「辅助功能」权限。' : '\n还要在「系统设置 → 隐私与安全性」里给 Codex 的电脑操作程序「屏幕录制」和「辅助功能」权限（第一次用时系统会弹）。'), '允许')) return;
          if (!term) { (S.pc = S.pc || {})[a] = v; save(); this.repaint(); toast(`${AGENTS[a].name} 的新对话：操作电脑${v === null ? '跟它自己的设置' : v ? '允许' : '不允许'}`, 'ok'); return; }
          await this.switchTerm(term, { pc: v });
        } }, name)))
        : h('div', { class: 'perm-none' }, `${AGENTS[a].name} 的命令行不能操作电脑`));
    return out;
  },

  /* ---------- 模型 / 思考强度（12-06 从顶栏挪进输入框：新对话、聊到一半都能换） ---------- */
  // 新对话的选择记在哪：直接聊、总调度各记各的；任务页没有「新对话」，只改开着的那段
  PRE: { direct: ['chatModels', 'chatEfforts'], hub: ['hubModels', 'hubEfforts'] },
  preGet(key, what, a) { const k = this.PRE[key]?.[what === 'model' ? 0 : 1]; return k ? (S[k]?.[a] || '') : ''; },
  preSet(key, what, a, v) { const k = this.PRE[key]?.[what === 'model' ? 0 : 1]; if (!k) return false; (S[k] = S[k] || {})[a] = v; save(); return true; },
  // 聊到一半能不能换模型（接回原对话时带上新模型；12-06 四家实测）
  MODEL_LIVE: { claude: true, codex: true, gemini: true, grokbuild: true },
  curModel(a, term, key) { return term ? (term.model || '') : this.preGet(key, 'model', a); },
  curEffort(a, term, key) { return term ? (term.effort || '') : this.preGet(key, 'effort', a); },
  defName(a) { const d = modelOptions(a).find(m => m[0] === '')?.[1] || '默认'; return d.replace(/^默认（(.*)）$/, '$1'); },
  mxChips(a, term, key) {
    if (typeof canModel !== 'function') return [];
    const out = [], m = this.curModel(a, term, key), e = this.curEffort(a, term, key);
    const fastOn = term ? !!term.fast : !!S.fast?.[a];
    if (canModel(a)) out.push(h('button', { class: 'perm-chip mx-model', title: '用哪个模型、要不要快速档（点一下换）', onclick: ev => this.modelMenu(ev.currentTarget, a, term, key) },
      h('span', {}, m ? modelName(a, m) : this.defName(a)), fastOn ? h('b', { class: 'perm-fast', title: '快速档开着：更快，额度用得也更快' }, '快') : null, h('i', { class: 'perm-caret' }, '▾')));
    if (canEffort(a)) out.push(h('button', { class: 'perm-chip mx-effort', title: '思考强度：越高想得越久、越仔细（点一下换）', onclick: ev => this.effortMenu(ev.currentTarget, a, term, key) },
      h('span', {}, '思考 · ' + (EFFORT_NAME[e || EFFORT_DEFAULT[a]] || e || '默认').replace(/（.*）/, '')), h('i', { class: 'perm-caret' }, '▾')));
    return out;
  },
  popup(anchor, ...kids) {
    $('#perm-menu')?.remove();
    const r = anchor.getBoundingClientRect();
    const m = h('div', { id: 'perm-menu', class: 'perm-menu', style: { left: Math.max(8, Math.min(r.left, innerWidth - 340)) + 'px', bottom: (innerHeight - r.top + 6) + 'px' }, onclick: e => e.stopPropagation() }, ...kids);
    document.body.append(m);
    setTimeout(() => document.addEventListener('click', () => m.remove(), { once: true }), 0);
    return m;
  },
  fresh(term) { return term ? (S.terms.find(x => x.id === term.id) || term) : null; },
  modelMenu(anchor, a, t0, key) {
    const term = this.fresh(t0), cur = this.curModel(a, term, key);
    const live = !term || this.MODEL_LIVE[a];
    let m;
    const pick = async id => {
      m.remove(); if (id === cur) return;
      // 换了模型、原来的思考强度新模型不支持：回到默认
      const e = this.curEffort(a, term, key), effOk = !e || !canEffort(a) || effortOptions(a, id).includes(e);
      if (!term) {
        if (!this.preSet(key, 'model', a, id)) return;
        if (!effOk) this.preSet(key, 'effort', a, '');
        this.repaint(); toast(`${AGENTS[a].name} 的新对话用 ${id ? modelName(a, id) : this.defName(a)}`, 'ok'); return;
      }
      await this.switchTerm(term, effOk ? { model: id } : { model: id, effort: '' });
    };
    const fastOk = a === 'codex', fastOn = term ? !!term.fast : !!S.fast?.[a];
    m = this.popup(anchor,
      h('div', { class: 'perm-menu-h' }, term ? `这段对话用的模型（${AGENTS[a].name}）` : `新对话用哪个模型（${AGENTS[a].name}，以后默认也用这个）`),
      ...modelOptions(a).map(([id, name, tip]) => h('button', { class: 'perm-opt' + (id === cur ? ' on' : ''), disabled: !live,
        onclick: () => pick(id) }, h('b', {}, (id === cur ? '● ' : '') + name), tip ? h('em', {}, tip) : null)),
      a === 'gemini' ? null : h('div', { class: 'perm-menu-h sub' }, '快速档'),
      a === 'gemini' ? null : h('button', { class: 'perm-opt' + (fastOn ? ' on' : ''), disabled: !fastOk, onclick: async () => {
        m.remove();
        if (!term) { (S.fast = S.fast || {})[a] = !fastOn; save(); this.repaint(); toast(`${AGENTS[a].name} 的新对话${!fastOn ? '开' : '关'}快速档`, 'ok'); return; }
        await this.switchTerm(term, { fast: !fastOn });
      } }, h('b', {}, (fastOn ? '● 开着' : '关着') + (fastOk ? (fastOn ? '（点一下关掉）' : '（点一下打开）') : '')),
        h('em', {}, fastOk ? '快约 1.5 倍，额度用得也更快' : a === 'claude' ? 'Claude 的快速模式要另外买用量额度，这里不开' : a === 'grokbuild' ? 'Grok 的快速版是另一个模型：在上面选「Grok 4.7 Build Fast」' : `${AGENTS[a].name} 没有快速档`)),
      h('div', { class: 'perm-menu-f' }, term ? (live ? '换模型会把它停下、带着新模型接回原对话（几秒钟，聊过的都在）。' : `${AGENTS[a].name} 聊到一半换不了模型：点「新对话」重新选`) : '说第一句话时按这里选的开。'));
  },
  effortMenu(anchor, a, t0, key) {
    const term = this.fresh(t0), cur = this.curEffort(a, term, key);
    const opts = effortOptions(a, this.curModel(a, term, key));
    let m;
    m = this.popup(anchor,
      h('div', { class: 'perm-menu-h' }, term ? `这段对话的思考强度（${AGENTS[a].name}）` : `新对话的思考强度（${AGENTS[a].name}）`),
      ...[['', `默认（${EFFORT_NAME[EFFORT_DEFAULT[a]] || '高'}）`, '它自己的默认'], ...opts.map(e => [e, EFFORT_NAME[e] || e, { low: '简单的小事，回得最快', medium: '一般的事', high: '大多数事情', xhigh: '难一点、要想清楚的事', max: '最难的事，想得最久、额度用得最多', ultra: '' }[e] || ''])].map(([id, name, tip]) =>
        h('button', { class: 'perm-opt' + (id === cur ? ' on' : ''), onclick: async () => {
          m.remove(); if (id === cur) return;
          if (!term) { if (this.preSet(key, 'effort', a, id)) { this.repaint(); toast(`${AGENTS[a].name} 的新对话：思考${id ? EFFORT_NAME[id] || id : '默认'}`, 'ok'); } return; }
          await this.switchTerm(term, { effort: id });
        } }, h('b', {}, (id === cur ? '● ' : '') + name), tip ? h('em', {}, tip) : null)),
      h('div', { class: 'perm-menu-f' }, term ? '换思考强度会把它停下、带着新设置接回原对话（几秒钟，聊过的都在）。' : '说第一句话时按这里选的开。'));
  },
  async pick(a, term, id) {
    if (id === 'full' && !await ask('全部放行？', `${AGENTS[a].name} 之后做任何事都不会再问你：改文件、删文件、跑命令、联网都直接做。\n只在你完全信得过这个任务时选；随时可以换回「自动判断」。`, '全部放行', true, { safe: true, cancelText: '先不用' })) return;
    if (!term) { (S.perms = S.perms || {})[a] = id; save(); this.repaint(); toast(`${AGENTS[a].name} 的新对话会用「${this.name(id)}」`, 'ok'); return; }
    await this.switchTerm(term, { perm: id });
  },
  // 已经开着的对话换档：停下 → 带着新参数接回原对话
  async switchTerm(term, ch) {
    if (typeof ch === 'string') ch = { perm: ch };
    const what = ch.perm ? `「${this.name(ch.perm)}」` : 'model' in ch ? `模型「${ch.model ? modelName(term.agent, ch.model) : this.defName(term.agent)}」` : 'pc' in ch ? `操作电脑「${ch.pc === null ? '跟它自己的设置' : ch.pc ? '允许' : '不允许'}」` : 'effort' in ch ? `思考强度「${ch.effort ? (EFFORT_NAME[ch.effort] || ch.effort) : '默认'}」` : ch.fast ? '快速档' : '普通速度';
    term = S.terms.find(x => x.id === term.id) || term;   // 按钮画出来时记下的可能是旧状态：用最新的
    const st = termStatus(term);
    if (term.alive && (st.cls === 'run' || TYPING[term.id] > 0)) { toast('它正在干活：等这一步做完再换（或者先在对话里让它停下）', 'err'); return; }
    if (term.alive && st.cls === 'wait') { toast('它在等你批准一步操作：先答完再换', 'err'); return; }
    toast(`换成${what}：接回原对话，几秒钟…`, 'ok');
    try {
      if (term.alive) {
        await termApi(`/api/terms/${term.id}/kill`, {});
        for (let i = 0; i < 30; i++) {
          await new Promise(r => setTimeout(r, 300));
          const now = (await termApi('/api/terms')).terms.find(x => x.id === term.id);
          if (!now?.alive) break;
        }
      }
      await refreshTerms();
      const nid = await reviveTerm(S.terms.find(x => x.id === term.id) || term, ch);
      TermView.revived?.(nid);
      // 任务上记的思考强度也跟着改（顶栏显示用）
      for (const t of Object.values(S.local || {})) if ((t.terms || []).includes(nid)) {
        if ('effort' in ch) t.effort = ch.effort || '';
        if ('model' in ch) t.model = ch.model || '';
        save();
      }
      toast(`已换成${what}`, 'ok');
    } catch (e) { toast('没换成：' + e.message, 'err'); }
    this.repaint();
  },

  /* ---------- 删除保护（Codex / Grok 的钩子拦下了一条删除）：人话在前、命令折叠、高危二次确认 ---------- */
  delgRow(t, d, reveal, where) {
    const name = AGENTS[t.agent]?.name || '它';
    // d.sha：这一行显示的那条命令的指纹，交回后台只批准这一条（中间又拦下别的也不会错批）
    // 高危不给实心主按钮：把「不删」放前面，「允许删除…」做成次级描边危险按钮，点了还要二次确认
    const acts = [
      h('button', { class: 'btn', onclick: e => this.delgAnswer(t, false, e.currentTarget, d.sha) }, '不删'),
      h('button', { class: 'btn-danger-outline', onclick: e => this.delgAnswer(t, true, e.currentTarget, d.sha, d.cmd) }, '允许删除…'),
      t.kind === 'cx' ? null : h('button', { class: 'btn ghost', onclick: reveal }, '去终端看'),
    ].filter(Boolean);   // 程序模式没有终端
    const info = humanApprText(t, `${name} 想删除文件，等你点头`, d.cmd, true);
    if (where === 'pane') return h('div', { class: 'approve danger delg' }, info, ...acts);
    return h('div', { class: 'hub-status wait hub-approve danger delg' }, info, h('span', { class: 'ha-acts' }, ...acts));
  },
  async delgAnswer(t, allow, btn, sha, cmd) {
    let pv = null, owner = null;
    if (allow) {
      const r = await confirmDanger(t, cmd || S.delg?.[t.id]?.cmd || '', { isDel: true });
      if (!r.ok) return;
      pv = r.pv; owner = r.owner;
    }
    btn?.closest('.ha-acts, .approve')?.querySelectorAll('button').forEach(b => { b.disabled = true; });
    try { await api('/api/ws/delguard', { term: t.id, op: allow ? 'allow' : 'dismiss', sha: sha || '' }); } catch (e) { toast('没办成：' + e.message, 'err'); return; }
    if (S.delg) delete S.delg[t.id];
    const text = allow ? '我同意删除，请执行刚才被拦下的删除命令（3 分钟内放行）。' : '先不删，保留这些文件。';
    if (allow) offerSnapshotUndoToast(pv, owner);
    // 它多半还在写「要不要删」的回复：等它停下再说
    for (let i = 0; i < 80; i++) { const now = S.terms.find(x => x.id === t.id); if (!now?.alive || termStatus(now).cls === 'idle') break; await new Promise(r => setTimeout(r, 750)); }
    try { await typeInto(t.id, text); } catch (e) { toast('没发出去：' + e.message, 'err'); }
    setTimeout(tick, 300);
  },

  /* ---------- 「以后都不问」的规则：审批时永久写进各家配置的，集中看、可以撤销 ---------- */
  async rules(project) {
    const ov = $('#overlay');
    const close = () => { document.removeEventListener('keydown', key, true); ov.classList.remove('on'); ov.replaceChildren(); };
    const key = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
    const body = h('div', { class: 'perm-rules-b' }, h('div', { class: 'perm-rules-empty' }, '在读…'));
    ov.replaceChildren(h('div', { class: 'q-box ask perm-rules' },
      h('b', {}, '「以后都不问」的规则'),
      h('p', {}, '审批时点过「以后都不问」的操作会永久记在帮手自己的配置里。这里能集中查看和撤销（撤销前会自动备份）。你在配置里手写的自定义规则不在这里改。'),
      body,
      this.siteRow(project, () => paint()),
      h('div', { class: 'ask-btns' }, h('button', { class: 'btn', onclick: close }, '关闭'))),
      h('div', { class: 'q-bg', onclick: close }));
    ov.classList.add('on');
    document.addEventListener('keydown', key, true);
    const paint = async () => {
      let groups = [];
      try { groups = (await api('/api/ws/allowrules?project=' + encodeURIComponent(project || ''))).groups || []; } catch (e) { body.replaceChildren(h('div', { class: 'perm-rules-empty' }, '读不到：' + e.message)); return; }
      if (!groups.length) { body.replaceChildren(h('div', { class: 'perm-rules-empty' }, '还没有。审批时选「以后都不问」的规则会出现在这里。')); return; }
      body.replaceChildren(...groups.map(g => h('section', {},
        h('div', { class: 'perm-rules-h' }, logoImg(g.agent, 'logo sm'), h('b', {}, AGENTS[g.agent]?.name || g.agent), h('em', {}, g.scope), h('code', { title: g.file }, g.file.replace(/^\/Users\/[^/]+/, '~'))),
        ...g.rules.map(r => h('div', { class: 'perm-rule' }, h('code', { title: r }, this.ruleText(r)),
          h('button', { class: 'btn ghost', onclick: async e => {
            e.currentTarget.disabled = true;
            try { await api('/api/ws/allowrules/remove', { project, agent: g.agent, file: g.file, rule: r }); toast('撤销了：以后这类操作会重新问你', 'ok'); }
            catch (err) { toast('没撤销：' + err.message, 'err'); }
            paint();
          } }, '撤销'))))));
    };
    paint();
  },

  // 规则原文翻成看得懂的
  ruleText(r) {
    let m;
    if ((m = r.match(/^WebFetch\(domain:(.+)\)$/))) return '网站：' + m[1];
    if ((m = r.match(/^Bash\((.+?)(:\*)?\)$/))) return '命令：' + m[1] + (m[2] ? ' …' : '');
    if ((m = r.match(/^Read\(\/?(.+)\)$/))) return '读文件：' + m[1];
    if ((m = r.match(/^(Edit|Write)\(\/?(.+)\)$/))) return '改文件：' + m[2];
    if ((m = r.match(/^mcp__(.+?)__(.+)$/))) return `MCP「${m[1]}」的 ${m[2]}`;
    if ((m = r.match(/^command\((.+)\)$/))) return '命令：' + m[1];
    if ((m = r.match(/^read_url\((.+)\)$/))) return '网站：' + m[1];
    return r;
  },
  // 按网站设置：这个项目里 Claude / Grok 访问某网站以后都不问 / 不许
  siteRow(project, done) {
    const inp = h('input', { class: 'perm-site', placeholder: '网站，比如 github.com' });
    const who = h('select', { class: 'perm-site-who' }, h('option', { value: 'claude' }, 'Claude'), h('option', { value: 'grokbuild' }, 'Grok Build'));
    const go = async allow => {
      const domain = inp.value.trim(); if (!domain) { inp.focus(); return; }
      try { await api('/api/ws/allowrules/site', { project, agent: who.value, domain, allow }); toast(`${who.selectedOptions[0].textContent} 访问 ${domain}：${allow ? '以后都不问' : '以后都不许'}`, 'ok'); inp.value = ''; done(); }
      catch (e) { toast('没设上：' + e.message, 'err'); }
    };
    return h('div', { class: 'perm-site-row' }, h('b', {}, '按网站设置（这个项目）'), who, inp,
      h('button', { class: 'btn', onclick: () => go(true) }, '以后都不问'), h('button', { class: 'btn ghost', onclick: () => go(false) }, '不许访问'),
      h('em', {}, 'Codex 和 Gemini 不能按网站单独设置：Codex 默认不能上网，要上网时会先问你。'));
  },

  /* ---------- 审批：把终端里的英文选项翻成中文按钮 ---------- */
  isPlan(w) { return !!w && (w.kind === 'grokplan' || /^Would you like to proceed\?|Implement this plan|plan approval/i.test(w.question || '')); },
  // → { text, kind }；kind：yes / session / always / auto / no / feedback / clear / hide
  label(raw, plan) {
    const s = String(raw || '').replace(/\s*\((?:y|p|esc|a|n)\)\s*$/i, '').trim();
    const cut = x => { x = String(x || '').replace(/`/g, '').trim(); return x.length > 28 ? x.slice(0, 26) + '…' : x; };
    let m;
    if (/always-approve mode|don.t ask again for anything/i.test(s)) return { kind: 'hide' };
    if (/^Yes, implement this plan/i.test(s)) return { text: '照这个做', kind: 'yes' };
    if (/clear context and implement/i.test(s)) return { text: '清空上下文再照做', kind: 'clear' };
    if (/stay in Plan mode/i.test(s)) return { text: '再改改', kind: 'feedback' };
    if (/^Yes, and use auto mode/i.test(s)) return { text: '照这个做（自动判断）', kind: 'yes' };
    if (/manually approve edits/i.test(s)) return { text: '照这个做（每步问我）', kind: 'yes' };
    if (/^build in auto-review$/i.test(s)) return { text: '照这个做（自动判断）', kind: 'yes' };
    if (/^approve$/i.test(s)) return { text: '照这个做', kind: 'yes' };
    if (/^request changes$/i.test(s)) return { text: '再改改', kind: 'feedback', key: 's' };
    if (plan && /accept edits/i.test(s) && /^Yes/i.test(s)) return { text: '照这个做（改文件不问）', kind: 'yes' };
    if (/switch to accept edits/i.test(s)) return { text: '允许，这次对话改文件都不问', kind: 'session' };
    if (/switch to auto mode/i.test(s)) return { text: '允许，之后交给自动判断', kind: 'auto' };
    if ((m = s.match(/always allow access to (.+?) from this project/i))) return { text: '允许，以后这个文件夹都不问', kind: 'always', tip: m[1] };
    if ((m = s.match(/don.t ask again for (?:domain:\s*)?([\w-]+(?:\.[\w-]+)+)\b/i))) return { text: `允许，以后访问「${m[1]}」都不问`, kind: 'always' };
    if ((m = s.match(/always allow in this conversation for commands that start with ['`](.+?)['`]/i))) return { text: `允许，这次对话里「${cut(m[1])}」开头的都不问`, kind: 'session' };
    if ((m = s.match(/always allow for commands that start with ['`](.+?)['`]/i))) return { text: `允许，以后「${cut(m[1])}」开头的都不问`, kind: 'always' };
    if ((m = s.match(/don.t ask again for commands that start with (.+)$/i))) return { text: `允许，以后「${cut(m[1])}」开头的都不问`, kind: 'always' };
    if (/don.t ask again for these files/i.test(s)) return { text: '允许，以后这几个文件都不问', kind: 'always' };
    if (/(for|in) this (session|conversation)|allow edits in/i.test(s)) return { text: '允许，这次对话里都不问', kind: 'session' };
    if (/don.t ask again/i.test(s)) return { text: '允许，以后都不问', kind: 'always' };
    if (/^Allow for this session$/i.test(s)) return { text: '允许（这次对话都能用这个 App）', kind: 'session' };
    if (/^Deny$/i.test(s)) return { text: '拒绝', kind: 'no' };
    if ((m = s.match(/^Always allow:?\s*(.+)$/i))) return { text: `允许，以后「${cut(m[1])}」都不问`, kind: 'always' };
    if ((m = s.match(/^Never allow:?\s*(.+)$/i))) return { text: `不允许，以后「${cut(m[1])}」也不允许`, kind: 'no' };
    if (/Tell Claude what to change|tell Codex what to do differently|type to add feedback|tell .* what to do/i.test(s)) return { text: plan ? '再改改' : '不行，我说下怎么改', kind: 'feedback', typed: /type to add feedback|what to change/i.test(s) };
    if (/^No\b|cancel/i.test(s)) return { text: plan ? '先不做' : '拒绝', kind: 'no' };
    if (/^Yes\b/i.test(s)) return { text: plan ? '照这个做' : '允许', kind: 'yes' };
    return { text: s.length > 40 ? s.slice(0, 38) + '…' : s, kind: 'yes', tip: s };
  },
  // 审批条：t = 终端信息（含 waiting）；danger = 高风险；reveal = 去终端看
  buttons(t, danger, reveal) {
    const w = t.waiting;
    if (!w?.options?.length) return null;
    const plan = this.isPlan(w);
    // 按钮顺序统一：先「允许 / 照这个做」，再「这次都不问 / 以后都不问」，最后「拒绝 / 再改改」（各家原来的顺序不一样）
    const RANK = { yes: 0, clear: 1, session: 2, auto: 3, always: 4, feedback: 5, no: 6 };
    const items = w.options.map((o, i) => ({ o, i, L: this.label(o.label, plan) }))
      .filter(x => x.L.kind !== 'hide' && !(danger && (x.L.kind === 'always' || x.L.kind === 'session' || x.L.kind === 'auto')))   // 高风险的只给「这一次」
      .sort((a, b) => (RANK[a.L.kind] ?? 9) - (RANK[b.L.kind] ?? 9) || a.i - b.i);
    // 有的家（Claude）只有「否」没有「告诉它怎么改」：补一个——先选「否」，再把你的话当下一句发过去
    if (!plan && !items.some(x => x.L.kind === 'feedback')) {
      const no = items.find(x => x.L.kind === 'no' && /^No\b|^拒绝/.test(x.o.label + ''));
      if (no) items.splice(items.indexOf(no), 0, { o: no.o, i: no.i, L: { text: '不行，我说下怎么改', kind: 'feedback', typed: false } });
    }
    // 高危操作：拒绝按钮放前面，「允许」做成描边危险按钮（绝不露出实心主按钮），点了先弹二次确认
    if (danger && !plan) {
      items.sort((a, b) => (a.L.kind === 'no' ? -1 : b.L.kind === 'no' ? 1 : 0));
    }
    const out = items.map(({ o, i, L }, k) => {
      const isDangerAllow = danger && !plan && L.kind === 'yes';
      const cls = isDangerAllow ? 'btn-danger-outline' : (danger && !plan && L.kind === 'no') ? 'btn' : (L.kind === 'yes' && k === 0) ? 'pri' : 'btn ghost';
      const txt = isDangerAllow ? (/\b(rm|rmdir|unlink)\b/i.test(w.hint || '') ? '允许删除…' : '仍然允许…') : L.text;
      return h('button', { class: cls, title: (L.tip || o.label),
        onclick: async e => {
          if (L.kind === 'feedback') return this.feedback(e.currentTarget, t, i, o, L);
          if (isDangerAllow) {
            const { ok, pv, owner } = await confirmDanger(t, w.hint || '', { isDel: /\b(rm|rmdir|unlink)\b/i.test(w.hint || '') });
            if (!ok) return;
            const res = await this.choose(t, i, o, L);
            if (res) offerSnapshotUndoToast(pv, owner);
            return;
          }
          this.choose(t, i, o, L);
        } }, txt);
    });
    out.push(h('button', { class: 'btn ghost', onclick: reveal }, '去终端看'));
    return out;
  },
  // 选第 i 个：先确认屏幕上还是这个问题，再按方向键挪过去回车（Grok 方案确认是单个字母键）
  async choose(t, i, o, L) {
    let now;
    try { now = (await termApi('/api/terms')).terms.find(x => x.id === t.id); } catch (e) {}
    if (!now?.waiting || now.waiting.question !== t.waiting?.question || JSON.stringify(now.waiting.options) !== JSON.stringify(t.waiting?.options)) {
      toast('问题已经变了，先看一眼终端再决定', 'err'); TermView.focus(t.id); return false;
    }
    const w = now.waiting;
    const key = o.key || L.key;
    if (key) {   // Grok 方案确认：单个字母键（光标在意见框里时前面带 Tab，分开按，中间停一下）
      for (const k of key) { await termApi(`/api/terms/${t.id}/input`, { text: k, enter: false }); await new Promise(r => setTimeout(r, 350)); }
    } else {
      const d = i - (w.cur || 0);
      const keys = (d > 0 ? '\x1b[B'.repeat(d) : '\x1b[A'.repeat(-d));
      if (keys) await termApi(`/api/terms/${t.id}/input`, { text: keys, enter: false });
      await new Promise(r => setTimeout(r, 250));
      await termApi(`/api/terms/${t.id}/input`, { text: '', enter: true });
    }
    setTimeout(tick, 300);
    return true;
  },
  // 选完「不行 / 再改改」后它在等你说：直接打进终端（不走普通发送——那条路看到屏幕上还有卡片会把话先扣着）
  async sendRaw(termId, text) {
    await termApi(`/api/terms/${termId}/input`, { text: text.replace(/\n/g, ' '), enter: false });
    await new Promise(r => setTimeout(r, 300));
    await termApi(`/api/terms/${termId}/input`, { text: '', enter: true });
    setTimeout(tick, 300);
  },
  // 「不行，我说下怎么改」：就地出一个输入框；能在选项里直接写的就写进去，不能的选完再当下一句发
  feedback(btn, t, i, o, L) {
    const row = btn.closest('.hub-approve, .approve');
    if (!row || row.querySelector('.perm-fb')) return;
    const inp = h('input', { class: 'perm-fb', placeholder: '说说要怎么改（回车发）', onkeydown: async e => {
      if (e.key === 'Escape') { inp.remove(); return; }
      if (e.key !== 'Enter' || e.isComposing) return;
      const v = inp.value.trim(); if (!v) return;
      inp.disabled = true;
      if (await this.choose(t, i, o, L)) setTimeout(() => this.sendRaw(t.id, v).catch(() => {}), 1500);
    } });
    row.append(inp); inp.focus();
  },

  /* ---------- 「/」命令：打 / 弹出这一家能用的命令（中文说明） ---------- */
  SLASH: {
    claude: [['/goal ', '定个目标，没达成就一直做下去（/goal 后面写目标；/goal clear 停掉）'], ['/plan ', '先出方案、等你确认再动手'], ['/compact', '浓缩前面的对话，腾出上下文'],
      ['/rewind', '退回到之前某一步（代码和对话都能退；在终端里选）', true], ['/context', '看看上下文被什么占满了', true], ['/effort', '换思考强度（在终端里选）', true]],
    codex: [['/goal ', '定个目标，没达成就一直做下去（/goal pause 暂停、/goal clear 停掉）'], ['/plan ', '先出方案、等你确认再动手'], ['/compact', '浓缩前面的对话，腾出上下文'],
      ['/fast', '快速档：快一倍，额度用得更快（再打一次关掉）'], ['/status', '看模型、权限、额度（在终端里看）', true]],
    gemini: [['/goal ', '定个目标，没达成就一直做下去'], ['/plan ', '先出方案、等你确认再动手'], ['/artifact', '看它写的方案和产物（在终端里看）', true]],
    grokbuild: [['/goal ', '定个目标，没达成就一直做下去'], ['/plan ', '先出方案、等你确认再动手'], ['/compact', '浓缩前面的对话，腾出上下文']],
  },
  slashItems(a, q) {
    return (this.SLASH[a] || []).filter(([c]) => c.trim().slice(1).startsWith(q.toLowerCase())).map(([c, d, term]) => ({ slash: c, name: c.trim(), desc: d, term }));
  },
  // 发出去的是要在终端里操作的命令：顺手把终端翻出来
  afterSend(a, text, termId) {
    const it = (this.SLASH[a] || []).find(([c, , term]) => term && text.trim() === c.trim());
    if (it && termId) setTimeout(() => revealTerm(termId), 600);
  },
};
document.addEventListener('keydown', e => { if (e.key === 'Escape') $('#perm-menu')?.remove(); });

/* ---------- 退回到某一步（12-06）：每句发出前拍一份文件快照；退回 = 文件恢复 + 从那句之前换一段新对话 ---------- */
const Rewind = {
  async snap(t) {
    if (!t?.key || !t.project || isHub(t.project)) return;
    // 拍快照通常不到 1 秒；外置盘忙的时候能拖到 20 秒以上：最多等 8 秒就先发话，快照在后台接着拍完
    try { await Promise.race([api('/api/ws/snapshot-msg', { key: t.key, project: t.project }), new Promise(r => setTimeout(r, 8000))]); } catch (e) {}
  },
  async run(act, m, text) {
    const t = act.t;
    const term = act.term || Chat.liveTerm(t);
    if (term?.alive && ['run', 'wait'].includes(termStatus(term).cls)) { toast('它正在干活：先点「停下」，再退回', 'err'); return; }
    let r;
    try { r = await api('/api/ws/rewind-msg', { key: t.key, project: t.project, at: m.t }); } catch (e) { r = { ok: false, error: e.message }; }
    const files = r.ok ? r.changed.length + r.deleted.length + r.created.length : 0;
    const list = (name, arr) => arr.length ? `${name} ${arr.length} 个：${arr.slice(0, 6).join('、')}${arr.length > 6 ? ' 等' : ''}。` : '';
    const fileText = !r.ok ? `文件：${r.error}，所以文件不动，只退回对话。` : !files ? '文件：这句之后项目里的文字类文件没有变化，不用恢复。'
      : '文件恢复成这句发出前的样子：' + list('改过的', r.changed) + list('删掉的（会恢复）', r.deleted) + list('新建的（挪进「撤销时移走」文件夹，不删）', r.created) + (r.complete ? '' : ' ⚠ 项目太大，快照没拍全：没拍到的文件不会动。');
    if (!await ask('退回到这句之前？', `${fileText}\n对话：这句之后的对话不算了——换一段新对话，把这句之前的对话作为交接带过去；这句放回输入框，你改了再发。\n旧对话还留在记录里。视频、图片这类大文件不在快照里。`, '退回', true)) return;
    if (r.ok && files) {
      const a = await api('/api/ws/rewind-msg', { key: t.key, project: t.project, at: m.t, apply: true, confirm: { t: r.now_t, changed: r.changed, deleted: r.deleted, created: r.created } }).catch(e => ({ ok: false, error: e.message }));
      if (!a.ok) { toast('文件没恢复成：' + (a.error || ''), 'err'); return; }
      toast(`文件恢复了 ${a.restored.length} 个` + (a.moved.length ? `，新建的 ${a.moved.length} 个挪到了「撤销时移走」` : '') + (a.skipped_n ? `；${a.skipped_n} 个刚又被改过，没动` : ''), 'ok');
    }
    // 对话：这句之前的对话整理成交接，开一段新的
    let msgs = [];
    const tid = (term && Chat.tidOf(term)) || t.tg;
    try { msgs = ((await api('/api/tasks/' + encodeURIComponent(tid) + '/messages')).messages || []); } catch (e) {}
    const before = msgs.filter(x => (x.t || 0) < (m.t || 0) - 0.5 && (x.role === 'user' || x.role === 'assistant') && x.text);
    const a = term?.agent || t.agents[0];
    const lines = before.slice(-24).map(x => (x.role === 'user' ? '我：' : '你：') + TM.short(Chat.clean(x.text).replace(/\s+/g, ' '), 700));
    try {
      if (term?.alive) { await termApi(`/api/terms/${term.id}/kill`, {}); await new Promise(r2 => setTimeout(r2, 600)); }
      const nt = await createTerm(a, { project: t.project, title: t.title, model: term?.model || '', effort: term?.effort || '', perm: term?.perm || undefined, fast: !!term?.fast, kind: term?.kind });
      t.terms = [...t.terms.filter(x => x !== nt.id), nt.id];   // 新的一段排在后面：对话里按先后画分隔线
      (t.handoffs = t.handoffs || []).push({ t: Date.now() / 1000, from: a, to: a, term: nt.id, fresh: true, rewind: true });
      save(); renderTaskSide(true); Dispatch.render();
      if (act.direct) Direct.render(); else if (typeof render === 'function') render();
      const intro = lines.length ? `（Volvox：用户把对话退回到了前面某一步，这是新开的一段。下面是退回点之前的对话，接着它往下聊；退回点之后的事都不算了，相关文件也已经恢复。）\n${lines.join('\n')}\n\n先不要做任何事，只回一句「接上了」，等我下一句。`
        : '（Volvox：用户把对话退回到了最开始，这是新开的一段。）先不要做任何事，只回一句「接上了」，等我下一句。';
      // 那句先放回输入框（不用等新的一段起来）；你改好再发，它还没准备好就会排队
      if (act.direct) Direct.draft = text; else if (act.hub) Hub.draft = text;   // 页面重画后输入框按草稿恢复
      const fill = () => { const inp = $('.hub-input') || $('.dp-input'); if (inp && !inp.value) { inp.value = text; inp.dispatchEvent(new Event('input')); inp.focus(); } };
      fill(); setTimeout(fill, 500);
      toast('退回了：那句放回了输入框，改好再发（新的一段正在接上）', 'ok');
      await typeInto(nt.id, intro);
    } catch (e) { toast('对话没退回成：' + e.message, 'err'); }
  },
};

/* ---------- 并行任务的独立副本：每家改了什么 · 并回项目 / 丢掉（12-06） ---------- */
const Par = {
  cache: {},
  bar(t) {
    const el = h('div', { class: 'par-bar' });
    const paint = () => {
      const items = this.cache[t.parKey] || [];
      if (!items.length) { el.replaceChildren(h('span', { class: 'par-h' }, '几家各自在独立副本里做，互不覆盖')); return; }
      el.replaceChildren(h('span', { class: 'par-h' }, '几家各做各的：'),
        ...items.map(it => h('span', { class: 'par-it' + (it.merged ? ' done' : it.discarded ? ' gone' : '') },
          logoImg(it.agent, 'logo sm'),
          h('b', {}, AGENTS[it.agent]?.name || it.agent),
          it.mode === 'folder' ? h('em', { title: it.out }, `产出 ${it.changed?.length || 0} 个，在它自己的文件夹里`)
            : it.merged ? h('em', {}, '已并回项目') : it.discarded ? h('em', {}, '已丢掉')
            : h('em', { title: (it.changed || []).join('\n') }, `改了 ${it.changed?.length || 0} 个文件`),
          it.mode === 'worktree' && !it.merged && !it.discarded && it.changed?.length ? h('button', { class: 'btn', onclick: () => this.act(t, it, 'merge') }, '并回项目') : null,
          it.mode === 'worktree' && !it.merged && !it.discarded ? h('button', { class: 'btn ghost', onclick: () => this.act(t, it, 'discard') }, '丢掉') : null,
          it.mode === 'folder' && it.changed?.length ? h('button', { class: 'btn ghost', onclick: () => Peek.open?.(it.out + '/' + it.changed[0]) }, '看看') : null)));
    };
    paint();
    this.load(t).then(paint);
    clearInterval(el._tm);
    el._tm = setInterval(() => { if (!el.isConnected) return clearInterval(el._tm); this.load(t).then(paint); }, 8000);
    return el;
  },
  at: {},
  async load(t, force) {
    if (!force && Date.now() - (this.at[t.parKey] || 0) < 5000) return;   // 任务页常重画：5 秒内不重复问
    this.at[t.parKey] = Date.now();
    try { this.cache[t.parKey] = (await api('/api/ws/par/status', { key: t.parKey })).items || []; } catch (e) {}
  },
  async act(t, it, op) {
    const name = AGENTS[it.agent]?.name || it.agent;
    if (op === 'merge' && !await ask(`把 ${name} 的改动并回项目？`, `它在独立副本里改了 ${it.changed.length} 个文件：${it.changed.slice(0, 8).join('、')}${it.changed.length > 8 ? ' 等' : ''}。\n会合并进项目（和项目现在的内容有冲突就不动，告诉你）。别家的副本不受影响。`, '并回项目')) return;
    if (op === 'discard' && !await ask(`丢掉 ${name} 的改动？`, '它的独立副本会删掉，项目不受影响。对话记录还在。', '丢掉', true)) return;
    try {
      const r = await api('/api/ws/par/' + op, { key: t.parKey, agent: it.agent });
      toast(op === 'merge' ? `已并回项目：${(r.files || []).length} 个文件` : '丢掉了', 'ok');
    } catch (e) { toast((op === 'merge' ? '没并成：' : '没丢掉：') + e.message, 'err'); }
    await this.load(t, true); Dispatch.render();
  },
};
