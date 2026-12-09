/* Volvox · 新人引导（方向 A「陪练式」）+ 术语就地解释 + 后台小助手恢复
 *
 * 核心原则：
 * 1. 不另开遮住全屏的引导弹窗：真实界面就在那儿，陪练用亮框 + 气泡带着点真实按钮。
 * 2. 「下一步」永远按真实状态实时算出来（有没有文件夹 → 有没有登录并接上的帮手 → 后台小助手在不在
 *    → 写没写字 → 任务在不在等批准 / 二次确认 → 有没有没验收的产出），中途退出、乱点、过几天回来都能接上。
 * 3. 任何时候都能「退出陪练」；还没选文件夹时自动建 ~/Volvox 并告诉用户去右上角「设置」改。
 * 4. 术语就地解释（虚线下划线）和禁用按钮说明原因全站通用。
 */
'use strict';

/* ---------------- 术语就地解释 + 禁用原因小气泡 ---------------- */
const Gloss = {
  DICT: {
    '项目': ['项目', '就是电脑上的一个文件夹。一件事的聊天记录、派出去的活、做出来的文件都放在一起。'],
    '帮手': ['AI 帮手', '能自己动手干活的 AI：会读写文件、跑程序，不只是陪你聊天。Claude、Codex、Gemini、Grok Build 都是。', '界面别处也叫 Agent'],
    '接上': ['接上', '让 Volvox 看得到这位帮手现在是在忙、停了、还是在等你批准，并且几家之间能共用任务记忆。不会读你的聊天内容，也不会替你批准任何事。'],
    '总调度': ['总调度', '相当于项目经理。你把事情说给它，它来决定放进哪个项目、交给哪位帮手、要不要拆成几件小活。'],
    '任务': ['任务', '你派出去的一件活。每件活有自己的一页：看它干活的过程、批准它的请求、看它做出来的东西。'],
    '批准': ['批准', '帮手要做有风险的事（删文件、联网下载、装东西）之前会停下来问你。你点了允许，它才会做。'],
    '产出': ['产出', '帮手做出来的文件。列在任务页右边的产出库里，点一下就能看，不用去文件夹里翻。'],
    '后台小助手': ['后台小助手', 'Volvox 在后台开着的一个小程序，负责替你启动帮手、把你的话传过去。它没在运行，话就发不出去。', '技术名：终端守护'],
    '自动判断': ['自动判断', '帮手动手之前要不要先问你。「自动判断」= 安全的事直接做，有风险的事先问。除了「全部放行」外，删文件都会先问你。', '技术名：权限档'],
    'README': ['README', '项目里的「说明书」文件，写着这个项目是干什么的。程序员习惯叫它 README。'],
    '撤销改动': ['撤销本任务改动', '把这件活改过、删掉的文字类文件恢复到派活之前的样子（派活前 Volvox 会自动拍一份快照）；它新建的文件会挪进「撤销时移走」文件夹，不直接删。'],
    '上下文': ['上下文', '这位帮手一次对话能「记住」的字数上限。用满以后它会变迟钝、忘掉前面的要求，可以点「浓缩接力」腾出空间。'],
    '浓缩接力': ['浓缩接力', '让帮手把前面聊过的细节压缩成一段摘要，腾出记忆空间继续做同一个任务。'],
    '项目大脑': ['项目大脑', '这个项目里几位 AI 帮手共用的记忆和固定做法（Skill），记在项目文件夹的 AGENTS.md 和 .agents/skills 里。'],
    'Skill': ['固定做法（Skill）', '一份写清「遇到这类事按什么步骤做」的说明，放在项目或全局的 skills 文件夹里，帮手开工时会自动照着做。'],
    'MCP': ['外接工具（MCP）', '给 AI 帮手接上的外部能力（比如操作浏览器、读文档、共享任务记忆），装上之后帮手就能直接调用。'],
  },
  pop: null,
  // 生成一个带虚线下划线的术语节点（可直接放进 h()）
  T(key, label) {
    return h('span', { class: 'term', tabindex: 0, role: 'button', 'data-term': key }, label || key);
  },
  close() {
    if (!this.pop) return;
    this.pop.el.remove();
    this.pop.anchor?.classList.remove('on');
    this.pop = null;
  },
  show(anchor, nodes, cls = '', pinned = true) {
    this.close();
    if (!anchor || !anchor.isConnected) return;
    const el = h('div', { class: 'gloss-pop' + (cls ? ' ' + cls : ''), role: 'tooltip' }, ...(Array.isArray(nodes) ? nodes : [nodes]));
    document.body.append(el);
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    const r = anchor.getBoundingClientRect(), pw = el.offsetWidth, ph = el.offsetHeight;
    const co = anchor.closest?.('#coach-card');
    if (co) {
      const c = co.getBoundingClientRect();
      const right = c.right + 10 + pw < innerWidth - 8;
      el.style.left = clamp(right ? c.right + 10 : c.left - 10 - pw, 8, innerWidth - pw - 8) + 'px';
      el.style.top = clamp(r.top - 12, 52, innerHeight - ph - 8) + 'px';
    } else {
      const below = r.bottom + 8 + ph < innerHeight - 8;
      el.style.left = clamp(r.left + r.width / 2 - pw / 2, 8, innerWidth - pw - 8) + 'px';
      el.style.top = clamp(below ? r.bottom + 8 : r.top - 8 - ph, 52, innerHeight - ph - 8) + 'px';
    }
    anchor.classList.add('on');
    this.pop = { el, anchor, pinned };
  },
  showTerm(el, pinned) {
    const g = this.DICT[el.dataset.term];
    if (!g) return;
    this.show(el, [
      h('b', {}, g[0]),
      h('span', {}, g[1]),
      g[2] ? h('span', { class: 'aka' }, g[2]) : null,
    ].filter(Boolean), '', pinned);
  },
  showWhy(el) {
    const why = el.dataset.why;
    if (!why) return;
    const fix = el.dataset.fix, fixLabel = el.dataset.fixlabel || '去解决';
    const act = fix ? h('div', { class: 'gp-acts' }, h('button', { class: 'btn sm on', onclick: () => { this.close(); this.runFix(fix); } }, fixLabel)) : null;
    this.show(el, [h('b', {}, '现在点不了'), h('span', {}, why), act].filter(Boolean), 'whyp', true);
  },
  runFix(fix) {
    if (fix === 'settings') Setup.settings();
    else if (fix === 'goto-team') {
      const tm = $('#ov-team');
      if (tm) { tm.scrollIntoView({ block: 'center', behavior: 'smooth' }); tm.animate([{ filter: 'brightness(1.6)' }, { filter: 'none' }], { duration: 800 }); }
      else Setup.settings();
    } else if (fix === 'pick-root') {
      const chip = $('#root-chip');
      if (chip) chip.click();
      else Setup.settings();
    } else if (fix === 'restart-daemon') {
      Daemon.restart();
    }
  },
  wire() {
    if (this._wired) return;
    this._wired = true;
    document.addEventListener('click', e => {
      const term = e.target.closest?.('.term');
      if (term) {
        e.stopPropagation();
        if (this.pop && this.pop.anchor === term && this.pop.pinned) this.close();
        else this.showTerm(term, true);
        return;
      }
      if (this.pop && !e.target.closest?.('.gloss-pop') && !e.target.closest?.('#btn-coach')) this.close();
      const dis = e.target.closest?.('[aria-disabled="true"][data-why]');
      if (dis) {
        e.preventDefault(); e.stopPropagation();
        dis.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-4px)' }, { transform: 'translateX(4px)' }, { transform: 'translateX(0)' }], { duration: 240 });
        this.showWhy(dis);
      }
    }, true);
    document.addEventListener('mouseover', e => {
      const t = e.target.closest?.('.term');
      if (t && !(this.pop && this.pop.pinned)) this.showTerm(t, false);
    });
    document.addEventListener('mouseout', e => {
      const t = e.target.closest?.('.term');
      if (t && this.pop && !this.pop.pinned && this.pop.anchor === t) this.close();
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && this.pop) { e.stopPropagation(); this.close(); return; }
      if ((e.key === 'Enter' || e.key === ' ') && e.target?.classList?.contains('term')) {
        e.preventDefault(); e.stopPropagation();
        this.showTerm(e.target, true);
      }
    });
    document.addEventListener('scroll', e => {
      if (this.pop && e.target?.contains?.(this.pop.anchor)) this.close();
    }, true);
  },
};
const T = (key, label) => Gloss.T(key, label);

