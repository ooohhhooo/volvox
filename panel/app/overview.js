/* Volvox · 三层结构的第 ① 层：总览 + 平台总调度
 *   ① 总览（打开就在这里）：总调度大对话框 + 全部项目卡片；左栏列项目
 *   ② 项目：项目自己的对话框 + 任务（taskpage.js 的项目首页）
 *   ③ 任务：对话 + 产出（taskpage.js 的任务页）
 * 总调度 = 在项目根目录（外置盘 Claude/）里跑的 Claude：说新事情它建项目，说已有项目的事它直接去做。
 * 实现上总调度就是「根目录」这个特殊位置里的一个任务，所以任务页、终端、对话摘要都直接复用。
 */
'use strict';

const HUB = () => S.roots?.[0] || '';
const isHub = path => !!path && path === HUB();
// 当前位置对应的「项目」：根目录是总调度（不在项目列表里）
function projOf(path) {
  if (isHub(path)) return { path, name: '总调度', type: 'library', hub: true, mtime: Date.now() / 1000 };
  return S.projects.find(x => x.path === path) || null;
}
// 第一次和总调度说话时带上的一段说明（只说它在哪、能做什么，不限制它怎么做）
const HUB_RULES_ZH = '派活：用 taskmem 里的派活工具——先 agents_status（分工表、各家额度水位都在里面），再 dispatch（一件活）或 dispatch_parallel（几家比稿 / 拆开并行），没做完用 dispatch_status 等；不要自己在命令行里敲 codex exec / agy -p / grok -p / claude -p。你只指挥：读大文件、看视频、搜代码、写代码都派出去，回来只看回执；派活时写清 task_type、怎样算完成（acceptance）、相关文件路径（传路径不传全文）。重要成果用 task_type=final_review 换一家在新对话里复核；比稿只用在关键决策上，最后选哪个交给用户。会扣 Grok Bot 储值、对外发布、删除文件、强推代码之前先问用户。状态写进各项目的 进度.md 和共享任务，不靠对话记忆。';
const HUB_RULES_EN = 'Delegating: use the dispatch tools in taskmem — first agents_status (routing table and each agent\'s quota level), then dispatch (one job) or dispatch_parallel (several agents compete or split work), and dispatch_status to wait; do not run codex exec / agy -p / grok -p / claude -p yourself. You only coordinate: reading big files, watching video, searching or writing code all go out; read only the receipts. When dispatching give task_type, acceptance criteria and file paths (paths, not contents). Have important results re-checked by another agent with task_type=final_review; use competing drafts only for key decisions and let the user pick. Ask the user before anything that spends Grok Bot credit, publishes externally, deletes files or force-pushes. Keep state in each project\'s 进度.md and the shared task, not in chat memory.';
const HUB_INTRO_ZH = (root, agent = 'claude') => `（你是 Volvox 的「总调度」（由 ${AGENTS[agent]?.name || agent} 担任）。你的工作目录 ${root} 是所有项目的总文件夹，里面每个子文件夹是一个项目，项目进度写在各自的 进度.md 里。用户说一件新事情时：先给出项目名、类型（视频 / 图文 / 软件 / 数据 / 调研 / 其他）、第一步计划，并在回复最后附一段 \`\`\`volvox-plan 代码块，里面是一行 JSON：{"name":"项目文件夹名","type":"video|post|software|data|research|library","goal":"一句话目标","milestones":["里程碑1","里程碑2","里程碑3","里程碑4"],"done":"怎样算完成（一两条，能验收）","first":"建好后第一个任务要说的话","agent":"claude|codex|gemini|grokbuild"}，工作台会把它变成一张确认卡；用户在卡上点「建好并进入项目」时工作台会自己建文件夹、写 进度.md、开第一个任务，你就不用再建；用户用文字说「确认」时才由你来建文件夹、写 进度.md；用户说的是已有项目的事，就直接去那个项目里做（派活时 project 填那个项目的路径）；和已有项目相关的东西放进那个项目里的子文件夹，只有完全独立的新事情才新建项目。${HUB_RULES_ZH}）\n\n`;
const HUB_INTRO_EN = (root, agent = 'claude') => `(You are the Volvox "dispatcher", played by ${AGENTS[agent]?.name || agent}. Your working folder ${root} holds all projects; each subfolder is one project and its progress lives in its own 进度.md. Reply in English. When the user brings up something new: propose a project name, a type (video / post / software / data / research / other) and a first step, and end your reply with a \`\`\`volvox-plan code block containing one line of JSON: {"name":"folder-name","type":"video|post|software|data|research|library","goal":"one-line goal","milestones":["…","…","…","…"],"done":"what counts as done","first":"what to say to the first task","agent":"claude|codex|gemini|grokbuild"}. Volvox turns it into a confirmation card; if the user clicks "Create and open project", Volvox creates the folder, writes 进度.md and starts the first task, so you don't. Only create it yourself if the user confirms in text. For existing projects, work in that project (pass its path as project when dispatching); anything related to an existing project goes in a subfolder of it. ${HUB_RULES_EN})\n\n`;
const HUB_INTRO = (root, agent) => (S.lang === 'en' ? HUB_INTRO_EN : HUB_INTRO_ZH)(root, agent);

