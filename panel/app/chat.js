/* Volvox · 对话视图
 * 总调度对话页和每个任务的「对话」格共用：你说的在右边，它回的在左边（Markdown 排版），
 * 用了哪些工具收成一行、派了谁（点开看进度）、改了哪些文件跟在那一轮后面，正在做什么在最下面。
 * 每条消息：复制 / 追问 / 钉住 / 存进项目大脑 / 叫别家审 / 转发给别的任务。
 * 顶上：搜索、按轮筛选、跳到第几轮、钉住的、换人接着做。输入框：贴图、拖文件、@ 选文件、它忙时排队或立刻插话。
 * 内容来自 /api/tasks/<id>/messages（对话原文，只读新增部分）；没有原文的（Gemini）用每步记录拼出来。
 */
'use strict';


// 表情符号 → 线条图标（对话正文里用；没收录的统一换成小菱形，保持游戏风一致）
const EMOJI_ICON = (() => {
  const m = {}, put = (list, ic, tone) => [...list].forEach(e => { m[e] = [ic, tone || '']; });
  put(['📊', '📈', '📉', '📶'], 'chart'); put(['🚀'], 'rocket'); put(['🎬', '🎥', '📹', '🎞', '📽', '📺'], 'film');
  put(['💬', '🗨', '🗯', '💭'], 'chat'); put(['✅', '✔', '☑', '🆗'], 'check', 'ok'); put(['❌', '✖', '❎', '🙅'], 'x', 'bad');
  put(['⚠', '🚨'], 'warn', 'warn'); put(['❗', '‼', '❕'], 'warn', 'warn'); put(['❓', '❔', '🤔'], 'question'); put(['ℹ', '💁'], 'info');
  put(['🔥'], 'fire', 'hot'); put(['💡'], 'bulb', 'warn'); put(['🔧', '🛠', '🔨', '🪛'], 'wrench'); put(['⚙'], 'gear');
  put(['🔍', '🔎'], 'search'); put(['📁', '📂', '🗂', '🗃'], 'folder'); put(['📄', '📃', '📝', '🗒', '📑', '📜', '🧾'], 'doc'); put(['📋'], 'list');
  put(['🔗', '⛓'], 'link'); put(['🔒', '🔐'], 'lock'); put(['🔓'], 'unlock'); put(['🔑', '🗝'], 'key');
  put(['👤', '🧑', '👩', '👨', '🙋'], 'user'); put(['👥', '👪', '🤝'], 'users'); put(['⭐', '🌟', '✨', '💫'], 'star', 'warn');
  put(['🎯'], 'target'); put(['📦', '🗳'], 'box'); put(['🧩'], 'puzzle'); put(['🧠'], 'brain'); put(['🤖', '👾'], 'robot');
  put(['💰', '💵', '💸', '💳', '🪙', '💹'], 'money'); put(['📅', '📆', '🗓'], 'calendar'); put(['⏰', '⏱', '🕒', '🕐', '⌚', '🕘'], 'clock'); put(['⏳', '⌛'], 'hourglass');
  put(['📣', '📢'], 'megaphone'); put(['🔔', '🛎'], 'bell'); put(['🎵', '🎶', '🎧', '🎼'], 'music'); put(['🎨', '🖌'], 'palette');
  put(['🖼', '🌄', '🏞'], 'image'); put(['📷', '📸'], 'camera'); put(['🎙', '🎤'], 'mic'); put(['🔊', '🔉', '🔈', '📻'], 'speaker');
  put(['💻', '🖥', '⌨', '🖱'], 'monitor'); put(['📱', '📲', '☎', '📞'], 'phone'); put(['🌐', '🌍', '🌎', '🌏', '🗺'], 'web');
  put(['✏', '🖊', '🖋', '✍'], 'pencil'); put(['🗑'], 'trash'); put(['➕'], 'plus'); put(['➖'], 'minus'); put(['🔄', '🔁', '♻', '🔃'], 'refresh');
  put(['➡', '👉', '▶', '⏩', '→'], 'arrowRight'); put(['⬆', '🔼', '☝', '👆'], 'arrowUp'); put(['⬇', '🔽', '👇'], 'arrowDown');
  put(['🏆', '🥇', '🎖', '🏅'], 'trophy', 'warn'); put(['🎉', '🎊', '🥳'], 'sparkle', 'warn'); put(['👍', '👌', '💪'], 'thumb', 'ok'); put(['👎'], 'thumb', 'bad');
  put(['🧪', '🔬', '⚗'], 'flask'); put(['📚', '📖', '📕', '📗', '📘', '📙', '📓', '🎓'], 'book'); put(['🏷', '🔖'], 'tag');
  put(['📤', '⬆️'], 'upload'); put(['📥'], 'download'); put(['🛡'], 'shield'); put(['🚫', '⛔', '🛑'], 'ban', 'bad');
  put(['❤', '💖', '💕', '💗', '♥', '🫶'], 'heart', 'hot'); put(['👀', '👁'], 'eye'); put(['🚩', '🏁', '🏳'], 'flag'); put(['⚡'], 'zap', 'warn');
  put(['☁', '⛅', '🌤'], 'cloud'); put(['📧', '✉', '📨', '📩', '📮'], 'mail'); put(['🎁'], 'gift'); put(['🏠', '🏡', '🏢'], 'home');
  put(['📍', '📌'], 'pinMap'); put(['🗺'], 'map'); put(['⏸'], 'pause2'); put(['🔢', '#️⃣'], 'list'); put(['🛒', '🛍'], 'box');
  put(['🙏', '😊', '😄', '😀', '🙂', '😉', '😎', '🤗'], 'sparkle'); put(['😅', '😓', '😢', '😭', '😱'], 'info');
  return m;
})();
const MD_CACHE = new Map();   // 对话 Markdown 排版缓存（原文 → 净化后的 HTML），最多 400 段
// 消息里的文件路径（变成可点的小卡片）：@ 开头的，或发给 Codex 时去掉了 @ 的完整路径。
// 路径里可能有空格（「Application Support」）：有扩展名的就一直认到扩展名为止
const REF_RE = /(@?\/(?:Users|Volumes|private|tmp|var)\/[^\n，。、；)）\[\]]*?\.(?:png|jpe?g|gif|webp|heic|svg|pdf|mp4|mov|m4v|webm|mp3|wav|m4a|md|txt|json|csv|html?|docx?|xlsx?|pptx?|py|js|ts)(?=[\s，。、；)）\[]|$)|@\/[^\s，。、；)）]+)/i;
// DOMPurify 默认不放行 file: 协议，会把 Agent 写的 [x.md](file:///Users/…) 的链接地址整个删掉，点了没反应：在默认白名单上加上 file
const LOCAL_URI_OK = /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|file):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;
const decPath = x => { try { return decodeURIComponent(x); } catch (e) { return x; } };   // 链接 / 图片里的本机路径（空格、中文会被转成 %XX）
const Chat = {
  pending: {},          // 任务 key → [{ text, t }]：刚发出去、记录里还没出现的话
  views: new Map(),     // 任务 key → 刷新函数
  queue: {},            // 终端 id → [{ id, text, key }]：它在忙时排着的话，停下后自动发
  cool: {},             // 终端 id → 时间：刚发过一句，等状态刷新
  asked: {},            // 选择题已点过的答案（终端 id + 时间 → 选项）
  notified: {},         // 已经为哪道选择题发过通知
  revCache: {},         // 审查任务 key → { msgs, at }

  /* ================= 文字处理 ================= */
  clean(text) {
    let x = String(text || '');
    // 「先出方案」：终端里是 /plan 开头；程序模式里换成了写在话前面的要求（codexchat.PLAN_PREFIX）。都先摘下来，最后统一还成 /plan（显示成标签）
    const plan = /^\/plan\s/.test(x) || /^（先出方案：[^）]*）/.test(x);
    if (plan) x = x.replace(/^\/plan\s+/, '').replace(/^（先出方案：[^）]*）\s*/, '');
    // 第一句话前面带着给总调度的说明（以「）+ 空行」结尾；发进终端时空行会变成空格）：只显示你说的那部分
    x = x.replace(/^（你是 [\s\S]*?）(?:\n\s*\n|[ \t]{2,})/, '').replace(/^\(You are the Volvox[\s\S]*?\)(?:\n\s*\n|[ \t]{2,})/, '');
    return (plan ? '/plan ' : '') + x
      .replace(/\s*（补充说明[\s\S]*?）\s*$/, '\n\n> 📎 附带了 Volvox 自动加的说明（派活规则 / 方案卡用法，不是你说的话；每家只附带一次）').replace(/\s*\(Note:[\s\S]*?\)\s*$/, '')
      .replace(/```volvox-plan[\s\S]*?```/g, '').replace(/<\/?pasted_content[^>]*>/g, '')
      .replace(/\[Image[^\]]*\]/g, '[图]').trim();
  },
  md(text) {
    const el = h('div', { class: 'md hub-md' });
    // 排版结果按原文缓存：对话每次刷新不再把整段历史重新解析 Markdown / 净化 / 换图标（只重新挂按钮）
    const hit = MD_CACHE.get(text);
    if (hit != null) { el.innerHTML = hit; MD_CACHE.delete(text); MD_CACHE.set(text, hit); }
    else {
      try { el.innerHTML = DOMPurify.sanitize(marked.parse(text, { breaks: true }), { ALLOWED_URI_REGEXP: LOCAL_URI_OK }); } catch (e) { el.textContent = text; }
      el.querySelectorAll('a').forEach(a => {
        const href = a.getAttribute('href') || '';
        // 本机文件链接（Agent 常写 [成图.png](/Users/…)）：点了在侧边预览打开，不要开一个空白新窗口
        const lp = href.startsWith('file://') ? decPath(href.slice(7)) : /^\/(?!fs\/|app\b|assets\/|api\/)/.test(href) ? decPath(href) : '';
        if (lp) { a.setAttribute('data-local', lp.replace(/[?#].*$/, '')); a.setAttribute('href', '#'); a.title = lp; a.classList.add('local'); return; }
        a.target = '_blank'; a.rel = 'noopener'; if (/^https?:/.test(href)) a.classList.add('ext');
      });
      this.emojify(el);
      // 对话里的本机图片（比如二维码存在系统临时文件夹）：浏览器不能直接用电脑路径，改走 Volvox 的图片接口
      el.querySelectorAll('img').forEach(img => {
        const s = img.getAttribute('src') || '';
        const p = s.startsWith('file://') ? decPath(s.slice(7)) : s.startsWith('/') ? decPath(s) : s;
        if (p.startsWith('/') && !/^\/(fs|app|assets|api)\//.test(p)) { img.setAttribute('src', '/fs/chatimg?path=' + encodeURIComponent(p)); img.setAttribute('data-local', p); img.title = p; }
        img.classList.add('chat-img');
      });
      MD_CACHE.set(text, el.innerHTML);
      if (MD_CACHE.size > 400) MD_CACHE.delete(MD_CACHE.keys().next().value);
    }
    el.querySelectorAll('img[data-local]').forEach(img => { img.onclick = () => Peek.open(img.dataset.local); });   // 点一下在侧边预览
    el.querySelectorAll('a[data-local]').forEach(a => { a.onclick = e => { e.preventDefault(); Peek.open(a.dataset.local); }; });
    // 代码块、表格右上角一键复制
    el.querySelectorAll('pre').forEach(pre => { pre.classList.add('chat-cp-host'); pre.append(this.copyBtn(() => pre.querySelector('code')?.innerText || pre.innerText)); });
    el.querySelectorAll('table').forEach(tb => {
      const wrap = h('div', { class: 'chat-cp-host chat-tbl' }); tb.replaceWith(wrap); wrap.append(tb);
      wrap.append(this.copyBtn(() => [...tb.rows].map(r => [...r.cells].map(c => c.innerText.trim()).join('\t')).join('\n'), '复制表格（能直接粘进表格软件）'));
    });
    return el;
  },
  // 正文里的彩色表情符号 → 线条图标（代码里的不动）
  emojify(el) {
    const re = /\p{Extended_Pictographic}(?:\uFE0F|\u20E3|\u200D\p{Extended_Pictographic}|[\u{1F3FB}-\u{1F3FF}])*\uFE0F?/gu;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, { acceptNode: n => n.parentElement?.closest('code, pre') ? NodeFilter.FILTER_REJECT : (re.test(n.nodeValue) ? (re.lastIndex = 0, NodeFilter.FILTER_ACCEPT) : NodeFilter.FILTER_SKIP) });
    const nodes = []; while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const n of nodes) {
      const frag = document.createDocumentFragment(); let last = 0; const t = n.nodeValue;
      t.replace(re, (e, i) => {
        if (i > last) frag.append(t.slice(last, i));
        const base = e.replace(/[\uFE0F\u200D\u20E3]|[\u{1F3FB}-\u{1F3FF}]/gu, '').slice(0, 2);
        const hit = EMOJI_ICON[e] || EMOJI_ICON[base] || EMOJI_ICON[[...base][0]] || ['diamond', 'dim'];
        const solid = ['fire', 'zap', 'heart', 'warn', 'star'].includes(hit[0]);   // 小尺寸下实心剪影比细线清楚（参考绝区零 / 明日方舟的状态小标）
        const sp = h('span', { class: 'emo ' + (hit[1] || '') + (solid ? ' solid' : ''), title: e }); sp.append(icon(hit[0]));
        frag.append(sp); last = i + e.length; return e;
      });
      if (last < t.length) frag.append(t.slice(last));
      n.replaceWith(frag);
    }
  },
  copyBtn(get, title = '复制') {
    return h('button', { class: 'chat-cp', title, onclick: e => { e.stopPropagation(); this.copy(get()); } }, '复制');
  },
  copy(text) { native('copy', { text }); try { navigator.clipboard?.writeText(text); } catch (e) {} toast('已复制', 'ok'); },
  hm(t) { return t ? new Date(t * 1000).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) : ''; },
  taskOfTerm(termId) { return termId ? Object.values(S.local || {}).find(t => (t.terms || []).includes(termId)) || null : null; },
  agentOf(k) { return { 'claude-sub': 'claude' }[k] || k || 'claude'; },
  liveTerm(t) { return t?.terms?.map(id => S.terms.find(x => x.id === id)).filter(x => x?.alive).pop() || null; },
  tidOf(term) {
    if (!term?.session_id) { resolveTermTid(term); return TERM_TID[term?.id] || ''; }
    return ({ claude: 'claude:', codex: 'codex:', gemini: 'gemini:', grokbuild: 'grokbuild:' }[term.agent] || 'claude:') + term.session_id;   // 接回的 Codex / Gemini 终端也带编号
  },
  async note(project, name, text) {
    const b64 = btoa(unescape(encodeURIComponent(String(text))));
    return (await api('/api/ws/attach', { project, name, b64 })).path;
  },
  goTask(key) {
    const t = TM.get(key);
    if (!t) return;
    if (isHub(t.project)) { Hub.open(); return; }
    if (Direct.isChat(t)) { Direct.open(t.key); return; }
    if (S.project !== t.project) switchProject(t.project);
    openTask(key);
  },

  // 没有对话原文时：用每轮你说的 + 每步记录拼出来
  fromSteps(d) {
    const raw = [];
    const rounds = d.rounds || [];
    if (!rounds.length && d.prompt) raw.push({ role: 'user', t: d.t0, text: d.prompt, tools: [] });
    for (const r of rounds) raw.push({ role: 'user', t: r[0], text: r[1], tools: [] });
    for (const st of d.steps || []) {
      if (st.kind === 'say') raw.push({ role: 'assistant', t: st.t, text: st.detail || st.text || '', tools: [] });
      else if (st.kind === 'tool') raw.push({ role: 'assistant', t: st.t, text: '', tools: [st.text || st.tool || ''] });
    }
    raw.sort((a, b) => (a.t || 0) - (b.t || 0));
    const out = [];
    for (const x of raw) {
      const l = out[out.length - 1];
      if (l && l.role === 'assistant' && x.role === 'assistant') { if (x.text) l.text = l.text ? l.text + '\n\n' + x.text : x.text; l.tools.push(...x.tools); }
      else out.push({ ...x, tools: [...x.tools] });
    }
    return out;
  },

  /* ================= 一条消息 =================
   * o = { act, open:Set, d:任务详情, next, from, onFile, kidsOpen:Set, repaint } ；act = { t, a, who, project, hub, reveal } */
  msg(m, o = {}) {
    if (m.role === 'older') return h('div', { class: 'chat-div older' + (m.rewind ? ' rewind' : '') }, m.rewind ? h('span', {}, '↶ 从前面某一句退回了：这是退回后的新一段，改过的文件已恢复') : null, h('button', { class: 'btn ghost', onclick: () => o.showOld?.() }, m.rewind ? '看退回前的对话 ▸' : '上一段对话已交接 ▸ 看上一段'));
    if (m.role === 'divider' && m.rewind) return h('div', { class: 'chat-div rewind' }, h('span', {}, '↶ 从这里退回：上面这句之后的对话不算了，改过的文件已恢复'), h('em', {}, this.hm(m.t)));
    if (m.role === 'divider' && m.fresh) return h('div', { class: 'chat-div' }, h('span', {}, '换了新对话（接着上一段，交接单已带上）'), h('em', {}, this.hm(m.t)));
    if (m.role === 'divider') return h('div', { class: 'chat-div' }, h('span', {}, logoImg(m.from, 'logo sm'), `${AGENTS[m.from]?.name || m.from} 交棒给 ${AGENTS[m.to]?.name || m.to}`, logoImg(m.to, 'logo sm')), h('em', {}, this.hm(m.t)));
    const text = this.clean(m.text);
    const pinned = !!o.act?.t?.pins?.some(p => p.t === m.t);
    if (m.role === 'user') {
      if (!text) return null;
      if (typeof Review !== 'undefined' && Review.isMsg(text)) return Review.card(m, text, o);   // 审图意见：显示成一张卡
      if (/^（Volvox 交接单|^（Volvox：用户把对话退回/.test(text)) {   // 换人接着做时发给新 Agent 的交接单：收起来
        return h('details', { class: 'chat-handoff', 'data-t': m.t }, h('summary', {}, '📋 交接单（Volvox 发给新对话的前情摘要：换新对话 / 换人接着做时）'), h('div', { class: 'chat-handoff-b' }, text));
      }
      const planTag = /^\/plan\s/.test(text) ? h('span', { class: 'chat-plan-tag', title: '这句让它先出方案、等你确认再动手' }, '先出方案') : null;
      const parts = (planTag ? text.replace(/^\/plan\s+/, '') : text).split(REF_RE).filter(Boolean).map(x => REF_RE.test(x) && (x.startsWith('@/') || /^\/(Users|Volumes|private|tmp|var)\//.test(x)) ? this.refChip(x.replace(/^@/, ''), o) : x);
      return h('div', { class: 'hub-m me' + (m.pending ? ' pending' : '') + (pinned ? ' pinned' : ''), 'data-t': m.t || '' },
        h('div', { class: 'hub-bub' }, planTag, ...parts),
        typeof m.shell === 'string' ? (m.shell ? h('details', { class: 'chat-shell-out' }, h('summary', {}, '终端输出'), h('pre', {}, m.shell)) : h('div', { class: 'chat-shell-out none' }, '终端命令 · 没有输出')) : null,
        h('div', { class: 'chat-meta' }, m.pending ? h('em', {}, m.queued ? '排队中：它停下后自动发' : m.shell ? '已发到终端' : '发送中…') : this.acts(m, text, o, true), h('em', {}, m.pending ? '' : this.hm(m.t))));
    }
    const a = o.act?.a || 'claude';
    const tools = m.tools || [];
    const extra = (o.d || o.runs?.length) ? this.extras(o.d || {}, o.from || m.t || 0, o.next ?? Infinity, o) : [];
    const asks = (m.asks || []).map(x => h('div', { class: 'chat-asked' + (x.error ? ' err' : '') }, h('b', {}, '它问：'), x.q, h('b', {}, x.error ? ' → 没回答' : ' → 你答：'), x.error ? '' : this.answerText(x.a)));
    const blocked = (m.blocked || []).map(x => h('div', { class: 'chat-blocked' },
      h('b', {}, '自动判断拦下了'), h('span', {}, x.what || '一步操作'), x.reason ? h('em', { title: x.reason }, x.reason.length > 120 ? x.reason.slice(0, 118) + '…' : x.reason) : null,
      o.act ? h('button', { class: 'btn ghost', title: x.cmd ? '给这一条命令加一条只管它的放行规则（10 分钟后自动撤掉），再让它重试' : '告诉它你确认要做这一步，它会再试一次（这一步不是终端命令，还会再判断一次）', onclick: e => this.allowOnce(e.currentTarget, o.act, x) }, '放行这一次') : null));
    if (!text && !tools.length && !extra.length && !asks.length && !blocked.length) return null;
    const key = 'm' + (m.t || 0);
    const det = tools.length ? h('details', { class: 'hub-tools' },
      h('summary', {}, `用了 ${tools.length} 个工具`, h('span', {}, '：' + [...new Set(tools.map(x => String(x).split(/[ ：:]/)[0]))].slice(0, 4).join('、'))),
      h('div', {}, ...tools.slice(-40).map(x => h('div', { class: 'hub-tool' }, String(x))))) : null;
    if (det && o.open) { det.open = o.open.has(key); det.addEventListener('toggle', () => det.open ? o.open.add(key) : o.open.delete(key)); }
    return h('div', { class: 'hub-m ai' + (pinned ? ' pinned' : ''), 'data-t': m.t || '' },
      logoImg(m.agent || a, 'logo lg'),
      h('div', { class: 'hub-ai' },
        h('div', { class: 'hub-who' }, h('b', {}, (o.act?.hub ? '总调度 · ' : '') + (AGENTS[m.agent || a]?.name || a)), h('em', {}, this.hm(m.t)), text ? this.acts(m, text, o, false) : null),
        det, ...asks, text ? this.md(text) : null, ...blocked, ...extra,
        ...this.reviewsFor(m, o)));
  },
  answerText(a) { const got = [...String(a || '').matchAll(/="([^"]*)"/g)].map(x => x[1]); return got.length ? got.join('；') : a; },
  refChip(path, o) {
    const img = /\.(png|jpe?g|gif|webp|heic)$/i.test(path);
    return h('button', { class: 'chat-ref' + (img ? ' img' : ''), title: path, onclick: () => o.onFile ? o.onFile(path) : Peek.open(path) },
      img ? h('img', { src: thumb(path, 320), alt: '' }) : null, '@ ' + base(path));
  },

  // 消息上的操作（鼠标移上去出现）
  acts(m, text, o, mine) {
    const act = o.act;
    if (!act?.t) return h('span', { class: 'chat-acts' }, h('button', { title: '复制这条', onclick: () => this.copy(text) }, '复制'));
    const b = (label, title, fn) => h('button', { title, onclick: e => { e.stopPropagation(); fn(e); } }, label);
    const pinned = act.t.pins?.some(p => p.t === m.t);
    return h('span', { class: 'chat-acts' },
      b('复制', '复制这条', () => this.copy(text)),
      mine ? null : b('追问', '引用这条接着问（也可以先划选一段字）', () => this.quote(text, act)),
      b(pinned ? '取消钉住' : '钉住', '钉在对话顶上，随时点回来', () => this.pin(m, text, act, o)),
      mine && !act.hub && m.t ? b('退回到这里', '退回到这句发出之前：这之后它改过的文件恢复原样，对话从这里重新开始（这句放回输入框，改了再发）', () => Rewind.run(act, m, text)) : null,
      mine ? null : b('存进大脑', '存成项目大脑里的一条记忆：以后这个项目的每个 Agent 都知道', e => this.toBrain(text, act, e.currentTarget)),
      mine ? null : b('叫别家审 ▾', '让另一家 Agent 只读地审一下这条回复（和这一轮改的文件），意见挂在下面', e => this.reviewMenu(m, text, o, e.currentTarget)),
      b('转发 ▾', '发给另一个正在进行的任务', e => this.forwardMenu(text, act, e.currentTarget)));
  },

  // 这一轮里派出去的子任务（点开看进度）、改过的文件、花了多少
  extras(d, t0, t1, o) {
    const inWin = t => (t || 0) >= t0 - 1 && (t || 0) < t1;
    const kids = (d.children || []).filter(k => inWin(k.t0) && !(k.run && (o.runs || []).some(r => r.id === k.run)));   // 派活记录那边已经列了的不重复
    const seen = new Set();
    const files = (d.outputs || []).filter(f => (f.kind === 'write' || f.kind === 'edit') && inWin(f.t) && !/\/\.agentbar\/|tool-results|\/tmp\//.test(f.path) && !seen.has(f.path) && seen.add(f.path));
    const st = { running: '在跑', completed: '完成', failed: '出错', interrupted: '中断' };
    const out = [];
    const runs = (o.runs || []).filter(r => inWin(r.t0) && !o.placed?.has(r.id));
    runs.forEach(r => o.placed?.add(r.id));
    if (runs.length) out.push(...Runs.cards(runs, o));
    if (kids.length) {
      const tok = kids.reduce((n, k) => n + (k.tokens || 0), 0);
      out.push(h('div', { class: 'chat-kids' },
        h('div', { class: 'chat-kids-h' }, `这一轮派出去 ${kids.length} 个`, tok ? h('em', { title: '这一轮派出去的子任务一共用了多少 token' }, `共 ${fmtTok(tok)} token`) : null),
        ...kids.map(k => {
          const a = this.agentOf(k.agent), open = o.kidsOpen?.has(k.id);
          return h('div', { class: 'chat-kid-w' + (open ? ' open' : '') },
            h('button', { class: 'chat-kid ' + (k.status || ''), title: '点开看它做到哪了', onclick: () => { if (!o.kidsOpen) return; open ? o.kidsOpen.delete(k.id) : o.kidsOpen.add(k.id); o.repaint?.(); } },
              logoImg(a, 'logo sm'), h('span', {}, (open ? '▾ ' : '▸ ') + '派给 ' + (AGENTS[a]?.name || a) + '：' + this.clean(k.title || '子任务').slice(0, 60), kidGuess(k)),
              h('em', { class: k.status === 'running' ? 'run' : '' }, [st[k.status] || '', k.tokens ? fmtTok(k.tokens) : ''].filter(Boolean).join(' · '))),
            open ? h('div', { class: 'chat-kid-d' },
              k.prompt ? h('div', { class: 'chat-kid-p' }, h('b', {}, '派活时说的：'), this.clean(k.prompt).slice(0, 400)) : null,
              ...(k.steps || []).filter(x => x.kind !== 'mark').slice(-12).map(x => h('div', { class: 'chat-kid-s' + (x.error ? ' err' : '') }, h('time', {}, this.hm(x.t)), h('span', {}, String(x.text || '').slice(0, 160)))),
              k.outcome ? h('div', { class: 'chat-kid-o' }, h('b', {}, '结论：'), this.clean(k.outcome)) : null,
              h('div', { class: 'chat-kid-a' }, h('button', { class: 'btn', onclick: () => o.act?.t?.tg && openOrch(o.act.t.tg) }, '大屏里看'),
                k.status === 'running' ? h('em', {}, '子任务是它派出去的后台进程，不能直接插话；要改方向就跟它（上面这位）说') : null)) : null);
        })));
    }
    if (files.length) out.push(h('div', { class: 'chat-files' }, h('span', {}, `改了 ${files.length} 个文件`),
      ...files.slice(0, 8).map(f => h('button', { class: 'chat-file ' + f.kind, title: f.path, onclick: () => o.onFile ? o.onFile(f.path) : Peek.open(f.path) }, h('em', {}, f.kind === 'write' ? '新' : '改'), base(f.path))),
      files.length > 8 ? h('span', {}, `+${files.length - 8}`) : null));
    return out;
  },
  // 一串消息（每条 AI 回复后面挂上这一轮的子任务和文件）
  list(msgs, o) {
    const out = [];
    msgs.forEach((m, i) => {
      const prevUser = m.role === 'assistant' ? [...msgs.slice(0, i)].reverse().find(x => x.role === 'user') : null;
      const nextUser = msgs.slice(i + 1).find(x => x.role === 'user');
      const lastOfRound = m.role === 'assistant' && (!msgs[i + 1] || msgs[i + 1].role !== 'assistant');
      const el = this.msg(m, { ...o, d: lastOfRound && !m.foreign ? o.d : null, runs: lastOfRound ? o.runs : null, from: prevUser?.t || 0, next: nextUser ? nextUser.t : Infinity });
      if (el) out.push(el);
    });
    return out;
  },

  /* ================= 它问你的选择题 ================= */
  askCard(ask, term, act, mt) {
    const qs = ask.questions || [];
    const k = term.id + ':' + mt;
    const picked = this.asked[k];
    const simple = qs.length === 1 && !qs[0].multiSelect;
    // Codex 程序模式的「异步提问」：它问完这一轮就结束了，点选项 = 把你的选择当下一句话发给它（不是按终端里的数字键）
    const say = ask.async ? (text) => termApi(`/api/terms/${term.id}/input`, { text, enter: true }) : null;
    if (!this.notified[k]) {
      this.notified[k] = true;
      native('notify', { title: `${AGENTS[term.agent]?.name || '它'} 问你一个问题`, body: qs[0]?.question || '', id: term.id });
    }
    return h('div', { class: 'chat-ask' + (picked ? ' done' : '') },
      h('div', { class: 'chat-ask-h' }, logoImg(term.agent, 'logo sm'), h('b', {}, picked ? '已回答' : '它在等你回答'), simple ? null : h('em', {}, qs.length > 1 ? `一共 ${qs.length} 个问题` : '可以多选')),
      ...qs.map((q, qi) => h('div', { class: 'chat-ask-q' },
        q.header ? h('i', {}, q.header) : null, h('p', {}, q.question),
        h('div', { class: 'chat-ask-opts' }, ...(q.options || []).map((op, i) => h('button', {
          class: 'chat-ask-o' + (picked === op.label ? ' on' : ''), disabled: !!picked || !simple && !say, title: simple || say ? '选这个（直接发给它）' : '多个问题 / 多选：请在终端里选',
          onclick: async () => { this.asked[k] = op.label; act.repaint?.(); try { await (say ? say(qs.length > 1 ? `${q.question}：${op.label}` : op.label) : termApi(`/api/terms/${term.id}/input`, { text: String(i + 1), enter: false })); } catch (e) { delete this.asked[k]; toast('没发出去：' + e.message, 'err'); act.repaint?.(); } },
        }, h('b', {}, op.label), op.description ? h('span', {}, op.description) : null))))),
      picked || say ? null : h('div', { class: 'chat-ask-f' },   // 异步提问：想自己写答案直接在下面输入框说，不想答就不理它
        h('button', { class: 'btn ghost', onclick: () => act.reveal?.(term.id) }, simple ? '想自己写答案：去终端里答' : '去终端里选'),
        h('button', { class: 'btn ghost', onclick: () => termApi(`/api/terms/${term.id}/input`, { text: '\x1b', enter: false }) }, '不回答（Esc）')));
  },

  /* ================= 钉住 / 追问 / 存进大脑 ================= */
  pin(m, text, act, o) {
    const t = act.t;
    t.pins = t.pins || [];
    const i = t.pins.findIndex(p => p.t === m.t);
    if (i >= 0) t.pins.splice(i, 1); else t.pins.push({ t: m.t, role: m.role, text: text.slice(0, 160) });
    save(); o.repaint?.(true);
  },
  quote(text, act) {
    const q = String(text).trim().slice(0, 800).split('\n').map(x => '> ' + x).join('\n') + '\n\n';
    const i = act?.hub || act?.direct ? $('.hub-input') : $('.dp-input');
    if (!i) { toast('先切到「对话」视图，在下面的输入框里追问', 'err'); return; }
    i.value = q + i.value; i.focus(); i.setSelectionRange(i.value.length, i.value.length); i.dispatchEvent(new Event('input'));
  },
  toBrain(text, act, anchor) {
    const kinds = [['decision', '已定的事'], ['todo', '待办'], ['dead_end', '走不通的路'], ['artifact', '关键文件'], ['note', '备注']];
    this.menu(anchor, '存进项目大脑：这是…', kinds.map(([k, n]) => [n, async () => {
      try { await api('/api/ws/brain', { path: act.project, action: 'add', kind: k, text: String(text).slice(0, 600) }); toast(`已存进项目大脑（${n}）：这个项目以后的每个 Agent 都会知道`, 'ok'); }
      catch (e) { toast('没存进去：' + e.message, 'err'); }
    }]));
  },
  menu(anchor, title, items) {
    $('#pj-menu')?.remove();
    const r = anchor.getBoundingClientRect();
    const up = r.top > innerHeight / 2;
    const m = h('div', { id: 'pj-menu', class: 'more-pop on chat-menu', style: { position: 'fixed', left: Math.min(r.left, innerWidth - 300) + 'px', ...(up ? { bottom: (innerHeight - r.top + 6) + 'px' } : { top: (r.bottom + 6) + 'px' }), maxHeight: '360px', overflow: 'auto', minWidth: '220px' }, onclick: e => e.stopPropagation() },
      title ? h('div', { class: 'chat-menu-h' }, title) : null,
      ...(items.length ? items.map(([label, fn, sub]) => h('button', { onclick: () => { m.remove(); fn(); } }, label, sub ? h('em', {}, sub) : null)) : [h('div', { class: 'chat-menu-h' }, '没有可选的')]));
    document.body.append(m);
    setTimeout(() => document.addEventListener('click', () => m.remove(), { once: true }), 0);
  },

  /* ================= 叫别家审 ================= */
  reviewMenu(m, text, o, anchor) {
    const act = o.act, me = m.agent || act.a;
    const alts = WORKERS().filter(a => a !== me && a !== 'shell');
    this.menu(anchor, `让谁来审这条 ${AGENTS[me]?.name || ''} 的回复？`, alts.map(a => {
      const left = Overview.left?.(a);
      const what = { claude: '查逻辑和整体', codex: '查实现和漏洞', gemini: '查文案、审美、最新资料', grokbuild: '换个思路挑刺' }[a] || '';
      return [AGENTS[a].name + ' · ' + what, () => this.review(m, text, o, a), left != null ? `额度剩 ${left}%` : ''];
    }));
  },
  async review(m, text, o, agent) {
    const act = o.act, t = act.t;
    const user = [...(o.msgsAll || [])].filter(x => x.role === 'user' && (x.t || 0) <= (m.t || 0)).pop();
    const d = o.dAll;
    const files = d ? [...new Set((d.outputs || []).filter(f => (f.kind === 'write' || f.kind === 'edit') && (f.t || 0) >= (user?.t || 0) - 1 && (f.t || 0) <= (m.t || 0) + 600).map(f => f.path))].slice(0, 20) : [];
    const name = AGENTS[m.agent || act.a]?.name || '它';
    let where = '';
    try { where = await this.note(act.project, `审查对象-${name}的回复.md`, `# 用户当时的要求\n\n${this.clean(user?.text || t.prompt || '')}\n\n# ${name} 的回复\n\n${text}\n`); } catch (e) {}
    const prompt = `请只读地审一下 ${name} 的一条回复${files.length ? '和它这一轮改过的文件' : ''}。不要改任何文件，不要派活给别人。\n` +
      (where ? `用户的要求和这条回复的全文在：${where}\n` : `用户当时的要求：${this.clean(user?.text || t.prompt || '').slice(0, 1500)}\n\n${name} 的回复：\n${String(text).slice(0, 6000)}\n`) +
      (files.length ? `这一轮改过的文件：\n${files.join('\n')}\n` : '') +
      `按「硬伤」和「建议」两类列出，每条一句话说清楚问题和怎么改，最多 8 条；没问题就直说没问题。`;
    try {
      const key = await startTask(prompt, [agent], { project: act.project, stay: true, quiet: true, title: '审：' + TM.short(String(text).replace(/\s+/g, ' ').slice(0, 30)), prompt: `审 ${name} 的回复` });
      t.reviews = t.reviews || [];
      t.reviews.push({ at: m.t, key, agent });
      save(); o.repaint?.(true);
      toast(`已让 ${AGENTS[agent].name} 去审，意见会挂在这条回复下面`, 'ok');
    } catch (e) { toast('没派出去：' + e.message, 'err'); }
  },
  reviewsFor(m, o) {
    const rs = (o.act?.t?.reviews || []).filter(r => r.at === m.t);
    return rs.map(r => this.reviewCard(r, o));
  },
  reviewCard(r, o) {
    const rt = TM.get(r.key);
    const c = this.revCache[r.key];
    if (rt && !rt.tg) TM.link();
    if (rt?.tg && (!c || Date.now() - c.at > 4000)) {
      this.revCache[r.key] = { msgs: c?.msgs || [], at: Date.now() };
      api('/api/tasks/' + encodeURIComponent(rt.tg) + '/messages').then(x => { const changed = !this.sameList(x.messages || [], c?.msgs || []); this.revCache[r.key] = { msgs: x.messages || [], at: Date.now() }; if (changed) o.repaint?.(); }).catch(() => {});
    }
    const term = this.liveTerm(rt);
    const tst = term ? termStatus(term) : null;
    const running = tst?.cls === 'run';
    const stuck = tst?.need;   // 卡在设置问题 / 批准上（比如第一次在这个文件夹启动问要不要信任）
    const reply = [...(c?.msgs || [])].reverse().find(x => x.role === 'assistant' && x.text)?.text || '';
    const name = AGENTS[r.agent]?.name || r.agent;
    const send = () => this.deliverAct(o.act, `下面是 ${name} 对你上面那条回复的审查意见。同意的就改，不同意的说明理由：\n\n${reply}`);
    return h('details', { class: 'chat-review', open: true },
      h('summary', {}, logoImg(r.agent, 'logo sm'), h('b', {}, `${name} 审了这条`), h('em', {}, !rt ? '审查任务已删除' : stuck && !reply ? '等你处理' : !reply ? '在审…' : running ? '在审…（先看到的部分）' : '审完了')),
      reply ? this.md(reply) : stuck ? h('div', { class: 'chat-review-wait stuck' }, `${name} 停在一个问题上等你（${tst.setup ? '第一次在这个文件夹启动，问要不要信任' : '要你批准一步操作'}）`, h('button', { class: 'btn', onclick: () => { this.goTask(r.key); setTimeout(() => revealTerm(term.id), 400); } }, '去处理'))
        : h('div', { class: 'chat-review-wait' }, h('i', { class: 'hub-dots' }, h('b'), h('b'), h('b')), `${name} 正在读这条回复和改过的文件`),
      h('div', { class: 'chat-review-a' },
        reply ? h('button', { class: 'hc-go sm', onclick: send }, '照这些意见改 ↵') : null,
        reply ? h('button', { class: 'btn ghost', onclick: () => this.quote(reply, o.act) }, '填进输入框再改改') : null,
        rt ? h('button', { class: 'btn ghost', onclick: () => this.goTask(r.key) }, '打开审查任务') : null,
        h('button', { class: 'btn ghost', onclick: () => { o.act.t.reviews = o.act.t.reviews.filter(x => x !== r); save(); o.repaint?.(true); } }, '收起')));
  },

  /* ================= 转发给别的任务 ================= */
  forwardMenu(text, act, anchor) {
    const live = Object.values(S.local || {}).filter(x => x.key !== act.t?.key && !x.done && this.liveTerm(x)).sort((a, b) => (b.created || 0) - (a.created || 0)).slice(0, 14);
    this.menu(anchor, '转发给哪个任务？（它在忙就排队，停下后自动发）', live.map(x => {
      const term = this.liveTerm(x), pj = S.projects.find(p => p.path === x.project)?.name || '';
      return [(isHub(x.project) ? '✦ 总调度' : TM.short(x.title)) + (pj && !isHub(x.project) ? ' · ' + pj : ''), () => {
        const who = (act.hub ? '总调度 · ' : '') + (AGENTS[act.a]?.name || '');
        const from = isHub(act.project) ? '总调度' : act.t.title;
        (async () => {
          let body = text;
          if (String(text).length > 1200) { try { body = `全文在：${await this.note(x.project, `转自${from}.md`, text)}（先读它）`; } catch (e) {} }
          const r = await this.deliver(x, `（转自「${from}」里 ${who} 的话）\n${body}`);
          if (r !== false) toast(r === 'queued' ? `「${TM.short(x.title)}」在忙，已排队` : `已转发给「${TM.short(x.title)}」`, 'ok');
        })();
      }, AGENTS[term.agent]?.name + ' · ' + (termStatus(term).cls === 'run' ? '在忙' : '空闲')];
    }).concat([['Grok Bot（复制这段话，打开应用自己粘贴）', () => { this.copy(text); native('openURL', { url: 'grokbot://' }); }, '云端助手']]));
  },

  /* ================= 发话：它在忙就排队，或者立刻插话 ================= */
  // 「放行这一次」：终端命令先让后台加一条只管这条命令的放行规则（自动判断只认设置里的规则，不看对话），再让它重试
  async allowOnce(btn, act, x) {
    btn.disabled = true;
    const tg = act.t?.tg || (act.term?.session_id ? 'claude:' + act.term.session_id : '');
    if (x.cmd && x.id && tg.startsWith('claude:')) {
      try { await api('/api/ws/allow-once', { project: act.project, task: tg, id: x.id }); }
      catch (e) { toast('没放行成功：' + e.message, 'err'); btn.disabled = false; return; }
      this.deliverAct(act, `我已经在设置里给刚才被自动判断拦下的那条命令（${x.what || '上一步'}）加了一条只管它的放行规则（10 分钟后自动撤掉），请原样再跑一次。`, {});
      return;
    }
    this.deliverAct(act, `我确认要做刚才被自动判断拦下的那一步（${x.what || '上一步'}），请再试一次。`, {});
  },
  deliverAct(act, text, opt) { return act.hub ? Hub.send(text, opt) : act.direct ? Direct.send(text, opt) : this.deliver(act.t, text, opt); },
  async deliver(t, text, opt = {}) {
    let term = opt.term || this.liveTerm(t);
    if (!term?.alive) { toast('那个任务的终端没开着', 'err'); return false; }
    const st = termStatus(term);
    const busy = st.cls === 'run' || st.cls === 'wait' || Date.now() < (this.cool[term.id] || 0) || this.queue[term.id]?.length || TYPING[term.id] > 0;
    if (busy && !opt.steer || busy && term.kind === 'cx' && st.cls === 'wait') { this.enqueue(term.id, t?.key, text); return 'queued'; }
    // 程序模式里 Codex / Claude 能直接插进这一轮；Gemini / Grok Build（ACP）不能插话：和终端一样先停下再说
    if (busy && opt.steer && st.cls === 'run' && (term.kind !== 'cx' || term.agent === 'gemini' || term.agent === 'grokbuild')) {
      // 立刻插话：先打断它正在做的这一步，再说
      await termApi(`/api/terms/${term.id}/input`, { text: '\x1b', enter: false });
      await new Promise(r => setTimeout(r, 1500));
    }
    this.sent(t?.key, text);
    this.cool[term.id] = Date.now() + 5000;
    await Rewind.snap(t);
    const ok = await typeInto(term.id, text);
    if (ok === false) this.unsent(t?.key, text);
    else PERM.afterSend(term.agent, text, term.id);
    return ok;
  },
  enqueue(termId, key, text) {
    (this.queue[termId] = this.queue[termId] || []).push({ id: uid(), text, key });
    toast('它在忙，这句排在后面：它停下后自动发（⌘↵ 可以立刻插话）', 'ok');
    this.renderQueues();
    this.views.get(key)?.();
  },
  flush() {
    for (const [termId, q] of Object.entries(this.queue)) {
      if (!q.length) continue;
      const term = S.terms.find(x => x.id === termId);
      if (!term?.alive) continue;
      if (Date.now() < (this.cool[termId] || 0) || !termUp() || termStatus(term).cls !== 'idle' || TYPING[termId] > 0) continue;
      const it = q.shift();
      this.cool[termId] = Date.now() + 6000;
      this.sent(it.key, it.text);
      Rewind.snap(TM.get(it.key)).then(() => typeInto(termId, it.text)).catch(() => false).then(ok => { if (ok === false) { q.unshift(it); this.unsent(it.key, it.text); this.cool[termId] = Date.now() + 60000; } this.renderQueues(); });   // 没发出去：留在队列最前，一分钟后再试
      this.renderQueues();
    }
  },
  queueBar(termId) { return h('div', { class: 'chat-queue', 'data-term': termId || '' }, ...this.queueItems(termId)); },
  queueItems(termId) {
    const q = this.queue[termId] || [];
    if (!q.length) return [];
    return [h('span', { class: 'chat-q-h' }, `排队 ${q.length} 句 · 它停下后按顺序发`),
      ...q.map((it, i) => h('span', { class: 'chat-q' }, h('b', {}, i + 1), h('span', { title: it.text }, TM.short(it.text.replace(/\s+/g, ' '), 40)),
        h('button', { title: '拿回输入框改', onclick: () => { q.splice(q.indexOf(it), 1); const inp = $('.hub-input') || $('.dp-input'); if (inp) { inp.value = it.text; inp.focus(); inp.dispatchEvent(new Event('input')); } this.renderQueues(); } }, '改'),
        h('button', { title: '不发了', onclick: () => { q.splice(q.indexOf(it), 1); this.renderQueues(); } }, '×'),
        i === 0 ? h('button', { class: 'now', title: '打断它，立刻发这句', onclick: () => { q.splice(0, 1); this.renderQueues(); const t = TM.get(it.key); this.deliver(t, it.text, { steer: true, term: S.terms.find(x => x.id === termId) }); } }, '立刻插话') : null))];
  },
  renderQueues() { $$('.chat-queue').forEach(el => el.replaceChildren(...this.queueItems(el.dataset.term))); },

  /* ================= 换人接着做 ================= */
  handoffMenu(act, anchor, paneId) {
    const alts = WORKERS().filter(a => a !== act.a && a !== 'shell').map(a => [a, Overview.left?.(a)]).sort((x, y) => (y[1] ?? -1) - (x[1] ?? -1));
    this.menu(anchor, `把这个任务交给谁接着做？（${AGENTS[act.a]?.name} 的终端留着）`, alts.map(([a, l]) => [AGENTS[a].name, () => this.handoff(act, a, paneId), l != null ? `额度剩 ${l}%` : '']));
  },
  async handoff(act, agent, paneId) {
    const t = act.t;
    if (!t) return;
    const from = act.a;
    const msgs = (act.msgs?.() || []).filter(m => m.role !== 'divider');
    const rounds = [];
    for (const m of msgs) { if (m.role === 'user') rounds.push({ u: this.clean(m.text), a: '' }); else if (rounds.length && m.text) rounds[rounds.length - 1].a = this.clean(m.text); }
    const d = act.d?.();
    const files = d ? [...new Set((d.outputs || []).filter(f => f.kind === 'write' || f.kind === 'edit').map(f => f.path))].slice(-30) : [];
    const brief = `（Volvox 交接单：这个任务之前由 ${AGENTS[from]?.name} 在做，现在交给你接着做）\n` +
      `任务：${t.title}\n原始要求：${this.clean(t.prompt || rounds[0]?.u || '').slice(0, 1500)}\n\n最近的对话（从旧到新）：\n` +
      rounds.slice(-6).map(r => `用户：${r.u.slice(0, 600)}\n${AGENTS[from]?.name}：${r.a.slice(0, 900)}`).join('\n\n') +
      (files.length ? `\n\n已经新建 / 改过的文件：\n${files.join('\n')}` : '') +
      `\n\n请先看一下这些文件和项目里的 进度.md，用两三句话说你理解的现状和下一步，然后接着做。`;
    try {
      const term = await createTerm(agent, { project: t.project, title: t.title });
      t.terms.push(term.id);
      t.agents = [...new Set([...(t.agents || []), agent])];
      (t.handoffs = t.handoffs || []).push({ t: Date.now() / 1000, from, to: agent, term: term.id });
      const w = W(), p = paneId && w?.panes[paneId];
      if (p?.kind === 'term') { p.tabs = [...new Set([...(p.tabs || [p.term]), term.id])]; p.term = term.id; p.summary = true; }
      save(); render(); renderTaskSide(true); renderWsbar(); Dispatch.render();
      let where = '';
      try { where = await this.note(t.project, `交接单-${AGENTS[from]?.name}给${AGENTS[agent].name}.md`, brief.replace(/^（Volvox 交接单[^）]*）\n/, '# 交接单\n\n')); } catch (e) {}
      const say = where ? `（Volvox 交接单：这个任务之前由 ${AGENTS[from]?.name} 在做，现在交给你接着做）交接单在 ${where}。先读它和项目里的 进度.md，用两三句话说你理解的现状和下一步，然后接着做。` : brief;
      this.sent(t.key, say);
      const ok = await typeInto(term.id, say);
      if (ok === false) this.unsent(t.key, say);
      toast(`已交给 ${AGENTS[agent].name}：它拿到了前情摘要和文件清单`, 'ok');
    } catch (e) { toast('没交接成功：' + e.message, 'err'); }
  },

  /* ================= 额度快见底 ================= */
  quotaCard(act) {
    if (!act.t || !Overview.left) return null;
    const left = Overview.left(act.a);
    if (left == null || left >= 15) return null;
    if (Date.now() - (act.t.quotaOk || 0) < 12 * 3600 * 1000) return null;
    const alts = WORKERS().filter(a => a !== act.a && a !== 'shell').map(a => [a, Overview.left(a)]).filter(x => x[1] != null && x[1] >= 30).sort((x, y) => y[1] - x[1]).slice(0, 2);
    return h('div', { class: 'chat-quota' },
      h('b', {}, `⚠ ${AGENTS[act.a]?.name} 的额度只剩 ${left}%`), h('span', {}, '接下来的活可以交给额度多的那家，前情摘要和文件清单会一起带过去。'),
      h('div', {}, ...alts.map(([a, l]) => h('button', { class: 'btn', onclick: () => act.hub ? (Overview.setHubAgent(a), Hub.open()) : act.direct ? Direct.open('new:' + a) : this.handoff(act, a, act.paneId) }, act.hub ? `换 ${AGENTS[a].name} 当总调度（剩 ${l}%）` : `交给 ${AGENTS[a].name} 接着做（剩 ${l}%）`)),
        h('button', { class: 'btn ghost', onclick: () => { act.t.quotaOk = Date.now(); save(); act.repaint?.(true); } }, '先不换')));
  },

  /* ================= 增量读对话 =================
   * 后台 /messages 回的是最后 ≤120 条（会往后滑），而且最后几条还会变：正在写的回复变长、工具调用挂上来、
   * 被拦下 / 选择题答案挂在最后一条回复上、! 命令的输出挂在最后一条你说的话上。
   * 所以每次从「锚点」那条起重拉（锚点 = 最后一条回复、最后一条你说的话、倒数第 3 条里最早的那条），锚点之前的原样复用。
   * 每 30 次增量后整段重拉一次，万一对不上也能自己纠正。 */
  // 两条消息内容一样吗（逐个字段比：文字直接比，工具 / 答案这类小对象转成字符串比；不再把整段对话 JSON.stringify）
  sameMsg(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    for (const k of ka) {
      const x = a[k], y = b[k];
      if (x === y) continue;
      if (x && y && typeof x === 'object' && typeof y === 'object') { if (JSON.stringify(x) !== JSON.stringify(y)) return false; }
      else return false;
    }
    return true;
  },
  sameList(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = a.length - 1; i >= 0; i--) if (!this.sameMsg(a[i], b[i])) return false;   // 从后往前比：变的几乎总是最后几条
    return true;
  },
  // 选锚点：返回下标；找不到能唯一认出来的（没有时间、时间重复）就 -1（整段重拉）
  anchorOf(ms) {
    // 上次一条都没读到（新开的对话、日志还没写出来）：没有锚点，整段重拉。以前这里读 ms[0].t 直接报错，之后每轮都报、再也不去问后台
    if (!ms?.length) return -1;
    let j = ms.length - 3;
    for (let i = ms.length - 1; i >= 0; i--) if (ms[i]?.role === 'assistant') { j = Math.min(j, i); break; }
    for (let i = ms.length - 1; i >= 0; i--) if (ms[i]?.role === 'user') { j = Math.min(j, i); break; }
    for (j = Math.max(0, j); j >= 0; j--) {
      const m = ms[j];
      if (!m || m.t == null || !m.role) continue;
      if (ms.some((x, k) => k !== j && x && x.role === m.role && x.t === m.t)) continue;
      return j;
    }
    return -1;
  },
  // 把增量结果接到上次的前半段上；对不上返回 null（调用方整段重拉）
  mergeTail(prev, j, r) {
    const ms = r.messages || [], a = prev[j], b = ms[0];
    if (r.full || r.skip == null || r.total == null || !a || !b || b.role !== a.role || b.t !== a.t || r.skip > j) return null;
    // 「它在问你选择题」只挂在整段最后一条上（后台每次都会从别的消息上摘掉）：复用的前半段也摘掉
    const head = prev.slice(j - r.skip, j).map(m => { if (!m || !('ask' in m)) return m; const x = { ...m }; delete x.ask; return x; });
    const out = head.concat(ms);
    return out.length === r.total ? out : null;
  },
  // raw：tid → { msgs, ver, polls }；内容没变时返回原来那个数组和版本号
  async fetchMsgs(raw, tid) {
    const url = '/api/tasks/' + encodeURIComponent(tid) + '/messages';
    const c = raw.get(tid);
    let r = null, ms = null, full = true;
    const j = c && c.polls < 30 ? this.anchorOf(c.msgs) : -1;
    if (j >= 0) {
      r = await api(url + '?from_t=' + encodeURIComponent(c.msgs[j].t) + '&from_role=' + encodeURIComponent(c.msgs[j].role));
      if (r.total == null || r.full) ms = r.messages || [];   // 老后台不认参数（回的就是整段）/ 后台说对不上：都是整段
      else { ms = this.mergeTail(c.msgs, j, r); full = false; }
    }
    if (!ms) { r = await api(url); ms = r.messages || []; full = true; }
    const polls = full ? 0 : c.polls + 1;
    if (c && this.sameList(ms, c.msgs)) { c.polls = polls; return { msgs: c.msgs, ver: c.ver, compacts: r.compacts }; }
    const e = { msgs: ms, ver: (this._msgVer = (this._msgVer || 0) + 1), polls };   // 版本号全局递增：同一段去掉又加回来也不会撞号
    raw.set(tid, e);
    return { msgs: ms, ver: e.ver, compacts: r.compacts };
  },

  /* ================= 一个对话区（任务格和总调度页共用） =================
   * opts = { ctx() → { t, term, a, project, hub, paneId }, onFile, empty(a, term), extra(), status() } */
  attach(box, opts) {
    box.classList.add('chat-pane');
    const top = h('div', { class: 'chat-top' });
    const list = h('div', { class: 'chat-list' });
    const newBtn = h('button', { class: 'chat-newbtn', onclick: () => { box.scrollTo({ top: box.scrollHeight, behavior: 'instant' }); newBtn.classList.remove('on'); } }, '↓ 有新消息');
    box.replaceChildren(top, list, newBtn);
    const V = { msgs: [], d: null, sig: '', lastLoad: 0, filter: 'all', q: '', hit: -1, open: new Set(), kidsOpen: new Set(), loaded: false, timer: null, dead: false, count: 0 };
    // 按下鼠标到松开之间不整段重画：它在干活时列表每 1.2 秒可能重建一次，正好赶在按下和松开之间，
    // 按下的是旧按钮、松开时已经换成新按钮，click 就丢了（「采用这个」等按钮要点好几次）。松开后再补画
    box.addEventListener('pointerdown', () => { V.pressAt = Date.now(); }, true);
    box.addEventListener('pointerup', () => { V.pressAt = 0; }, true);
    box.addEventListener('pointercancel', () => { V.pressAt = 0; }, true);
    box.addEventListener('scroll', () => {
      if (!box.isConnected || !box.clientHeight) return;
      box._st = box.scrollTop; box._bottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
      if (box._bottom) newBtn.classList.remove('on');
    }, { passive: true });
    box._restore = () => { if (!box.clientHeight || !box._scrolled) return; box.scrollTop = box._bottom === false ? (box._st || 0) : box.scrollHeight; };

    const sessions = c => {
      const { t, paneId } = c;
      if (!t) return [];
      const p = paneId && W()?.panes[paneId];
      const all = p?.group ? [p.term] : (V.showOld ? t.terms : TM.liveTerms(t));
      V.cut = !p?.group && !V.showOld && TM.liveTerms(t).length < t.terms.length;
      const terms = all.map(id => S.terms.find(x => x.id === id)).filter(x => x && x.agent !== 'shell');
      if (c.hub) return t.tg ? [{ tid: t.tg, a: terms[0]?.agent || c.a }] : [];
      if (terms.length === 1) { const tid = V.cut ? (this.tidOf(terms[0]) || t.tg) : (t.tg || this.tidOf(terms[0])); return tid ? [{ tid, a: terms[0].agent, term: terms[0].id }] : []; }
      if (!terms.length) return t.tg && !V.cut ? [{ tid: t.tg, a: c.a }] : [];
      const out = [];
      for (const term of terms) {
        let tid = this.tidOf(term);
        if (!tid && t.tg && t.tg.split(':')[0] === term.agent && !out.some(x => x.tid === t.tg)) tid = t.tg;
        if (tid && !out.some(x => x.tid === tid)) out.push({ tid, a: term.agent, term: term.id });
      }
      if (!out.length && t.tg && !V.cut) out.push({ tid: t.tg, a: c.a });
      return out;
    };
    // 一次只跑一轮 draw：上一轮还没读完时又被叫（定时器 / 点「看更早的」），等它读完再补跑一轮，不叠着发请求
    let drawing = null, drawAgain = false;
    const draw = () => {
      if (drawing) { drawAgain = true; return drawing; }
      drawing = (async () => {
        try { do { drawAgain = false; await drawOnce(); } while (drawAgain && !V.dead); }
        finally { drawing = null; }
      })();
      return drawing;
    };
    const drawOnce = async () => {
      const c = opts.ctx();
      if (c.t && !c.t.tg) TM.link();
      if (!V.loaded && !list.childElementCount && c.t) list.replaceChildren(h('div', { class: 'hub-status off' }, h('i', { class: 'hub-dots' }, h('b'), h('b'), h('b')), '正在读对话…'));
      const ss = sessions(c);
      // 直接聊：对话编号从终端来（任务列表里没有它），记到这段对话上，才读得到「这一轮改了哪些文件」
      if (c.direct && c.t && !c.t.tg && ss.length === 1 && ss[0].tid) { c.t.tg = ss[0].tid; save(); }
      if (ss.length) {
        // 切「终端 → 对话」、换格子时：先把上次读到的画出来，不空白等后台（以前要空 2 秒左右）
        const mk = ss.map(x => x.tid).join('|') + (V.cut ? '+cut' : '');
        const memo = (this.msgMemo = this.msgMemo || new Map());
        if (!V.loaded && memo.has(mk)) { V.msgs = memo.get(mk); V.loaded = true; paint(); }
        try {
          // 每段对话只拉新增的部分（this.fetchMsgs），没变的段原样复用；读失败的段先用上次读到的
          const raw = (V.raw = V.raw || new Map());
          for (const k of [...raw.keys()]) if (!ss.some(s => s.tid === k)) raw.delete(k);   // 不再显示的段不留着
          const got = await Promise.all(ss.map(s => this.fetchMsgs(raw, s.tid).then(r => { if (s.term ? s.term === c.term?.id : s.tid === c.t.tg) V.compacts = r.compacts || 0; return r; })
            .catch(() => { const old = raw.get(s.tid); return { msgs: old?.msgs || [], ver: old?.ver || 0, miss: !old }; })));
          V.runs = await Runs.load(c.t.terms);
          // 刚用上次读到的（memo）秒开，这一轮却一段都没读到（后台一时没回）：先留着秒开的内容，别拿空的盖掉，下一轮再读
          const keepMemo = got.length && got.every(g => g.miss) && V.msgs.length && V.msgs === memo.get(mk);
          // 拼起来的结果只取决于这些：哪几段、各段内容版本、交棒标记、V.cut。都没变就不重拼（V.msgs 还是同一个数组，签名不变就不重画）
          const msk = JSON.stringify([mk, c.t.tg, ss.map(s => [s.a, s.term || '']), got.map(g => g.ver), (c.t.handoffs || []).map(x => [x.term, !!x.fresh, !!x.rewind])]);
          if (!keepMemo && (msk !== V.msk || !V.msgs.length)) {
            V.msk = msk;
            const all = got.map((g, i) => g.msgs.map(m => ({ ...m, agent: ss[i].a, foreign: ss[i].tid !== c.t.tg })));
            const merged = [];
            // 交棒以后，旧的那段对话要是还在别处接着聊（比如在另一个终端窗口里继续用），那些话不属于这个任务：只留交棒之前的
            for (let i = 0; i < all.length - 1; i++) {
              const nextT = all.slice(i + 1).find(x => x.length)?.[0]?.t;
              if (nextT) all[i] = all[i].filter(m => !m.t || m.t <= nextT);
            }
            all.forEach((ms, i) => { if (i && ms.length) merged.push({ role: 'divider', from: ss[i - 1].a, to: ss[i].a, t: ms[0].t, fresh: (c.t.handoffs || []).some(x => x.fresh && x.term === ss[i].term), rewind: (c.t.handoffs || []).some(x => x.rewind && x.term === ss[i].term) }); merged.push(...ms); });
            if (V.cut) merged.unshift({ role: 'older', rewind: (c.t.handoffs || []).some(x => x.rewind && ss.some(y => y.term === x.term)) });
            if (!this.sameList(merged, V.msgs)) V.msgs = merged;   // 内容一样（比如刚从 memo 画过）就不换数组
            if (merged.length) { memo.delete(mk); memo.set(mk, V.msgs); if (memo.size > 40) memo.delete(memo.keys().next().value); }
          }
        } catch (e) {}
        V.loaded = true;
        paint();
        // 读不到时也至少隔 5 秒再问；它刚做完一轮（在想 → 停了）的头 15 秒里每 2.5 秒问一次，产出的文件尽快出现
        const stc = c.term ? termStatus(c.term).cls : '';
        if (V.lastSt === 'run' && stc !== 'run') V.doneAt = Date.now();
        V.lastSt = stc;
        const gap = V.doneAt && Date.now() - V.doneAt < 15000 ? 2500 : TaskPage.cache[c.t.tg] ? 8000 : 5000;
        if (c.t.tg && Date.now() - V.lastLoad > gap) { V.lastLoad = Date.now(); TaskPage.load(c.t).then(() => paint()).catch(() => {}); }
      } else { V.loaded = true; V.msgs = []; paint(); }
    };
    const roundsOf = (msgs, d, pins) => {
      const rs = [];
      msgs.forEach(m => {
        if (m.role === 'user' || !rs.length) rs.push({ t: m.t, user: m.role === 'user' ? this.clean(m.text) : '', msgs: [] });
        rs[rs.length - 1].msgs.push(m);
      });
      rs.forEach((r, i) => {
        const t0 = r.t || 0, t1 = rs[i + 1]?.t ?? Infinity, inWin = x => (x || 0) >= t0 - 1 && (x || 0) < t1;
        r.kids = !!d && (d.children || []).some(k => inWin(k.t0));
        r.files = !!d && (d.outputs || []).some(f => (f.kind === 'write' || f.kind === 'edit') && inWin(f.t));
        r.pinned = r.msgs.some(m => pins.has(m.t));
        r.n = i + 1;
      });
      return rs;
    };
    const paint = force => {
      if (!box.isConnected || V.dead) return;
      const c = opts.ctx();
      const { t, term, a } = c;
      const d = t?.tg ? TaskPage.cache[t.tg] : null;
      V.d = d;
      const msgs = V.msgs.length ? V.msgs : d ? this.fromSteps(d) : [];
      const pkey = t?.key || c.newKey || (c.hub ? 'hub-new' : '');
      // 新开的对话：「新对话」名下的待发消息并到这段对话名下——并过去之后原处清空、同一条只留一份（以前每重画一次就多并一份，一排「发送中」）
      const merged = [...(this.pending[pkey] || [])];
      for (const k of [c.hub && t ? 'hub-new' : null, c.newKey && t && c.newKey !== pkey ? c.newKey : null]) {
        if (!k || !this.pending[k]?.length) continue;
        for (const x of this.pending[k]) if (!merged.some(y => y.text === x.text && Math.abs(y.t - x.t) < 1)) merged.push(x);
        this.pending[k] = [];
      }
      merged.sort((x, y) => (x.t || 0) - (y.t || 0));
      const nrm = s => this.clean(s).replace(/^\/plan\s+/, '').replace(/@(?=\/)/g, '').replace(/\s+/g, ' ');   // 路径前的 @ 和多余空格不算差别（! 命令里拖进来的文件带 @）
      const pend = merged.filter(x => !msgs.some(m => m.role === 'user' && (!m.t || !x.t || m.t >= x.t - 30) && nrm(m.text).includes(nrm(x.text).slice(0, 40))));   // 只认这句发出之后的消息（重复发同一句时不被旧消息顶掉）
      if (pkey) this.pending[pkey] = pend;
      const st = term ? termStatus(term) : null;
      const last = msgs[msgs.length - 1];
      // 它在问你选择题：钩子那边先知道（记录里要等回答完才写），记录里有也用
      const liveAsk = term?.alive && term.session_id && term.kind !== 'cx' ? S.live?.[term.session_id]?.ask : null;   // 程序模式的选择题在审批条里答（这张卡是按终端数字键的）
      const ask = liveAsk || (term?.alive && last?.role === 'assistant' && last.ask && !!last.ask.async === (term.kind === 'cx') ? last.ask : null);   // 异步提问只在程序模式画成卡（终端里 Codex 自己会显示）；程序模式的普通选择题在审批条里答
      const askT = liveAsk ? liveAsk.t : last?.t;
      const pins = new Set((t?.pins || []).map(p => p.t));
      // 挂着的「叫别家审」：每次刷新都去看一眼审完没有（以前只在重画时才取，第一次取时没审完就一直停在「在审…」）
      for (const r of t?.reviews || []) {
        const c = this.revCache[r.key];
        const rt = TM.get(r.key), rterm = rt && this.liveTerm(rt);
        const busy = !!rterm && termStatus(rterm).cls === 'run';
        (this.revBusy = this.revBusy || {})[r.key] = busy;
        // 审完 = 有回复、审的那家停下了、停下之后又取过一次（Codex 会先说一句「我会打开文件看看」，不能当成结论）
        const done = c?.msgs?.some(x => x.role === 'assistant' && x.text) && !busy && c.final;
        if (!done && (!c || Date.now() - c.at > 4000)) {
          const last = !busy;
          if (rt && !rt.tg) TM.link();
          if (rt?.tg) {
            this.revCache[r.key] = { msgs: c?.msgs || [], at: Date.now(), final: c?.final };
            api('/api/tasks/' + encodeURIComponent(rt.tg) + '/messages').then(x => { const n = x.messages || []; const changed = !this.sameList(n, c?.msgs || []); this.revCache[r.key] = { msgs: n, at: Date.now(), final: last }; if (changed) paint(); }).catch(() => {});
          }
        }
      }
      // 消息部分的签名：读到的对话只在 draw 里真有变化时才换 V.msgs 数组，所以记个版本号就够了，不用每次把全部消息过一遍；
      // 没有原文、用每步记录拼的（fromSteps，条数少）照旧逐条算
      if (V.msgs !== V.sigMsgs) { V.sigMsgs = V.msgs; V.msgVer = (V.msgVer || 0) + 1; }
      const msgSig = V.msgs.length ? V.msgVer : msgs.map(m => [m.role, (m.text || '').length, (m.shell || '').length, (m.tools || []).length, (m.asks || []).length, (m.blocked || []).length]);
      const nsig = JSON.stringify([msgSig, pend.map(x => x.text + (Date.now() / 1000 - x.t > 3 ? '+' : '') + (Date.now() / 1000 - x.t > 30 ? '+' : '')), st?.cls, st?.doing, term?.alive, term?.waiting?.cx, term?.waiting?.question, term?.cx_error, !!d, !!ask, V.filter,
        (d?.children || []).map(k => [k.status, (k.steps || []).length]), (d?.outputs || []).length, [...V.kidsOpen], [...pins], (t?.reviews || []).map(r => [r.key, (this.revCache[r.key]?.msgs || []).length, this.revCache[r.key]?.msgs?.slice(-1)[0]?.text?.length, this.revBusy?.[r.key]]),
        Overview.left?.(a), t?.quotaOk, Object.keys(this.asked).length, opts.sig?.(), Runs.sig(V.runs), [...Runs.open], V.compacts, t && Fresh.busy[t.key], t && TM.context(t)?.pct]);
      if (nsig === V.sig && !force) return;
      // 正按着鼠标（最多等 1.5 秒，在框外松开的也不会一直卡住）：先不重画，过一会儿再来
      if (V.pressAt && Date.now() - V.pressAt < 1500) { clearTimeout(V.pressT); V.pressT = setTimeout(() => paint(force), 200); return; }
      V.sig = nsig;
      const keep = !box._scrolled || box._bottom !== false;
      const st0 = box._st || 0;
      const act = { t, a, term, project: c.project || t?.project, hub: !!c.hub, direct: !!c.direct, paneId: c.paneId, reveal: c.reveal || (id => revealTerm(id)), repaint: f => { if (f) V.sig = ''; paint(true); }, msgs: () => V.msgs, d: () => V.d };
      const rounds = roundsOf(msgs, d, pins);
      let shown = msgs;
      if (V.filter !== 'all') {
        const keepR = rounds.filter(r => V.filter === 'kids' ? r.kids : V.filter === 'files' ? r.files : V.filter === 'pins' ? r.pinned : true);
        shown = V.filter === 'me' ? msgs.filter(m => m.role === 'user') : V.filter === 'pins' ? msgs.filter(m => pins.has(m.t)) : keepR.flatMap(r => r.msgs);
      }
      const placed = new Set();
      const items = this.list(shown, { act, showOld: () => { V.showOld = true; V.sig = ''; draw(); }, open: V.open, kidsOpen: V.kidsOpen, d, msgsAll: msgs, dAll: d, repaint: act.repaint, onFile: opts.onFile, runs: V.runs || [], placed });
      // 还没挂到哪一轮上的派活（它还在派，这一轮的回复还没写进记录）：放在最后
      const rest = (V.runs || []).filter(r => !placed.has(r.id) && (!msgs.length || r.t0 >= (msgs[msgs.length - 1].t || 0) - 1));
      if (V.filter === 'all' && rest.length) items.push(...Runs.cards(rest, { act, repaint: act.repaint, onFile: opts.onFile }));
      if (V.filter !== 'all' && !items.length) items.push(h('div', { class: 'hub-status off' }, '这一类还没有'));
      // 「发送中」：! 开头的是让它直接跑一条终端命令，记录里写成 <bash-input>，后端转成「! 命令」后就能对上、从这里消失；
      // 对不上的（不支持 ! 的 Agent）最多挂 5 分钟；其他的 30 秒还没对上也不再挂着
      const nowS = Date.now() / 1000;
      items.push(...pend.filter(x => nowS - x.t < (x.text.trim().startsWith('!') ? 300 : 30)).map(x => this.msg({ role: 'user', t: x.t, text: x.text, pending: true, shell: x.text.trim().startsWith('!') && nowS - x.t > 3 }, { act })));
      if (V.filter === 'all') {
        items.push(...(opts.extra?.() || []).filter(Boolean));
        if (ask) items.push(this.askCard(ask, term, act, askT));
        const sr = ask ? null : opts.status ? opts.status(term) : this.status(term, AGENTS[a]?.name);
        if (sr) items.push(sr);
        const qc = term?.alive ? this.quotaCard(act) : null;
        if (qc) items.push(qc);
        const fb = term?.alive ? Fresh.banner(act, V.compacts || 0) : null;   // 该换新对话了：原因写清楚 + 一键交接
        if (fb) items.push(fb);
        if (c.hub && term?.alive) Fresh.autoHub(act, V.compacts || 0);
        if (!msgs.length && !pend.length) {
          if (t?.tg && !d && !V.loaded) return;   // 还在读
          items.splice(0, items.length, ...(opts.empty ? [opts.empty(a, term)] : [h('div', { class: 'hub-hi sm' }, logoImg(a, 'logo xl'),
            h('b', {}, term?.alive ? `${AGENTS[a]?.name || '它'} 准备好了` : '还没有对话'),
            // 程序模式（cx）没有终端画面，窗格右上角也没有「终端」按钮：不提它
            h('p', {}, !term?.alive ? '它回复后几秒，这里会显示对话。' : term.kind === 'cx' ? '在下面的输入框说一句。它回复后，对话会显示在这里。' : '在下面的输入框说一句。它回复后，对话会显示在这里；想看原始命令行就点右上角「终端」。'))]));
        } else if (term && !term.alive) {
          items.push(h('div', { class: 'hub-status off' }, c.hub ? '总调度的终端已经关了，说一句话就会自动接上原来的对话' : '终端已经关了，在下面说一句就会接着这段对话聊'));
        } else if (!term && t?.tg && !c.hub) {
          items.push(h('div', { class: 'hub-status off' }, h('button', { class: 'btn-brand', onclick: () => resumeTask({ id: t.tg, dir: d?.dir || t.dir, title: t.title }, c.paneId) }, '在这里接着聊这个对话')));
        }
      }
      const grew = msgs.length > V.count; V.count = msgs.length;
      list.replaceChildren(...items);
      top.replaceChildren(...this.topBar(V, act, rounds, msgs, pins, paint, box, c));
      if (keep && V.filter === 'all') {
        const go = () => { box.scrollTo({ top: box.scrollHeight, behavior: 'instant' }); if (box.clientHeight && list.querySelector('.hub-m')) box._scrolled = true; };
        go(); requestAnimationFrame(go);
      } else { box.scrollTop = st0; if (grew && V.filter === 'all' && box._scrolled) newBtn.classList.add('on'); }
      if (V.q) this.highlight(V, list, false);
    };
    // 串行轮询：这一轮 draw 完了才排下一轮（以前不等，长对话读得慢时一轮叠一轮）
    const loop = async () => {
      if (V.dead) return;
      // 刚挂上时还没放进页面：50 毫秒后再看（以前直接等下一轮 3 秒，切回「对话」要空白好几秒）
      if (!box.isConnected && !V.loaded && (V.tries = (V.tries || 0) + 1) < 80) { V.timer = setTimeout(loop, 50); return; }
      if (box.isConnected && !document.hidden) { try { await draw(); } catch (e) {} }
      if (V.dead) return;
      clearTimeout(V.timer);
      const term = opts.ctx().term;
      V.timer = setTimeout(loop, document.hidden ? 6000 : term && termStatus(term).cls === 'run' ? 1200 : 3000);   // 它在干活时刷得快一点；看不见时慢下来
    };
    loop();
    box._chat = { V, paint, draw, focusFind: () => { const i = top.querySelector('.chat-find input'); i?.focus(); i?.select(); } };
    return { draw, paint: f => paint(f), dispose: () => { V.dead = true; clearTimeout(V.timer); }, V };
  },

  // 顶上一条：搜索、筛选、跳到第几轮、钉住的、换人接着做
  topBar(V, act, rounds, msgs, pins, paint, box, c) {
    if (!msgs.length) return [];
    const inp = h('input', { placeholder: '在对话里找…（⌘F）', value: V.q, spellcheck: 'false',
      oninput: e => { V.q = e.target.value; V.hit = -1; this.highlight(V, box.querySelector('.chat-list'), true); },
      onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); this.step(V, box.querySelector('.chat-list'), e.shiftKey ? -1 : 1); } if (e.key === 'Escape') { V.q = ''; e.target.value = ''; this.highlight(V, box.querySelector('.chat-list'), true); e.target.blur(); } } });
    const cnt = h('em', { class: 'chat-find-n' }, V.q ? (V.hits ? `${V.hit + 1}/${V.hits}` : '0') : '');
    const filters = [['all', '全部'], ['me', '只看我说的'], ['kids', '派了活的轮'], ['files', '改了文件的轮'], ['pins', `钉住的（${pins.size}）`]];
    const jump = h('select', { class: 'chat-jump', title: '跳到第几轮', onchange: e => { const tt = e.target.value; e.target.value = ''; if (V.filter !== 'all') { V.filter = 'all'; paint(true); } box.querySelector(`[data-t="${tt}"]`)?.scrollIntoView({ block: 'start' }); } },
      h('option', { value: '' }, `跳到…（共 ${rounds.filter(r => r.user).length} 轮）`),
      ...rounds.filter(r => r.user).slice(-80).reverse().map(r => h('option', { value: r.t }, `第 ${r.n} 轮 · ${TM.short(r.user.replace(/\s+/g, ' '), 26)}`)));
    return [
      h('label', { class: 'chat-find' }, icon('search'), inp, cnt),
      h('select', { class: 'chat-filter', title: '只看某一类', onchange: e => { V.filter = e.target.value; paint(true); if (V.filter === 'all') box.scrollTo({ top: box.scrollHeight, behavior: 'instant' }); else box.scrollTop = 0; } },
        ...filters.map(([v, n]) => h('option', { value: v, selected: V.filter === v }, n))),
      jump,
      h('span', { class: 'hub-sp' }),
      !act.hub && !act.direct && act.t && c.term?.alive ? h('button', { class: 'chat-top-b', title: '把这个任务交给另一家 Agent 接着做：自动带上前情摘要和改过的文件', onclick: e => this.handoffMenu(act, e.currentTarget, act.paneId) }, '换人接着做 ▾') : null,
    ];
  },
  highlight(V, list, jump) {
    try { CSS.highlights?.delete('chat-hit'); } catch (e) {}
    list.querySelectorAll('.hit-cur').forEach(x => x.classList.remove('hit-cur'));
    V.hitEls = [];
    const q = (V.q || '').trim().toLowerCase();
    const n = list.closest('.chat-pane')?.querySelector('.chat-find-n');
    if (!q) { V.hits = 0; if (n) n.textContent = ''; return; }
    const ranges = [];
    for (const el of list.querySelectorAll('.hub-m, .chat-handoff')) {
      if (!el.textContent.toLowerCase().includes(q)) continue;
      V.hitEls.push(el);
      const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (w.nextNode() && ranges.length < 400) {
        const tx = w.currentNode.data.toLowerCase();
        let i = tx.indexOf(q);
        while (i >= 0 && ranges.length < 400) { const r = new Range(); r.setStart(w.currentNode, i); r.setEnd(w.currentNode, i + q.length); ranges.push(r); i = tx.indexOf(q, i + q.length); }
      }
    }
    try { if (window.Highlight && CSS.highlights) CSS.highlights.set('chat-hit', new Highlight(...ranges)); } catch (e) {}
    V.hits = V.hitEls.length;
    if (jump) { V.hit = V.hits ? V.hits - 1 : -1; }   // 从最新的一条往回找
    if (V.hit >= V.hits) V.hit = V.hits - 1;
    const cur = V.hitEls[V.hit];
    if (cur) { cur.classList.add('hit-cur'); if (jump) cur.scrollIntoView({ block: 'center' }); }
    if (n) n.textContent = V.hits ? `${V.hit + 1}/${V.hits}` : '0';
  },
  step(V, list, dir) {
    if (!V.hits) return;
    V.hit = (V.hit + dir + V.hits) % V.hits;
    list.querySelectorAll('.hit-cur').forEach(x => x.classList.remove('hit-cur'));
    const cur = V.hitEls[V.hit];
    cur?.classList.add('hit-cur'); cur?.scrollIntoView({ block: 'center' });
    const n = list.closest('.chat-pane')?.querySelector('.chat-find-n');
    if (n) n.textContent = `${V.hit + 1}/${V.hits}`;
  },
  find() {
    const b = S.atHub || S.atDirect ? $('.hub-stream') : (() => { const w = W(); const f = w && frames.get(w.focus); return f?.querySelector('.chat-pane') || $('.chat-pane'); })();
    if (b?._chat) { b._chat.focusFind(); return true; }
    return false;
  },

  status(term, who) {
    const st = term ? termStatus(term) : null;
    if (st?.cls === 'run') return h('div', { class: 'hub-status run' }, h('i', { class: 'hub-dots' }, h('b'), h('b'), h('b')), (who || '它') + '在想 / 在做' + (st.doing ? '：' + st.doing : '…'),
      h('button', { class: 'chat-stop', title: '让它停下（等于按 Esc）', onclick: () => termApi(`/api/terms/${term.id}/input`, { text: '\x1b', enter: false }) }, '停下'));
    return null;
  },

  /* ---------- 任务格里的「对话」 ---------- */
  mount(body, pane, ctx, inst) {
    const box = h('div', { class: 'hub-stream' });
    body.replaceChildren(box);
    const ctl = this.attach(box, {
      ctx: () => {
        const p = W()?.panes[ctx.id];
        let termId = p?.kind === 'term' ? p.term : pane.term;
        const t = this.taskOfTerm(termId) || TM.get(pane.task);
        // 换过新对话的任务：格子还停在旧那段的话，自动切到新的那段
        if (t && p?.kind === 'term' && !p.group) {
          const lt = TM.liveTerms(t);
          if (lt.length < t.terms.length && !lt.includes(termId)) {
            termId = lt[lt.length - 1];
            p.term = termId; p.tabs = [...new Set([...(p.tabs || []).filter(x => lt.includes(x) || !t.terms.includes(x)), termId])];
            save(); setTimeout(() => { render(); Dispatch.render(); }, 0);
          }
        }
        const term = termId ? S.terms.find(x => x.id === termId) : this.liveTerm(t);
        return { t, term, a: term?.agent || t?.agents?.[0] || 'claude', project: t?.project, paneId: ctx.id };
      },
      onFile: path => app.openFile(path, { pane: TaskPage.stageId() }),
    });
    const k0 = (this.taskOfTerm(W()?.panes[ctx.id]?.term) || TM.get(pane.task))?.key;
    const kick = () => { ctl.V.sig = ''; ctl.paint(true); ctl.draw(); };
    if (k0) this.views.set(k0, kick);
    inst.refresh = () => { ctl.V.sig = ''; return ctl.draw(); };
    // 只摘自己登记的那个：收掉旧格子时，同一个任务可能已经有新格子登记上了，不能把新的摘掉
    inst.dispose = () => { ctl.dispose(); if (k0 && this.views.get(k0) === kick) this.views.delete(k0); };
  },
  // 发出去了：先在对话里显示出来（记录里出现后自动换成正式的）
  sent(taskKey, text) {
    taskKey = taskKey || 'hub-new';
    (this.pending[taskKey] = this.pending[taskKey] || []).push({ text, t: Date.now() / 1000 });
    this.views.get(taskKey)?.();
    // 总调度 / 日常聊天页：按下回车就先把你说的这句画出来（打字发进终端在后台进行，不让你等）
    if (S.atHub) Hub.ctl?.paint(true);
    if (S.atDirect) Direct.ctl?.paint(true);
  },
  unsent(taskKey, text) {
    taskKey = taskKey || 'hub-new';
    if (!this.pending[taskKey]) return;
    this.pending[taskKey] = this.pending[taskKey].filter(x => x.text !== text);
    this.views.get(taskKey)?.();
  },

  /* ================= 输入框：贴图、拖文件、@ 选文件、Enter 发 / ⌘Enter 立刻插话 ================= */
  // Claude Code 自带的「猜你下一句」：它回完后会给一句建议，这里显示在输入框里（空着时当提示文字），按 Tab 填进去；不额外花额度
  suggest(inp, getTerm) {
    const base = inp.placeholder;
    let cur = '', waits = 0;
    const apply = t => { cur = t; inp.placeholder = t ? t + '　　⇥ Tab 填进去' : base; inp.classList.toggle('has-sugg', !!t); };
    const tick = async () => {
      // 不在页面上：放进过又不在了 → 停；一直没放进来超过 20 秒（建好就被重画替换掉了，比如第一次打开任务时连画两遍）→ 也停，
      // 以前这种定时器永远不停，还拽着那个脱离页面的输入框
      if (!inp.isConnected) { if (inp._shown || ++waits > 8) clearInterval(timer); return; }
      waits = 0;
      if (document.hidden) return;   // 还没放进页面：等一下；放进过又不在了：停
      inp._shown = true;
      const term = getTerm();
      if (!term?.alive || term.agent !== 'claude' || termStatus(term).cls !== 'idle') { if (cur) apply(''); return; }
      try { const r = await api('/api/ws/suggest?term=' + encodeURIComponent(term.id)); if ((r.text || '') !== cur) apply(r.text || ''); } catch (e) {}
    };
    const timer = setInterval(tick, 2500);
    setTimeout(tick, 60);
    inp.addEventListener('keydown', e => {
      if (e.key !== 'Tab' || e.shiftKey || !cur || inp._ac?.open) return;
      const v = inp.value;
      if (v && !cur.startsWith(v)) return;   // 打的字和建议对不上：Tab 不管
      e.preventDefault(); e.stopImmediatePropagation();
      inp.value = cur; inp.setSelectionRange(cur.length, cur.length); inp.dispatchEvent(new Event('input'));
    }, true);
  },
  wireInput(inp, getProject, getAgent) {
    const ins = text => { const s = inp.selectionStart ?? inp.value.length; inp.value = inp.value.slice(0, s) + text + inp.value.slice(inp.selectionEnd ?? s); inp.setSelectionRange(s + text.length, s + text.length); inp.focus(); inp.dispatchEvent(new Event('input')); };
    const up = async files => {
      const pj = getProject();
      if (!pj) { toast('先进一个项目再贴文件', 'err'); return; }
      for (const f of files) {
        if (f.size > 25e6) { toast(`「${f.name}」太大了（${Math.round(f.size / 1e6)}MB）：大文件请放进项目文件夹，再用 @ 选它`, 'err'); continue; }
        const tag = `［正在放进项目：${f.name || '截图'}…］`;
        ins(tag);
        try {
          const b64 = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1] || ''); r.onerror = no; r.readAsDataURL(f); });
          const ext = (f.type.split('/')[1] || 'bin').replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '');
          const r = await api('/api/ws/attach', { project: pj, name: f.name && f.name !== 'image.png' ? f.name : '截图.' + ext, b64 });
          inp.value = inp.value.replace(tag, '@' + r.path + ' ');
        } catch (e) { inp.value = inp.value.replace(tag, ''); toast('没放进去：' + e.message, 'err'); }
        inp.dispatchEvent(new Event('input'));
      }
    };
    inp.addEventListener('paste', e => {
      const files = [...(e.clipboardData?.items || [])].filter(x => x.kind === 'file').map(x => x.getAsFile()).filter(Boolean);
      if (files.length) { e.preventDefault(); up(files); }
    });
    inp.addEventListener('dragover', e => e.preventDefault());
    inp.addEventListener('drop', e => {
      const p = e.dataTransfer.getData('text/x-agent-path');
      if (p) { e.preventDefault(); e.stopPropagation(); ins('@' + p + ' '); return; }
      const files = [...(e.dataTransfer.files || [])];
      if (files.length) { e.preventDefault(); e.stopPropagation(); up(files); }
    });
    // @ 选文件 / 项目
    const ac = { open: false, items: [], i: 0, el: null, from: 0, seq: 0 };
    inp._ac = ac;
    const close = () => { ac.open = false; ac.el?.remove(); ac.el = null; };
    const pick = it => {
      if (it.slash) { inp.value = it.slash + inp.value.slice(inp.selectionStart).replace(/^\S*/, ''); const c = it.slash.length; inp.setSelectionRange(c, c); close(); inp.focus(); inp.dispatchEvent(new Event('input')); return; }
      const s = inp.selectionStart; inp.value = inp.value.slice(0, ac.from) + '@' + it.path + ' ' + inp.value.slice(s); const c = ac.from + it.path.length + 2; inp.setSelectionRange(c, c); close(); inp.focus(); inp.dispatchEvent(new Event('input')); };
    const show = () => {
      ac.el?.remove();
      if (!ac.items.length) { ac.el = null; return; }
      const r = inp.getBoundingClientRect();
      if (ac.items[0]?.slash) {   // 「/」命令
        ac.el = h('div', { class: 'chat-ac slash', style: { left: r.left + 'px', bottom: (innerHeight - r.top + 6) + 'px', width: Math.min(560, r.width) + 'px' } },
          h('div', { class: 'chat-menu-h' }, `${AGENTS[getAgent?.()]?.name || ''} 的命令（↑↓ 选，↵ 填进去，Esc 关）`),
          ...ac.items.map((it, i) => h('button', { class: i === ac.i ? 'on' : '', onmousedown: e => { e.preventDefault(); pick(it); } }, h('b', {}, it.name), h('em', {}, it.desc))));
        document.body.append(ac.el);
        return;
      }
      ac.el = h('div', { class: 'chat-ac', style: { left: r.left + 'px', bottom: (innerHeight - r.top + 6) + 'px', width: Math.min(520, r.width) + 'px' } },
        h('div', { class: 'chat-menu-h' }, '选一个文件或项目（↑↓ 选，↵ 确定，Esc 关）'),
        ...ac.items.map((it, i) => h('button', { class: i === ac.i ? 'on' : '', onmousedown: e => { e.preventDefault(); pick(it); } }, h('span', { class: 'f-ic' }, it.proj ? '📁' : Viewers.iconFor(it.path)), h('b', {}, it.name), h('em', {}, it.proj ? '项目' : relRoot(dirOf(it.path))))));
      document.body.append(ac.el);
    };
    const query = async () => {
      const s = inp.selectionStart, before = inp.value.slice(0, s);
      const sl = getAgent && before.match(/^\/([\w-]*)$/);
      if (sl) { ac.items = PERM.slashItems(getAgent(), sl[1]); ac.open = !!ac.items.length; ac.i = 0; ac.from = 0; if (ac.open) show(); else close(); return; }
      const m = before.match(/(?:^|\s)@([^\s@]*)$/);
      if (!m) { close(); return; }
      ac.open = true; ac.from = s - m[1].length - 1; ac.i = 0;
      const q = m[1].trim(), pj = getProject(), seq = ++ac.seq;
      let items = [];
      const projs = S.projects.filter(p => !p.parent && (!q || p.name.toLowerCase().includes(q.toLowerCase()))).slice(0, isHub(pj) ? 6 : 0).map(p => ({ path: p.path, name: p.name, proj: true }));
      if (q) { try { items = (await api('/api/ws/search?q=' + encodeURIComponent(q) + (pj && !isHub(pj) ? '&project=' + encodeURIComponent(pj) : ''))).results || []; } catch (e) {} }
      else items = (S.pinfo?.[pj]?.agent_outputs || S.pinfo?.[pj]?.recent || []).filter(f => f.path && f.exists !== false).slice(0, 8);
      if (seq !== ac.seq) return;
      ac.items = [...projs, ...items.filter(f => !/\/\.claude\/worktrees\/|\/\.git\/|\/node_modules\//.test(f.path) && !(typeof NOISE !== 'undefined' && NOISE.test(f.path))).slice(0, 10).map(f => ({ path: f.path, name: f.name || base(f.path) }))];
      show();
    };
    inp.addEventListener('input', () => { clearTimeout(ac.tm); ac.tm = setTimeout(query, 120); });
    inp.addEventListener('keydown', e => {
      if (!ac.open || !ac.items.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); ac.i = (ac.i + (e.key === 'ArrowDown' ? 1 : -1) + ac.items.length) % ac.items.length; show(); }
      else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); e.stopImmediatePropagation(); pick(ac.items[ac.i]); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); }
    }, true);
    inp.addEventListener('blur', () => setTimeout(close, 150));
  },
};