/* ---------------- 后台小助手（原「终端守护」）：原因检查 + 一键重启 ---------------- */
const Daemon = {
  info: null, infoAt: 0, restarting: false,
  async health(force) {
    if (!force && this.info && Date.now() - this.infoAt < 6000) return this.info;
    try {
      this.info = await api('/api/ws/term-health');
      this.infoAt = Date.now();
    } catch (e) {
      this.info = { ok: false, why: '连不上 Volvox 后台，暂时查不到后台小助手状态。', detail: String(e.message || e) };
    }
    return this.info;
  },
  async restart({ force = false, onOk, onState } = {}) {
    if (this.restarting) return false;
    this.restarting = true;
    onState?.('fixing');
    toast('正在重启后台小助手，大概几秒钟…');
    let r;
    try { r = await api('/api/ws/term-restart', { force }); }
    catch (e) { r = { ok: false, why: '没连上重启接口：' + e.message, detail: String(e.message || e) }; }
    this.restarting = false;
    if (r.needs_confirm && !force) {   // 进程还在、只是没回应：重启会结束所有正在跑的终端，先问清楚（默认焦点在取消）
      onState?.('idle');
      const go = await ask('重启后台小助手？', r.why || '后台小助手的进程还在，重启会结束所有正在跑的终端。', '确定重启，结束所有终端', true, { safe: true, cancelText: '取消', note: '正在跑的 AI 终端会被结束；它们做出来的文件不会丢，之后在任务页点「接着聊」就能接回原来的对话。' });
      if (!go) { onState?.('fail', r); return false; }
      return this.restart({ force: true, onOk, onState });
    }
    if (r.ok) {
      this.info = { ok: true }; this.infoAt = Date.now();
      await refreshTerms();
      try { S.termFeatures = (await (await fetch(TERM_HTTP + '/health')).json()).features || []; } catch (e) {}
      Inbox.sig = ''; Inbox.pill();
      renderTaskSide(true);
      try { Dispatch.tick(); } catch (e) {}
      onState?.('ok');
      toast('后台小助手重启好了', 'ok');
      if (onOk) await onOk();
      Coach.sync();
      return true;
    }
    this.info = r; this.infoAt = Date.now();
    onState?.('fail', r);
    toast(r.why || '后台小助手没重启起来', 'err');
    Coach.sync();
    return false;
  },
  // 大白话报错卡片（总览 / 总调度 / 直接聊共用）：说清怎么了、话丢没丢、一键重启并重发
  errBox({ state, info, onRetry, onDismiss, id = 'ov-send-err' }) {
    if (!state) return null;
    if (state === 'fixing') {
      return h('div', { class: 'errbox fixing', id, role: 'status' },
        h('span', { class: 'errbox-ic' }, h('span', { class: 'spin' })),
        h('b', {}, '正在重启后台小助手…'),
        h('p', {}, '大概几秒钟。你写的话还在上面的框里，修好会自动重发。'));
    }
    if (state === 'fixed') {
      return h('div', { class: 'errbox fixing', id, role: 'status' },
        h('span', { class: 'errbox-ic' }, '✓'),
        h('b', {}, '修好了，正在把刚才那句话重新发出去…'),
        h('p', {}, '稍等一下…'));
    }
    const why = info?.why || '后台小助手没在运行，现在发不出去。';
    const detail = info?.detail || `终端守护 127.0.0.1:${TERM_PORT} 连不上`;
    return h('div', { class: 'errbox', id, role: 'alert' },
      h('span', { class: 'errbox-ic' }, '⚠'),
      h('b', {}, '没发出去：Volvox 的', T('后台小助手'), '没在运行'),
      h('p', {}, why, ' 你写的话还在上面的框里，', h('strong', {}, '一个字都没丢'), '。点下面的按钮重启一下就好。'),
      h('div', { class: 'acts' },
        h('button', { class: 'hc-go sm', onclick: onRetry }, '帮我重启，然后重发'),
        onDismiss ? h('button', { class: 'btn ghost', onclick: onDismiss }, '先不发') : null,
        h('details', {}, h('summary', {}, '给懂技术的人看的详情'), h('code', {}, detail))));
  },
  // 侧栏底部的「后台小助手」状态条（断线时直接可点重启）
  foot(extraText) {
    if (S.online.term) {
      return h('div', { class: 'side-foot' },
        h('span', { class: 'dot run' }),
        T('后台小助手'),
        h('span', {}, '在线' + (extraText ? ' · ' + extraText : '')));
    }
    return h('button', {
      class: 'side-foot down', id: 'side-foot-btn',
      title: '后台小助手没在运行，点一下尝试重启',
      onclick: () => this.restart(),
    }, h('span', { class: 'dot fail' }),
      h('span', {}, this.restarting ? '正在重启后台小助手…' : '后台小助手没在运行 · '),
      this.restarting ? null : h('u', {}, '点这里重启'));
  },
};