const Overview = {
  filter: 'all', q: '', draft: '', sendErr: null,
  // 每家各有一段自己的总调度对话（S.hubs[agent] = 任务 key），切换不丢；默认优先用已登录并接上的帮手
  hubAgent() {
    const cur = S.hubAgent;
    if (cur && AGENTS[cur] && (!S.setup?.agents || Setup.isReady(cur))) return cur;
    const to = Setup.defaultAgent();
    // 选的帮手用不了、换成了别的：告诉用户一声（同一对只提醒一次）
    if (cur && AGENTS[cur] && to !== cur && S.setup?.agents && this._swapMsg !== cur + '>' + to) {
      this._swapMsg = cur + '>' + to;
      setTimeout(() => toast(`${AGENTS[cur].name} 现在用不了（${Setup.whyNotReady(cur).replace(/。.*$/, '')}），总调度先换成 ${AGENTS[to]?.name || to} 来办。`, 'err'), 0);
    }
    return to;
  },
  hubTask(agent) {
    const key = (S.hubs || {})[agent || this.hubAgent()];
    const t = key && TM.local()[key];
    return t && !S.removed?.includes(t.terms[0]) ? t : null;
  },
  setHubAgent(a) {
    S.hubAgent = a; save();
    if (!S.atOverview && isHub(S.project)) { if (this.hubTask()) this.openHub(); else goOverview(); }
    else if (S.atOverview) this.render();
    renderTaskSide(true); renderWsbar();
    toast(this.hubTask() ? `换成 ${AGENTS[a].name} 当总调度（接着它之前那段对话）` : `换成 ${AGENTS[a].name} 当总调度：说第一句话时开始它自己的对话`);
  },
  // 总览发不出去的原因（一直写在按钮下方，不用悬停才看到）
  whyCantSend(text = this.draft) {
    if (!HUB()) return ['先选好放项目的文件夹（左上角亮着的那个）。', 'pick-root', '去选文件夹'];
    if (S.setup?.agents && !Setup.anyReady()) return ['还没接上任何已登录的 AI 帮手，没人能接活。', 'goto-team', '去接一位'];
    const ha = this.hubAgent();
    if (S.setup?.agents && !Setup.isReady(ha)) return [Setup.whyNotReady(ha), 'goto-team', '去处理'];
    if (!String(text || '').trim()) return ['先在左边写一句要它做的事。', '', ''];
    return null;
  },
  // 已经开着的总调度对话：第一次补一句「方案卡」「分工规则」的说明（每家各补一次）
  hubSuffix(ag, hub, text) {
    S.planHint = S.planHint || {};
    S.routeHint = S.routeHint || {};
    if (S.routeHint[ag] !== 'v2') { S.routeHint[ag] = 'v2'; save(); text += '\n\n（补充说明·Volvox 自动附带，不是用户说的话：派活规则更新了，以后按这个来、之前说的派活方式作废。记下就行，不用专门回复这一段，也不用为它去翻文件，正常回答上面用户那句话。规则：' + (S.lang === 'en' ? HUB_RULES_EN : HUB_RULES_ZH) + '）'; }
    if (!S.planHint[ag] && !hub.prompt?.includes('volvox-plan')) { S.planHint[ag] = 1; save(); text += '\n\n（补充说明·Volvox 自动附带，不是用户说的话，记下就行、不用专门回复：以后说新事情、需要新建项目时，在回复最后附一段 ```volvox-plan 代码块，里面一行 JSON：{"name":"项目文件夹名","type":"video|post|software|data|research|library","goal":"一句话目标","milestones":["…","…","…","…"],"done":"怎样算完成","first":"建好后第一个任务要说的话","agent":"claude|codex|gemini|grokbuild"}。工作台会变成确认卡，用户点了就由工作台来建，你不用再建。）'; }
    return text;
  },
  // 总览上的大对话框：先校验文件夹、帮手登录和后台小助手，发不出去绝不丢字
  async send(text) {
    text = (text || '').trim();
    this.draft = text;
    if (!text) return;
    const why = this.whyCantSend(text);
    if (why) { toast(why[0], 'err'); return; }
    if (!S.online.term) {
      const info = await Daemon.health(true);
      this.sendErr = { state: 'down', info, text };
      this.render();
      if (typeof Coach !== 'undefined') Coach.sync();
      return;
    }
    this.sendErr = null;
    if (typeof Coach !== 'undefined' && Coach.isPracticePending()) {
      await Coach.dispatchPractice(text);
      return;
    }
    this.draft = '';
    Hub.open();
    await Hub.send(text, { raw: text });
  },
  async retrySend() {
    const pending = this.sendErr?.text || this.draft;
    this.sendErr = { state: 'fixing', text: pending };
    this.render();
    if (typeof Coach !== 'undefined') Coach.sync();
    await Daemon.restart({
      onState: (st, info) => {
        if (st === 'ok') this.sendErr = { state: 'fixed', text: pending };
        else if (st === 'fail') this.sendErr = { state: 'down', info, text: pending };
        this.render();
      },
      onOk: async () => {
        await new Promise(r => setTimeout(r, 350));
        await this.send(pending);
      },
    });
  },
  openHub() { Hub.open(); },   // 总调度对话页（纯对话，不再是任务页）
  // 总调度最近：它的对话里最近几轮你说了什么
  recent() {
    const hub = this.hubTask();
    const d = hub?.tg && TaskPage.cache[hub.tg];
    if (hub?.tg && !d) TaskPage.load(hub).then(() => { if (S.atOverview) this.render(); });
    return (d?.rounds || []).slice(-3).reverse().map(r => ({ t: r[0], text: TM.short(Hub.clean(String(r[1] || '')), 40) }));
  },
  team() {
    return ['claude', 'codex', 'gemini', 'grokbuild'].map(a => ({
      a,
      ready: Setup.isReady(a),
      role: {
        claude: '总调度、写文档、做规划',
        codex: '写代码、修 bug、跑测试',
        gemini: '看视频、看图片、联网查资料',
        grokbuild: '快速试方案、并行小实验',
      }[a],
    }));
  },
  teamSection() {
    const firstNeed = ['claude', 'codex', 'gemini', 'grokbuild'].find(a => S.setup?.agents?.[a]?.installed && !Setup.isReady(a)) || 'claude';
    return h('section', { class: 'ov-team-v2', id: 'ov-team' },
      h('div', { class: 'ov-team-h' }, '你的 AI 团队'),
      ...this.team().map(x => {
        const note = Setup.agentJobNote(x.a);
        return h('div', { class: 'ov-mate-v2' + (!x.ready && x.a === firstNeed ? ' rec' : ''), id: 'team-' + x.a },
          logoImg(x.a, 'logo lg'),
          h('div', {}, h('b', {}, AGENTS[x.a].name), h('div', { class: 'role' }, x.role)),
          h('div', { class: 'st' }, ...Setup.agentControls(x.a)),
          note);
      }));
  },
  // 伙伴：Claude / Codex / Gemini，装了 Grok（Grok Build 或 Grok Bot）就加上它
  mates() { return ['claude', 'codex', 'gemini', ...((S.setup?.agents?.grokbuild?.installed || S.quota.grokbuild || S.quota.grok) ? ['grokbuild'] : [])]; },
  // 伙伴：在不在干活 + 最紧的那个额度还剩多少
  squad() {
    const now = Date.now() / 1000;
    return h('div', { class: 'ov-squad' },
      h('div', { class: 'ovq-h' }, h('b', {}, Overview.mates().length === 4 ? '四位伙伴' : '三位伙伴'), S.lang === 'en' ? null : h('i', { class: 'hud-en' }, 'SQUAD'), h('em', {}, '额度剩余')),
      ...Overview.mates().map(a => {
        const ag = S.setup?.agents?.[a];
        const ws = ((a === 'grokbuild' ? (S.quota.grokbuild || S.quota.grok) : S.quota[a])?.windows || []).filter(w => w.minutes || w.resets);
        const w = ws.slice().sort((x, y) => x.used - y.used).pop();   // 用得最多 = 最紧
        const left = w ? Math.max(0, Math.round(100 - w.used)) : null;
        const run = S.terms.filter(t => t.alive && t.agent === a && termStatus(t).cls === 'run').length
          + (S.tasks || []).filter(t => t.agent === a && t.status === 'running' && now - (t.t1 || 0) < 600).length;
        const lab = w ? String(w.label || '').replace(/^Gemini 模型 · /, '').replace(' 模型', '') : '还没数据';
        const stLabel = run ? '在跑' : ag && !ag.installed ? '没装' : ag && !ag.loggedIn ? '没登录' : ag && !ag.connected ? '没接上' : '待命';
        const on = S.atDirect && !Direct.isAll() && Direct.agent() === a;
        return h('button', { class: 'ovq-a' + (on ? ' on' : ''), style: { '--a': AGENTS[a].color }, title: `点一下：和 ${AGENTS[a].name} 直接聊（接着上次那段）\n点右边的百分比：看额度\n` + (ws.length ? ws.map(x => `${x.label}：剩 ${Math.round(100 - x.used)}%`).join('\n') : '还没有额度数据'), onclick: () => Direct.enter(a) },
          logoImg(a, 'logo lg'),
          h('div', { class: 'ovq-b' }, h('div', { class: 'ovq-n' }, h('b', {}, AGENTS[a].name), h('span', { class: 'ovq-st ' + (run ? 'run' : '') }, stLabel)),
            h('span', { class: 'ovq-bar' }, h('i', { style: { width: (left ?? 0) + '%' } }))),
          h('div', { class: 'ovq-q', title: left == null ? '还没有额度数据' : '看额度详情', onclick: e => { e.stopPropagation(); setMode('quota'); } }, h('b', { class: left != null && left < 20 ? 'low' : '' }, left == null ? '—' : left + '%'), h('em', {}, lab)));
      }));
  },
  // 右栏：等你拍板 + 谁在干什么（跨项目，几秒一刷）
  feed() {
    const box = this.feedEl || (this.feedEl = h('aside', { class: 'ov-feed' }));
    this.paintFeed();
    clearInterval(this.feedTimer);
    this.feedTimer = setInterval(() => { if (S.atOverview && box.isConnected && !document.hidden) this.paintFeed(); }, 4000);
    return box;
  },
  paintFeed(force) {
    const box = this.feedEl; if (!box) return;
    const { need, run: run0, ext } = Inbox.lists(), run = [...run0, ...ext];
    const pj = path => (S.projects.find(p => path && (path === p.path || path.startsWith(p.path + '/')))?.name) || '';
    const now = Date.now() / 1000;
    const ts = (S.tasks || []).filter(t => ['claude', 'codex', 'gemini', 'grok'].includes(t.agent) && now - (t.t1 || 0) < 86400 * 2).sort((a, b) => (b.t1 || 0) - (a.t1 || 0)).slice(0, 30);
    const rows = [];
    for (const t of ts) {
      const live = t.status === 'running' && now - (t.t1 || 0) < 600;
      const what = live ? (t.last_text ? TM.short(t.last_text, 26) : '在干活') : /wait|approval/.test(t.status || '') ? '在等你审批' : '本轮做完了';
      const prev = rows[rows.length - 1];
      if (prev && prev.title === t.title && prev.agent === t.agent) { prev.n++; continue; }
      rows.push({ t, title: t.title, agent: t.agent, what, live, n: 1 });
    }
    if (Patrol.pending && Date.now() - Patrol.pending > 600000) Patrol.pending = 0;   // 10 分钟还没写好就不转圈了
    if (!Patrol.cache || Date.now() - Patrol.at > (Patrol.pending ? 8000 : 60000)) Patrol.load().then(() => this.paintFeed(true));
    const sig = JSON.stringify([need.map(x => [x.id, termStatus(x).text]), rows.slice(0, 14).map(r => [r.t.id, r.what, r.n, Math.floor((now - (r.t.t1 || 0)) / 60)]), Patrol.cache, Patrol.pending, !!Patrol.sched()]);
    if (box._sig === sig && !force) return;
    box._sig = sig;
    const hm = t => new Date(t * 1000).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
    box.replaceChildren(
      Patrol.card(),
      h('section', { class: 'ovf-sec ovf-need' + (need.length ? ' on' : '') },
        h('div', { class: 'ovf-h' }, h('b', {}, '等你拍板'), S.lang === 'en' ? null : h('i', { class: 'hud-en' }, 'INBOX'), h('em', {}, need.length ? need.length + ' 项' : '')),
        ...(need.length ? need.slice(0, 5).map(x => { const st = termStatus(x), info = Inbox.taskOf(x);
          return h('button', { class: 'ovf-need-it', onclick: () => Inbox.go(x) }, logoImg(x.agent, 'logo sm'), h('div', {}, h('b', {}, info.title), h('span', {}, st.doing || st.text)), h('em', {}, '去处理 ›')); })
          : [h('div', { class: 'ovf-ok' }, h('i', {}), run.length ? `没有要你拍板的事（${run.length} 个在干活）` : '都在待命，没有要你处理的事')]),
        (() => { const idle = S.terms.filter(x => x.alive && x.agent !== 'shell' && termStatus(x).cls === 'idle');
          return idle.length ? h('button', { class: 'ovf-idle', title: idle.map(x => Inbox.taskOf(x).title).join('\n'), onclick: () => Inbox.go(idle[0]) }, h('i', { class: 'dot idle' }), `${idle.length} 个这轮做完了，等你说下一句`, h('em', {}, '去看 ›')) : null; })()),
      h('section', { class: 'ovf-sec ovf-live' },
        h('div', { class: 'ovf-h' }, h('b', {}, '谁在干什么'), S.lang === 'en' ? null : h('i', { class: 'hud-en' }, 'LIVE FEED'), h('em', {}, h('i', { class: 'ovf-pulse' }), '实时')),
        h('div', { class: 'ovf-list' }, ...(rows.length ? rows.slice(0, 14).map(r => h('button', { class: 'ovf-row' + (r.live ? ' live' : ''), title: r.t.title, onclick: () => { const p = r.t.project; if (p && S.projects.some(x => x.path === p)) TasksView.takeover(r.t); else { setMode('tasks'); bigscreenSelect(r.t.id); } } },
          h('i', { class: 'cdot', style: { '--a': AGENTS[r.agent]?.color || 'var(--ink-3)' } }),
          h('div', { class: 'ovf-b' }, h('b', {}, TM.short(r.title, 22)), h('span', {}, [AGENTS[r.agent]?.name, pj(r.t.project), r.what].filter(Boolean).join(' · '), r.n > 1 ? h('em', { class: 'ovf-n' }, '×' + r.n) : null)),
          h('time', {}, r.live ? '现在' : hm(r.t.t1))))
          : [h('div', { class: 'ovf-ok' }, '这两天还没有 Agent 干过活')]))));
  },
  composer(big) {
    const input = h('textarea', {
      class: 'ov-input', id: 'ov-draft', rows: big ? 3 : 2,
      value: this.draft || '',
      placeholder: big ? '例如：「把桌面上的截图按日期整理到文件夹里」，或者把素材文件直接拖进来…' : '你想做什么？比如「把桌面上的截图按日期整理到文件夹里」，或「给某个项目补一份使用说明」…',
    });
    input.value = this.draft || '';
    const under = h('div', { class: 'ov-under', id: 'ov-under' });
    const goBtn = h('button', { class: 'hc-go', id: 'ov-send', onclick: () => { if (goBtn.getAttribute('aria-disabled') !== 'true') this.send(input.value); } }, '发给总调度', h('kbd', {}, '⌘↵'));
    const syncBtn = () => {
      const w = this.whyCantSend(input.value);
      if (w) {
        goBtn.setAttribute('aria-disabled', 'true');
        goBtn.dataset.why = w[0];
        if (w[1]) { goBtn.dataset.fix = w[1]; goBtn.dataset.fixlabel = w[2]; } else { delete goBtn.dataset.fix; delete goBtn.dataset.fixlabel; }
      } else {
        goBtn.removeAttribute('aria-disabled');
        delete goBtn.dataset.why; delete goBtn.dataset.fix; delete goBtn.dataset.fixlabel;
      }
      if (this.sendErr) { under.replaceChildren(); return; }
      under.replaceChildren(
        h('span', {}, w ? '不知道写什么？点下面卡片会替你填上，不会直接派出去。' : '发出去前随时能改；发错了也能在任务页撤销。'),
        w ? h('span', { class: 'ov-why' }, '还不能发：' + w[0], w[1] ? h('button', { onclick: () => Gloss.runFix(w[1]) }, w[2]) : null) : null);
    };
    input.addEventListener('input', () => {
      this.draft = input.value;
      syncBtn();
      if (typeof Coach !== 'undefined' && Coach.st.on) Coach.sync();
    });
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.metaKey || !e.shiftKey) && !e.isComposing) {
        e.preventDefault();
        if (goBtn.getAttribute('aria-disabled') === 'true') goBtn.click();
        else this.send(input.value);
      }
    });
    syncBtn();
    const hub = this.hubTask();
    const st = hub ? TM.status(hub) : null;
    const ha = this.hubAgent();
    const who = h('div', { class: 'ov-who', title: '选谁来当总调度。每家各有一段自己的总调度对话，切换不会丢' }, h('span', { class: 'ov-who-l' }, '谁来当'),
      ...WORKERS().map(a => {
        const ag = S.setup?.agents?.[a];
        const ok = !ag || Setup.isReady(a);
        const badge = !ag || ok ? null : !ag.installed ? '没装' : !ag.loggedIn ? '没登录' : '没接上';
        return h('button', {
          class: 'ov-who-a' + (a === ha ? ' on' : ''),
          ...(ok ? {} : { 'aria-disabled': 'true', 'data-why': Setup.whyNotReady(a), 'data-fix': 'goto-team', 'data-fixlabel': '带我去' }),
          onclick: () => { if (ok) this.setHubAgent(a); },
        }, logoImg(a, 'logo sm'), AGENTS[a].name, badge ? h('small', {}, badge) : null, this.hubTask(a) ? h('i', { class: 'ov-who-dot', title: '这家已经有一段总调度对话' }) : null);
      }),
      h('span', { class: 'ov-who-l sep' }, '模型'),
      !this.hubTask(ha) && canModel(ha) ? h('select', { class: 'ov-who-model', title: AGENTS[ha].name + ' 当总调度用哪个模型（在这段总调度对话开始时定下来）', onchange: e => { (S.hubModels = S.hubModels || {})[ha] = e.target.value; save(); } },
        ...modelOptions(ha).map(([id, n, tip]) => h('option', { value: id, selected: (S.hubModels?.[ha] || '') === id, title: tip }, n))) : this.hubTask(ha)?.model ? h('em', { class: 'ov-who-m' }, modelName(ha, this.hubTask(ha).model)) : null,
      !this.hubTask(ha) && canEffort(ha) ? h('span', { class: 'ov-who-l sep' }, '思考') : null,
      !this.hubTask(ha) && canEffort(ha) ? h('select', { class: 'ov-who-model', title: '总调度的思考强度（在这段对话开始时定下来）', onchange: e => { (S.hubEfforts = S.hubEfforts || {})[ha] = e.target.value; save(); } },
        h('option', { value: '' }, `默认（${EFFORT_NAME[EFFORT_DEFAULT[ha]] || '高'}）`), ...effortOptions(ha, S.hubModels?.[ha]).map(e => h('option', { value: e, selected: S.hubEfforts?.[ha] === e }, EFFORT_NAME[e] || e))) : this.hubTask(ha)?.effort ? h('em', { class: 'ov-who-m' }, '思考' + (EFFORT_NAME[this.hubTask(ha).effort] || '')) : null);
    const errEl = this.sendErr ? Daemon.errBox({
      state: this.sendErr.state,
      info: this.sendErr.info,
      onRetry: () => this.retrySend(),
      onDismiss: () => { this.sendErr = null; this.render(); if (typeof Coach !== 'undefined') Coach.sync(); },
    }) : null;
    return h('div', { class: 'ov-hub' + (big ? ' big' : ''), id: 'ov-hub' },
      h('div', { class: 'ov-hub-h' }, logoImg(ha, 'logo'), h('b', {}, '平台总调度'), who,
        h('span', { class: 'ov-hub-desc' }, '说新事情它建项目、拆任务；说已有项目的事它直接派进去'),
        (() => { const nx = Schedules.next(); return h('button', { class: 'ov-sched' + (nx ? ' has' : ''), title: '定时任务：到点自动让帮手执行一件事' + (nx ? `\n下一个：${nx.sc.name || ''} ${nx.label}` : ''), onclick: () => Schedules.open() }, icon('schedule'), h('span', {}, '定时任务'), nx ? h('em', {}, nx.label) : null); })(),
        hub ? h('button', { class: 'ov-hub-open', onclick: () => this.openHub() }, (st?.cls === 'run' ? '● 在干活 · ' : '') + '打开总调度对话 ›') : HUB() ? h('em', { class: 'ov-root' }, '在 ' + prettyPath(HUB()) + ' 里运行') : null),
      h('div', { class: 'ov-hub-row' }, input, goBtn),
      errEl,
      under,
      !big ? (() => { const r = this.recent(); return r.length ? h('div', { class: 'ov-recent' }, h('span', { class: 'ov-recent-l' }, '总调度最近'), ...r.map(x => h('button', { class: 'ov-recent-it', onclick: () => this.openHub() }, h('em', {}, ago(x.t) + '前'), '「' + x.text + '」'))) : null; })() : null);
  },
  render() {
    const el = $('#home');
    document.body.classList.add('at-home', 'at-overview');
    $('#grid').replaceChildren();
    if (!S.projects.length) return this.renderFirst(el);
    const acts = S.projects.filter(p => !p.parent).map(p => ({ p, a: Projects.activity(p) }));
    const running = acts.filter(x => x.a.run).length, need = acts.filter(x => x.a.need).length;
    const types = ['video', 'post', 'software', 'data', 'research', 'library'].map(k => [k, acts.filter(x => projType(x.p.path) === k).length]).filter(x => x[1]);
    const q = this.q.trim().toLowerCase();
    const list = acts.filter(({ p }) => (this.filter === 'all' || projType(p.path) === this.filter) && (!q || p.name.toLowerCase().includes(q) || (p.progress?.title || '').toLowerCase().includes(q)))
      .sort((x, y) => (y.a.need + y.a.run > 0) - (x.a.need + x.a.run > 0) || (y.p.mtime || 0) - (x.p.mtime || 0));
    const search = h('input', { class: 'pj-search', placeholder: '搜项目名或进度…', value: this.q, spellcheck: 'false' });
    search.addEventListener('input', () => { this.q = search.value; const pos = search.selectionStart; this.render(); const s2 = $('.ov-tools .pj-search'); if (s2) { s2.focus(); s2.setSelectionRange(pos, pos); } });
    el.replaceChildren(h('div', { class: 'ov-wrap' }, h('div', { class: 'home ov' },
      this.composer(false),
      S.setup?.agents && !Setup.anyReady() ? this.teamSection() : null,
      PlanCard.card('ov'),
      h('div', { class: 'ov-tools' },
        h('div', { class: 'seg ov-seg' }, h('button', { class: this.filter === 'all' ? 'on' : '', onclick: () => { this.filter = 'all'; this.render(); } }, `全部项目 ${acts.length}`),
          ...types.map(([k, n]) => h('button', { class: this.filter === k ? 'on' : '', onclick: () => { this.filter = k; this.render(); } }, `${TYPE_NAME[k]} ${n}`))),
        h('span', { class: 'ov-stat' }, [running ? `${running} 个项目在干活` : '', need ? `${need} 个等你处理` : ''].filter(Boolean).join(' · ')),
        (() => { const n = S.projects.filter(p => !p.progress).length; return n ? h('button', { class: 'ov-hidden', title: '在每个项目里让 Claude 读一遍文件写 进度.md', onclick: () => ProgressWriter.all() }, `${n} 个项目还没有 进度.md · 一键补齐`) : null; })(),
        S.hiddenProjects?.length ? h('button', { class: 'ov-hidden', title: '隐藏的项目（文件夹都还在）', onclick: e => { e.stopPropagation(); this.hiddenMenu(e.currentTarget); } }, `已隐藏 ${S.hiddenProjects.length} ▾`) : null,
        search),
      h('div', { class: 'ov-grid' },
        h('button', { class: 'pj-card pj-new', onclick: () => NewProject.open() }, h('span', { class: 'pj-plus' }, '＋'), h('b', {}, '新建项目'), h('em', {}, '或者直接在上面跟总调度说你想做什么')),
        ...list.map(({ p, a }) => Projects.card(p, a)))), this.feed()));
  },
  hiddenMenu(anchor) {
    $('#pj-menu')?.remove();
    const r = anchor.getBoundingClientRect();
    const m = h('div', { id: 'pj-menu', class: 'more-pop on', style: { position: 'fixed', top: (r.bottom + 6) + 'px', left: Math.max(8, r.left) + 'px', minWidth: '240px' }, onclick: e => e.stopPropagation() },
      ...S.hiddenProjects.map(x => h('button', { title: x.path, onclick: () => { m.remove(); Projects.hide(x, false); } }, '恢复显示：' + x.name)));
    document.body.append(m);
    setTimeout(() => document.addEventListener('click', () => m.remove(), { once: true }), 0);
  },
  // 第一次打开：一个项目、一段对话都没有
  renderFirst(el) {
    const starters = [
      ['video', '做一期短视频', '做一期讲 AI 为什么会胡说八道的抖音科普视频', '先出脚本和分镜，成片在审片台里看'],
      ['image', '做小红书图文', '把这篇长文拆成 6 页高点击的小红书干货图文', '几版封面和标题并排对比'],
      ['table', '分析一份数据', '帮我分析这份 Excel，查出上个月复购下滑的原因', '自动清洗、出图表和一页结论'],
    ];
    el.replaceChildren(h('div', { class: 'home ov first' },
      h('div', { class: 'ov-hero' }, h('h1', {}, '今天想做什么？'), h('p', {}, '说一句话，', T('总调度'), '帮你建好', T('项目'), '、拆出', T('任务'), '，派给 AI ', T('帮手'), '一起干活。')),
      this.composer(true),
      this.teamSection(),
      h('div', { class: 'sec' }, '从这里开始', h('em', {}, '点一张，话会填进上面的对话框，你改改再发；不会直接派出去')),
      h('div', { class: 'ov-starts' },
        ...starters.map(([ic, title, text, sub]) => h('button', { class: 'ov-start', onclick: () => { const i = $('#ov-draft'); if (i) { i.value = text; i.dispatchEvent(new Event('input', { bubbles: true })); i.focus(); } } }, h('span', { class: 'ov-start-ic' }, icon(ic)), h('div', {}, h('b', {}, title), h('span', {}, '「' + text + '」'), h('em', {}, sub)))),
        h('button', { class: 'ov-start dashed', onclick: () => NewProject.addExisting() }, h('span', { class: 'ov-start-ic' }, icon('folder')), h('div', {}, h('b', {}, '添加我已有的文件夹'), h('span', {}, '把电脑里现有的视频、代码、资料文件夹接进来'), h('em', {}, '不移动原文件')))),
      h('div', { class: 'ov-steps' }, h('span', {}, h('i', {}, '1'), '在', h('b', {}, '总览'), '说一句话'), h('span', {}, '→'), h('span', {}, h('i', {}, '2'), '进入自动建好的', h('b', {}, '项目')), h('span', {}, '→'), h('span', {}, h('i', {}, '3'), '点开每个', h('b', {}, '任务'), '看对话和产出'))));
  },
  // 第 ① 层的左栏：项目，不是任务
  side() {
    const side = $('#side');
    const acts = S.projects.filter(p => !p.parent).map(p => ({ p, a: Projects.activity(p) }));
    const busy = acts.filter(x => x.a.need || x.a.run).sort((x, y) => y.a.need - x.a.need || (y.p.mtime || 0) - (x.p.mtime || 0));
    const rest = acts.filter(x => !x.a.need && !x.a.run).sort((x, y) => (y.p.mtime || 0) - (x.p.mtime || 0)).slice(0, 14);
    const hub = this.hubTask(), hst = hub ? TM.status(hub) : null;
    const onHub = !S.atOverview && !S.atDirect && isHub(S.project);
    const row = ({ p, a }) => h('button', { class: 'ovs-p' + (a.need ? ' need' : a.run ? ' run' : ''), title: p.path, onclick: () => switchProject(p.path, null) },
      h('span', { class: 'proj-type t-' + projType(p.path) }, (TYPE_NAME[projType(p.path)] || '其他').slice(0, 2)),
      h('div', { class: 'ovs-b' }, h('b', {}, p.name), a.need || a.run ? h('em', {}, [a.need ? `${a.need} 个等你` : '', a.run ? `${a.run} 个在干活` : ''].filter(Boolean).join(' · ')) : null),
      a.need || a.run ? h('i', { class: 'dot ' + (a.need ? 'wait' : 'run') }) : h('em', { class: 'ovs-ago' }, ago(p.mtime)));
    const qsig = ['claude', 'codex', 'gemini', 'grokbuild'].map(a => [(S.quota[a]?.windows || []).map(w => Math.round(w.used)), S.terms.filter(t => t.alive && t.agent === a && termStatus(t).cls === 'run').length, (S.tasks || []).filter(t => t.agent === a && t.status === 'running').length, Setup.isReady(a), !!S.setup?.agents?.[a]?.installed, !!S.setup?.agents?.[a]?.loggedIn]);
    const sig = JSON.stringify([S.atOverview, onHub, hst, busy.map(x => [x.p.path, x.a]), qsig, Overview.mates().length, Direct.sideSig(), S.online.term, Daemon.restarting]);
    if (side._ovsig === sig && side.classList.contains('ovside')) return;
    side._ovsig = sig;
    side.classList.add('ovside');
    const readyN = Setup.readyAgents().length;
    side.replaceChildren(
      S.projects.length ? this.squad() : null,
      h('button', { class: 'ovs-nav hub' + (onHub ? ' on' : ''), onclick: () => this.openHub() }, h('span', { class: 'ovs-star' }, '✦'), h('span', {}, '总调度对话'), logoImg(this.hubAgent(), 'logo sm'), h('em', { class: hst?.cls === 'run' ? 'run' : '' }, hub ? (hst?.cls === 'run' ? '在干活' : hst?.group === 'need' ? '等你' : '') : '暂无')),
      h('button', { class: 'ovs-nav' + (S.atOverview ? ' on' : ''), onclick: () => goOverview() }, icon('overview'), h('span', {}, '全部项目总览'), h('em', {}, topCount())),
      h('button', { class: 'ovs-nav chats' + (S.atDirect === 'all' ? ' on' : ''), title: '所有直接聊（不经过总调度）', onclick: () => Direct.open('all') }, icon('chat'), h('span', {}, '日常聊天'), h('em', {}, String(Direct.chats().length))),
      // 只放需要你关注的项目（有 Agent 在干活 / 等你拍板）；全部项目在「全部项目总览」里，⌘K 也能直接搜，不在这里重复列一遍
      h('div', { class: 'side-list' },
        busy.length ? h('div', { class: 'side-sec' }, '在干活 · 等你处理', h('em', {}, busy.length)) : null, ...busy.map(row),
        !busy.length && S.projects.length ? h('div', { class: 'side-sub' }, '现在没有在干活或等你处理的项目。全部项目在上面的「全部项目总览」里，⌘K 能按名字直接找。') : null,
        !S.projects.length ? h('div', { class: 'side-sub' }, '还没有项目。在右边说一句你想做的事，总调度会帮你建好；也可以在顶栏「添加已有文件夹」。') : null),
      Daemon.foot(S.setup?.agents ? (readyN ? `${readyN} 位帮手就绪` : '还没接上帮手') : ''));
  },
};

