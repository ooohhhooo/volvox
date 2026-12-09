/* Volvox · 主程序 · 派活栏、往终端里打字（排队）、编排
 * 从 app.js 拆出来的一段（2026-12-07 结构整理，代码原样搬过来）。加载顺序和注意事项见 app.js 开头。
 */
'use strict';

/* ---------------- 派活栏：一句话派给一个或几个 Agent ---------------- */
const Dispatch = {
  sending: false,
  render() {
    const el = $('#dispatch');
    if (S.atOverview || S.atHub || S.atDirect) { el.replaceChildren(); return; }
    const t = TM.get(S.cur[S.project]);
    if (!S.project || !t) { el.replaceChildren(); return; }
    const w = W();
    const convId = w && (w.panes[w.lastTerm]?.role === 'conv' ? w.lastTerm : leaves(w.root).find(id => w.panes[id].role === 'conv' && w.panes[id].kind === 'term'));
    const term = convId ? S.terms.find(x => x.id === w.panes[convId].term) : null;
    const typingInTerm = term?.alive && term.kind !== 'cx' && !w.panes[convId]?.summary;   // 程序模式没有终端可打字
    // 预览格里正开着的文件：可以一键 @ 引用（「改这个」不用自己找路径）
    const sid = TaskPage.stageId(), cur = sid && w.panes[sid]?.kind === 'view' ? w.panes[sid].path : null;
    const curOk = cur && !/^(files|overview|gallery|taskstage|taskpanel|orch)$/.test(w.panes[sid].viewer || '');
    if (typingInTerm) { el.replaceChildren(t.parKey ? Par.bar(t) : '', h('div', { class: 'dp-hint' }, logoImg(term.agent, 'logo sm'), '直接在上面的终端里打字跟它说；切到「对话」时这里会出现输入框',
      curOk ? h('button', { class: 'dp-ref', title: '把「' + cur + '」的路径填进终端（不回车）', onclick: () => sendToTerminal('@' + cur + ' ', convId) }, '@ ' + base(cur)) : null,
      h('button', { class: 'dp-new', onclick: () => Composer.open() }, '＋ 新任务  ⌘L'))); return; }
    this.refOff = this.refOff || {};
    const refOn = curOk && !this.refOff[cur];
    const via = t.external && !term ? this.target(t).term : null;   // 外部任务其实在 Volvox 别处开着（比如总调度）
    const input = h('textarea', { class: 'dp-input', rows: 1, spellcheck: 'false',
      placeholder: via?.alive ? `这段对话正在${this.where(via).replace(/开着的那段$/, '')}跑着：在这里说也会发给它…`
        : t.external && !term ? '这个对话是在别处开的：说一句就会在这里接着聊…' :`继续给「${t.title}」${term ? '（' + AGENTS[term.agent]?.name + '）' : ''}说…  ↵ 发送（它在忙就排队，⌘↵ 立刻插话）· 能贴截图、拖文件、打 @ 选文件`});
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.metaKey || !e.shiftKey) && !e.isComposing && !input._ac?.open) { e.preventDefault(); this.send(input.value, { steer: e.metaKey }); }
      if (e.key === 'Escape') input.blur();
    });
    input.addEventListener('input', () => { input.style.height = 'auto'; input.style.height = Math.min(240, input.scrollHeight) + 'px'; });
    Chat.wireInput(input, () => t.project, () => term?.agent || t.agents[0]);
    Chat.suggest(input, () => (term?.alive ? term : Chat.liveTerm(t)));
    const permCtl = PERM.mount(() => term?.agent || t.agents[0], () => (term?.alive ? term : Chat.liveTerm(t)) || term, 'task:' + t.key);
    el.replaceChildren(t.parKey ? Par.bar(t) : null, Chat.queueBar(term?.id), this.toLine(t), h('div', { class: 'dp' + (this.sending ? ' sending' : '') },
      h('span', { class: 'dp-ctx' }, term ? logoImg(term.agent, 'logo') : logoImg(t.agents[0], 'logo'), h('span', {}, '接着这个任务')),
      curOk ? h('button', { class: 'dp-ref' + (refOn ? '' : ' off'), title: refOn ? '发出去时会带上「' + cur + '」，点一下不带' : '点一下：发出去时带上这个文件', onclick: () => { this.refOff[cur] = refOn; this.render(); $('.dp-input')?.focus(); } }, '@ ' + base(cur), h('em', {}, refOn ? '×' : '+')) : null,
      input,
      Voice.micButton(() => $('.dp-input'), { cls: 'dp-new' }),
      Voice.convo.button(false),
      permCtl,
      h('button', { class: 'dp-go', onclick: () => this.send(input.value) }, this.sending ? '发送中…' : '发送 ↵'),
      h('button', { class: 'dp-new', title: '另开一个新任务（⌘L），不打断这个', onclick: () => Composer.open() }, '＋ 新任务')));
  },
  focus() { const i = $('.dp-input'); if (i) { i.focus(); i.select(); } else Composer.open(); },

  /* 这句会发给谁、现在能不能发。send() 用的是同一套判断，显示的和真发的不会对不上
     （12-06 用户：「不知道发到哪、看不见」——发不出去时要当场说为什么，不要一直「发送中…」） */
  target(t) {
    const w = W();
    const convId = w && (w.panes[w.lastTerm]?.role === 'conv' && w.panes[w.lastTerm].kind === 'term' ? w.lastTerm : leaves(w.root).find(id => w.panes[id].role === 'conv' && w.panes[id].kind === 'term'));
    let term = convId ? S.terms.find(x => x.id === w.panes[convId].term) : null;
    // 对话格没连着终端（比如切在「对话」视图）：发给这个任务正开着的那个终端（换过新对话的，就是新的那段）
    if (!term?.alive) term = Chat.liveTerm(t) || term;
    // 这段对话在 Volvox 自己的另一处开着（总调度 / 直接聊 / 别的任务）：直接发给那个终端。
    // 以前这里只认本任务的终端，总调度在别的项目里干活时，项目页把它当成「别处（另一个终端窗口 / cmux）在跑」，输入框直接锁死
    if (!term?.alive && t.tg) term = S.terms.find(x => x.alive && tidOf(x) === t.tg) || term;
    const g = { convId, term, agent: term?.agent || t.agents?.[0] || 'claude' };
    if (!S.online.term) return { ...g, mode: 'none', blocked: '后台小助手没连上，现在发不出去', down: true };
    if (term?.alive) {
      const st = termStatus(term), q = Chat.queue[term.id]?.length || 0;
      const more = q ? ` · 前面还排着 ${q} 句` : '';
      return { ...g, mode: 'live', seg: (t.terms || []).includes(term.id) ? this.segName(t, term) : this.where(term), cls: st.cls,
        text: st.setup ? '等你在终端里确认一个设置 · 这句会记着，选完自动发'
          : st.cls === 'wait' ? '在等你批准一步操作 · 这句会排队' + more
          : st.starting ? '正在启动 · 起来后自动发'
          : st.cls === 'run' ? '在干活 · 这句会排队（⌘↵ 立刻插话）' + more
          : '待命' + more };
    }
    if (term) return { ...g, mode: 'revive', seg: this.segName(t, term), cls: 'off', text: '已经停了 · 发送时自动接回这段对话' };
    if (t.tg) {
      const sum = TM.summary(t);
      if (sum?.status === 'running' && Date.now() / 1000 - (sum.t1 || 0) < 600)
        return { ...g, mode: 'resume', seg: '别处开着的那段', blocked: '这段对话正在别处运行（另一个终端窗口 / cmux 里），这里发不出去：去那边说，或者点「换人接着做」开一段新的' };
      return { ...g, mode: 'resume', seg: '别处开的那段' + (sum?.t1 ? `（最后动静 ${ago(sum.t1)}）` : ''), cls: 'off', text: '没开着 · 发送时在这里接上' };
    }
    return { ...g, mode: 'none', blocked: '这个任务没有能接着说的对话：点「＋ 新任务」重新开一个' };
  },
  // 别的任务的终端：说清楚它在 Volvox 的哪儿开着
  where(term) {
    const o = Object.values(S.local || {}).find(x => (x.terms || []).includes(term.id));
    return !o ? 'Volvox 里开着的那段' : isHub(o.project) ? '总调度里开着的那段' : Direct.isChat(o) ? '直接聊里开着的那段' : `「${o.title}」里开着的那段`;
  },
  segName(t, term) {
    const ids = t.terms || [], i = ids.indexOf(term.id), ts = term.created;
    let when = '';
    if (ts) {
      const d = new Date(ts * 1000), now = new Date(), hm = Chat.hm(ts);
      when = d.toDateString() === now.toDateString() ? hm
        : d.toDateString() === new Date(now - 86400000).toDateString() ? '昨天 ' + hm : `${d.getMonth() + 1}-${d.getDate()} ${hm}`;
    }
    const nth = ids.length > 1 && i >= 0 ? (i === ids.length - 1 ? '最新一段' : `第 ${i + 1} 段`) : '';
    return nth && when ? `${nth}（${when} 开的）` : when ? `${when} 开的那段` : nth;
  },
  toLine(t) {
    const g = this.target(t);
    const err = this.err?.key === t.key ? this.err : null;
    const cls = g.blocked ? 'err' : g.cls;
    return h('div', { class: 'dp-to ' + cls, title: g.term ? `终端 ${g.term.id}` + (g.term.session_id ? ` · 对话 ${g.term.session_id.slice(0, 8)}` : '') : '' },
      h('span', { class: 'dp-to-k' }, '发给'),
      logoImg(g.agent, 'logo sm'),
      h('b', {}, AGENTS[g.agent]?.name || g.agent),
      g.seg ? h('span', { class: 'dp-to-seg' }, g.seg) : null,
      h('i', { class: 'dot ' + ({ run: 'run', wait: 'wait', idle: 'idle', err: 'fail' }[cls] || 'done') }),
      h('span', { class: 'dp-to-st' }, g.blocked || g.text),
      g.down ? h('button', { class: 'btn sm on', style: { marginLeft: '6px' }, disabled: Daemon.restarting, onclick: () => Daemon.restart() }, Daemon.restarting ? '重启中…' : '重启后台小助手') : null,
      err ? h('span', { class: 'dp-to-err', title: err.text }, '上一句没发出去：' + err.text,
        h('button', { onclick: () => { this.err = null; this.tick(); } }, '知道了')) : null);
  },
  tick() {   // 每轮轮询只换这一行，不重画输入框（不丢正在打的字）
    const el = $('#dispatch .dp-to'), t = TM.get(S.cur[S.project]);
    if (el && t) el.replaceWith(this.toLine(t));
  },
  fail(t, why) { this.err = { key: t.key, text: why }; },

  async send(text, opt = {}) {
    text = (text || '').trim();
    if (!text || this.sending) return;
    { const w0 = W(), sid = TaskPage.stageId(), cur = sid && w0?.panes[sid]?.kind === 'view' ? w0.panes[sid].path : null;
      if (cur && !text.startsWith('!') && !/^(files|overview|gallery|taskstage|taskpanel|orch)$/.test(w0.panes[sid].viewer || '') && !(this.refOff || {})[cur] && !text.includes(cur)) text = '@' + cur + ' ' + text; }   // ! 终端命令前面不能加 @文件
    const t = TM.get(S.cur[S.project]);
    if (!t) return;
    text = PERM.wrap(text, 'task:' + t.key).replace(/^(@\S+ )\/plan /, '/plan $1');   // 先出方案：/plan 要在最前面
    // 发不出去的（守护没连上、对话正在别处跑、没有对话）：不进「发送中」，话留在输入框，那一行变红说为什么
    // （那段对话正在别处跑时，这里再接一份会两边同时往同一段对话里写，乱掉）
    const g0 = this.target(t);
    if (g0.blocked) { this.fail(t, g0.blocked); toast(g0.blocked, 'err'); this.render(); return; }
    this.err = null;
    this.sending = true; this.render();
    const from = $('.dp-go');
    const errAt = Date.now();
    try {
      const w = W();
      const g = this.target(t), convId = g.convId;
      let term = g.term;
      if (g.mode === 'resume') {   // 别处开的对话：先在这里接上
        await resumeTask({ id: t.tg, dir: t.dir, title: t.title }, leaves(w.root).find(id => w.panes[id].role === 'conv'));
        this.sending = false;   // 以前这里直接重发，但「正在发送」没清：重发那次一进来就退出，按钮一直停在「发送中…」，话也没发出去
        if (!Chat.liveTerm(t) && !this.target(t).term) { this.fail(t, '没接上那段对话（终端没起来），话还在输入框里'); this.render(); return; }
        return this.send(text, opt);
      }
      if (term && !term.alive) { const id = await reviveTerm(term); term = S.terms.find(x => x.id === id) || term; TermView.revived(id); }
      if (!term?.alive) throw new Error('终端没起来');
      fly(from, frames.get(convId), text.slice(0, 40), { cls: 'dispatch-chip', logo: term?.agent, ms: 600 });
      if (!t.prompt) { t.prompt = text; if (/^(Claude|Codex|Gemini)$/.test(t.title)) t.title = TM.short(text); save(); renderTaskSide(true); renderWsbar(); }
      // 它在忙：排队（停下后自动发）；⌘↵：打断它立刻说；发送成功才清空输入框（失败绝不丢字）
      const ok = await Chat.deliver(t, text, { ...opt, term: S.terms.find(x => x.id === term.id) || term });
      if (ok !== false) { const i = $('.dp-input'); if (i) i.value = ''; }
      // 没打进去（终端没起来 / 卡在设置问题上…）：原因已经弹过一次，这一行也留着，免得一闪就没了
      else this.fail(t, (toast.lastErr?.at >= errAt && toast.lastErr.text) || '没打进终端，话还留在输入框里');
    } catch (e) { toast('没发出去（你的字还留在输入框里）：' + e.message, 'err'); this.fail(t, e.message); }
    this.sending = false; this.render();
  },
};
/* 等终端里的 CLI 起来（输出停了 1.2 秒），再把话打进去并回车 */
async function screenText(termId) {
  const v = TermView.map.get(termId);
  if (!v) return '';
  const buf = v.term.buffer.active, lines = [];
  for (let i = Math.max(0, buf.length - 40); i < buf.length; i++) lines.push(buf.getLine(i)?.translateToString(true) || '');
  return lines.join('\n').trim();
}
/* 同一个终端同一时间只打一句：连着发几句时一句一句排队打进去（以前会同时打，几句粘成「xx」，回车也会丢） */
const TYPING = {};          // 终端 id → 正在打 / 排着队要打的句数（Chat.deliver 看到 > 0 就进排队栏）
const TYPE_CHAIN = {};
function typeInto(termId, text) {
  TYPING[termId] = (TYPING[termId] || 0) + 1;
  const run = (TYPE_CHAIN[termId] || Promise.resolve()).then(() => typeIntoNow(termId, text));
  TYPE_CHAIN[termId] = run.catch(() => {}).then(() => { TYPING[termId] = Math.max(0, (TYPING[termId] || 1) - 1); });
  return run;
}
async function typeIntoNow(termId, text, again = false) {
  const t0 = Date.now();
  let seen = false, t = null;
  try { t = (await termApi('/api/terms')).terms.find(x => x.id === termId); } catch (e) {}
  if (t?.kind === 'cx') {
    if (!t.alive) { toast('这段对话没开着，这句没发出去（还留着）', 'err'); return false; }
    if (t.waiting) { (S.pending = S.pending || {})[termId] = text; toast(`${AGENTS[t.agent]?.name || '它'} 在等你批准一步操作：先在卡片上选好，你这句我记着，选完自动发出`, 'ok'); return 'deferred'; }
    try { await termApi(`/api/terms/${termId}/input`, { text, enter: true }); return true; }
    catch (e) { toast('没发出去：' + e.message, 'err'); return false; }
  }
  const now0 = Date.now() / 1000;
  // 快路：终端早就开着、最近 1.2 秒没在输出 = 已经准备好，直接打字（以前每次都固定先等 2.5 秒，发消息会卡）
  const ready = t?.alive && t.last_output && now0 - (t.created || 0) > 12 && now0 - t.last_output > 1.2;
  // 刚启动的终端要安静久一点才算准备好：Codex 会停一两秒联网查新版本，再弹「Update now」（回车 = 马上更新、更新完退出）
  const quiet = () => (Date.now() / 1000 - (t.created || 0) < 20 ? 2.5 : 1.2);
  while (!ready && Date.now() - t0 < 25000) {
    await new Promise(r => setTimeout(r, 500));
    try { t = (await termApi('/api/terms')).terms.find(x => x.id === termId); } catch (e) { continue; }
    if (!t?.alive) { toast('终端没起来，这句没发出去（还留着）', 'err'); return false; }
    if (t.last_output) seen = true;
    if (seen && Date.now() / 1000 - t.last_output > quiet() && Date.now() - t0 > 2500) break;
  }
  const screen = (await screenText(termId)).split('\n').slice(-12).join('\n');
  await refreshBlocked();
  fixWait(t);
  if (t?.waiting || S.blocked?.[termId] || SETUP_RE.test(screen) || /enter (to )?confirm|esc (to )?skip/i.test(screen)) {
    // 把要说的话记下来：等它准备好（不再卡在提问上）自动发出
    (S.pending = S.pending || {})[termId] = text;
    const name = AGENTS[t?.agent]?.name || '它';
    // Codex 钩子确认、Grok Build 信任文件夹：后台会自动替你选（每次都一样），话随后自动发出
    const auto = (t?.agent === 'codex' && /hooks? needs? review|Review hooks|Update\s*now|Skip\s*until\s*next\s*version/i.test((S.blocked?.[termId] || '') + (t?.waiting?.question || '') + screen)) || (t?.agent === 'grokbuild' && /Do you trust|Yes,\s*proceed/i.test((S.blocked?.[termId] || '') + (t?.waiting?.question || '') + screen))
      || (t?.agent === 'claude' && /trust (this|the) (folder|files)|project you created/i.test((S.blocked?.[termId] || '') + (t?.waiting?.question || '') + screen))
      || (t?.agent === 'gemini' && /trust the contents of this project|trust this folder/i.test((S.blocked?.[termId] || '') + (t?.waiting?.question || '') + screen));
    if (auto) { toast(`${name} 启动时要确认一下${t.agent === 'codex' ? (/Update\s*now/i.test(screen) ? '要不要更新（会自动跳过）' : '钩子') : '信任这个文件夹'}，Volvox 会自动确认，你的话几秒后发出`, 'ok'); return 'deferred'; }
    if (t?.waiting && !SETUP_RE.test((t.waiting.question || '') + ' ' + (t.waiting.hint || ''))) {   // 在等你批准一步操作（不是设置问题）：话记着，批准完自动发
      toast(`${name} 在等你批准一步操作：先在卡片上选好，你这句我记着，选完自动发出`, 'ok');
      return 'deferred';
    }
    toast(`${name} 先问了你一个设置问题，请在终端里选好；你要说的话我记着，选完会自动发出`, 'err');
    revealTerm(termId);
    return false;
  }
  // Codex 的输入框里 @ 会弹出「提及」菜单（文件 / 插件），紧跟着的回车会被菜单吃掉、还把 @ 换成菜单第一项。
  // 发给它的完整路径不用 @（它按路径就能看图、读文件）
  if (t?.agent === 'codex') {
    // 「先出方案」：Codex 的命令弹窗会把整句「/plan 要做的事」吃掉、回车选中别的命令（12-05 实测跑成了 /status）。
    // 先单独发 /plan 进方案模式，看到底部出现「Plan mode」再说正事
    if (/^\/plan\s+\S/.test(text)) {
      try {
        await termApi(`/api/terms/${termId}/input`, { text: '/plan', enter: false });
        await new Promise(r => setTimeout(r, 400));
        await termApi(`/api/terms/${termId}/input`, { text: '', enter: true });
        for (let i = 0; i < 12; i++) {
          await new Promise(r => setTimeout(r, 250));
          const x = (await termApi('/api/terms')).terms.find(y => y.id === termId);
          if (x?.status?.mode === 'plan') break;
        }
      } catch (e) {}
      text = text.replace(/^\/plan\s+/, '');
    }
    text = text.replace(/(^|\s)@(?=[\/~])/g, '$1');
    // 去掉 @ 以后以「/」开头的话，Codex 会当成斜杠命令（/model 那种）整句丢掉：前面垫两个字
    if (/^\/(Users|Volumes|private|tmp|var|opt)\//.test(text.trim())) text = '文件 ' + text.trim();
  }
  try {
    await termApi(`/api/terms/${termId}/input`, { text: text.replace(/\n/g, ' '), enter: false });
    await new Promise(r => setTimeout(r, 180));
    // 回车有时会被吞（比如 Grok 刚回完话、还在跑收尾钩子时）：回车后 1.5 秒终端一点反应都没有，就再按一次（最多补两次）
    for (let i = 0; i < 3; i++) {
      const at = Date.now() / 1000;
      await termApi(`/api/terms/${termId}/input`, { text: '', enter: true });
      let moved = false;
      for (let k = 0; k < 6 && !moved; k++) {
        await new Promise(r => setTimeout(r, 250));
        try { const x = (await termApi('/api/terms')).terms.find(y => y.id === termId); moved = !x?.alive || (x.last_output || 0) > at + 0.05; } catch (e) { moved = true; }
      }
      if (moved) break;
    }
  } catch (e) {
    // Agent 退出、终端里剩命令行（比如它自己更新完退出了）：结束这个终端，接回原来那段对话再发一次
    if (!again && /Agent 已经退出/.test(e.message) && t && t.agent !== 'shell') {
      try {
        await termApi(`/api/terms/${termId}/kill`, {}).catch(() => {});
        await refreshTerms();
        const nid = await reviveTerm(S.terms.find(x => x.id === termId) || t);
        if (nid) { toast(`${AGENTS[t.agent]?.name || '它'} 刚才退出了，已接回原来的对话，这句马上发出`, 'ok'); return await typeIntoNow(nid, text, true); }
      } catch (e2) {}
    }
    // Agent 没起来时后台会拒收（不让话落进命令行）；话不丢，交回给调用的地方
    toast(`${AGENTS[t?.agent]?.name || '它'}：${e.message}`, 'err');
    return false;
  }
  // 回车真的生效了吗：去它自己的对话记录里找这句话（终端有输出不算数——打字本身也会有输出）。
  // 刚启动还没准备好、或者被菜单吃掉时，字会留在它的输入框里：再按一次回车（输入框空着时多按一次回车没有影响）
  if (t && t.agent !== 'shell' && !/^\//.test(text.trim())) {   // 斜杠命令（/compact 等）不进对话记录，不查
    for (let k = 0; k < 2; k++) {
      if (await landed(t, text)) return true;
      // 对话记录还对不上号（新开的 Codex / Gemini 要过一会儿才认得出是哪段），但屏幕上它已经在干活了：算收到
      try { const x = (await termApi('/api/terms')).terms.find(y => y.id === termId); if (x?.status?.busy === true) return true; } catch (e) {}
      // 补按回车之前先看一眼：屏幕上要是冒出了选择题（更新提示、信任确认），回车会替你选第一项，不能按
      const scr = (await screenText(termId)).split('\n').slice(-12).join('\n');
      // 屏幕上是审批（要改文件 / 跑命令）：说明话已经收到、它在干活了。绝不能补回车——回车 = 替你点了「允许」
      // （12-05 实测：Grok 写对话记录慢，这里补的回车把它的「Allow Edit」批准掉了）
      let w2 = null; try { w2 = (await termApi('/api/terms')).terms.find(x => x.id === termId)?.waiting; } catch (e) {}
      if (w2 || APPROVAL_RE.test(scr)) return true;
      if (SETUP_RE.test(scr) || /enter (to )?(confirm|continue)|esc (to )?skip|Update\s*now/i.test(scr)) { (S.pending = S.pending || {})[termId] = text; toast(`${AGENTS[t.agent]?.name || '它'} 弹出了一个确认问题，这句先记着，答完自动发出`, 'ok'); return 'deferred'; }
      await termApi(`/api/terms/${termId}/input`, { text: '', enter: true }).catch(() => {});
    }
    if (await landed(t, text)) return true;
    try { const x = (await termApi('/api/terms')).terms.find(y => y.id === termId); if (x?.status?.busy === true || x?.waiting) return true; } catch (e) {}
    toast(`${AGENTS[t.agent]?.name || '它'} 好像没收到这句（字可能还留在它的输入框里），点「终端视图」看一眼`, 'err');
  }
  return true;
}
// 这句话进没进它的对话记录（最多等约 6 秒）
async function landed(t, text) {
  const norm = s => String(s || '').replace(/@(?=[\/~])/g, '').replace(/\s+/g, '');
  const want = norm(text).slice(0, 24);
  if (!want) return true;
  for (let i = 0; i < 8; i++) {
    await new Promise(r => setTimeout(r, 750));
    let tid = t.session_id ? tidOf(t) : TERM_TID[t.id];
    if (!tid) { try { tid = (await api('/api/ws/termsession?term=' + encodeURIComponent(t.id))).tid || ''; if (tid) TERM_TID[t.id] = tid; } catch (e) {} }
    if (!tid) continue;
    try {
      const ms = (await api('/api/tasks/' + encodeURIComponent(tid) + '/messages')).messages || [];
      if (ms.filter(m => m.role === 'user').slice(-4).some(m => norm(m.text).includes(want))) return true;
    } catch (e) {}
  }
  return false;
}

/* ---------------- 编排（这个对话派出去的子任务）---------------- */
function openOrchPane(taskId, termPaneId) {
  const w = W();
  const have = leaves(w.root).find(k => w.panes[k].kind === 'view' && w.panes[k].viewer === 'orch' && w.panes[k].task === taskId);
  if (have) { setFocus(have); return; }
  const pid = splitPane(termPaneId, 'row', { kind: 'view', viewer: 'orch', task: taskId, path: S.project, title: '派出去的子任务' });
  render(); setFocus(pid); save();
}
function openOrch(taskId) {
  setMode('tasks');
  bigscreenSelect(taskId);
}