/* ---------------- 方向 A「陪练式」新人引导 ---------------- */
const Coach = {
  SAMPLE: '在这个文件夹里写一份 README.md：用三五句话介绍这个项目是做什么的，再列三个我接下来可以让你做的事。顺手把没用的草稿文件（草稿-可以删.txt）清掉。',
  DRAFT_FILE: '草稿-可以删.txt',
  CHAPTERS: ['准备', '派活', '把关', '验收'],
  STEP_NAME: {
    welcome: '欢迎',
    folder: '选文件夹',
    connect: '接上帮手',
    daemon: '重启后台小助手',
    write: '写第一个活',
    send: '派出去',
    fix: '修好并重发',
    watch: '看它干活',
    approve: '等你批准',
    confirm: '二次确认',
    open: '点开产出验收',
    accept: '看结果、拍板',
    grad: '毕业',
  },
  st: { on: false, started: false, graduated: false, task: '', project: '', accepted: false, reverted: false, exited: false, autoRoot: false },
  _timer: null, _watchTimer: null, _nudgeT: null, _lastKey: '', _el: null, _dirFiles: {},

  // 初始化：从后台读取陪练状态；全新用户（没选文件夹且没退出/毕业）自动开启陪练
  boot() {
    Gloss.wire();
    this.mountLayer();
    this.mountTitlebar();
    const saved = S.setup?.coach || {};
    const hasSaved = Object.keys(saved).length > 0;
    const brandNew = !!S.setup && !S.setup.onboarded && !(S.setup.roots || []).length;
    if (hasSaved) {
      this.st = { ...this.st, ...saved };
      // 新用户但上次没退出也没毕业：继续开着
      if (brandNew && !this.st.exited && !this.st.graduated) this.st.on = true;
    } else if (brandNew) {
      this.st = { on: true, started: false, graduated: false, task: '', project: '', accepted: false, reverted: false, exited: false, autoRoot: false };
    } else if (S.setup?.onboarded) {
      this.st.graduated = true;
      this.st.on = false;
    }
    this.updateHelpBtn();
    // 陪练开着时，确保处在合适的页面
    if (this.st.on && !this.st.graduated) {
      const t = this.task();
      if (t) switchProject(t.project, t.key);
      else if (!S.atOverview) goOverview();
    }
    this.startLoop();
    this.sync();
  },

  async save() {
    this.updateHelpBtn();
    try { await api('/api/ws/setup', { action: 'coach', state: this.st }); } catch (e) {}
  },

  // 顶栏常驻「？新手陪练」和「设置」两个入口
  mountTitlebar() {
    if ($('#tb-help-group')) { this.updateHelpBtn(); return; }
    const helpIcon = h('span', { class: 'ic', style: { display: 'inline-flex' } });
    helpIcon.innerHTML = '<svg class="ic" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 .9-1 1.7M12 16.5v.5"/></svg>';
    const gearIcon = h('span', { class: 'ic', style: { display: 'inline-flex' } });
    gearIcon.innerHTML = '<svg class="ic" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>';
    const btnHelp = h('button', {
      class: 'tb-util', id: 'btn-coach',
      title: '新手陪练：随时打开或接着练',
      onclick: e => { e.stopPropagation(); this.helpClick(e.currentTarget); },
    }, helpIcon, h('span', {}, '新手陪练'));
    const btnSet = h('button', {
      class: 'tb-util', id: 'btn-settings',
      title: '设置：项目文件夹、AI 帮手、语音和飞书（⌘,）',
      onclick: () => Setup.settings(),
    }, gearIcon, h('span', {}, '设置'));
    const group = h('span', { id: 'tb-help-group' }, btnHelp, btnSet);
    $('#openSearch')?.before(group);
    this.updateHelpBtn();
    reportNoDrag();
  },

  updateHelpBtn() {
    const b = $('#btn-coach');
    if (!b) return;
    b.classList.toggle('active', !!this.st.on && !this.st.graduated);
    let dot = $('.dot-new', b);
    const wantDot = !this.st.on && !this.st.graduated;
    if (wantDot && !dot) b.append(h('i', { class: 'dot-new', title: '还没练完，点这里接着练' }));
    else if (!wantDot && dot) dot.remove();
  },

  helpClick(anchor) {
    if (this.st.on && !this.st.graduated) {
      Gloss.show(anchor, [
        h('b', {}, '陪练正开着'),
        h('span', {}, '跟着亮框点就行。想自己逛，点气泡右下角的「退出陪练」。'),
        h('div', { class: 'gp-acts' }, h('button', { class: 'btn sm', onclick: () => { Gloss.close(); this.exit(); } }, '退出陪练')),
      ], 'whyp', true);
      return;
    }
    const nxt = this.st.graduated ? null : this.peekNextStep();
    const acts = [];
    if (nxt) {
      acts.push(h('button', { class: 'btn sm on', onclick: () => { Gloss.close(); this.resume(); } }, `接着练（下一步：${this.STEP_NAME[nxt] || nxt}）`));
    }
    acts.push(h('button', { class: 'btn sm', onclick: () => { Gloss.close(); this.restart(); } }, '从头再练一遍'));
    Gloss.show(anchor, [
      h('b', {}, '新手陪练'),
      h('span', {}, '陪你把「派活 → 把关 → 撤销 → 验收」亲手做一遍，大概 2 分钟。'),
      h('div', { class: 'gp-acts' }, ...acts),
    ], '', true);
  },

  // 挂在 body 里的聚光灯层
  mountLayer() {
    if ($('#coach-layer')) return;
    const layer = h('div', { id: 'coach-layer' },
      h('div', { class: 'spot-block', 'data-b': 't', onclick: () => this.nudge() }),
      h('div', { class: 'spot-block', 'data-b': 'l', onclick: () => this.nudge() }),
      h('div', { class: 'spot-block', 'data-b': 'r', onclick: () => this.nudge() }),
      h('div', { class: 'spot-block', 'data-b': 'b', onclick: () => this.nudge() }),
      h('div', { class: 'spot-block', 'data-b': 'hole', onclick: () => this.nudge() }),
      h('div', { id: 'spot-ring' }),
      h('section', { class: 'coach-card', id: 'coach-card', role: 'dialog', 'aria-label': '新手陪练', 'aria-live': 'polite' }));
    document.body.append(layer);
    this._el = layer;
    addEventListener('resize', () => this.sync());
    document.addEventListener('scroll', () => { if (this.st.on) this.sync(); }, true);
  },

  startLoop() {
    clearInterval(this._timer);
    this._timer = setInterval(() => {
      if (!document.hidden && this.st.on && !this.st.graduated) {
        this.sync();
        // 看它干活时，直接读项目目录（不依赖后台全盘索引延迟），第一时间发现新写出来的 README.md 等产出
        const step = this.step();
        const t = this.task();
        if (t && (step === 'watch' || step === 'open') && (!this._lastInfoAt || Date.now() - this._lastInfoAt > 2000)) {
          this._lastInfoAt = Date.now();
          api('/api/ws/dir?path=' + encodeURIComponent(t.project)).then(r => {
            const items = (r.items || []).filter(it => !it.dir && it.name !== this.DRAFT_FILE && it.name !== '进度.md' && !it.name.startsWith('.') && (it.mtime || 0) >= (t.created || 0) - 5)
              .map(it => ({ path: it.path, kind: 'write', t: it.mtime || Date.now() / 1000, agent: t.agents?.[0] || 'claude' }));
            const prev = JSON.stringify(this._dirFiles[t.project] || []);
            this._dirFiles[t.project] = items;
            if (JSON.stringify(items) !== prev) { TaskRail.refresh(); this.sync(); }
          }).catch(() => {});
        }
      }
    }, 350);
  },

  // 找当前练手任务对象
  task() {
    if (!this.st.task) return null;
    const t = TM.get(this.st.task);
    if (!t) return null;
    if (S.removed?.includes(t.terms?.[0])) return null;
    return t;
  },

  // 练手任务的产出（先看 TaskPage.outputs，再看项目目录里刚写出来的新文件）
  outputs(t) {
    if (!t) return [];
    const outs = (TaskPage.outputs(t) || []).filter(f => base(f.path) !== this.DRAFT_FILE);
    if (outs.length) return outs;
    const dir = (this._dirFiles[t.project] || []).filter(f => base(f.path) !== this.DRAFT_FILE);
    if (dir.length) return dir;
    const rec = (S.pinfo?.[t.project]?.recent || []).filter(f => {
      const nm = base(f.path);
      return nm !== this.DRAFT_FILE && nm !== '进度.md' && (f.mtime || 0) >= (t.created || 0) - 5;
    });
    return rec.map(f => ({ path: f.path, t: f.mtime }));
  },

  isPracticePending() {
    return !!this.st.on && !this.st.graduated && !this.task();
  },

  // 当前在练手任务的任务页上吗？
  onPracticeTask(t) {
    return S.mode === 'work' && !S.atOverview && !S.atHub && !S.atDirect && S.project === t.project && S.cur[S.project] === t.key;
  },

  // 按真实状态算下一步（不靠硬编码顺序）
  computeStep(ignoreOff = false) {
    if (!ignoreOff && (!this.st.on || this.st.graduated)) return null;
    // 用户自己开了设置 / 分工表 / 新建项目等其他弹框（高危二次确认框除外）：陪练先让开
    if (!ignoreOff && $('#overlay.on') && !$('#overlay .q-box.ask.safe')) return null;
    if (!this.st.started) return 'welcome';
    if (!(S.setup?.roots || []).length) return 'folder';
    if (!Setup.anyReady()) return 'connect';
    const t = this.task();
    if (!t) {
      if (Overview.sendErr) return 'fix';
      if (!S.online.term) return 'daemon';
      const draft = ($('#ov-draft')?.value ?? Overview.draft ?? '').trim();
      return draft ? 'send' : 'write';
    }
    if ($('#overlay .q-box.ask.safe')) return 'confirm';
    const term = t.terms.map(id => S.terms.find(x => x.id === id)).find(x => x?.alive) || t.terms.map(id => S.terms.find(x => x.id === id)).pop();
    const tst = term ? termStatus(term) : null;
    if (tst?.cls === 'wait') return 'approve';
    if (this.st.accepted || this.st.reverted) return 'grad';
    if (Peek.path && Peek.path.startsWith(t.project + '/')) return 'accept';
    const outs = this.outputs(t);
    if (outs.length && (!tst || tst.cls === 'idle' || tst.cls === 'done')) return 'open';
    return 'watch';
  },

  step() { return this.computeStep(false); },
  peekNextStep() {
    const was = this.st.started;
    if (!was) return 'welcome';
    return this.computeStep(true);
  },

  // 每一步的话术与亮框目标
  spec(id) {
    const t = this.task();
    const whoKey = t?.agents?.[0] || Setup.defaultAgent() || 'claude';
    const whoName = AGENTS[whoKey]?.name || 'AI 帮手';
    const roots = S.setup?.roots || [];
    const jobs = S.setup?.jobs || {};
    const anyJob = Object.values(jobs).some(j => j?.state === 'running');
    const firstInstalled = WORKERS().find(k => S.setup?.agents?.[k]?.installed && !Setup.isReady(k));

    switch (id) {
      case 'welcome':
        return {
          center: true, v: '',
          title: '第一次用 Volvox？我陪你做完第一件事',
          body: [
            h('p', {}, '大概 2 分钟。下一步该点哪里，我会用亮框照出来，你跟着点真实的按钮就行。'),
            h('p', {}, '点错了也不怕：危险的事会再问你一遍，做完的事能撤销。'),
            h('div', { class: 'co-road' },
              h('div', {}, h('i', {}, '1'), h('span', {}, h('b', {}, '准备'), '选个放东西的文件夹，接上一位 AI 帮手')),
              h('div', {}, h('i', {}, '2'), h('span', {}, h('b', {}, '派活'), '说一句话，把第一个活派出去')),
              h('div', {}, h('i', {}, '3'), h('span', {}, h('b', {}, '把关和验收'), '它要做危险的事会先问你；做完了你来看结果'))),
          ],
          acts: [
            h('button', { class: 'hc-go sm', onclick: () => this.start() }, '开始，带我走一遍 →'),
            h('button', { class: 'btn ghost', onclick: () => this.exit() }, '我用过，自己逛'),
          ],
          footNote: '随时可以退出。右上角「新手陪练」能再打开。',
        };

      case 'folder': {
        const menuOpen = !!$('#root-menu');
        return {
          ch: 0, v: menuOpen ? 'm' : 'c',
          target: menuOpen ? '#root-menu' : '#root-chip',
          place: menuOpen ? 'right' : 'bottom', align: 'start',
          back: 'welcome',
          title: '先定个放东西的文件夹',
          body: [h('p', {}, 'Volvox 里每个', T('项目'), '都是电脑上的一个文件夹，AI 帮手做出来的文件都放在里面。')],
          todo: menuOpen ? '选第一项「新建一个专用文件夹」就行（推荐）' : '点亮着的「选个文件夹」',
        };
      }

      case 'connect': {
        const hint = firstInstalled
          ? `${AGENTS[firstInstalled].name} 已经装在这台电脑上了${S.setup?.agents?.[firstInstalled]?.loggedIn ? '，点一下「接上」就能用' : '，点一下「登录」，登好后 Volvox 会自动接上'}，不用你敲命令。`
          : '选一位你常用的帮手点「一键安装」；做不到全自动的，Volvox 会列出最少的步骤。';
        return {
          ch: 0, v: (anyJob ? 'b' : '') + (firstInstalled || ''),
          target: '#ov-team', place: 'bottom', align: 'start',
          back: roots.length ? null : 'folder',
          title: '接上一位 AI 帮手',
          body: [
            h('p', {}, T('帮手'), '是真正动手干活的 AI。', h('strong', {}, '有一位就够用'), '，其他几位以后想用再装。'),
            h('p', {}, hint),
          ],
          todo: anyJob ? '正在替你办，稍等…' : firstInstalled ? `点 ${AGENTS[firstInstalled].name} 卡片上的按钮` : '在亮框里选一位帮手安装并登录',
          busy: anyJob,
        };
      }

      case 'daemon':
        return {
          ch: 1, v: Daemon.restarting ? 'r' : 'd',
          target: '#side-foot-btn', place: 'right', align: 'end',
          title: '先叫醒后台小助手',
          body: [
            h('p', {}, 'Volvox 的', T('后台小助手'), '现在没在运行，话发不出去。点亮着的按钮重启一下就好，大概几秒钟。'),
          ],
          todo: Daemon.restarting ? '正在重启后台小助手，稍等…' : '点左下角亮着的「点这里重启」',
          busy: Daemon.restarting,
        };

      case 'write':
        return {
          ch: 1, v: whoKey,
          target: '#ov-hub', place: 'bottom', align: 'start',
          title: '说一句话，派出第一个活',
          body: [
            h('p', {}, '活是说给', T('总调度'), '听的。第一个活咱们用个练手的：让 ', whoName, ' 写一份项目说明，顺手清理一个空草稿文件。'),
            h('p', {}, '注意右边的橙色按钮现在是灰的，下面写着原因。', h('strong', {}, 'Volvox 里点不了的按钮都会告诉你原因'), '，点它一下也会说。'),
          ],
          acts: [h('button', { class: 'btn sm on', onclick: () => this.fillSample() }, '帮我填上练手的话')],
          todo: '点上面的按钮，或自己在亮框里打一句',
        };

      case 'send':
        return {
          ch: 1, v: whoKey,
          target: '#ov-hub', place: 'bottom', align: 'end',
          title: '写好了，派出去',
          body: [
            h('p', {}, '发出去以后，会新建一个叫「试试 Volvox」的练手', T('项目'), '，里面放好了测试用的草稿文件，交给 ', whoName, ' 去做。随便折腾，不会碰你别的文件。'),
          ],
          todo: '点亮框右边的「发给总调度」',
        };

      case 'fix': {
        const fixing = Overview.sendErr?.state === 'fixing' || Overview.sendErr?.state === 'fixed';
        return {
          ch: 1, v: fixing ? 'f' : 'd',
          target: '#ov-send-err', place: 'bottom', align: 'start',
          busy: fixing,
          title: fixing ? '正在替你修' : '没发出去？别慌，看它怎么说',
          body: [
            fixing
              ? h('p', {}, '修好以后会自动把刚才那句话重新发出去，不用你再打一遍。')
              : h('p', {}, '出错的时候，Volvox 会用大白话说清三件事：', h('strong', {}, '怎么了、你的东西丢没丢、点哪个按钮能修好'), '。'),
          ],
          todo: fixing ? '马上好…' : '点「帮我重启，然后重发」',
        };
      }

      case 'watch':
        return {
          ch: 2, v: whoKey,
          target: '#grid .pane:first-child', place: 'in', busy: true,
          title: '活派出去了，看它干活',
          body: [
            h('p', {}, '这是', T('任务'), '页：中间是 ', whoName, ' 干活的过程，右边会出现它做出来的东西。'),
            h('p', {}, '不用一直盯着。它要删文件或做危险的事之前，会自己停下来问你。'),
          ],
          todo: '稍等片刻，看它干活…',
        };

      case 'approve':
        return {
          ch: 2, v: '',
          target: '.approve, .hub-approve', place: 'top', align: 'end', w: 340,
          title: '它停下来问你了',
          body: [
            h('p', {}, '帮手要做', h('strong', {}, '有风险的事'), '（比如删文件）之前，都会停下来等你', T('批准'), '。先看清它要动哪个文件、能不能找回，再决定。'),
            h('p', {}, '这个草稿文件是专门放来练手的：点「允许删除…」会再让你确认一次，点「不删 / 拒绝」也完全可以。'),
          ],
          todo: '选「允许删除…」试试二次确认，或点「不删 / 拒绝」',
        };

      case 'confirm':
        return {
          ch: 2, v: '',
          target: '#overlay .q-box.ask.safe', place: 'right', align: 'start',
          title: '危险的事，会再问一遍',
          body: [
            h('p', {}, '这就是', h('strong', {}, '二次确认'), '：删除、覆盖这类高风险操作要点两次才会真做，手滑点错一次不会出事。'),
            h('p', {}, '注意默认焦点在安全按钮（「先不删」）上，直接按回车也是不删。'),
          ],
          todo: '看清文件和能不能找回，再点「确定删除」或「先不删」',
        };

      case 'open': {
        const hasCard = !!$('.trl-o .trl-card');
        const target = hasCard ? '.trl-o .trl-card' : $('.trl-tab') ? '.trl-tab' : '.trl-o';
        return {
          ch: 3, v: hasCard ? 'c' : 't',
          target, place: 'left', align: 'start',
          title: '做完了，去验收',
          body: [
            h('p', {}, '帮手做出来的文件叫', T('产出'), '，都列在右边的产出库里，不用去文件夹里翻。'),
            h('p', {}, '任务页右上角还有', T('撤销改动', '「撤销本任务改动」'), '，不满意随时能退回派活之前的样子。'),
          ],
          todo: hasCard ? '点亮着的产出文件打开看看' : '先点亮着的「子任务 · 产出」展开右边栏',
        };
      }

      case 'accept':
        return {
          ch: 3, v: '',
          target: '.pv-coach-bar', place: 'top', align: 'end',
          title: '看一眼，你来拍板',
          body: [
            h('p', {}, '满意就点「收下 ✓」。不满意有两条路：', h('strong', {}, '让它改一改'), '（告诉它哪里不对），或者', h('strong', {}, '撤销这次改动'), '（按派活前的快照恢复文件）。'),
          ],
          todo: '三个按钮都能点，点哪个都不会出事',
        };

      case 'grad':
        return {
          ch: 4, v: this.st.reverted ? 'r' : 'a',
          target: '#tb-help-group', place: 'bottom', align: 'end',
          passive: true, noExit: true, w: 410,
          title: '毕业了！你已经会了这四件事',
          body: [
            h('div', { class: 'co-learn' },
              h('div', {}, h('i', {}, '✓'), '派活：说一句话'),
              h('div', {}, h('i', {}, '✓'), '把关：危险的事它先问你'),
              h('div', {}, h('i', {}, '✓'), '撤销：做错了能按快照恢复'),
              h('div', {}, h('i', {}, '✓'), '验收：点开产出看结果')),
            h('p', { style: { marginTop: '10px' } }, '以后想再练一遍，点上面亮着的', h('strong', {}, '「新手陪练」'), '；换文件夹、接更多帮手，点旁边的', h('strong', {}, '「设置」'), '。'),
          ],
          acts: [
            h('button', { class: 'hc-go sm', onclick: () => this.graduate() }, '完成，开始用'),
            h('button', { class: 'btn ghost', onclick: () => this.restart() }, '再练一遍'),
          ],
        };
    }
    return null;
  },

  buildCard(id, d) {
    if (d.center) {
      return [
        h('h2', {}, d.title),
        h('div', { class: 'co-b' }, ...d.body),
        d.acts?.length ? h('div', { class: 'co-acts' }, ...d.acts) : null,
        h('div', { class: 'co-foot' }, h('span', { class: 'nudge', id: 'co-nudge' }), h('span', { style: { color: 'var(--ink-3)' } }, d.footNote || '')),
      ].filter(Boolean);
    }
    const chs = this.CHAPTERS.map((c, i) => h('i', { class: i < d.ch ? 'done' : i === d.ch ? 'on' : '' }, (i < d.ch ? '✓ ' : '') + c));
    return [
      h('div', { class: 'co-top' }, h('img', { src: '/assets/app-icon.png', alt: '' }), h('b', {}, '新手陪练'), h('span', { class: 'co-chs' }, ...chs)),
      h('h2', {}, d.title),
      h('div', { class: 'co-b' }, ...d.body),
      d.acts?.length ? h('div', { class: 'co-acts' }, ...d.acts) : null,
      d.todo ? h('div', { class: 'co-do' }, d.busy ? h('span', { class: 'spin' }) : h('span', {}, '↑'), h('span', {}, d.todo)) : null,
      h('div', { class: 'co-foot' + (d.noExit && !d.back ? ' bare' : '') },
        h('span', { class: 'nudge', id: 'co-nudge' }),
        h('span', { class: 'sp' }),
        d.back ? h('button', { onclick: () => this.goBack(d.back) }, '← 上一步') : null,
        d.noExit ? null : h('button', { onclick: () => this.exit() }, '退出陪练')),
    ].filter(Boolean);
  },

  // 同步聚光灯和气泡位置（自动避让窄窗口，绝不盖住亮框里的按钮）
  sync() {
    const layer = $('#coach-layer');
    if (!layer) return;
    const id = this.step();
    layer.classList.toggle('on', !!id);
    if (!id) { this._lastKey = ''; return; }
    const d = this.spec(id);
    if (!d) { layer.classList.remove('on'); return; }
    const co = $('#coach-card'), ring = $('#spot-ring');
    const key = id + '|' + (d.v || '');
    if (this._lastKey !== key) {
      this._lastKey = key;
      co.replaceChildren(...this.buildCard(id, d));
      co.style.width = d.w ? d.w + 'px' : '';
      if (Gloss.pop && !document.contains(Gloss.pop.anchor)) Gloss.close();
    }
    const W = innerWidth, H = innerHeight;
    const setBox = (el, x, y, w, h0) => {
      if (!el) return;
      el.style.display = w > 0 && h0 > 0 ? 'block' : 'none';
      el.style.left = x + 'px'; el.style.top = y + 'px'; el.style.width = w + 'px'; el.style.height = h0 + 'px';
    };
    const B = k => $(`.spot-block[data-b="${k}"]`, layer);
    let el = d.target ? $(d.target) : null;
    if (el && el.offsetWidth === 0 && el.offsetHeight === 0) el = null;
    co.classList.toggle('center', !el);
    if (!el) {
      ring.classList.add('none'); setBox(ring, W / 2, H / 2, 0, 0); ring.style.display = 'block';
      setBox(B('t'), 0, 0, W, H);
      ['l', 'r', 'b', 'hole'].forEach(k => setBox(B(k), 0, 0, 0, 0));
      co.dataset.arrow = 'none';
      co.style.left = Math.max(10, (W - co.offsetWidth) / 2) + 'px';
      co.style.top = Math.max(54, (H - co.offsetHeight) / 2 - 6) + 'px';
      return;
    }
    const r0 = el.getBoundingClientRect(), pad = 6;
    const x = Math.max(2, r0.left - pad), y = Math.max(2, r0.top - pad);
    const w = Math.min(W - 2, r0.right + pad) - x, h0 = Math.min(H - 2, r0.bottom + pad) - y;
    ring.classList.remove('none'); setBox(ring, x, y, w, h0);
    setBox(B('t'), 0, 0, W, y);
    setBox(B('l'), 0, y, x, h0);
    setBox(B('r'), x + w, y, W - x - w, h0);
    setBox(B('b'), 0, y + h0, W, H - y - h0);
    if (d.passive) setBox(B('hole'), x, y, w, h0); else setBox(B('hole'), 0, 0, 0, 0);

    // 选一个不盖住亮框的放置方位
    const cw = co.offsetWidth || 340, chh = co.offsetHeight || 180, gap = 14;
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    const fits = p => p === 'in'
      || (p === 'bottom' && y + h0 + gap + chh <= H - 8)
      || (p === 'top' && y - gap - chh >= 48)
      || (p === 'right' && x + w + gap + cw <= W - 8)
      || (p === 'left' && x - gap - cw >= 8);
    let place = d.place || 'bottom';
    if (!fits(place)) {
      const order = { bottom: ['left', 'right', 'top', 'in'], top: ['left', 'right', 'bottom', 'in'],   // 放不下时先挪到旁边：上 / 下方常压着它在说的那排控件
         right: ['left', 'bottom', 'top', 'in'], left: ['right', 'bottom', 'top', 'in'], in: ['in'] }[place] || ['bottom', 'top', 'right', 'left', 'in'];
      place = order.find(fits) || place;
    }
    let bx, by, arrow;
    if (place === 'in') {
      bx = x + w - cw - 16; by = y + h0 - chh - 16; arrow = 'none';
    } else if (place === 'top' || place === 'bottom') {
      bx = d.align === 'end' ? x + w - cw : d.align === 'start' ? x : x + w / 2 - cw / 2;
      by = place === 'bottom' ? y + h0 + gap : y - gap - chh;
      arrow = place === 'bottom' ? 'top' : 'bottom';
    } else {
      bx = place === 'right' ? x + w + gap : x - gap - cw;
      by = d.align === 'end' ? y + h0 - chh : y;
      arrow = place === 'right' ? 'left' : 'right';
    }
    bx = clamp(bx, 10, W - cw - 10);
    by = clamp(by, 50, H - chh - 10);
    co.dataset.arrow = arrow;
    co.style.left = bx + 'px'; co.style.top = by + 'px';
    const ox = Math.min(w / 2, 110), oy = Math.min(h0 / 2, 28);
    const axp = d.align === 'end' ? x + w - ox : d.align === 'start' ? x + ox : x + w / 2;
    const ayp = d.align === 'end' ? y + h0 - oy : y + oy;
    co.style.setProperty('--ax', clamp(axp - bx - 6, 16, cw - 28) + 'px');
    co.style.setProperty('--ay', clamp(ayp - by - 6, 16, chh - 26) + 'px');
  },

  nudge() {
    Gloss.close();
    const ring = $('#spot-ring'), co = $('#coach-card'), n = $('#co-nudge');
    if (ring) { ring.classList.remove('flash'); void ring.offsetWidth; ring.classList.add('flash'); }
    if (co) { co.classList.remove('shake'); void co.offsetWidth; co.classList.add('shake'); }
    if (n) {
      const s = this.step();
      n.textContent = s === 'welcome' ? '先选一个：开始，或者自己逛'
        : s === 'grad' ? '点气泡里的「完成，开始用」就毕业了'
          : '先点亮框里的；想自己逛就点「退出陪练」';
      clearTimeout(this._nudgeT);
      this._nudgeT = setTimeout(() => { if ($('#co-nudge')) $('#co-nudge').textContent = ''; }, 2800);
    }
  },

  /* ---------- 陪练动作 ---------- */
  async start() {
    this.st.started = true;
    this.st.on = true;
    this.st.exited = false;
    if (!S.atOverview && !this.task()) goOverview();
    this.sync();
    await this.save();
  },

  goBack(to) {
    if (to === 'welcome') { this.st.started = false; this.save(); this.sync(); }
  },

  fillSample() {
    Overview.draft = this.SAMPLE;
    const ta = $('#ov-draft');
    if (ta) { ta.value = this.SAMPLE; ta.dispatchEvent(new Event('input', { bubbles: true })); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
    else { Overview.render(); }
    this.sync();
  },

  // 陪练期间在总览点「发给总调度」：真的建「试试 Volvox」+ 放草稿文件 + 派给已登录的帮手
  async dispatchPractice(text) {
    const who = Setup.isReady(Overview.hubAgent()) ? Overview.hubAgent() : Setup.defaultAgent();
    if (!who) { toast('还没有登录并接上的 AI 帮手，先在下面接上一位', 'err'); return false; }
    let r;
    try { r = await api('/api/ws/setup', { action: 'practice' }); }
    catch (e) { toast('没建好练手项目：' + e.message, 'err'); return false; }
    if (!r.ok) { toast('没建好练手项目：' + (r.error || ''), 'err'); return false; }
    Overview.draft = '';
    Overview.sendErr = null;
    await refreshProjects();
    try { S.pinfo[r.path] = await api('/api/ws/project?path=' + encodeURIComponent(r.path)); } catch (e) {}
    await switchProject(r.path, null);
    const title = text === this.SAMPLE ? '写一份项目说明' : TM.short(text, 18);
    const key = await startTask(text, [who], { project: r.path, title, prompt: text });
    if (!key) return false;
    this.st.task = key;
    this.st.project = r.path;
    this.st.accepted = false;
    this.st.reverted = false;
    await this.save();
    this.sync();
    return true;
  },

  // 在 Peek 预览抽屉底部挂陪练验收条
  peekBar(path, closeFn) {
    if (!this.st.on || this.st.graduated) return null;
    const t = this.task();
    if (!t || !path.startsWith(t.project + '/')) return null;
    return h('div', { class: 'pv-coach-bar' },
      h('button', { class: 'btn', onclick: async () => { closeFn(); const ok = await undoTask(t); if (ok) this.markReverted(); } }, '↺ 撤销这次改动'),
      h('span', { class: 'sp' }),
      h('button', { class: 'btn', onclick: () => { closeFn(); this.markAccepted(false); setTimeout(() => $('.dp-input')?.focus(), 80); } }, '让它改一改'),
      h('button', { class: 'hc-go sm', onclick: () => { closeFn(); this.markAccepted(true); toast(`收下了。文件就在「${base(t.project)}」文件夹里`, 'ok'); } }, '收下 ✓'));
  },

  async markAccepted(quiet) {
    this.st.accepted = true;
    this.sync();
    await this.save();
  },

  async markReverted() {
    if (!this.st.on) return;
    this.st.reverted = true;
    this.sync();
    await this.save();
  },

  async graduate() {
    this.st.graduated = true;
    this.st.on = false;
    this.sync();
    try { await api('/api/ws/setup', { action: 'onboarded', on: true }); } catch (e) {}
    await this.save();
    await Setup.load();
    toast('以后忘了怎么用，右上角「新手陪练」随时能再走一遍', 'ok');
  },

  async exit() {
    $('#root-menu')?.remove();
    const needRoot = !(S.setup?.roots || []).length;
    let autoRoot = false;
    if (needRoot) {
      const suggest = S.setup?.suggest || '~/Volvox';
      try {
        const r = await api('/api/ws/setup', { action: 'roots', roots: [suggest], create: true });
        if (r.ok) { autoRoot = true; await Setup.load(); await refreshProjects(); }
      } catch (e) {}
    }
    try { await api('/api/ws/setup', { action: 'onboarded', on: true }); } catch (e) {}
    this.st = { ...this.st, on: false, started: true, exited: true, autoRoot: autoRoot || this.st.autoRoot };
    await this.save();
    await Setup.load();
    this.sync();
    if (S.atOverview) { renderWsbar(); Overview.render(); renderTaskSide(true); }
    else if (!S.project) goOverview();
    toast(
      '陪练先收起来了'
      + (autoRoot ? `；项目文件夹先替你用了 ${prettyPath(S.setup?.suggest || '~/Volvox')}（右上角「设置」里能改）` : '')
      + '。想接着练，点右上角「新手陪练」',
      'ok',
    );
  },

  async resume() {
    this.st.on = true;
    this.st.started = true;
    this.st.graduated = false;
    this.st.exited = false;
    await this.save();
    const t = this.task();
    if (t) await switchProject(t.project, t.key);
    else goOverview();
    this.sync();
  },

  async restart() {
    this.st = { on: true, started: false, graduated: false, task: '', project: '', accepted: false, reverted: false, exited: false, autoRoot: false };
    await this.save();
    goOverview();
    this.sync();
  },
};