// 回到第 ① 层
function goOverview() {
  UI_NAV++;
  S.lastView = 'overview';
  if (S.atHub) Hub.leave();
  if (S.atDirect) Direct.leave();
  S.atOverview = true;
  if (S.mode !== 'work') setMode('work', true);
  render(); renderTaskSide(true); renderWsbar(); Dispatch.render();
  gmEnter($('#home'), $('.ov-squad'));
  native('title', { text: '全部项目 — Volvox' });
  save();
}

/* ---------------- 派活顾问：这件事交给谁、用哪个模型 ---------------- */
// 只按你写的话和各家剩余额度给建议，不替你决定；你点过的选择不会被改掉
const CLAUDE_MODELS = [
  ['', '默认（Opus 5.5）', '大多数事情'],
  ['claude-fable-5-2', 'Fable 5.2', '最强：复杂、要想清楚、做到很完整的事'],
  ['claude-opus-5-5', 'Opus 5.5', '强而稳：日常主力'],
  ['claude-sonnet-5-5', 'Sonnet 5.5', '快、省额度：小改动、整理格式'],
  ['claude-haiku-5-5', 'Haiku 5.5', '最快最省：一两句话的小事'],
];
const CODEX_TIPS = { 'gpt-6.2-sol': '快：写代码和日常活的主力', 'gpt-6.2-astra': '最强：复杂代码和专业活', 'gpt-6.1-terra': '看图、操作电脑更强', 'gpt-6-luna': '快又省：简单的小事' };
function modelOptions(agent) {
  if (agent === 'claude') return CLAUDE_MODELS;
  const list = S.models?.[agent] || [];
  if (agent === 'codex') {
    const d = list.find(x => x.default);
    return [['', `默认（${d?.name || 'GPT-6.2-Sol'}）`, '大多数事情'], ...list.filter(x => !x.legacy).map(x => [x.id, x.name, CODEX_TIPS[x.id] || x.desc])];
  }
  if (agent === 'gemini') return [['', '默认（Gemini 4 Neon High）', '大多数事情'], ...list.map(x => [x.id, x.name, ''])];
  if (agent === 'grokbuild') return GROK_MODELS;
  return [['', '默认', '']];
}
const EFFORT_NAME = { low: '低（快）', medium: '中', high: '高', xhigh: '很高', max: '最高', ultra: '极限（会自己再拆子任务）' };
const EFFORT_DEFAULT = { claude: 'high', codex: 'high', grokbuild: 'high' };
// Grok Build 能用的模型（grok models 列出来的）
const GROK_MODELS = [
  ['', '默认（Grok 4.7）', '大多数事情'],
  ['grok-4.7', 'Grok 4.7', '最新、最强'],
  ['grok-4.7-build-fast', 'Grok 4.7 Build Fast', '快：试方案、跑小实验'],
  ['grok-4.6', 'Grok 4.6', '上一代'],
  ['grok-4.5', 'Grok 4.5', '更早一代'],
];   // 你现在的默认设置
function effortOptions(agent, model) {
  if (agent === 'claude') return ['low', 'medium', 'high', 'xhigh', 'max'];
  if (agent === 'codex') {
    const list = S.models?.codex || [];
    const m = list.find(x => x.id === model) || list.find(x => x.default);
    return m?.efforts?.length ? m.efforts : ['low', 'medium', 'high', 'xhigh'];
  }
  if (agent === 'grokbuild') return ['low', 'medium', 'high', 'xhigh', 'max'];
  return [];   // Gemini 的思考强度写在模型名里（Low / High / XHigh）
}
const canEffort = agent => (agent === 'claude' || agent === 'codex' || agent === 'grokbuild') && !!S.termFeatures?.includes('effort');
const canModel = agent => !!S.termFeatures?.includes(agent === 'gemini' ? 'model-gemini' : 'model');
const modelName = (agent, id) => (modelOptions(agent).find(m => m[0] === id) || [, id])[1];
const Advisor = {
  RULES: [
    ['codex', /写.{0,12}(脚本|代码|程序|工具)|代码|bug|报错|测试|单测|脚本(?!.{0,4}(稿|文案))|渲染|重渲|ffmpeg|remotion|编译|部署|打包|接口|python|javascript|\bjs\b|npm|修(复|好)|跑(一下|一遍)/i, '写代码、修 bug、跑测试 / 脚本——Codex 又稳又省额度'],
    ['gemini', /审片|看(一下|看)?(这[个条段张])?(视频|成片|画面|片子|截图)|安全区|黑帧|卡顿|节奏|字幕.{0,6}(挡|对不对|位置)|看图|哪张(封面|图)|视频里/, '要看视频 / 图片、审画面——Gemini 能直接看完整段视频'],
    ['gemini', /调研|查(一下|一查)?(资料|数据|最新)|搜(索|一下|一搜)|最新|最近一?[个]?[天周月年]|新闻|热点|对标|竞品|行情|网上|评价|口碑|大家(怎么|都)/, '要上网查最新资料、看大家怎么说——Gemini 联网搜索最强'],
    ['codex', /操作电脑|点(一下|开)|打开.{0,6}(软件|应用|网页)|填(表|网页)|录屏/, '要动手操作电脑——Codex 装了电脑操作'],
    ['grokbuild', /试(一下|试|个)?(方案|写法|实现)|快速(试|验证|原型)|原型|小实验|并行(试|跑)|一次性|spike|demo|随便试/i, '试探性的尝试、并行小实验——Grok Build 快又便宜（结果记得找别家审）'],
    ['claude', /写|稿|文案|策划|拆解|规划|总结|大纲|选题|润色|翻译|口播|方案|思路|梳理|分析/, '写稿、策划、拆解、要想清楚的事——Claude 最擅长'],
  ],
  left(agent) {
    const ws = (S.quota[agent]?.windows || []).filter(w => w.minutes);
    return ws.length ? Math.round(100 - Math.max(...ws.map(w => w.used))) : null;
  },
  fableLeft() { const w = (S.quota.claude?.windows || []).find(x => /fable/i.test(x.name || x.label)); return w ? Math.round(100 - w.used) : null; },
  advise(text) {
    text = (text || '').trim();
    if (text.length < 4) return null;
    let agent = 'claude', why = '一般的事先交给 Claude；它需要时会自己派给 Codex / Gemini';
    for (const [a, re, w] of this.RULES) if (re.test(text) && WORKERS().includes(a)) { agent = a; why = w; break; }
    const out = { agent, why, model: '', modelWhy: '', effort: '', warn: '', parallel: /对比|比较|哪个(好|更)|几版|pk|PK|各(写|做)一/.test(text) };
    const hard = text.length > 120 || /复杂|完整|全面|架构|深度|从头|整[个套]|重构|难|认真|仔细|长篇|系统(性|地)/.test(text);
    const easy = text.length < 9 || /简单|改个|小改|错别字|格式|顺一下|翻译一下|改成|只回复/.test(text);
    if (agent !== 'gemini') out.effort = hard ? 'xhigh' : easy ? 'low' : '';
    if (agent === 'codex') {
      if (hard) { out.model = 'gpt-6.2-astra'; out.modelWhy = '事情复杂，用最强的 GPT-6.2-Astra'; }
      else if (/操作电脑|点(一下|开)|打开.{0,6}(软件|应用|网页)|看图|截图|画面/.test(text)) { out.model = 'gpt-6.1-terra'; out.modelWhy = '要看图 / 操作电脑，GPT-6.1 Terra 更擅长'; }
      else if (easy) { out.model = 'gpt-6-luna'; out.modelWhy = '小事，用 GPT-6 Luna 快又省'; }
    }
    if (agent === 'gemini') {
      if (hard) { out.model = 'gemini-4-neon-xhigh'; out.modelWhy = '事情复杂，把 Gemini 的思考强度开到 XHigh'; }
      else if (easy) { out.model = 'gemini-4-neon-low'; out.modelWhy = '小事，思考强度用 Low 更快'; }
    }
    if (agent === 'claude') {
      const fl = this.fableLeft();
      if (hard && (fl == null || fl > 15)) { out.model = 'claude-fable-5-2'; out.modelWhy = '事情复杂，用最强的 Fable 5.2' + (fl != null ? `（Fable 本周还剩 ${fl}%）` : ''); }
      else if (hard) { out.model = 'claude-opus-5-5'; out.modelWhy = `事情复杂，但 Fable 本周只剩 ${fl}%，用 Opus 5.5`; }
      else if (easy) { out.model = 'claude-sonnet-5-5'; out.modelWhy = '小事，用 Sonnet 5.5 更快、更省额度'; }
      else if (/写|稿|文案|总结|整理|进度|大纲|润色|翻译|口播|标题|简介|说明|周报|日报|复盘/.test(text)) { out.model = 'claude-sonnet-5-5'; out.modelWhy = '写文字的活，Sonnet 5.5 就够了，又快又省额度'; }
    }
    // 推荐的那家快没额度了：提醒换一家
    const l = this.left(agent);
    if (l != null && l < 15) {
      const alt = WORKERS().filter(a => a !== agent).map(a => [a, this.left(a)]).filter(x => x[1] != null).sort((x, y) => y[1] - x[1])[0];
      out.warn = `${AGENTS[agent].name} 额度只剩 ${l}%` + (alt ? `，也可以交给 ${AGENTS[alt[0]].name}（剩 ${alt[1]}%）` : '');
      out.alt = alt?.[0];
    }
    return out;
  },
  // 派活框下面那一行：建议 + 模型选择。state = { agents, model, touched }
  bar(state, onChange) {
    const box = h('div', { class: 'adv' });
    const draw = text => {
      const a = this.advise(text);
      const one = state.agents.length === 1 ? state.agents[0] : null;
      if (one !== state.modelAgent) { state.modelAgent = one; state.model = ''; state.modelTouched = false; state.effort = ''; state.effortTouched = false; }
      if (a && one && !state.effortTouched) state.effort = a.agent === one ? a.effort : '';
      // 没手动选过模型：先跟着建议走（建议的就是现在选的这家时），再画下拉框
      if (a && one && !state.modelTouched) state.model = a.agent === one ? a.model : '';
      const modelSel = !one ? h('span', { class: 'adv-model off' }, '几家并行时各用默认模型')
        : !canModel(one) ? h('span', { class: 'adv-model off', title: '终端后台要重启一次后才能选这家的模型' }, '选模型：终端后台重启后可用')
        : h('label', { class: 'adv-model', title: '只对这个任务生效，不改你的默认设置' }, AGENTS[one].name + ' 模型',
          h('select', { onchange: e => { state.model = e.target.value; state.modelTouched = true; draw(text); } }, ...modelOptions(one).map(([id, n, tip]) => h('option', { value: id, selected: (state.model || '') === id, title: tip }, n + (id === 'claude-fable-5-2' && this.fableLeft() != null ? `（剩 ${this.fableLeft()}%）` : '')))),
          one && canEffort(one) ? h('span', { class: 'adv-eff-l' }, '思考强度') : null,
          one && canEffort(one) ? h('select', { title: '想得越久越仔细，也越慢、越费额度。只对这个任务生效', onchange: e => { state.effort = e.target.value; state.effortTouched = true; draw(text); } },
            h('option', { value: '', selected: !state.effort }, `默认（${EFFORT_NAME[EFFORT_DEFAULT[one]] || '高'}）`),
            ...effortOptions(one, state.model).map(e => h('option', { value: e, selected: state.effort === e }, EFFORT_NAME[e] || e))) : null);
      if (!a) { box.replaceChildren(...(modelSel ? [h('span', { class: 'adv-tip' }, '写下要做的事，这里会建议交给谁、用哪个模型'), modelSel] : [])); return; }
      const same = state.agents.length === 1 && state.agents[0] === a.agent;
      box.replaceChildren(
        h('span', { class: 'adv-ic' }, '建议'),
        logoImg(a.agent, 'logo sm'),
        h('b', {}, AGENTS[a.agent].name + (a.model ? ' · ' + modelName(a.agent, a.model) : '') + (a.effort ? ' · 思考' + (EFFORT_NAME[a.effort] || a.effort).replace(/（.*/, '') : '')),
        h('span', { class: 'adv-why' }, a.modelWhy ? a.why.split('——')[0] + '；' + a.modelWhy : a.why),
        same || state.agents.length > 1 ? null : h('button', { class: 'adv-go', onclick: () => { state.agents.splice(0, state.agents.length, a.agent); onChange(); } }, '改派 ' + AGENTS[a.agent].name),
        a.parallel && state.agents.length === 1 && Setup.readyAgents().length >= 2 ? h('button', { class: 'adv-go ghost', title: '同一句话让已接上的几家各做一遍，并排比结果', onclick: () => { state.agents.splice(0, state.agents.length, ...Setup.readyAgents().slice(0, 3)); onChange(); } }, `${Math.min(3, Setup.readyAgents().length)} 家并行对比`) : null,
        a.warn ? h('span', { class: 'adv-warn' }, a.warn) : null,
        modelSel);
    };
    box._draw = draw;
    draw('');
    return box;
  },
};