// 它停下后把排着的话发出去
setInterval(() => { try { Chat.flush(); } catch (e) {} }, 600);   // 排队的话：它一停下就尽快发出

// 划选回复里的一段字：就地出现「追问这段 / 存进大脑」
document.addEventListener('mouseup', e => {
  setTimeout(() => {
    $('.chat-selbtn')?.remove();
    const sel = getSelection();
    const txt = sel && !sel.isCollapsed ? sel.toString().trim() : '';
    if (!txt || txt.length < 2) return;
    const node = sel.anchorNode?.parentElement?.closest('.hub-md, .hub-bub');
    const pane = node?.closest('.chat-pane');
    if (!node || !pane?._chat) return;
    const r = sel.getRangeAt(0).getBoundingClientRect();
    const isHubPane = pane.closest('.hub-page');
    const t = isHubPane ? Hub.hub() : Chat.taskOfTerm(W()?.panes[pane.closest('.pane')?.dataset.id]?.term);
    const act = { t, hub: !!isHubPane, project: t?.project || HUB() };
    const b = h('div', { class: 'chat-selbtn', style: { left: Math.max(8, r.left + r.width / 2 - 90) + 'px', top: Math.max(8, r.top - 40) + 'px' }, onmousedown: ev => ev.preventDefault() },
      h('button', { onclick: () => { b.remove(); Chat.quote(txt, act); } }, '追问这段'),
      h('button', { onclick: () => { b.remove(); Chat.copy(txt); } }, '复制'),
      t && !isHubPane ? h('button', { onclick: ev => { Chat.toBrain(txt, act, ev.currentTarget); b.remove(); } }, '存进大脑') : null);
    document.body.append(b);
  }, 10);
});
document.addEventListener('mousedown', e => { if (!e.target.closest?.('.chat-selbtn')) $('.chat-selbtn')?.remove(); });

// 点系统通知：直接跳到那个任务（编号是终端 id 或 ctx-<任务 key>）
window.Notif = {
  open(id) {
    setMode('work', true);
    const key = id.startsWith('ctx-') ? id.slice(4) : Chat.taskOfTerm(id)?.key;
    if (key) Chat.goTask(key);
  },
};
