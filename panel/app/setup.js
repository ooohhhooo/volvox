/* Volvox · 设置 + 帮手一键安装 / 登录 / 连接 + 闲置终端提醒
 * 新人引导已升级为方向 A「陪练式」（panel/app/coach.js），不再用挡住全屏的引导弹窗。
 * 顶栏「设置」按钮（或 ⌘,）随时改项目文件夹、安装 / 登录 / 接上各家 AI 帮手、重开新手陪练。
 */
'use strict';

// 数据源健康：设置里能看；有来源变红时提醒一次（同一个来源一天最多提醒一次）
const Sources = {
  told: {},
  async load() { try { return (await api('/api/ws/sources')).sources; } catch (e) { return null; } },
  async check() {
    const list = await this.load();
    const bad = (list || []).filter(s => s.level === 'bad' && Date.now() - (this.told[s.key] || 0) > 86400000);
    if (!bad.length) return;
    bad.forEach(s => { this.told[s.key] = Date.now(); });
    toast(`数据源出问题：${bad.map(s => s.name).join('、')}（点右上角「设置」最下面「数据源」看原因）`, 'err');
  },
};

/* 开着太久没用的终端：提醒你还用不用，不用就自己关掉（每个 Agent 进程占几百 MB）。
 * 只管终端模式的 Agent 终端：程序模式的对话闲 20 分钟会自己停进程，普通终端几乎不占内存。 */
const IdleTerms = {
  HOURS: 2,
  SNOOZE_H: 4,
  KEY: 'volvox-idle-snooze',
  snooze() { try { return JSON.parse(localStorage.getItem(this.KEY) || '{}'); } catch (e) { return {}; } },
  later(ids) {
    const sn = this.snooze(), until = Date.now() / 1000 + this.SNOOZE_H * 3600;
    ids.forEach(id => { sn[id] = until; });
    for (const id of Object.keys(sn)) if (!S.terms.some(t => t.id === id)) delete sn[id];
    localStorage.setItem(this.KEY, JSON.stringify(sn));
  },
  idle() {
    const now = Date.now() / 1000, sn = this.snooze();
    return S.terms.filter(t => t.alive && t.kind !== 'cx' && t.agent && t.agent !== 'shell' && AGENTS[t.agent]
      && termStatus(t).cls === 'idle'
      && (t.agent === 'grokbuild' || !(t.last_output && now - t.last_output < 120))
      && now - Math.max(t.last_input || 0, t.created || 0) >= this.HOURS * 3600 && (sn[t.id] || 0) < now);
  },
  check() {
    const list = this.idle();
    $('#idle-card')?.remove();
    if (!list.length) return;
    const now = Date.now() / 1000;
    const hrs = t => Math.floor((now - Math.max(t.last_input || 0, t.created || 0)) / 3600);
    const card = h('div', { class: 'toast idle-card', id: 'idle-card', role: 'status' });
    const close = () => { card.classList.remove('in'); setTimeout(() => card.remove(), 300); };
    const end = async ids => {
      for (const id of ids) { try { await termApi(`/api/terms/${id}/kill`, {}); } catch (e) {} }
      setTimeout(() => refreshTerms(), 400);
    };
    const rows = list.map(t => {
      const row = h('div', { class: 'idle-row' },
        h('span', { class: 'idle-name' }, (AGENTS[t.agent]?.name || '终端') + ' · ' + (t.title || '')),
        h('em', {}, '闲了 ' + hrs(t) + ' 小时'),
        h('button', { class: 'idle-end', title: '结束这个终端（对话记录不丢，之后能接着聊）', onclick: async () => {
          await end([t.id]); row.remove();
          if (!card.querySelector('.idle-row')) close();
        } }, '结束'));
      return row;
    });
    card.append(
      h('b', {}, list.length > 1 ? `有 ${list.length} 个终端开着好久没用了，还用吗？` : '这个终端开着好久没用了，还用吗？'),
      h('p', {}, '每个开着的 Agent 占几百 MB 内存。不用就结束掉，对话记录不丢，之后能接着聊。'),
      ...rows,
      h('div', { class: 'idle-foot' },
        list.length > 1 ? h('button', { class: 'idle-end', onclick: async () => { await end(list.map(t => t.id)); close(); } }, '都结束') : null,
        h('button', { onclick: () => { this.later(list.map(t => t.id)); close(); } }, `先留着（${this.SNOOZE_H} 小时后再问）`)));
    $('#toasts').append(card);
    requestAnimationFrame(() => card.classList.add('in'));
  },
};

