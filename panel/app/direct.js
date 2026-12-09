/* Volvox · 直接聊
 * 不经过总调度，单独找某一家 Agent 聊：不带总调度的规则（不派活、不出方案卡、不管项目），就是那家本身。
 * 对话开在 Volvox 自己的文件夹（运行目录 / chats）里，不出现在项目列表，也不去改项目文件。
 * 页面和总调度对话页同一套（chat.js 的对话视图 + 底部输入框）；右边是「聊成正事了」的去处：交给总调度 / 带到项目里接着做。
 * S.chats = [{ key, agent, t }]（最近的在前）；S.atDirect = 任务 key，或 'new:<agent>'（还没开始的新对话）。
 */
'use strict';

const Direct = {
  ctl: null, sending: false, draft: '', dir: '',
  async ensureDir() {
    if (!this.dir) this.dir = (await api('/api/ws/chatdir')).path;
    return this.dir;
  },
  chats() { return (S.chats || []).map(c => ({ ...c, task: TM.get(c.key) })).filter(c => c.task); },
  isChatPath(p) { return /\/Volvox\/chats\/?$/.test(String(p || '')); },   // 直接聊的文件夹（运行目录 / chats）
  isChatTerm(x) { return this.isChatPath(x?.project || x?.cwd); },
  isChat(t) { return !!t && (S.chats || []).some(c => c.key === t.key); },
  isNew() { return String(S.atDirect || '').startsWith('new:'); },
  cur() { return S.atDirect && !this.isNew() && S.atDirect !== 'all' ? TM.get(S.atDirect) : null; },
  agent() { const t = this.cur(); return t ? t.agents[0] : (this.isNew() ? S.atDirect.slice(4) : this.af || 'claude'); },
  term() { const t = this.cur(); return t ? t.terms.map(id => S.terms.find(x => x.id === id)).find(x => x?.alive) || null : null; },
  newKey() { return 'direct-new:' + this.agent(); },
  // 这段是程序模式（不开终端，直接和它的程序接口对话）；还没开始的新对话也算（马上就会这么开）
  isCx() { const t = this.cur(); return t ? S.terms.find(x => x.id === t.terms[t.terms.length - 1])?.kind === 'cx' : this.cxOn(this.agent()); },   // 看最新那一段
  // 终端守护支持这一家的程序模式（新版才有：Codex 看 cx，别家看 cx-<名字>）、你没关掉
  cxOn(a = 'codex') { return !S.cxOff && !!S.termFeatures?.includes(a === 'codex' ? 'cx' : 'cx-' + a); },
  // 飞书机器人在后台开的对话（标题「飞书 · …」）：工作台认领下来——开在 chats 里的进「直接聊」，开在项目总文件夹里的当总调度，
  // 别的当普通任务。任务编号用终端编号定死（wb:fs-<终端>），两个工作台窗口同时认领也只有一份
  adoptFeishu() {
    const local = TM.local();
    const inTask = new Set(Object.values(local).flatMap(t => t.terms));
    let changed = false;
    for (const term of S.terms || []) {
      if (!term.alive || !/^飞书 · /.test(term.title || '') || inTask.has(term.id) || (S.removed || []).includes(term.id)) continue;
      const project = term.project || term.cwd;
      if (!project) continue;
      const key = 'wb:fs-' + term.id, title = term.title.replace(/^飞书 · /, '');
      if (!local[key]) local[key] = { key, project, title: TM.short(title, 24) || AGENTS[term.agent]?.name, prompt: title, agents: [term.agent], terms: [term.id],
        created: term.created || Date.now() / 1000, tg: null, from: 'feishu' };
      if (this.isChatTerm(term)) S.chats = [{ key, agent: term.agent, t: Date.now() / 1000 }, ...(S.chats || []).filter(c => c.key !== key)].slice(0, 5000);
      else if (/^总调度/.test(title) && isHub(project)) {
        // 电脑上原来那段总调度已经关了（飞书只在没有开着的总调度时才开新的）：换成这段，总调度页看到的就是飞书里聊的这段
        (S.hubs = S.hubs || {})[term.agent] = key;
      }
      changed = true;
    }
    if (changed) { save(); renderTaskSide(true); }
  },

  open(target) {   // target：任务 key 或 'new:<agent>'
    UI_NAV++;
    Peek?.close?.(true);
    if (S.atHub) Hub.leave();
    this.ctl?.dispose(); this.ctl = null;
    S.atDirect = target; S.atOverview = false;
    S.lastView = target === 'all' ? 'chats' : String(target).startsWith('new:') ? 'chats' : 'direct:' + target; save();
    if (S.mode !== 'work') setMode('work', true);
    render(); renderTaskSide(true); renderWsbar(); Dispatch.render();
    native('title', { text: (S.atDirect === 'all' ? '日常聊天' : '直接聊 · ' + (AGENTS[this.agent()]?.name || '')) + ' — Volvox' });
    setTimeout(() => $('.hub-input')?.focus(), 60);
  },
  // 点「四位伙伴」里的一行：接着和它的上一段；没聊过就开新的
  enter(a) {
    const last = this.chats().filter(c => c.agent === a).sort((x, y) => (y.t || 0) - (x.t || 0))[0];
    this.open(last ? last.key : 'new:' + a);
  },
  leave() { S.atDirect = null; this.ctl?.dispose(); this.ctl = null; Skin.follow(null); },

  render() {
    if (this.isAll()) return this.renderAll();
    const keep = keepInput();
    const el = $('#home');
    document.body.classList.add('at-home'); document.body.classList.remove('at-overview');
    $('#grid').replaceChildren();
    this.ctl?.dispose();
    const box = h('div', { class: 'hub-stream' });
    el.replaceChildren(h('div', { class: 'hub-page direct-page' },
      h('div', { class: 'hub-main' }, box, this.composer()),
      h('aside', { class: 'hub-side' }, ...this.side())));
    clearInterval(this.sideTimer);
    this.sideTimer = setInterval(() => { if (!S.atDirect) return clearInterval(this.sideTimer); if (this.outsBox?.isConnected) this.paintOuts(); if (this.listBox?.isConnected && this.listBox._sig !== this.sideSig() + (this.q || '').trim().toLowerCase() + (this.hits ? this.hits.length : '-')) this.paintList(); }, 3000);
    this.ctl = Chat.attach(box, {
      ctx: () => ({ t: this.cur(), term: this.term(), a: this.agent(), project: this.dir || this.cur()?.project, direct: true, newKey: this.newKey() }),
      empty: () => this.welcome(),
      status: term => this.statusRow(term),
      sig: () => [this.sending, S.atDirect, this.sideSig()],
    });
    keep();
  },
  statusRow(term) {
    const t = this.cur();
    term = term || this.term();
    const name = AGENTS[this.agent()]?.name || '';
    if (!t) return this.sending ? h('div', { class: 'hub-status run' }, h('i', { class: 'hub-dots' }, h('b'), h('b'), h('b')), `正在叫醒 ${name}…`) : null;
    const st = term ? termStatus(term) : null;
    if (st?.cls === 'run' || this.sending) return h('div', { class: 'hub-status run' }, h('i', { class: 'hub-dots' }, h('b'), h('b'), h('b')), `${name} 在想` + (st?.doing ? '：' + st.doing : '…'),
      term ? h('button', { class: 'chat-stop', title: '让它停下（等于按 Esc）', onclick: () => termApi(`/api/terms/${term.id}/input`, { text: '\x1b', enter: false }) }, '停下') : null);
    if (st?.cls === 'wait') return approveRow(term, st, () => this.termView());
    // 程序模式出错（这一轮失败 / 进程意外退出）：没有终端画面可看，错误写在这里
    const last = t.terms.map(id => S.terms.find(x => x.id === id)).filter(Boolean).pop();
    if (last?.kind === 'cx' && last.cx_error) return h('div', { class: 'hub-status wait' }, `${name} 出错了：${last.cx_error}` + (last.alive ? '' : '（再说一句会接着聊）'));
    return null;
  },
  welcome() {
    const a = this.agent();
    const missing = !!S.setup?.agents && !S.setup.agents[a]?.installed;   // 这一位还没装：先说清楚，别等发出去才报错
    return h('div', { class: 'hub-hi' },
      logoImg(a, 'logo xl'),
      h('b', {}, `和 ${AGENTS[a].name} 直接聊`),
      h('p', {}, `不经过总调度：它就是 ${AGENTS[a].name} 本身，不派活、不建项目、不碰你的项目文件，用的是你原来的订阅额度。想让它看某个文件，拖进来或打 @。聊成正事了，右边可以交给总调度，或带到项目里接着做。`),
      missing ? h('p', {}, `这台电脑上好像还没装好 ${AGENTS[a].name}，现在发消息它多半收不到。`) : null,
      missing ? this.pickRow(a) : null);
  },
  // 已经装好的帮手。设置还没读到时不下结论，先照常都列出来
  have() { const ag = S.setup?.agents; return ag ? WORKERS().filter(k => ag[k]?.installed) : WORKERS(); },
  // 空态里直接给几位帮手的按钮：点谁和谁聊（0 个项目时左栏没有「四位伙伴」，文案不能让人去左边找）；一个都没装就带去设置
  pickRow(skip) {
    const have = this.have().filter(k => k !== skip);
    const row = { class: 'dcp-new', style: { justifyContent: 'center' } };
    if (!have.length) return h('div', row, h('span', {}, skip ? '别的帮手也还没装好：先去「设置」接上一位。' : '还没有装好的 AI 帮手：先去「设置」接上一位，再回来聊。'), h('button', { class: 'btn', onclick: () => Setup.settings() }, '打开设置'));
    return h('div', row, h('span', {}, skip ? '先和装好的聊：' : '点谁就和谁聊：'), ...have.map(k => h('button', { class: 'dcp-nb', title: `和 ${AGENTS[k].name} 开一段新的直接聊`, onclick: () => this.open('new:' + k) }, logoImg(k, 'logo face'), AGENTS[k].name)));
  },

  /* ---------- 输入框（和总调度页同一套样式） ---------- */
  composer() {
    const a = this.agent();
    const inp = h('textarea', { class: 'hub-input', rows: 1, placeholder: `跟 ${AGENTS[a].name} 说…（↵ 发送，⇧↵ 换行；它在忙时 ↵ 排队、⌘↵ 立刻插话）· 能贴截图、拖文件、打 @ 选文件`, value: this.draft,
      oninput: e => { this.draft = e.target.value; Hub.fit(e.target); },
      onkeydown: e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !inp._ac?.open) { e.preventDefault(); this.submit(e.metaKey); } } });
    Chat.wireInput(inp, () => this.dir || HUB(), () => this.agent());
    Chat.suggest(inp, () => this.term());
    return h('div', { class: 'hub-comp' },
      Chat.queueBar(this.term()?.id),
      h('div', { class: 'hub-box' }, inp,
        h('div', { class: 'hub-bar' },
          Voice.micButton(() => $('.hub-input')),
          Voice.convo.button('direct'),
          PERM.mount(() => this.agent(), () => this.term() || this.cur()?.terms.map(id => S.terms.find(x => x.id === id)).find(Boolean), 'direct'),
          h('span', { class: 'hub-sp' }),
          h('em', { class: 'hub-meta' }, this.metaText()),
          h('button', { class: 'hc-go sm hub-send', onclick: () => this.submit() }, '发送 ↵'))));
  },
  metaText() {
    const a = this.agent(), t = this.cur();
    return [AGENTS[t ? t.agents[0] : a].name, '直接聊', this.isCx() ? '程序模式' : ''].filter(Boolean).join(' · ');   // 模型、思考强度在左边的按钮上
  },
  submit(steer) {
    const i = $('.hub-input');
    const raw = (i?.value || '').trim();
    const v = PERM.wrap(raw, 'direct');
    if (!v) return;
    const a = this.cur()?.agents?.[0] || this.agent();
    if (S.setup?.agents && !Setup.isLoggedIn(a)) { toast(Setup.whyNotReady(a) + '（你写的字还在框里）', 'err'); return; }
    if (!S.online.term) { toast('后台小助手没在运行，现在发不出去（你写的字还在框里；点左下角重启）', 'err'); return; }
    if (this.sending) {   // 还在叫醒它：这句先排着（显示在对话里），叫醒后按顺序发出去
      (this.later = this.later || []).push({ v, steer, a: this.agent(), k: S.atDirect });
      i.value = ''; this.draft = ''; Hub.fit(i);
      Chat.sent(this.cur()?.key || this.newKey(), v);
      toast(`还在叫醒 ${AGENTS[this.agent()].name}，这句排好了，叫醒后自动发`, 'ok');
      return;
    }
    const k = this.cur()?.key || this.newKey();
    if (this.lastSent && this.lastSent.k === k && this.lastSent.v === v && Date.now() - this.lastSent.t < 15000) { toast('这句刚发过，它在回了，稍等一下', 'ok'); return; }
    this.lastSent = { k, v, t: Date.now() };
    i.value = ''; this.draft = ''; Hub.fit(i); this.send(v, { steer, raw });
  },

  // 发出去：还没开始就开一段（开在 chats 文件夹里）；终端关了就接回原对话
  async send(text, opt = {}) {
    text = (text || '').trim();
    if (!text) return;
    for (let i = 0; i < 40 && this.sending; i++) await new Promise(r => setTimeout(r, 250));
    if (this.sending) return;
    let t = opt.key ? TM.get(opt.key) : this.cur();   // opt.key：叫醒期间排着的话，认准原来那段对话（用户可能已经切走了）
    const a = t ? t.agents[0] : this.agent(), nk = 'direct-new:' + a;
    let newK = null;
    try {
      if (!t) {
        this.sending = true;
        Chat.sent(nk, text); this.ctl?.paint(true);
        const dir = await this.ensureDir();
        await startTask(text, [a], { project: dir, stay: true, quiet: true, ...(Direct.cxOn(a) ? { kind: 'cx' } : {}), title: (Review.isMsg(text) ? '审图 · ' + base((text.match(/要改的原图[^：]*：@?(\/[^；]+?)（/) || [])[1] || '') : TM.short(text, 24)) || AGENTS[a].name, prompt: text,
          model: canModel(a) ? S.chatModels?.[a] || '' : '', effort: canEffort(a) ? S.chatEfforts?.[a] || '' : '',
          onKey: k => { newK = k; S.chats = [{ key: k, agent: a, t: Date.now() / 1000 }, ...(S.chats || []).filter(c => c.key !== k)].slice(0, 5000); if (S.atDirect === 'new:' + a) S.atDirect = k; save(); } });
        if (Chat.pending[nk]?.length && newK) { Chat.pending[newK] = [...(Chat.pending[newK] || []), ...Chat.pending[nk]]; Chat.pending[nk] = []; }
        this.sending = false;
        if (S.atDirect === newK) { this.render(); renderTaskSide(true); renderWsbar(); }
        await this.sendLater(newK);
        return;
      }
      let term = t.terms.map(id => S.terms.find(x => x.id === id)).find(x => x?.alive) || null;
      if (!term) {
        this.sending = true; this.ctl?.paint(true);
        const dead = t.terms.map(id => S.terms.find(x => x.id === id)).find(Boolean);
        if (dead?.session_id && !await okToResume(dead.session_id)) throw new Error('这段对话正在别处开着');
        if (dead) { const id = await reviveTerm(dead); term = S.terms.find(x => x.id === id); }
      }
      if (!term) throw new Error(`${AGENTS[a].name} 的终端没起来`);
      const r = await Chat.deliver(t, text, { ...opt, term });
      if (r === 'queued') Chat.renderQueues();
      const c = (S.chats || []).find(x => x.key === t.key); if (c) { c.t = Date.now() / 1000; save(); }
    } catch (e) {
      toast('没发出去（你的字已放回输入框）：' + e.message, 'err');
      Chat.unsent(t?.key || nk, text);
      const restore = opt.raw || text;
      const inp = $('.hub-input');
      if (inp && !inp.value.trim()) { inp.value = restore; this.draft = restore; Hub.fit(inp); }
      else if (!this.draft) this.draft = restore;
    }
    this.sending = false;
    this.ctl?.paint(true);
    if (!opt.key) await this.sendLater(t?.key);
  },
  // 叫醒期间排着的话：一句一句交给正常发送（它在忙就进排队栏）
  async sendLater(key) {   // key：刚开好的那段对话（新对话排着的话都归它）
    const q = (this.later || []).splice(0);
    for (const it of q) {
      const k = String(it.k || '').startsWith('new:') ? key : it.k;
      const t = k ? TM.get(k) : null;
      if (!t || t.agents[0] !== it.a) { toast('对话没开起来，有一句排着的没发（已复制）：「' + it.v.slice(0, 30) + '」', 'err'); native('copy', { text: it.v }); Chat.unsent('direct-new:' + it.a, it.v); continue; }
      Chat.unsent(t.key, it.v); Chat.unsent('direct-new:' + it.a, it.v);   // 先撤掉占位的那条，正常发送会重新画上
      await this.send(it.v, { steer: it.steer, key: t.key });
    }
  },

  /* ---------- 右边：聊成正事了 ---------- */
  side() {
    const t = this.cur(), a = this.agent();
    const head = (zh, en) => h('div', { class: 'trl-h' }, h('b', {}, zh), S.lang === 'en' ? null : h('i', { class: 'hud-en' }, en));
    if (this.qAgent !== a) { this.q = ''; this.hits = null; this.qAgent = a; }
    this.listBox = h('div', { class: 'direct-list' });
    const search = h('input', { class: 'direct-search', type: 'search', placeholder: '搜标题和聊天内容…', value: this.q || '',
      oninput: e => { this.q = e.target.value; this.hits = null; this.paintList(); clearTimeout(this.qTimer); this.qTimer = setTimeout(() => this.searchContent(), 350); },
      onkeydown: e => { if (e.key === 'Escape') { e.target.value = ''; this.q = ''; this.hits = null; this.paintList(); } } });
    this.paintList();
    // 这段对话做出来的文件（只算这一段：直接聊都开在同一个 chats 文件夹里，按文件夹列会混进别的对话）
    this.outsBox = t ? h('div', { class: 'dc-outs' }) : null;
    this.outsHead = t ? h('em', { class: 'dc-outs-n' }) : null;
    if (t) this.paintOuts(true);
    return [
      t ? h('section', { class: 'trl-sec dc-outs-sec' }, h('div', { class: 'trl-h' }, h('b', {}, '这段对话的产出'), this.outsHead, S.lang === 'en' ? null : h('i', { class: 'hud-en' }, 'OUTPUTS')), this.outsBox) : null,
      h('section', { class: 'trl-sec' }, head(`和 ${AGENTS[a].name} 的对话`, 'CHATS'), search, this.listBox,
        h('button', { class: 'dc-all', onclick: () => this.open('all') }, '全部日常聊天 →')),
      h('section', { class: 'trl-sec' }, head('聊成正事了', 'NEXT'),
        t ? h('div', { class: 'direct-acts' },
          h('button', { class: 'btn', title: '把这段对话的最后几轮带给总调度，由它建项目、派活（发出前你还能改）', onclick: () => this.toHub() }, '✦ 交给总调度'),
          h('button', { class: 'btn', title: '选一个项目，在那里开一个新任务接着做（带上这段对话的最后几轮）', onclick: e => this.toProject(e) }, '带到项目里接着做')) :
          h('div', { class: 'trl-empty' }, '先聊着。聊出要做的事时，这里可以一键交给总调度，或带到某个项目里接着做。')),
      // 怎么用：第一次看一眼就行；开着对话时收起来，给产出腾地方
      h('details', { class: 'trl-sec dc-tips', open: !t },
        h('summary', {}, head('怎么用', 'TIPS')),
        h('div', { class: 'hub-tips' },
          h('p', {}, `这里的 ${AGENTS[a].name} 不带总调度的规则：不会派活、不会建项目、不会主动去改你的项目文件。`),
          h('p', {}, '按住 ⌥ 说话松开发送；「对话模式」能像打电话一样和它聊，它用自己的声音回你。'),
          h('p', {}, '想换一位聊：点顶上那排头像；上面的列表能回到以前的对话，或开一段新的。'),
          t && !this.isCx() ? h('p', {}, '想看原始终端：右上角「终端视图」。') : null)),
    ];
  },
  // 这段对话的产出：它新建 / 改过的文件 + 命令里写出的图片视频音频；终端换过几次就合起来
  outputs(t) {
    const files = {};
    for (const id of this.tidsOf(t)) {
      const d = TaskPage.cache[id];
      if (!d) {   // 还没读过的（以前的终端）读一次；正在聊的那段由对话视图定时刷新
        this.outsAsked = this.outsAsked || {};
        if (!this.outsAsked[id]) { this.outsAsked[id] = 1; api('/api/tasks/' + encodeURIComponent(id)).then(x => { TaskPage.cache[id] = x; this.paintOuts(); }).catch(() => {}); }
        continue;
      }
      for (const f of d.outputs || []) {
        if (/\/\.agentbar\/|tool-results|\/tmp\/|\/\._/.test(f.path)) continue;
        const k = Viewers.kindOf(f.path);
        if (f.kind === 'mention' && !['image', 'video', 'audio'].includes(k)) continue;
        if (k === 'dir') continue;
        const o = files[f.path];
        if (!o || (f.t || 0) > o.t) files[f.path] = { path: f.path, kind: f.kind, t: f.t || 0 };
      }
      // 回复里写出来的图片 / 视频路径也算（比如 Codex 用脚本拼路径写出新图，命令里看不到路径，只在回复里说「成图为 …」）
      for (const x of this.said(id, d)) if (!files[x.path]) files[x.path] = x;
    }
    // 审图台认过的版本链：每一版都算进来（-v2 这类常常是这么认出来的）
    if (typeof Review !== 'undefined') for (const f of Object.values(files)) {
      if (Viewers.kindOf(f.path) !== 'image') continue;
      const rs = Review.peek(f.path, 30000, () => this.paintOuts());
      for (const v of rs?.versions || []) if (!v.moved && !files[v.path]) files[v.path] = { path: v.path, kind: 'review', t: v.t || f.t };
    }
    return Object.values(files).sort((a, b) => b.t - a.t);
  },
  // 读这段对话的回复，挑出里面写到的图片 / 视频绝对路径；轮数变了才重读
  said(id, d) {
    this.saidCache = this.saidCache || {};
    const c = this.saidCache[id], n = (d.rounds || []).length + ':' + (d.outputs || []).length;
    if (!c || (c.n !== n && !c.busy)) {
      const keep = c?.paths || [];
      this.saidCache[id] = { n, paths: keep, busy: true };
      api('/api/tasks/' + encodeURIComponent(id) + '/messages').then(r => {
        const found = {};
        for (const m of r.messages || []) {
          if (m.role === 'user') continue;
          for (const x of String(m.text || '').matchAll(/(\/(?:Users|Volumes|private|tmp|opt)\/[^\n`'"<>|（）()，。；、*]+?\.(?:png|jpe?g|webp|gif|svg|mp4|mov|webm))(?![\w.])/gi)) found[x[1]] = { path: x[1], kind: 'said', t: m.t || 0 };
        }
        // 只留真有这个文件的，时间用文件自己的修改时间（回复的时间是这一轮开头，比真写出来早）；回复里的路径可能是半句话拼出来的
        const dirs = [...new Set(Object.values(found).map(x => dirOf(x.path)))].slice(0, 12);
        return Promise.all(dirs.map(dd => api('/api/ws/dir?path=' + encodeURIComponent(dd)).then(r => r.items || []).catch(() => []))).then(lists => {
          const at = {}; for (const it of lists.flat()) at[it.path] = it.mtime;
          this.saidCache[id] = { n, paths: Object.values(found).filter(x => at[x.path] != null).map(x => ({ ...x, t: at[x.path] || x.t })) };
          this.paintOuts();
        });
      }).catch(() => { this.saidCache[id] = { n, paths: keep }; });
    }
    return this.saidCache[id].paths;
  },
  paintOuts(force) {
    const box = this.outsBox, t = this.cur();
    if (!box || !t) return;
    const outs = this.outputs(t);
    const sig = outs.map(f => f.path + f.t).join('|') + (this.outsAll ? '+all' : '');
    if (!force && box._sig === sig) return;
    box._sig = sig;
    // 同一张图的几版串成一组：审图台认过的按它的版本链，其余按「去掉 -v2 / _final / (1) 后同名」
    const vkey = p => base(p).replace(/(?:[-_ ](?:v\d+|final|定稿|改|new))+(?=\.[^.]+$)|\s*\(\d+\)(?=\.[^.]+$)/ig, '').toLowerCase();
    // 一个文件可能同时属于「审图版本链」和「同名去后缀」两种分组：有交集就并成一组（新图常和原图不在同一个文件夹）
    const gOf = new Map(), groups = [];
    for (const f of outs) {
      const rs = typeof Review !== 'undefined' ? Review.cache[f.path] : null;
      const keys = ['n:' + vkey(f.path), ...(rs?.versions?.length > 1 ? ['rv:' + rs.versions[0].path, ...rs.versions.map(v => 'n:' + vkey(v.path))] : [])];
      const hit = [...new Set(keys.map(k => gOf.get(k)).filter(Boolean))];
      let g = hit[0];
      if (!g) { g = []; groups.push(g); }
      for (const o of hit.slice(1)) { g.push(...o); o.length = 0; }
      g.push(f);
      for (const k of keys) gOf.set(k, g);
      for (const x of g) gOf.set('n:' + vkey(x.path), g);
    }
    const all = groups.filter(g => g.length).map(g => g.sort((a, b) => b.t - a.t));
    const vis = all.filter(g => ['image', 'video'].includes(Viewers.kindOf(g[0].path)));
    const other = all.filter(g => !vis.includes(g));
    this.outsHead.textContent = all.length ? `${all.length} 项` : '';
    if (!outs.length) {
      box.replaceChildren(h('div', { class: 'trl-empty' }, `${AGENTS[this.agent()].name} 在这段对话里新建或改过的文件会出现在这里。图片点开能直接框选提意见。`));
      return;
    }
    const drag = p => e => e.dataTransfer.setData('text/x-agent-path', p);
    const nV = this.outsAll ? vis.length : 6, nO = this.outsAll ? other.length : 4;
    const tile = g => {
      const f = g[0], rs = typeof Review !== 'undefined' ? Review.cache[f.path] : null;
      const note = rs?.waiting ? '等新版' : rs?.final ? '已定稿' : g.length > 1 ? `${g.length} 版` : '';
      return h('button', { class: 'dc-tile', title: f.path + (g.length > 1 ? `\n共 ${g.length} 个版本，这是最新的` : ''), draggable: 'true', ondragstart: drag(f.path), onclick: () => Peek.open(f.path) },
        h('img', { src: thumb(f.path, 200), loading: 'lazy', onerror: e => { if (f.kind === 'said' || f.kind === 'review') e.target.closest('.dc-tile')?.remove(); else e.target.replaceWith(h('span', { class: 'dc-tile-ic' }, Viewers.iconFor(f.path))); } }),
        Viewers.kindOf(f.path) === 'video' ? h('i', { class: 'dc-play' }, icon('play')) : null,
        note ? h('b', { class: 'dc-ver' + (rs?.waiting ? ' wait' : rs?.final ? ' final' : '') }, note) : null,
        h('span', {}, /^(?:exec|ig|image|img|gen)?[-_]?[0-9a-f]{8}-?[0-9a-f-]{8,}(?:[-_]v\d+)?\.\w+$/i.test(base(f.path)) ? `出图 · ${ago(f.t)}` : base(f.path)));
    };
    const row = g => {
      const f = g[0];
      return h('button', { class: 'dc-row', title: f.path, draggable: 'true', ondragstart: drag(f.path), onclick: () => Peek.open(f.path) },
        h('span', { class: 'dc-row-ic' }, Viewers.iconFor(f.path)), h('b', {}, base(f.path)),
        h('em', {}, (g.length > 1 ? `${g.length} 版 · ` : '') + (f.kind === 'write' ? '新建 ' : f.kind === 'edit' ? '改过 ' : '') + ago(f.t)));
    };
    const more = vis.length - nV + other.length - nO;
    box.replaceChildren(
      vis.length ? h('div', { class: 'dc-grid' }, ...vis.slice(0, nV).map(tile)) : null,
      other.length ? h('div', { class: 'dc-rows' }, ...other.slice(0, nO).map(row)) : null,
      more > 0 || this.outsAll ? h('button', { class: 'dc-all', onclick: () => { this.outsAll = !this.outsAll; this.paintOuts(true); } }, this.outsAll ? '收起' : `还有 ${more} 个 · 全部展开`) : null);
  },
  tidsOf(t) {   // 一段直接聊对应的对话记录编号（终端换过就有几个）；记进列表里，终端被清掉以后也搜得到
    const c = (S.chats || []).find(x => x.key === t.key);
    const ids = new Set([...(c?.tids || []), ...(t.tg ? [t.tg] : [])]);
    for (const id of t.terms || []) { const x = S.terms.find(y => y.id === id); if (x?.session_id) ids.add(Chat.tidOf(x)); }
    const out = [...ids].filter(Boolean);
    if (c && out.length !== (c.tids || []).length) { c.tids = out; save(); }
    return out;
  },
  paintList() {
    const box = this.listBox; if (!box) return;
    const a = this.agent(), q = (this.q || '').trim().toLowerCase();
    let mine = this.chats().filter(c => c.agent === a).sort((x, y) => (y.t || 0) - (x.t || 0));
    for (const c of mine) this.tidsOf(c.task);
    const snip = {};
    if (q) {
      if (this.hits) for (const c of mine) { const hit = this.hits.find(x => this.tidsOf(c.task).includes(x.tid)); if (hit) snip[c.key] = hit.snippet; }
      mine = mine.filter(c => (c.task.title + ' ' + (c.task.prompt || '')).toLowerCase().includes(q) || snip[c.key]);
    }
    box.replaceChildren(
      q ? null : h('button', { class: 'ovs-dc new' + (this.isNew() ? ' on' : ''), onclick: () => this.open('new:' + a) }, h('b', {}, '＋'), h('span', {}, '新对话')),
      ...mine.map(c => h('button', { class: 'ovs-dc' + (S.atDirect === c.key ? ' on' : '') + (snip[c.key] ? ' hit' : ''), title: c.task.prompt || c.task.title, onclick: () => this.open(c.key) },
        h('div', { class: 'dc-b' }, h('span', {}, c.task.title), snip[c.key] ? h('em', { class: 'dc-snip' }, snip[c.key]) : null),
        TM.status(c.task)?.cls === 'run' ? h('i', { class: 'dot run' }) : h('em', { class: 'ovs-ago' }, ago(c.t)))),
      q && !mine.length ? h('div', { class: 'trl-empty' }, this.hits ? '没找到。' : '在找…') : null,
      !q && mine.length > 8 ? h('div', { class: 'dc-count' }, `共 ${mine.length} 段`) : null);
    box._sig = this.sideSig() + q + (this.hits ? this.hits.length : '-');
  },
  async searchContent() {
    const q = (this.q || '').trim();
    if (!q) return;
    try {
      const r = await api('/api/ws/chatsearch?' + new URLSearchParams({ q, agent: this.agent() }));
      if ((this.q || '').trim() === q) { this.hits = r.hits || []; this.paintList(); }
    } catch (e) { this.hits = []; this.paintList(); }
  },
  async transcript(max = 10) {
    const t = this.cur(), term = this.term() || t?.terms.map(id => S.terms.find(x => x.id === id)).find(Boolean);
    const tid = (term && Chat.tidOf(term)) || t?.tg;
    if (!tid) return '';
    try {
      const msgs = ((await api('/api/tasks/' + encodeURIComponent(tid) + '/messages')).messages || []).filter(m => m.text && (m.role === 'user' || m.role === 'assistant'));
      return msgs.slice(-max).map(m => (m.role === 'user' ? '我：' : AGENTS[this.agent()].name + '：') + TM.short(Chat.clean(m.text).replace(/\s+/g, ' '), 400)).join('\n');
    } catch (e) { return ''; }
  },
  async toHub() {
    const tr = await this.transcript();
    const text = `（从「直接聊 · ${AGENTS[this.agent()].name}」转过来的，下面是那段对话的最后几轮）\n${tr}\n\n接下来请你：`;
    Hub.open();
    setTimeout(() => Hub.insert(text), 120);
    toast('带过去了：在输入框里补一句要它做什么，再发出去', 'ok');
  },
  toProject(e) {
    $('#pj-menu')?.remove();
    const r = e.currentTarget.getBoundingClientRect();
    const m = h('div', { id: 'pj-menu', class: 'more-pop on', style: { position: 'fixed', left: r.left + 'px', top: (r.bottom + 6) + 'px', maxHeight: '320px', overflow: 'auto', minWidth: '240px' }, onclick: ev => ev.stopPropagation() },
      ...S.projects.filter(p => !p.parent).slice(0, 60).map(p => h('button', { onclick: async () => {
        m.remove();
        if (!await ask(`带到「${p.name}」里接着做？`, `会在这个项目里开一个新任务（还是 ${AGENTS[this.agent()].name}），把这段对话的最后几轮带过去。这段直接聊留着不动。`, '开任务')) return;
        const tr = await this.transcript();
        const text = `（从「直接聊」转过来的，下面是那段对话的最后几轮）\n${tr}\n\n现在在这个项目里接着做：先说你理解的要做什么、打算怎么做，等我确认再动手。`;
        const agent = this.agent() || 'claude';   // 先记下是哪家：leave() 会清掉 S.atDirect，之后再读就成了默认的 Claude
        this.leave(); switchProject(p.path);
        await startTask(text, [agent], { project: p.path, title: TM.short(tr.split('\n').find(l => l.startsWith('我：'))?.slice(2) || '接着直接聊', 24) });
      } }, p.name)));
    document.body.append(m);
    setTimeout(() => document.addEventListener('click', () => m.remove(), { once: true }), 0);
  },

  /* ---------- 顶栏 ---------- */
  bar(bar) {
    if (this.isAll()) return this.barAll(bar);
    const a = this.agent(), t = this.cur();
    const c = t ? TM.context(t) : null;
    bar.replaceChildren(
      h('span', { class: 'lvl-badge l1 direct' }, icon('chat'), '直接聊'),
      h('div', { class: 'hub-who-row' }, ...WORKERS().map(x => h('button', { class: 'ov-who-a' + (x === a ? ' on' : ''), title: x === a ? `正在和 ${AGENTS[x].name} 聊` : `和 ${AGENTS[x].name} 开一段新的直接聊`, onclick: () => { if (x !== a) this.open('new:' + x); } }, logoImg(x, 'logo face'), AGENTS[x].name))),
      h('span', { class: 'hub-sp' }),
      c ? h('span', { class: 'ctx ' + CtxGuard.level(c.pct), title: `这段对话用了上下文的 ${c.pct}%` }, h('span', { class: 'ctx-l' }, '上下文'), h('span', { class: 'ctx-bar' }, h('i', { style: { width: Math.min(100, c.pct) + '%' } })), h('b', {}, c.pct + '%')) : null,
      h('div', { class: 'ws-actions' },
        t ? h('button', { title: `和 ${AGENTS[a].name} 开一段新的（这段留在左边列表里）`, onclick: () => this.open('new:' + a) }, '新对话') : null,
        t && !this.isCx() ? h('button', { title: '看原始终端', onclick: () => this.termView() }, '终端视图') : null,
        h('button', { onclick: () => goOverview() }, '← 全部项目')));
  },
  termView() {
    const term = this.term();
    if (!term) { toast('终端没开着：说一句话就会接上', 'err'); return; }
    revealTerm(term.id);
  },


  /* ---------- 「日常聊天」总览：所有直接聊，像项目总览那样一张张卡片 ---------- */
  isAll() { return S.atDirect === 'all'; },
  renderAll() {
    const el = $('#home');
    document.body.classList.add('at-home'); document.body.classList.remove('at-overview');
    $('#grid').replaceChildren();
    this.ctl?.dispose(); this.ctl = null;
    this.gridBox = h('div', { class: 'dcp-list' });
    const search = h('input', { class: 'direct-search dcp-search', type: 'search', placeholder: '搜所有聊天：标题和聊天内容…', value: this.aq || '',
      oninput: e => { this.aq = e.target.value; this.ahits = null; this.paintAll(); clearTimeout(this.aqT); this.aqT = setTimeout(() => this.searchAll(), 350); },
      onkeydown: e => { if (e.key === 'Escape') { e.target.value = ''; this.aq = ''; this.ahits = null; this.paintAll(); } } });
    const all = this.chats();
    const chips = h('div', { class: 'dcp-chips' }, ...[['', '全部'], ...WORKERS().map(a => [a, AGENTS[a].name])].map(([a, n]) =>
      h('button', { class: 'dcp-chip' + (a ? '' : ' all') + ((this.af || '') === a ? ' on' : ''), onclick: () => { this.af = a; this.ahits = null; this.renderAll(); if (this.aq) this.searchAll(); } },
        a ? logoImg(a, 'logo face') : null, h('span', {}, n), h('em', {}, String(all.filter(c => !a || c.agent === a).length)))));
    const news = h('div', { class: 'dcp-new' }, h('span', {}, '开新对话'),
      ...WORKERS().map(a => h('button', { class: 'dcp-nb', title: `和 ${AGENTS[a].name} 开一段新的直接聊`, onclick: () => this.open('new:' + a) }, logoImg(a, 'logo face'), AGENTS[a].name)));
    el.replaceChildren(h('div', { class: 'dcp-page' },
      h('div', { class: 'dcp-head' }, h('div', { class: 'dcp-title' }, h('b', {}, '日常聊天'), h('em', {}, '不经过总调度、直接和某一家聊的都在这里。聊天记录存在各家自己的记录里，关掉 Volvox 也不会丢。')), news),
      h('div', { class: 'dcp-tools' }, chips, search),
      this.gridBox));
    this.paintAll();
    clearInterval(this.allTimer);
    this.allTimer = setInterval(() => { if (!this.isAll()) return clearInterval(this.allTimer); if (this.gridBox?.isConnected && this.gridBox._sig !== this.allSig()) this.paintAll(); }, 3000);
    setTimeout(() => this.loadLast(), 50);
  },
  allSig() { return this.sideSig() + (this.af || '') + (this.aq || '') + (this.ahits ? this.ahits.length : '-') + Object.keys(this.lastMsg || {}).length + this.have().join(); },   // 装好的帮手变了（刚在设置里接上一位）空态的按钮也要跟着变
  paintAll() {
    const box = this.gridBox; if (!box) return;
    const q = (this.aq || '').trim().toLowerCase(), af = this.af || '';
    let list = this.chats().filter(c => !af || c.agent === af).sort((x, y) => (y.t || 0) - (x.t || 0));
    for (const c of list) this.tidsOf(c.task);
    const snip = {};
    if (q) {
      if (this.ahits) for (const c of list) { const hit = this.ahits.find(x => this.tidsOf(c.task).includes(x.tid)); if (hit) snip[c.key] = hit.snippet; }
      list = list.filter(c => (c.task.title + ' ' + (c.task.prompt || '')).toLowerCase().includes(q) || snip[c.key]);
    }
    const d0 = new Date(); d0.setHours(0, 0, 0, 0);
    const today = d0.getTime() / 1000;
    const groups = [['今天', c => (c.t || 0) >= today], ['这周', c => (c.t || 0) >= today - 6 * 86400 && (c.t || 0) < today], ['更早', c => (c.t || 0) < today - 6 * 86400]];
    const card = c => {
      const st = TM.status(c.task)?.cls, last = this.lastMsg?.[c.key];
      return h('div', { class: 'dcp-card' + (st === 'run' ? ' run' : ''), style: { '--a': AGENTS[c.agent]?.color }, onclick: () => this.open(c.key) },
        h('div', { class: 'dcp-c-h' }, logoImg(c.agent, 'logo face'), h('span', { class: 'dcp-c-n' }, AGENTS[c.agent]?.name || c.agent), st === 'run' ? h('i', { class: 'dot run', title: '正在回复' }) : null, h('em', {}, ago(c.t)),
          h('button', { class: 'dcp-x', title: '从列表移除（聊天记录还在）', onclick: async e => {
            e.stopPropagation();
            if (!await ask('从列表移除？', `「${c.task.title}」不再显示在这里。聊天记录本身不删，各家自己的记录里还在。`, '移除')) return;
            S.chats = (S.chats || []).filter(x => x.key !== c.key); save(); this.paintAll(); renderTaskSide(true);
          } }, '×')),
        h('b', { class: 'dcp-c-t' }, c.task.title),
        snip[c.key] ? h('p', { class: 'dcp-c-s hit' }, snip[c.key]) : last ? h('p', { class: 'dcp-c-s' }, last) : c.task.prompt ? h('p', { class: 'dcp-c-s' }, '我：' + TM.short(c.task.prompt, 60)) : null);
    };
    const parts = [];
    for (const [n, f] of groups) { const g = list.filter(f); if (!g.length) continue; parts.push(h('div', { class: 'dcp-sec' }, h('b', {}, n), h('i', { class: 'hud-en' }, { '今天': 'TODAY', '这周': 'THIS WEEK', '更早': 'EARLIER' }[n]), h('em', {}, g.length)), h('div', { class: 'dcp-grid' }, ...g.map(card))); }
    box.replaceChildren(...(parts.length ? parts : [h('div', { class: 'dcp-empty' }, q ? (this.ahits ? '没找到。' : '在找…') : af && this.chats().length ? `还没有和 ${AGENTS[af]?.name || af} 的聊天。` : [h('div', { style: { marginBottom: '14px' } }, '还没有日常聊天。这里可以不经过总调度，直接和某一位 AI 帮手聊。'), this.pickRow()])]));
    box._sig = this.allSig();
  },
  async searchAll() {
    const q = (this.aq || '').trim();
    if (!q) return;
    try {
      const r = await api('/api/ws/chatsearch?' + new URLSearchParams({ q, agent: this.af || '' }));
      if ((this.aq || '').trim() === q) { this.ahits = r.hits || []; this.paintAll(); }
    } catch (e) { this.ahits = []; this.paintAll(); }
  },
  async loadLast() {   // 卡片上显示最后一句回复（只取最近 30 段）
    this.lastMsg = this.lastMsg || {}; this.lastAt = this.lastAt || {};
    const list = this.chats().sort((x, y) => (y.t || 0) - (x.t || 0)).slice(0, 30).filter(c => this.lastAt[c.key] !== c.t);
    for (const c of list) {
      const tid = this.tidsOf(c.task).slice(-1)[0];
      if (!tid) continue;
      try {
        const ms = (await api('/api/tasks/' + encodeURIComponent(tid) + '/messages')).messages || [];
        const last = [...ms].reverse().find(m => m.role === 'assistant' && m.text);
        if (last) this.lastMsg[c.key] = TM.short(Chat.clean(last.text).replace(/\s+/g, ' '), 90);
        this.lastAt[c.key] = c.t;
      } catch (e) {}
    }
    if (this.isAll()) this.paintAll();
  },
  barAll(bar) {
    bar.replaceChildren(h('span', { class: 'lvl-badge l1 direct' }, icon('chat'), '日常聊天'), h('span', { class: 'hub-sp' }),
      h('div', { class: 'ws-actions' }, h('button', { onclick: () => goOverview() }, '← 全部项目')));
  },

  sideSig() { return JSON.stringify([S.atDirect, (S.chats || []).map(c => [c.key, Math.floor(c.t / 60)]), this.chats().map(c => TM.status(c.task)?.cls)]); },
};
window.Direct = Direct;
