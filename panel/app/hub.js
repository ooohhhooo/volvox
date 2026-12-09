/* Volvox · 总调度对话页
 * 「总调度对话」是一个纯粹的对话页：中间是聊天（你说的 / 它回的、用了哪些工具、方案确认卡、正在做什么），
 * 底部是输入框，右边是它派出去的子任务和待确认的方案。项目列表在「全部项目总览」里，这里不重复。
 * 背后还是那个总调度终端；「终端视图」能切回原样。
 */
'use strict';

const Hub = {
  ctl: null, sending: false, draft: '',
  hub() { return Overview.hubTask(); },
  agent() { return Overview.hubAgent(); },
  term() { const t = this.hub(); return t ? t.terms.map(id => S.terms.find(x => x.id === id)).find(x => x?.alive) || null : null; },
  // 总调度走程序模式（和直接聊一样：不开终端，直接和它的程序接口对话）；还没开始的也算（马上就会这么开）
  isCx() { const t = this.hub(); return t ? S.terms.find(x => x.id === t.terms[t.terms.length - 1])?.kind === 'cx' : Direct.cxOn(this.agent()); },

  open() {
    UI_NAV++;
    Peek?.close?.(true);
    if (S.atDirect) Direct.leave();
    S.lastView = 'hub';
    S.atHub = true; S.atOverview = false;
    if (HUB()) S.project = HUB();
    if (S.mode !== 'work') setMode('work', true);
    render(); renderTaskSide(true); renderWsbar(); Dispatch.render();
    native('title', { text: '总调度 — Volvox' });
    setTimeout(() => $('.hub-input')?.focus(), 60);
  },
  leave() { S.atHub = false; this.ctl?.dispose(); this.ctl = null; Skin.follow(null); },

  /* ---------- 页面：中间对话（和任务格同一套，chat.js）+ 右边派出去的 ---------- */
  render() {
    const keep = keepInput();
    const el = $('#home');
    document.body.classList.add('at-home'); document.body.classList.remove('at-overview');
    $('#grid').replaceChildren();
    this.ctl?.dispose();
    const box = h('div', { class: 'hub-stream' });
    el.replaceChildren(h('div', { class: 'hub-page' },
      h('div', { class: 'hub-main' }, box, this.composer()),
      h('aside', { class: 'hub-side' })));
    this.ctl = Chat.attach(box, {
      ctx: () => ({ t: this.hub(), term: this.term(), a: this.agent(), project: HUB(), hub: true, reveal: () => this.termView() }),
      empty: () => this.welcome(),
      extra: () => [PlanCard.current?.() ? h('div', { class: 'hub-plan' }, PlanCard.card('chat')) : null],
      status: term => this.statusRow(term),
      sig: () => [this.sending, !!PlanCard.current?.(), this.sideSig()],
    });
    keep();
    this.paintSide();
    clearInterval(this.sideTimer);
    this.sideTimer = setInterval(() => { if (!S.atHub) clearInterval(this.sideTimer); else if (!document.hidden) this.paintSide(); }, 3000);
  },
  paint() { this.ctl?.paint(true); this.paintSide(); },
  sideRuns() { const t = this.hub(); const key = (t?.terms || []).filter(Boolean).sort().join(','); return (key && Runs.cache[key]?.runs) || []; },
  sideSig() { const t = this.hub(), d = t?.tg && TaskPage.cache[t.tg]; return JSON.stringify((d?.children || []).map(k => [k.id, k.status])) + Runs.sig(this.sideRuns()) + (this.isCx() ? 'cx' : ''); },
  paintSide() {
    const side = $('.hub-side');
    if (!side) return;
    const sig = this.sideSig() + this.agent() + !!this.hub();
    if (side._sig === sig && side.childElementCount) return;
    side._sig = sig;
    side.replaceChildren(...this.side());
  },
  clean(text) { return Chat.clean(text); },
  statusRow(term) {
    const t = this.hub();
    term = term || this.term();
    if (!t) return this.sending ? h('div', { class: 'hub-status run' }, h('i', { class: 'hub-dots' }, h('b'), h('b'), h('b')), '正在叫醒总调度…') : null;
    const st = term ? termStatus(term) : null;
    const live = t.tg && S.live?.[t.tg.split(':')[1]];
    if (st?.cls === 'run' || this.sending) return h('div', { class: 'hub-status run' }, h('i', { class: 'hub-dots' }, h('b'), h('b'), h('b')), '总调度在想 / 在做' + (st?.doing || live?.doing ? '：' + (st?.doing || live.doing) : '…'),
      term ? h('button', { class: 'chat-stop', title: '让它停下（等于按 Esc）', onclick: async () => { if (await ask('让总调度停下？', '会打断它正在做的这一步，停下后可以接着说。', '停下', false, { safe: true, cancelText: '继续让它做' })) termApi(`/api/terms/${term.id}/input`, { text: '\x1b', enter: false }); } }, '停下') : null);
    if (st?.cls === 'wait') return approveRow(term, st, () => this.termView());
    // 程序模式出错（这一轮失败 / 进程意外退出）：没有终端画面可看，错误写在这里
    const last = t.terms.map(id => S.terms.find(x => x.id === id)).filter(Boolean).pop();
    if (last?.kind === 'cx' && last.cx_error) return h('div', { class: 'hub-status wait' }, `总调度出错了：${last.cx_error}` + (last.alive ? '' : '（再说一句会接着聊）'));
    return null;
  },
  welcome() {
    const a = this.agent();
    const ideas = [
      ['新建一个项目', '我想做一件新事：'],
      ['看看今天的进展', '看一下所有项目：昨天做完了什么、哪里卡住了、今天先做什么，按项目列出来。'],
      ['给某个项目派活', '帮我在「」项目里：'],
      ['额度还够不够', '看一下各家 Agent 的额度，接下来这周的活怎么分最省？'],
    ];
    return h('div', { class: 'hub-hi' },
      logoImg(a, 'logo xl'),
      h('b', {}, '跟总调度说一件事'),
      h('p', {}, `${AGENTS[a].name} 在当总调度：它会判断放进哪个项目、拆成几步、派给哪家 Agent，大事会先给你一张方案卡确认。`),
      h('div', { class: 'hub-ideas' }, ...ideas.map(([n, s]) => h('button', { onclick: () => { const i = $('.hub-input'); i.value = s; i.focus(); i.setSelectionRange(s.length, s.length); this.fit(i); } }, n))));
  },

  /* ---------- 输入框 ---------- */
  composer() {
    const inp = h('textarea', { class: 'hub-input', rows: 1, placeholder: '跟总调度说…（↵ 发送，⇧↵ 换行；它在忙时 ↵ 排队、⌘↵ 立刻插话）· 能贴截图、拖文件、打 @ 选文件或项目', value: this.draft,
      oninput: e => { this.draft = e.target.value; this.fit(e.target); },
      onkeydown: e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !inp._ac?.open) { e.preventDefault(); this.submit(e.metaKey); } } });
    Chat.wireInput(inp, () => HUB(), () => this.agent());   // 第三个参数是「哪家」：漏了它，打 / 时不出命令补全
    Chat.suggest(inp, () => this.term());
    const pickProj = e => {
      $('#pj-menu')?.remove();
      const r = e.currentTarget.getBoundingClientRect();
      const m = h('div', { id: 'pj-menu', class: 'more-pop on', style: { position: 'fixed', left: r.left + 'px', bottom: (innerHeight - r.top + 6) + 'px', maxHeight: '320px', overflow: 'auto', minWidth: '240px' }, onclick: ev => ev.stopPropagation() },
        ...S.projects.filter(p => !p.parent).slice(0, 40).map(p => h('button', { onclick: () => { m.remove(); this.insert(`「${p.name}」项目（${p.path}）`); } }, p.name)));
      document.body.append(m);
      setTimeout(() => document.addEventListener('click', () => m.remove(), { once: true }), 0);
    };
    return h('div', { class: 'hub-comp' },
      Chat.queueBar(this.term()?.id),
      h('div', { class: 'hub-box' }, inp,
        h('div', { class: 'hub-bar' },
          h('button', { class: 'hub-tool-btn', title: '提到某个项目（把项目名和路径填进来）', onclick: pickProj }, '＠ 项目'),
          h('button', { class: 'hub-tool-btn', title: '让总调度把所有项目巡检一遍', onclick: () => this.send(Patrol.prompt()) }, '今日巡检'),
          h('button', { class: 'hub-tool-btn', title: '定时让总调度做某件事', onclick: () => Schedules.open() }, '定时任务'),
          Voice.micButton(() => $('.hub-input')),
          Voice.convo.button(true),
          PERM.mount(() => this.agent(), () => this.term() || this.hub()?.terms.map(id => S.terms.find(x => x.id === id)).find(Boolean), 'hub'),
          h('span', { class: 'hub-sp' }),
          h('button', { class: 'hc-go sm hub-send', onclick: () => this.submit() }, '发送 ↵'))));   // 谁在当总调度：顶栏已经标着，这里不再写
  },
  metaText() {
    const a = this.agent(), t = this.hub();
    return [AGENTS[a].name, '总调度'].join(' · ');   // 模型、思考强度在左边的按钮上
  },
  fit(el) { el.style.height = 'auto'; el.style.height = Math.min(220, el.scrollHeight) + 'px'; },
  insert(text) { const i = $('.hub-input'); if (!i) return; const s = i.selectionStart ?? i.value.length; i.value = i.value.slice(0, s) + text + i.value.slice(s); this.draft = i.value; i.focus(); this.fit(i); },
  submit(steer) {
    const i = $('.hub-input');
    const raw = (i?.value || '').trim();
    const v = PERM.wrap(raw, 'hub');
    if (!v) return;
    // 发送前先检查文件夹、帮手登录和后台小助手：发不出去时不清空输入框（绝不丢字）
    if (!HUB()) { toast('还没选项目文件夹：点右上角「设置」选一个（你写的字还在框里）', 'err'); Setup.settings(); return; }
    const a = this.agent();
    if (S.setup?.agents && !Setup.isReady(a)) { toast(Setup.whyNotReady(a) + '（你写的字还在框里）', 'err'); Setup.settings(); return; }
    if (!S.online.term) { toast('后台小助手没在运行，现在发不出去（你写的字还在框里；点左下角重启）', 'err'); return; }
    if (Setup.loginWarn(a)) toast(Setup.loginWarn(a), '');
    i.value = ''; this.draft = ''; this.fit(i);
    this.send(v, { steer, raw });
  },

  // 发出去：还没有总调度对话就开一段；终端关了就接回原对话；再把话打进去
  async send(text, opt = {}) {
    text = (text || '').trim();
    if (!text) return;
    if (this.sending) {   // 还在叫醒总调度：这句先排着（显示在对话里），叫醒后按顺序发（以前会悄悄丢掉）
      (this.later = this.later || []).push({ text, opt, a: this.agent() });
      Chat.sent(this.hub()?.key || 'hub-new', text);
      toast(`还在叫醒总调度，这句排好了，叫醒后自动发`, 'ok');
      return;
    }
    const root = HUB();
    if (!root) { toast('还没选项目文件夹：点右上角「设置」选一个', 'err'); Setup.settings(); return; }
    const a = this.agent();
    if (S.setup?.agents && !Setup.isReady(a)) { toast(Setup.whyNotReady(a), 'err'); Setup.settings(); return; }
    if (!S.online.term) { toast('后台小助手没在运行，点左下角重启后再发', 'err'); return; }
    let t = this.hub();
    try {
      if (!t) {
        this.sending = true;
        Chat.sent('hub-new', text); this.ctl?.paint(true);
        const plan = /^\/plan /.test(text);   // 先出方案：/plan 要在最前面（总调度说明之前）
        await startTask((plan ? '/plan ' : '') + HUB_INTRO(root, a) + (plan ? text.slice(6) : text), [a], { project: root, stay: true, quiet: true, title: '总调度 · ' + AGENTS[a].name, prompt: text,
          model: S.hubModels?.[a] || '', effort: S.hubEfforts?.[a] || '', ...(Direct.cxOn(a) ? { kind: 'cx' } : {}), onKey: k => { (S.hubs = S.hubs || {})[a] = k; save(); } });
        renderTaskSide(true); renderWsbar();
      } else {
        let term = this.term();
        if (!term) {
          this.sending = true; this.ctl?.paint(true);
          const dead = t.terms.map(id => S.terms.find(x => x.id === id)).find(Boolean);
          if (dead?.session_id && !await okToResume(dead.session_id)) throw new Error('这段对话正在别处开着');
          if (dead) { const id = await reviveTerm(dead); term = S.terms.find(x => x.id === id); }
        }
        if (!term) throw new Error('总调度的终端没起来');
        const full = Overview.hubSuffix ? Overview.hubSuffix(a, t, text) : text;
        const r = await Chat.deliver(t, full, { ...opt, term });
        if (r === 'queued') Chat.renderQueues();
      }
    } catch (e) {
      toast('没发出去（你的字已放回输入框）：' + e.message, 'err');
      Chat.unsent(t?.key || 'hub-new', text);
      // 失败一律不丢字：把原文放回输入框
      const restore = opt.raw || text;
      const inp = $('.hub-input');
      if (inp && !inp.value.trim()) { inp.value = restore; this.draft = restore; this.fit(inp); }
      else if (!this.draft) this.draft = restore;
    }
    this.sending = false;
    this.ctl?.paint(true);
    const now = this.hub();
    if (!now) { await this.sendLater(); return; }
    // 新开的总调度：把「发送中」挪到它的任务名下
    if (Chat.pending['hub-new']?.length) { Chat.pending[now.key] = [...(Chat.pending[now.key] || []), ...Chat.pending['hub-new']]; Chat.pending['hub-new'] = []; }
    $$('.hub-comp .chat-queue').forEach(el => { el.dataset.term = this.term()?.id || ''; });
    Chat.renderQueues();
    await this.sendLater();
  },
  async sendLater() {
    const q = (this.later || []).splice(0);
    for (const it of q) {
      const t = this.hub();
      if (it.a !== this.agent()) { toast('换了总调度，有一句排着的没发（已复制）：「' + it.text.slice(0, 30) + '」', 'err'); native('copy', { text: it.text }); continue; }
      Chat.unsent(t?.key || 'hub-new', it.text); Chat.unsent('hub-new', it.text);
      await this.send(it.text, it.opt);
    }
  },

  /* ---------- 右边：派出去的 + 待确认的方案 ---------- */
  side() {
    const t = this.hub(), d = t?.tg && TaskPage.cache[t.tg];
    // Volvox 派活工具派出去的（新方式）+ 总调度自己开的子代理（旧方式）
    const vr = this.sideRuns().map(r => ({ id: r.id, agent: r.agent === 'fable' ? 'claude' : r.agent, title: (r.label ? r.label + '：' : '') + r.title, status: { succeeded: 'completed', failed: 'failed', running: 'running', timeout: 'failed', cancelled: 'interrupted' }[r.status], t0: r.t0, outcome: r.summary, prompt: r.title }));
    const kids = [...vr, ...(d?.children || []).filter(k => !(k.run && vr.some(r => r.id === k.run)))].sort((x, y) => (y.t0 || 0) - (x.t0 || 0));
    const run = kids.filter(k => k.status === 'running').length;
    const head = (zh, en, right) => h('div', { class: 'trl-h' }, h('b', {}, zh), S.lang === 'en' ? null : h('i', { class: 'hud-en' }, en), right || null);
    const stName = { running: '在跑', completed: '完成', failed: '出错', interrupted: '中断', unknown: '—' };
    return [
      h('section', { class: 'trl-sec' }, head('派出去的', 'DISPATCHED', h('em', {}, kids.length ? `${kids.length} 个${run ? ' · ' + run + ' 在跑' : ''}` : '')),
        kids.length ? h('div', { class: 'hub-kids' }, ...kids.slice(0, 30).map(k => h('button', { class: 'hub-kid ' + (k.status || ''), title: k.prompt || k.title, onclick: () => t.tg && openOrch(t.tg) },
          logoImg({ 'claude-sub': 'claude' }[k.agent] || k.agent, 'logo sm'), h('div', {}, h('b', {}, k.title || '子任务'), h('em', {}, [AGENTS[{ 'claude-sub': 'claude' }[k.agent] || k.agent]?.name, k.round ? `第 ${k.round} 轮` : '', k.outcome ? TM.short(k.outcome, 24) : ''].filter(Boolean).join(' · '))),
          h('span', { class: 'tag ' + (k.status === 'running' ? 'run' : '') }, stName[k.status] || k.status || '')))) :
          h('div', { class: 'trl-empty' }, '它派给别家 Agent 的活会出现在这里：谁在做、做到哪、结论是什么。')),
      h('section', { class: 'trl-sec' }, head('怎么用', 'TIPS'),
        h('div', { class: 'hub-tips' },
          h('p', {}, '说一件新事：它会建议放进哪个项目、拆成几步，给你一张方案卡，你点「建好并进入项目」才动手。'),
          h('p', {}, '说已有项目的事：它直接去那个项目里做，或者派给更合适的 Agent。'),
          h('p', {}, '每条回复鼠标移上去：复制、追问、钉住、叫别家审、转发给别的任务；划选一段字可以只追问那一段。'),
          h('p', {}, '它在忙时也能接着说：↵ 排队（它停下后自动发），⌘↵ 打断它立刻说。'),
          this.isCx() ? null : h('p', {}, '想看它的原始终端：右上角「终端视图」。'))),
    ];
  },

  /* ---------- 顶栏 ---------- */
  bar(bar) {
    const ha = this.agent(), t = this.hub();
    const c = t ? TM.context(t) : null;
    bar.replaceChildren(
      h('span', { class: 'lvl-badge l1' }, '✦ 总调度'),
      h('div', { class: 'hub-who-row' }, ...WORKERS().map(a => h('button', { class: 'ov-who-a' + (a === ha ? ' on' : ''), title: Overview.hubTask(a) ? `${AGENTS[a].name} 的总调度对话` : `换成 ${AGENTS[a].name} 当总调度`, onclick: () => { Overview.setHubAgent(a); this.open(); } }, logoImg(a, 'logo sm'), AGENTS[a].name))),
      h('span', { class: 'hub-sp' }),
      c ? h('span', { class: 'ctx ' + CtxGuard.level(c.pct), title: `这段总调度对话用了上下文的 ${c.pct}%` }, h('span', { class: 'ctx-l' }, '上下文'), h('span', { class: 'ctx-bar' }, h('i', { style: { width: Math.min(100, c.pct) + '%' } })), h('b', {}, c.pct + '%'),
        c.term?.alive ? h('button', { class: 'ctx-go', onclick: () => compactTask(t, c) }, '↻ 浓缩') : null) : null,
      h('div', { class: 'ws-actions' },
        t ? h('button', { title: '结束这段总调度对话，下次说话时开一段新的（旧对话记录还在，⌘2「全部任务」里能找到）', onclick: () => this.fresh() }, '新对话') : null,
        h('button', { title: '谁擅长什么、按什么顺序派活、额度快用完时怎么换（可以改）', onclick: () => Routing.open() }, '分工表'),
        t && !this.isCx() ? h('button', { title: '看总调度的原始终端（和以前一样）', onclick: () => this.termView() }, '终端视图') : null,
        t && this.isCx() ? h('span', { class: 'hub-mode', title: '总调度走程序模式：不开终端，批准、选择题、停下都在对话里点' }, '程序模式') : null,
        h('button', { onclick: () => goOverview() }, '← 全部项目')));
  },
  termView() { const t = this.hub(); if (!t) return; this.leave(); openTask(t.key); },
  async fresh() {
    const a = this.agent(), t = this.hub();
    if (!t || !await ask('开一段新的总调度对话？', '现在这段会结束（终端关掉、对话记录留着，⌘2 里还能看到）。下次说话时从头开始。', '开新的')) return;
    for (const id of t.terms) { try { await termApi(`/api/terms/${id}/kill`, {}); } catch (e) {} }
    t.done = true;
    delete (S.hubs || {})[a];
    save();
    this.render(); renderWsbar(); renderTaskSide(true);
  },
};