const Setup = {
  busy: {}, pollT: null, _prevJobs: {},
  async load() {
    try { S.setup = await api('/api/ws/setup'); } catch (e) { S.setup = S.setup || null; }
    // 登录状态三态：查不到（unknown）时不拦着派活，只留一句提醒；其余沿用 loggedIn
    for (const a of Object.values(S.setup?.agents || {})) {
      if (a.loginState === 'unknown' && a.installed && !a.loggedIn) { a.loggedIn = true; a.loginWarn = a.loginWhy || '暂时查不到登录状态'; } else a.loginWarn = '';
    }
    this._checkPoll();
    return S.setup;
  },
  // 启动时由 Coach.boot() 决定是否开陪练；保留 check() 兼容旧调用
  async check() {
    await this.load();
    if (typeof Coach !== 'undefined') Coach.boot();
  },
  isNative() { return !!window.webkit?.messageHandlers?.workbench; },
  close() { Quick.close(); },

  /* ---------- 帮手真实就绪状态（不只看装没装：必须已安装 + 已登录 + 已接上） ---------- */
  agentInfo(k) { return S.setup?.agents?.[k] || null; },
  isReady(k) {
    const a = this.agentInfo(k);
    if (!a) return !S.setup?.agents;   // 还没读到状态前不误拦
    return !!(a.installed && a.loggedIn && a.connected);
  },
  isLoggedIn(k) {
    const a = this.agentInfo(k);
    if (!a) return !S.setup?.agents;
    return !!(a.installed && a.loggedIn);
  },
  readyAgents() {
    if (!S.setup?.agents) return WORKERS();
    return WORKERS().filter(k => this.isReady(k));
  },
  anyReady() { return this.readyAgents().length > 0; },
  defaultAgent() {
    const ready = this.readyAgents();
    if (ready.length) return ready[0];
    const logged = WORKERS().filter(k => this.isLoggedIn(k));
    if (logged.length) return logged[0];
    const inst = WORKERS().filter(k => this.agentInfo(k)?.installed);
    return inst[0] || 'claude';
  },
  // 查不到登录状态时的提醒（不拦着派活）；没有就返回空
  loginWarn(k) {
    const a = this.agentInfo(k);
    return a?.loginWarn ? `${AGENTS[k]?.name || k} 暂时查不到有没有登录（${a.loginWarn}）。先照常派，要是发出去没反应，就点「设置」重新登录。` : '';
  },
  whyNotReady(k) {
    const name = AGENTS[k]?.name || k;
    const a = this.agentInfo(k);
    if (!a) return `${name} 状态还没查完，稍等一下。`;
    if (!a.installed) return `${name} 还没装，现在不能给它派活。点「一键安装」装好它。`;
    if (a.checking) return `正在检查 ${name} 有没有登录，稍等几秒…`;
    if (!a.loggedIn) return `${name} 还没登录，现在不能给它派活。${a.loginWhy ? a.loginWhy + '。' : ''}点「登录」完成授权。`;
    if (!a.connected) return `${name} 已经登录了，还差一步：点「接上」，Volvox 才能看状态并派活。`;
    return '';
  },

  /* ---------- 后台安装 / 登录任务轮询 ---------- */
  _checkPoll() {
    const jobs = S.setup?.jobs || {};
    const anyRun = Object.values(jobs).some(j => j?.state === 'running');
    const checking = !!S.setup?.agents?.gemini?.checking;
    // 刚结束的任务弹一次结果提示
    for (const [k, j] of Object.entries(jobs)) {
      const prev = this._prevJobs[k];
      if (prev === 'running' && j?.state && j.state !== 'running') {
        toast(`${AGENTS[k]?.name || k}：${j.msg || (j.state === 'ok' ? '办好了' : '没办成')}`, j.state === 'ok' ? 'ok' : 'err');
      }
      this._prevJobs[k] = j?.state || '';
    }
    if ((anyRun || checking) && !this.pollT) {
      this.pollT = setInterval(async () => {
        await this.load();
        this.repaint();
      }, 2000);
    } else if (!anyRun && !checking && this.pollT) {
      clearInterval(this.pollT);
      this.pollT = null;
    }
  },

  /* ---------- 真实的一键安装 / 登录 / 接上 / 查状态 ---------- */
  async install(k) {
    if (this.busy[k]) return;
    this.busy[k] = 'install'; this.repaint();
    let r;
    try { r = await api('/api/ws/setup', { action: 'install', agent: k }); }
    catch (e) { r = { ok: false, error: e.message }; }
    this.busy[k] = null;
    if (r.manual) { this.showManual(k, r.manual); this.repaint(); return; }
    if (!r.ok) { toast('没装上：' + (r.error || ''), 'err'); this.repaint(); return; }
    if (r.already) toast(`${AGENTS[k]?.name || k} 已经装好了`, 'ok');
    else toast(`正在后台替你安装 ${AGENTS[k]?.name || k}，大概一两分钟…`);
    await this.load(); this.repaint();
  },
  async login(k) {
    if (this.busy[k]) return;
    this.busy[k] = 'login'; this.repaint();
    let r;
    try { r = await api('/api/ws/setup', { action: 'login', agent: k }); }
    catch (e) { r = { ok: false, error: e.message }; }
    this.busy[k] = null;
    if (r.manual) { this.showManual(k, r.manual); this.repaint(); return; }
    if (!r.ok) { toast('没打开登录：' + (r.error || ''), 'err'); this.repaint(); return; }
    if (r.already) toast(`${AGENTS[k]?.name || k} 已经登录并接上了，可以派活了`, 'ok');
    else toast(`已替你打开 ${AGENTS[k]?.name || k} 登录网页，在浏览器里点同意就行`);
    await this.load(); this.repaint();
  },
  async sendLoginCode(k, text) {
    if (!text.trim()) return;
    try {
      const r = await api('/api/ws/setup', { action: 'login-input', agent: k, text: text.trim() });
      if (!r.ok) toast('没送进去：' + (r.error || ''), 'err');
      else toast('验证码已发给登录程序，等几秒就会自动完成', 'ok');
    } catch (e) { toast('没送进去：' + e.message, 'err'); }
  },
  async cancelLogin(k) {
    try { await api('/api/ws/setup', { action: 'login-cancel', agent: k }); } catch (e) {}
    await this.load(); this.repaint();
  },
  async connect(k, quiet) {
    this.busy[k] = 'connect'; this.repaint();
    let r;
    try { r = await api('/api/ws/setup', { action: 'connect', agent: k }); }
    catch (e) { r = { ok: false, error: e.message }; }
    this.busy[k] = null;
    if (!r.ok) toast('没接上：' + (r.error || ''), 'err');
    else if (!quiet) toast([...(r.done || []), ...(r.notes || [])].join('；') || '已经接好了', r.notes?.length ? '' : 'ok');
    await this.load();
    if (!quiet) this.repaint();
  },
  async disconnect(k) {
    if (!await ask(`断开 ${AGENTS[k].name}？`, '会撤掉 Volvox 在它配置里登记的状态回报和共享记忆（只删 Volvox 加的那几条，改之前会自动备份）。断开后 Volvox 看不到它的实时状态。', '断开', true, { safe: true, cancelText: '先留着' })) return;
    let r;
    try { r = await api('/api/ws/setup', { action: 'disconnect', agent: k }); }
    catch (e) { r = { ok: false, error: e.message }; }
    toast(r.ok ? ((r.done || []).join('；') || '本来就没接上') : '没断开：' + (r.error || ''), r.ok ? 'ok' : 'err');
    await this.load(); this.repaint();
  },
  async recheck(agent) {
    toast('正在重新检查…');
    try { await api('/api/ws/setup', { action: 'recheck', agent: agent || '' }); } catch (e) {}
    this.busy = {};
    await this.load();
    this.repaint();
    toast('检查好了', 'ok');
  },

  // 做不到全自动的（Codex 缺 Node.js、Gemini 需装桌面应用）：诚实说明，给最少步骤
  showManual(k, m) {
    const ov = $('#overlay');
    const close = () => { Quick.close(); this.repaint(); };
    const openUrl = () => {
      if (this.isNative()) native('openURL', { url: m.url });
      else window.open(m.url, '_blank', 'noopener');
    };
    ov.replaceChildren(h('div', { class: 'q-box ask', role: 'dialog', 'aria-label': m.title },
      h('b', {}, m.title),
      h('p', {}, '这一步涉及系统安装包或独立的桌面应用，Volvox 没法替你自动点完，但只需要下面几步：'),
      h('ol', { class: 'manual-steps' }, ...(m.steps || []).map(s => h('li', {}, s))),
      h('div', { class: 'ask-btns' },
        m.url ? h('button', { class: 'hc-go sm', onclick: openUrl }, m.url_label || '打开官网') : null,
        h('button', { class: 'btn', onclick: async () => { close(); await this.recheck(k); } }, '我办好了，重新检查'),
        h('button', { class: 'btn ghost', onclick: close }, '知道了'))),
      h('div', { class: 'q-bg', onclick: close }));
    ov.classList.add('on');
  },

  // 单个帮手的状态标签 + 一键按钮 + 正在办的进度（总览卡片和设置弹窗共用）
  agentControls(k, { compact = false } = {}) {
    const a = this.agentInfo(k) || {};
    const job = S.setup?.jobs?.[k];
    const running = job?.state === 'running';
    const localBusy = this.busy[k];
    const out = [];

    if (running || localBusy) {
      out.push(h('span', { class: 'ag-busy' }, h('span', { class: 'spin' }),
        running ? (job.kind === 'install' ? '正在安装…' : '等待你在网页点同意…')
          : localBusy === 'connect' ? '正在接上…' : '请稍等…'));
    } else if (a.installed && a.loggedIn && a.connected) {
      out.push(h('span', { class: 'ag-tag ok' }, '✓ 可以派活了'));
      if (a.loginWarn) out.push(h('span', { class: 'ag-tag wait', title: this.loginWarn(k) }, '登录状态查不到'));
    } else if (a.installed && a.loggedIn) {
      out.push(h('span', { class: 'ag-tag wait' }, '已登录 · 还差接上'));
      out.push(h('button', { class: 'hc-go sm ov-mact', onclick: () => this.connect(k) }, '接上'));
    } else if (a.installed && a.checking) {
      out.push(h('span', { class: 'ag-busy' }, h('span', { class: 'spin' }), '正在检查登录…'));
    } else if (a.installed) {
      out.push(h('span', { class: 'ag-tag wait' }, '装好了 · 还没登录'));
      out.push(h('button', { class: 'btn sm on ov-mact', onclick: () => this.login(k) }, '登录'));
    } else {
      out.push(h('span', { class: 'ag-tag off' }, '还没装'));
      out.push(h('button', { class: 'btn sm ov-mact', onclick: () => this.install(k) }, '一键安装'));
    }
    // 设置页：只要 Volvox 登记过（接上了），不管登没登录、在不在忙，都能「断开」
    if (compact && a.connected && !running && !localBusy) out.push(h('button', { class: 'btn ghost ov-mact', title: '撤掉 Volvox 登记的状态回报和共享记忆（你自己的账号和文件不动）', onclick: () => this.disconnect(k) }, '断开'));
    return out;
  },

  // 正在安装/登录或刚失败时的详情条（带打开登录网页 / 贴验证码 / 取消 / 重试）
  agentJobNote(k) {
    const job = S.setup?.jobs?.[k];
    if (!job) return null;
    if (job.state === 'running') {
      const codeInp = job.ask ? h('input', { placeholder: '把网页上的验证码粘贴到这里，回车', onkeydown: e => { if (e.key === 'Enter' && !e.isComposing) this.sendLoginCode(k, codeInp.value); } }) : null;
      return h('div', { class: 'ag-job-note' },
        h('span', {}, job.msg || '正在办理…'),
        h('div', { class: 'ag-job-acts' },
          job.url ? h('button', { class: 'btn sm on', onclick: () => this.isNative() ? native('openURL', { url: job.url }) : window.open(job.url, '_blank', 'noopener') }, '打开登录网页') : null,
          codeInp,
          codeInp ? h('button', { class: 'btn sm', onclick: () => this.sendLoginCode(k, codeInp.value) }, '提交验证码') : null,
          job.kind === 'login' ? h('button', { class: 'btn ghost sm', onclick: () => this.cancelLogin(k) }, '取消') : null));
    }
    if (job.state === 'fail') {
      return h('div', { class: 'ag-job-note fail' },
        h('span', {}, job.msg || '没办成'),
        job.detail ? h('details', {}, h('summary', {}, '给懂技术的人看的详情'), h('code', {}, job.detail)) : null);
    }
    return null;
  },

  repaint() {
    if ($('.q-box.st')) this.settings();
    if (S.atOverview && typeof Overview !== 'undefined') Overview.render();
    renderTaskSide(true);
    if (typeof Coach !== 'undefined') Coach.sync();
  },
  copy(text) { if (this.isNative()) native('copy', { text }); else navigator.clipboard?.writeText(text).catch(() => {}); toast('已复制：' + text, 'ok'); },

  // 原生选文件夹窗口选好了（purpose = root）
  rootPicked(path) {
    if ($('.q-box.st')) { this.addRoot(path); return; }
    this.setRoots([...(S.setup?.roots || []), path]);
  },

  // 兼容旧的 Setup.open() 调用：直接进入方向 A 陪练
  open() {
    if (typeof Coach !== 'undefined') { Coach.st.graduated ? Coach.restart() : Coach.resume(); return; }
    this.settings();
  },

  /* ---------- 设置页里各家帮手列表（无命令行，全一键按钮 + 诚实手动步骤） ---------- */
  agentRows(st) {
    const A = st.agents || {};
    const rows = ['claude', 'codex', 'gemini', 'grokbuild', 'grok'].map(k => {
      const a = A[k] || {};
      const roleMap = {
        claude: '总调度、写文档、做规划',
        codex: '写代码、修 bug、跑测试',
        gemini: '看视频、看图片、联网查资料',
        grokbuild: '快速试方案、并行小实验',
        grok: a.installed ? '独立的桌面应用：只能你在它窗口里用，Volvox 只读它的本周额度。' : '可选的桌面应用：装了以后 Volvox 能显示它的本周额度。',
      };
      const isGrokApp = k === 'grok';
      const note = !isGrokApp ? this.agentJobNote(k) : null;
      return h('div', { class: 'su-agent' + (a.installed ? '' : ' off') },
        logoImg(k, 'logo xl'),
        h('div', { class: 'su-ag-b' },
          h('div', { class: 'su-ag-1' }, h('b', {}, AGENTS[k].name),
            isGrokApp ? h('span', { class: 'ag-tag ' + (a.installed ? 'ok' : 'off') }, a.installed ? '已安装' : '没装') : null),
          h('div', { class: 'su-how' }, h('span', {}, roleMap[k] || '')),
          a.loginWarn && !isGrokApp ? h('div', { class: 'su-how' }, h('span', { style: { color: 'var(--wait)' } }, '提醒：' + this.loginWarn(k))) : null,
          a.loginWhy && !a.loggedIn && a.installed && !isGrokApp ? h('div', { class: 'su-how' }, h('span', { style: { color: 'var(--wait)' } }, '说明：' + a.loginWhy)) : null,
          note),
        !isGrokApp ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', justifyContent: 'flex-end' } }, ...this.agentControls(k, { compact: true })) : null);
    });
    const missing = WORKERS().filter(k => A[k]?.installed && A[k]?.loggedIn && !A[k]?.connected);
    return [
      st.python === false ? h('div', { class: 'su-warn' }, h('b', {}, '先装苹果命令行工具'), h('span', {}, 'Volvox 后台要用系统自带的 Python。请安装 Xcode Command Line Tools，装完点「重新检查」。')) : null,
      h('div', { class: 'su-agents' }, ...rows),
      h('details', { class: 'su-what' }, h('summary', {}, '「接上」会改什么？'),
        h('p', {}, 'Volvox 会在已装好的 AI 帮手配置里加上「状态回报」和「共享任务记忆」：只上报哪段对话在干活、停了还是在等你批准，不会读取聊天内容，也不会替你批准任何操作。修改前都会先备份原配置，你原来的设置一个字都不动。')),
      h('div', { class: 'su-row' },
        missing.length > 1 ? h('button', { class: 'btn', onclick: async () => { for (const k of missing) await this.connect(k, true); this.repaint(); toast('都接好了', 'ok'); } }, '全部接上（' + missing.length + ' 家）') : null,
        h('button', { class: 'btn ghost', onclick: () => this.recheck('gemini') }, '重新检查')),
    ];
  },

  /* ---------- 设置弹窗（顶栏齿轮 / ⌘,） ---------- */
  async settings() {
    const st = S.setup || await this.load() || {};
    const ov = $('#overlay');
    ov.classList.add('on');
    const roots = st.roots || [];
    const err = h('div', { class: 'np-err' });
    const manual = h('input', { class: 'np-input', placeholder: '或者直接填文件夹路径（如 ~/Documents/AI项目），回车添加', onkeydown: e => { if (e.key === 'Enter' && !e.isComposing && manual.value.trim()) this.addRoot(manual.value.trim()); } });
    this._err = err;
    const recCard = !roots.length ? h('div', { class: 'st-rec-root' },
      h('div', {}, h('b', {}, '还没有项目文件夹 · 推荐建一个专用的'), h('div', {}, h('span', {}, `建在 ${prettyPath(st.suggest || '~/Volvox')}，从空文件夹开始，干净清楚`))),
      h('button', { class: 'hc-go sm', onclick: async e => { e.currentTarget.disabled = true; e.currentTarget.textContent = '创建中…'; await this.setRoots([st.suggest || '~/Volvox'], true); } }, '一键建好 ~/Volvox')) : null;
    const coachNxt = typeof Coach !== 'undefined' && !Coach.st.graduated ? Coach.peekNextStep() : null;
    ov.replaceChildren(h('div', { class: 'q-box st' },
      h('div', { class: 'cp-h' }, h('b', {}, '设置'), h('span', {}, '项目文件夹、AI 帮手、新手陪练')),
      h('div', { class: 'st-sec' }, h('div', { class: 'st-h' }, h('b', {}, '打开时先进'), h('em', {}, '每次打开 Volvox 时先显示哪一页')),
        h('div', { class: 'st-home' }, ...HOME_PAGES.map(([k, n]) => h('button', { class: 'st-home-b' + ((S.home || 'hub') === k ? ' on' : ''),
          onclick: e => { S.home = k; save(); e.currentTarget.parentNode.querySelectorAll('.st-home-b').forEach(b => b.classList.toggle('on', b === e.currentTarget)); toast(`好了：下次打开先进「${n}」`, 'ok'); } }, n)))),
      h('div', { class: 'st-sec' }, h('div', { class: 'st-h' }, h('b', {}, '项目文件夹'), h('em', {}, '里面的每个子文件夹是一个项目；可以有好几个')),
        recCard,
        ...roots.map(r => {
          const onlyOne = roots.length < 2;
          return h('div', { class: 'st-root' + ((st.rootsOk || []).includes(r) ? '' : ' gone') }, h('code', {}, prettyPath(r)),
            (st.rootsOk || []).includes(r) ? null : h('em', {}, '现在打不开（外接盘没挂上？）'),
            h('button', {
              class: 'ph-btn',
              title: onlyOne ? '至少保留一个项目文件夹' : '从 Volvox 里去掉（文件夹不动）',
              ...(onlyOne ? { 'aria-disabled': 'true', 'data-why': '只剩这一个文件夹了，去掉以后项目就没地方放。先添加另一个文件夹，再去掉它。' } : {}),
              onclick: async () => {
                if (onlyOne) return;
                const ok = await ask(
                  `从 Volvox 里去掉「${prettyPath(r)}」？`,
                  '只从项目列表里移除，电脑上的文件夹和里面的文件都不会删。以后随时可以再加回来。',
                  '确定去掉', true, { safe: true, cancelText: '先留着' },
                );
                if (!ok) { this.settings(); return; }
                this.setRoots(roots.filter(x => x !== r));
              },
            }, '去掉'));
        }),
        h('div', { class: 'su-row' }, h('button', { class: 'btn', onclick: () => this.isNative() ? native('pickFolder', { purpose: 'root' }) : manual.focus() }, '＋ 添加文件夹…'), manual), err),
      h('div', { class: 'st-sec' }, h('div', { class: 'st-h' }, h('b', {}, 'AI 帮手'), h('em', {}, '装好并登录至少一位就能派活，不用敲命令行')), ...this.agentRows(st)),
      h('div', { class: 'st-sec' }, h('div', { class: 'st-h' }, h('b', {}, '新手陪练'), h('em', {}, '忘了怎么用，随时带着走一遍「派活 → 把关 → 撤销 → 验收」')),
        h('div', { class: 'su-row' },
          coachNxt ? h('button', { class: 'btn', onclick: () => { this.close(); Coach.resume(); } }, `接着练（下一步：${Coach.STEP_NAME[coachNxt] || coachNxt}）`) : null,
          h('button', { class: 'btn ghost', onclick: () => { this.close(); Coach.restart(); } }, '从头再练一遍'))),
      h('div', { class: 'st-sec' }, h('div', { class: 'st-h' }, h('b', {}, '总调度 · 分工表'), h('em', {}, '谁擅长什么、额度快用完时怎么换人、省额度 / 均衡 / 极致质量、Grok Bot 云端定时任务')),
        h('div', { class: 'su-row' }, h('button', { class: 'btn', onclick: () => Routing.open() }, '打开分工表…'))),
      h('div', { class: 'st-sec' }, h('div', { class: 'st-h' }, h('b', {}, '语音'), h('em', {}, '提醒用什么声音念、要不要念结论；说话转文字')),
        h('div', { class: 'su-row' }, h('button', { class: 'btn', onclick: () => Voice.settings() }, '语音设置…'))),
      this.sourcesSec(),
      this.mobileSec(),
      this.feishuSec(),
      h('div', { class: 'q-foot' }, h('span', { style: { flex: 1 } }), h('button', { class: 'btn', onclick: () => this.close() }, '完成'))),
      h('div', { class: 'q-bg', onclick: () => this.close() }));
  },
  async setRoots(list, create = false) {
    try {
      const r = await api('/api/ws/setup', { action: 'roots', roots: list, create });
      if (!r.ok) throw new Error(r.error);
    } catch (e) {
      if (this._err) this._err.textContent = e.message;
      else toast(e.message, 'err');
      return false;
    }
    await this.load(); await refreshProjects();
    if ($('.q-box.st')) this.settings();
    if (S.atOverview && typeof Overview !== 'undefined') Overview.render?.();
    renderWsbar();
    renderTaskSide(true);
    if (typeof Coach !== 'undefined') Coach.sync();
    return true;
  },
  addRoot(p) { return this.setRoots([...(S.setup?.roots || []), p]); },

  /* ---------- 数据源 ---------- */
  sourcesSec() {
    const box = h('div', { class: 'src-list' }, h('div', { class: 'src-empty' }, '读取中…'));
    const sec = h('div', { class: 'st-sec' }, h('div', { class: 'st-h' }, h('b', {}, '数据源'), h('em', {}, '额度、对话记录从哪读、最后一次读成功是什么时候；各家升级改了格式时这里会变红')), box);
    Sources.load().then(list => {
      if (!list) { box.replaceChildren(h('div', { class: 'src-empty' }, '后台还是旧版本，重启一次后才有')); return; }
      const lv = { bad: 0, warn: 1, ok: 2 };
      box.replaceChildren(...list.slice().sort((a, b) => lv[a.level] - lv[b.level]).map(s => h('div', { class: 'src-row ' + s.level, title: s.where || '' },
        h('i', { class: 'src-dot' }),
        h('b', {}, s.name),
        h('span', { class: 'src-msg' }, s.msg || (s.where ? '读取正常 · ' + s.where : '读取正常')),
        h('em', {}, [s.n != null ? s.n + ' 条' : '', s.ok_t ? '最后成功 ' + ago(s.ok_t) + (ago(s.ok_t) === '刚刚' ? '' : '前') : '还没成功过'].filter(Boolean).join(' · ')))));
    });
    return sec;
  },

  /* ---------- 飞书机器人（默认关） ---------- */
  feishuSec() {
    const box = h('div', { class: 'st-sec st-feishu' });
    this.feishuPaint(box, 'status');
    return box;
  },
  async feishuPaint(box, action, extra) {
    let st;
    try { st = await api('/api/ws/feishu', Object.assign({ action }, extra || {})); } catch (e) { st = { error: '后台没响应（可能还是旧版本，重启一次后台后才有）：' + e.message }; }
    const LS = { 'im.message.receive_v1': '收消息', 'card.action.trigger': '卡片按钮' };
    const parts = [h('div', { class: 'st-h' }, h('b', {}, '飞书机器人'), h('em', {}, '可选：人不在电脑前时，用手机飞书批准操作、发任务、收成品（默认关着）')),
      h('label', { class: 'sc-sw', style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' } },
        h('input', { type: 'checkbox', checked: !!st.on, onchange: e => this.feishuPaint(box, e.target.checked ? 'on' : 'off') }),
        h('span', {}, '打开飞书机器人' + (st.owner ? `（只认 ${st.owner} 本人）` : ''))),
      h('label', { class: 'sc-sw', style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' } },
        h('input', { type: 'checkbox', checked: !!st.always, disabled: !st.on, onchange: e => this.feishuPaint(box, 'always', { value: e.target.checked }) }),
        h('span', {}, `在电脑前也推（不勾：键盘鼠标 ${st.away_min || 3} 分钟没动才推；你从飞书发出去的话，回复总会转回来）`))];
    if (st.error) parts.push(h('div', { class: 'np-err' }, st.error));
    if (st.on && st.listen) parts.push(h('div', { style: { display: 'grid', gap: '4px', fontSize: '12.5px' } },
      ...Object.entries(st.listen).map(([k, v]) => h('div', {}, h('b', {}, (LS[k] || k) + '：'), h('span', { class: /已连上/.test(v) ? '' : 'muted' }, v)))));
    if (st.on && st.card_scan) parts.push(h('div', { class: 'su-warn' }, h('b', {}, '还差一步'),
      h('span', {}, '卡片上的按钮要在飞书后台开通「卡片回调」：用飞书扫码打开这个链接，开通后重启一次后台。没开通也能用——回复审批卡片发编号就行。'),
      h('code', { class: 'su-cmd', title: '点一下复制', style: { wordBreak: 'break-all', userSelect: 'text' }, onclick: () => this.copy(st.card_scan) }, st.card_scan)));
    if (st.on) parts.push(h('div', { class: 'su-row' },
      h('button', { class: 'btn ghost', onclick: () => this.feishuPaint(box, 'test') }, '发一条测试消息'),
      st.test ? h('span', { class: 'muted' }, st.test) : null,
      st.last_push ? h('span', { class: 'muted' }, '上次推送 ' + st.last_push) : null));
    else parts.push(h('span', { class: 'muted' }, '现在关着：不会往飞书发任何东西，也不收飞书的消息。'));
    box.replaceChildren(...parts);
  },

  /* ---------- 手机 ---------- */
  mobileSec() {
    const box = h('div', { class: 'st-sec st-mobile' });
    this.mobilePaint(box, 'status');
    return box;
  },
  async mobilePaint(box, action) {
    let st;
    try { st = await api('/api/ws/mobile', { action }); } catch (e) { st = { error: '后台没响应：' + e.message }; }
    const parts = [h('div', { class: 'st-h' }, h('b', {}, '手机'), h('em', {}, '在手机上看各家在干什么、批准操作、给闲着的对话发一句话')),
      h('label', { class: 'sc-sw', style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' } },
        h('input', { type: 'checkbox', checked: !!st.on, onchange: e => this.mobilePaint(box, e.target.checked ? 'on' : 'off') }),
        h('span', {}, '手机也能看、能批准（同一个 Wi-Fi）'))];
    if (st.error) parts.push(h('div', { class: 'np-err' }, st.error));
    if (st.on && st.urls?.length) {
      parts.push(h('div', { class: 'su-row', style: { alignItems: 'flex-start', gap: '16px', flexWrap: 'nowrap' } },
        this.mobileQR(st.urls[0]),
        h('div', { style: { display: 'grid', gap: '8px', minWidth: '0', flex: '1' } },
          h('span', {}, '用手机相机扫一下，或者在手机浏览器里打开（点一下复制）：'),
          ...st.urls.map(u => h('code', { class: 'su-cmd', title: '点一下复制', style: { wordBreak: 'break-all', userSelect: 'text' }, onclick: () => this.copy(u) }, u)),
          h('div', {}, h('button', { class: 'btn ghost', onclick: async () => {
            if (await ask('换一个链接？', '旧链接马上失效，已经打开的手机页也要重新扫码。', '换一个')) this.mobilePaint(box, 'rotate');
          } }, '换一个链接')))),
        h('div', { class: 'su-warn' }, h('b', {}, '注意'), h('span', {}, '同一 Wi-Fi 里拿到这个链接的人都能批准，用完关掉。别把链接发给别人，别在公共 Wi-Fi 上开。')));
    } else if (!st.on) parts.push(h('span', { class: 'muted' }, '现在关着：手机打不开。后台重启后也会自动关上。'));
    box.replaceChildren(...parts);
  },
  mobileQR(url) {
    const box = h('div', { style: { width: '164px', height: '164px', flex: 'none', background: '#fff', padding: '8px', borderRadius: '6px' } });
    const draw = () => {
      try {
        const q = qrcode(0, 'M'); q.addData(url); q.make();
        box.replaceChildren(h('img', { src: q.createDataURL(4, 0), alt: '用手机扫码打开', style: { width: '100%', height: '100%', imageRendering: 'pixelated' } }));
      } catch (e) { box.replaceChildren('二维码没画出来，用右边的链接'); }
    };
    if (typeof qrcode === 'function') draw();
    else {
      const s = document.createElement('script');
      s.src = '/vendor/qrcode-generator-1.4.4.js'; s.onload = draw; s.onerror = () => box.replaceChildren('二维码没画出来，用右边的链接');
      document.head.append(s);
    }
    return box;
  },
};