/* ---------------- 定时任务：到点在项目里开一个 Agent，把话发进去（比如每天 08:30 抓 AI 热点写选题简报） ---------------- */
// 早上自动巡检：每天 08:30 在总文件夹里让 Claude（Sonnet，省额度）看一遍所有项目，写 巡检/日期.md；总览右栏顶上显示今天的结论
const Patrol = {
  NAME: '早上巡检',
  today() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; },
  file(day) { return HUB() + '/巡检/' + (day || this.today()) + '.md'; },
  prompt() {
    const origin = location.origin;
    return `早上巡检（只看不改，别动任何项目文件）。今天是 ${'{今天日期}'}。
1. 列出 ${HUB()} 下每个项目文件夹（跳过「巡检」「交付包」这类文件夹），读每个项目的 进度.md（没有就看最近改过的文件）。
2. 用 curl -s -H "X-App-Token: $(cat "$HOME/Library/Application Support/Volvox/app-token")" ${origin}/api/tasks 看最近 24 小时每个帮手做了什么、哪些还在跑、哪些在等人；用 curl -s -H "X-App-Token: $(cat "$HOME/Library/Application Support/Volvox/app-token")" ${origin}/api/state 看各家额度还剩多少、什么时候重置（这两个接口要带令牌头，不带会 403）。
3. 写到 巡检/${'{今天日期}'}.md（巡检文件夹没有就建），严格用下面的格式，每条一行、说人话、不超过 40 字：
# 早上巡检 ${'{今天日期}'}
## 一句话
（今天最该知道的一件事）
## 昨天做完的
- 项目名：做完了什么
## 卡住或等你的
- 项目名：卡在哪、需要你做什么
## 今天建议先做
- 项目名：建议做什么（最多 3 条，最重要的放第一）
## 额度提醒
- 哪家快用完 / 什么时候加满（都充足就写「都充足」）
写完回一句「巡检写好了」。`.replace(/\{今天日期\}/g, '今天的日期（YYYY-MM-DD）');
  },
  sched() { return Schedules.list.find(x => x.name === this.NAME); },
  async enable(runNow) {
    if (!Setup.anyReady()) { toast('还没有登录并接上的 AI 帮手，先点右上角「设置」接上一位', 'err'); return; }
    const ag = Setup.defaultAgent();
    let sc = this.sched();
    if (!sc) {
      sc = { name: this.NAME, time: '08:30', days: [1, 2, 3, 4, 5, 6, 7], agent: ag, model: ag === 'claude' ? 'claude-sonnet-5-5' : '', project: HUB(), prompt: this.prompt(), on: true };
      const r = await api('/api/ws/schedule', { action: 'save', item: sc }).catch(e => ({ ok: false, error: e.message }));
      if (!r.ok) { toast('没开成：' + (r.error || ''), 'err'); return; }
      await Schedules.load(); sc = this.sched();
    }
    if (runNow && sc) {
      const r = await api('/api/ws/schedule', { action: 'run', item: sc }).catch(e => ({ ok: false, error: e.message }));
      toast(r.ok ? `开始巡检了：${AGENTS[sc.agent || ag]?.name || '帮手'} 正在看所有项目，一两分钟后这里出结论` : '没跑起来：' + (r.error || ''), r.ok ? 'ok' : 'err');
      this.pending = Date.now();
    } else toast('早上巡检开好了：每天 08:30 自动跑', 'ok');
    this.cache = null; Overview.paintFeed(true);
  },
  cache: null, at: 0, pending: 0,
  load() {
    if (this.cache && Date.now() - this.at < (this.pending ? 7000 : 60000)) return Promise.resolve(this.cache);
    // 同一时间只读一次（总览一画就会来问好几遍；以前每次都去读，今天还没巡检时一口气 4 个「找不到文件」）
    return this.busy || (this.busy = this.load1().finally(() => { this.busy = null; }));
  },
  async load1() {
    this.at = Date.now();
    let txt = null, day = this.today();
    try { txt = (await api('/api/ws/text?limit=20000&path=' + encodeURIComponent(this.file(day)))).text; } catch (e) {
      const y = new Date(Date.now() - 864e5); day = `${y.getFullYear()}-${String(y.getMonth() + 1).padStart(2, '0')}-${String(y.getDate()).padStart(2, '0')}`;
      try { txt = (await api('/api/ws/text?limit=20000&path=' + encodeURIComponent(this.file(day)))).text; } catch (e2) {}
    }
    if (txt && this.pending && day === this.today()) this.pending = 0;
    const sec = name => { const m = (txt || '').split(/^## /m).find(x => x.startsWith(name)); return m ? m.slice(name.length).split('\n').map(x => x.replace(/^[-*]\s*/, '').trim()).filter(Boolean) : []; };
    this.cache = txt ? { day, isToday: day === this.today(), one: sec('一句话')[0] || '', todo: sec('今天建议先做').slice(0, 3), stuck: sec('卡住或等你的').filter(x => !/^(无|没有)/.test(x)).length, quota: sec('额度提醒')[0] || '' } : { none: true };
    return this.cache;
  },
  card() {
    const c = this.cache, sc = this.sched();
    if (!c) { this.load().then(() => Overview.paintFeed(true)); return null; }
    const head = h('div', { class: 'ovf-h' }, h('b', {}, '今日巡检'), S.lang === 'en' ? null : h('i', { class: 'hud-en' }, 'BRIEFING'), h('em', {}, c.none ? (sc ? `${sc.time} 自动跑` : '') : c.isToday ? '今天 ' + (sc?.time || '') : '昨天的'));
    if (c.none) return h('section', { class: 'ovf-sec ovf-patrol nodata' }, head,
      h('p', { class: 'ovp-empty' }, this.pending ? 'AI 帮手正在看所有项目，写好了这里会出结论…' : sc ? '今天还没巡检，到点会自动把所有项目看一遍：昨天做完了什么、哪里卡住了、今天先做什么。' : '每天早上让已接上的 AI 帮手把所有项目看一遍：昨天做完了什么、哪里卡住了、今天先做什么。'),
      h('div', { class: 'ovp-acts' }, sc ? null : h('button', { class: 'btn ghost', onclick: () => this.enable(false) }, '开启每天 08:30'), h('button', { class: 'btn ghost', disabled: !!this.pending, onclick: () => this.enable(true) }, this.pending ? '巡检中…' : '现在巡检一次')));
    return h('section', { class: 'ovf-sec ovf-patrol' }, head,
      c.one ? h('p', { class: 'ovp-one' }, c.one) : null,
      c.todo.length ? h('ol', { class: 'ovp-todo' }, ...c.todo.map(x => h('li', {}, x))) : null,
      h('div', { class: 'ovp-foot' }, c.stuck ? h('span', { class: 'ovp-stuck' }, `${c.stuck} 处卡住或等你`) : null, c.quota ? h('span', { title: c.quota }, c.quota) : null,
        h('button', { class: 'ovp-open', onclick: () => openFile(this.file(c.day)) }, '看全文 ›')));
  },
};
const DAY = ['一', '二', '三', '四', '五', '六', '日'];
const Schedules = {
  list: [],
  async load() { try { this.list = (await api('/api/ws/schedules')).schedules || []; } catch (e) {} return this.list; },
  // 下一次要跑的：开着的里面，从现在往后最近的一个
  next() {
    let best = null;
    const now = new Date();
    for (const sc of this.list) {
      if (sc.on === false || !/^\d{2}:\d{2}$/.test(sc.time || '')) continue;
      const days = sc.days?.length ? sc.days : [1, 2, 3, 4, 5, 6, 7];
      for (let i = 0; i < 8; i++) {
        const d = new Date(now); d.setDate(d.getDate() + i);
        const [hh, mm] = sc.time.split(':').map(Number); d.setHours(hh, mm, 0, 0);
        const wd = d.getDay() || 7;
        if (d > now && days.includes(wd)) { if (!best || d < best.d) best = { d, sc }; break; }
      }
    }
    if (!best) return null;
    const diff = Math.round((new Date(best.d.getFullYear(), best.d.getMonth(), best.d.getDate()) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 864e5);
    best.label = (diff === 0 ? '今天 ' : diff === 1 ? '明天 ' : '周' + '日一二三四五六'[best.d.getDay()] + ' ') + best.sc.time;
    return best;
  },
  daysText(d) { d = d?.length ? d : [1, 2, 3, 4, 5, 6, 7]; return d.length === 7 ? '每天' : d.join() === '1,2,3,4,5' ? '工作日' : d.join() === '6,7' ? '周末' : '周' + d.map(x => DAY[x - 1]).join('、'); },
  projName(p) { return isHub(p) ? '总调度（全部项目）' : base(p); },
  async open(editId) {
    await this.load();
    const ov = $('#overlay');
    const draw = () => {
      const rows = this.list.map(sc => h('div', { class: 'sc-row' + (sc.on === false ? ' off' : '') },
        h('label', { class: 'sc-sw', title: '开 / 关' }, h('input', { type: 'checkbox', checked: sc.on !== false, onchange: async e => { sc.on = e.target.checked; await api('/api/ws/schedule', { action: 'save', item: sc }); } })),
        h('div', { class: 'sc-when' }, h('b', {}, sc.time), h('em', {}, this.daysText(sc.days))),
        logoImg(sc.agent || 'claude', 'logo'),
        h('div', { class: 'sc-b' }, h('b', {}, sc.name || '定时任务'), h('span', {}, this.projName(sc.project) + ' · ' + TM.short(sc.prompt, 40)), sc.last_run ? h('em', {}, `上次：${ago(sc.last_run)}前（${sc.last_why || '到点'}）`) : h('em', {}, '还没跑过')),
        h('button', { class: 'btn ghost', title: '现在就跑一次', onclick: async () => { const r = await api('/api/ws/schedule', { action: 'run', item: sc }).catch(e => ({ ok: false, error: e.message })); toast(r.ok ? `已开跑：在「${this.projName(sc.project)}」里，等它准备好就把话发过去` : '没跑起来：' + (r.error || ''), r.ok ? 'ok' : 'err'); await this.load(); draw(); } }, '现在跑一次'),
        h('button', { class: 'btn ghost', onclick: () => form(sc) }, '改'),
        h('button', { class: 'btn ghost danger-txt', onclick: async () => { if (!await ask(`删除定时任务「${sc.name || sc.time}」？`, '只是不再按时跑；已经跑出来的任务和文件都不动。', '删除', true)) return this.open(); await api('/api/ws/schedule', { action: 'delete', item: sc }); this.open(); } }, '删')));
      const defAg = Setup.defaultAgent();
      ov.replaceChildren(h('div', { class: 'q-box np sc' },
        h('div', { class: 'cp-h' }, h('b', { class: 'sc-title' }, icon('schedule'), '定时任务'), h('span', {}, '到点在你指定的项目里让 AI 帮手开工；跑完会出现在顶栏的状态提示里')),
        this.list.length ? h('div', { class: 'sc-list' }, ...rows) : h('div', { class: 'side-sub' }, '还没有定时任务。比如：每天 08:30 整理所有项目的进展和今日待办清单。'),
        h('div', { class: 'q-foot' }, !Patrol.sched() ? h('button', { class: 'btn ghost', title: '每天 08:30 让已接上的帮手看一遍所有项目，写 巡检/日期.md，总览右栏显示结论', onclick: async () => { await Patrol.enable(false); this.open(); } }, '＋ 早上巡检') : null, h('button', { class: 'btn ghost', onclick: () => form({ time: '08:30', days: [1, 2, 3, 4, 5, 6, 7], agent: defAg, project: HUB(), name: '早上整理项目待办', prompt: '看一遍所有项目的 进度.md 和最近改动，按紧急程度列出今天最该先做的 3 件事，写成 今日待办-今天日期.md。', on: true }) }, '＋ 用例子新建'),
          h('span', { style: { flex: 1 } }), h('button', { class: 'btn', onclick: () => Quick.close() }, '关闭'), h('button', { class: 'hc-go sm', onclick: () => form({ time: '09:00', days: [1, 2, 3, 4, 5], agent: defAg, project: S.project && !isHub(S.project) ? S.project : HUB(), on: true }) }, '＋ 新建定时任务'))),
        h('div', { class: 'q-bg', onclick: () => Quick.close() }));
      ov.classList.add('on');
    };
    const form = sc => {
      sc = { ...sc };
      const name = h('input', { class: 'np-input', value: sc.name || '', placeholder: '比如：早上抓 AI 热点' });
      const time = h('input', { class: 'np-input sc-time', type: 'time', value: sc.time || '08:30' });
      const days = new Set(sc.days?.length ? sc.days : [1, 2, 3, 4, 5, 6, 7]);
      const dayRow = () => h('div', { class: 'np-types sc-days' }, ...DAY.map((d, i) => h('button', { class: days.has(i + 1) ? 'on' : '', onclick: () => { days.has(i + 1) ? days.delete(i + 1) : days.add(i + 1); $('.sc-days', ov).replaceWith(dayRow()); } }, '周' + d)),
        h('button', { onclick: () => { days.clear(); [1, 2, 3, 4, 5, 6, 7].forEach(x => days.add(x)); $('.sc-days', ov).replaceWith(dayRow()); } }, '每天'), h('button', { onclick: () => { days.clear(); [1, 2, 3, 4, 5].forEach(x => days.add(x)); $('.sc-days', ov).replaceWith(dayRow()); } }, '工作日'));
      const proj = h('select', { class: 'np-input' }, h('option', { value: HUB(), selected: isHub(sc.project) }, '总调度（全部项目的总文件夹）'), ...S.projects.map(p => h('option', { value: p.path, selected: sc.project === p.path }, p.name)));
      let agent = sc.agent || 'claude';
      const agentRow = () => h('div', { class: 'np-types sc-agents' }, ...WORKERS().map(a => h('button', { class: agent === a ? 'on' : '', onclick: () => { agent = a; $('.sc-agents', ov).replaceWith(agentRow()); $('.sc-model', ov).replaceWith(modelRow()); } }, logoImg(a, 'logo sm'), ' ' + AGENTS[a].name)));
      const modelRow = () => h('div', { class: 'sc-model' }, canModel(agent) ? h('select', { class: 'np-input', onchange: e => { sc.model = e.target.value; } }, ...modelOptions(agent).map(([id, n]) => h('option', { value: id, selected: (sc.agent === agent ? sc.model || '' : '') === id }, n))) : null,
        canEffort(agent) ? h('select', { class: 'np-input', onchange: e => { sc.effort = e.target.value; } }, h('option', { value: '' }, '思考强度：默认'), ...effortOptions(agent, sc.model).map(e => h('option', { value: e, selected: sc.effort === e }, '思考强度：' + EFFORT_NAME[e]))) : null);
      const prompt = h('textarea', { class: 'np-input', rows: 4, placeholder: '到点要跟它说的话（像平时派活一样写）' });
      prompt.value = sc.prompt || '';
      const err = h('div', { class: 'np-err' });
      const saveBtn = h('button', { class: 'hc-go sm', onclick: async () => {
        const item = { ...sc, name: name.value.trim(), time: time.value, days: [...days].sort(), project: proj.value, agent, prompt: prompt.value.trim(), model: sc.agent === agent || sc.model ? sc.model || '' : '', on: sc.on !== false };
        const r = await api('/api/ws/schedule', { action: 'save', item }).catch(e => ({ ok: false, error: e.message }));
        if (!r.ok) { err.textContent = r.error || '没存上'; return; }
        toast(`定时任务存好了：${this.daysText(item.days)} ${item.time}`, 'ok'); await this.load(); if (S.atOverview) Overview.render(); this.open();
      } }, '保存');
      ov.replaceChildren(h('div', { class: 'q-box np sc' },
        h('div', { class: 'cp-h' }, h('b', {}, sc.id ? '改定时任务' : '新建定时任务'), h('span', {}, '电脑开着、工作台开着才会跑（合上盖子睡眠时不跑）')),
        h('label', { class: 'np-l' }, '名字'), name,
        h('label', { class: 'np-l' }, '什么时候'), h('div', { class: 'sc-timerow' }, time, dayRow()),
        h('label', { class: 'np-l' }, '在哪个项目里'), proj,
        h('label', { class: 'np-l' }, '派给谁'), agentRow(), modelRow(),
        h('label', { class: 'np-l' }, '要说的话'), prompt, err,
        h('div', { class: 'q-foot' }, h('button', { class: 'btn ghost', onclick: () => this.open() }, '← 返回列表'), h('span', { style: { flex: 1 } }), h('button', { class: 'btn', onclick: () => Quick.close() }, '取消'), saveBtn)),
        h('div', { class: 'q-bg', onclick: () => Quick.close() }));
      ov.classList.add('on');
    };
    draw();
  },
};
