/* Volvox · 手机页：看各家在干什么、批准操作、给闲着的对话发一句话。每 3 秒刷新一次。
 * 审批选项的中文用电脑上同一份 perm.js（PERM.label），按钮顺序 / 高风险只给「这一次」也和电脑上一致。 */
'use strict';
function $(s) { return document.querySelector(s); }
function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) e.append(k.nodeType ? k : String(k));
  return e;
}
const P = (() => { try { return typeof PERM !== 'undefined' ? PERM : null; } catch (e) { return null; } })();
const STATE = { run: '在干活', wait: '等你批准', idle: '闲着', done: '已结束' };
const LETTER = { claude: 'C', codex: 'X', gemini: 'G', grokbuild: 'K' };
// 和电脑上 app.js 的 DANGER 一致：高风险操作只给「允许这一次 / 拒绝」
const DANGER = /\b(rm|rmdir|sudo|chmod|chown|mv|dd|mkfs|kill|pkill|killall|git\s+(push|reset|clean)|curl[^|]*\|\s*(ba)?sh|drop\s+table|truncate)\b|>\s*\/|删除|覆盖/i;
const RANK = { yes: 0, clear: 1, session: 2, auto: 3, always: 4, feedback: 5, no: 6 };

let terms = [], openId = null, busy = false, waitSig = '', listSig = '';
const msgCache = {};

function toast(text, err) {
  const t = $('#toast');
  t.textContent = text; t.className = 'toast on' + (err ? ' err' : '');
  clearTimeout(toast._t); toast._t = setTimeout(() => { t.className = 'toast'; }, 2600);
}
async function call(path, body) {
  const r = await fetch(path, body === undefined ? { cache: 'no-store' }
    : { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || ('出错了（' + r.status + '）'));
  return d;
}
const badge = t => el('span', { class: 'ag ' + t.agent }, LETTER[t.agent] || '?');
const isPlan = w => P ? P.isPlan(w) : !!w && (w.kind === 'grokplan' || /^Would you like to proceed\?|Implement this plan|plan approval/i.test(w.question || ''));
const label = (raw, plan) => {
  if (P) { try { return P.label(raw, plan); } catch (e) {} }
  const s = String(raw || '');
  return /^No\b|cancel/i.test(s) ? { text: '拒绝', kind: 'no' } : /^Yes\b/i.test(s) ? { text: '允许', kind: 'yes' } : { text: s.slice(0, 40), kind: 'yes' };
};
function waitQ(t) {
  const q = t.waiting?.question || '', name = t.name;
  if (t.waiting?.blocked) return `${name} 这一步被自动判断拦下了，要你决定：${t.waiting.blocked}`;
  if (/create|write|edit|make this edit|Allow (Edit|Write)|apply/i.test(q)) return `${name} 要改文件，等你批准`;
  if (/run|command|proceed|execution|Bash/i.test(q)) return `${name} 要跑一条命令，等你批准`;
  return q || `${name} 要做一步操作，等你批准`;
}

/* ---------- 等你批准 ---------- */
function choices(t) {
  const w = t.waiting, plan = isPlan(w), danger = DANGER.test(w.hint || '');
  const items = (w.options || []).map((o, i) => ({ o, i, L: o.kind ? { text: o.label, kind: o.kind } : label(o.label, plan) }))   // Codex 程序模式：选项自带类别
    .filter(x => x.L.kind !== 'hide' && !(danger && ['always', 'session', 'auto'].includes(x.L.kind)))
    .sort((a, b) => (RANK[a.L.kind] ?? 9) - (RANK[b.L.kind] ?? 9) || a.i - b.i);
  if (!plan && !items.some(x => x.L.kind === 'feedback')) {
    const no = items.find(x => x.L.kind === 'no' && /^No\b|^拒绝/.test(x.o.label + ''));
    if (no) items.splice(items.indexOf(no), 0, { o: no.o, i: no.i, L: { text: '不行，我说下怎么改', kind: 'feedback' } });
  }
  return { items, plan, danger };
}
async function answer(t, i, L, card) {
  let text = '';
  // 高风险操作：点「允许」类按钮要二次确认（手机上不会像电脑那样弹详细对话框，至少让人再看一眼命令）
  if (L.kind !== 'no' && L.kind !== 'feedback' && DANGER.test(t.waiting?.hint || '') && !confirm('⚠ 这是高风险操作（可能删文件、覆盖改动或改系统）：\n\n' + (t.waiting.hint || '').slice(0, 300) + '\n\n真的要允许吗？')) return;
  if (L.kind === 'feedback') {
    text = (prompt('说说要怎么改（会在选完后发给它）') || '').trim();
    if (!text) return;
  }
  card.querySelectorAll('button').forEach(b => { b.disabled = true; });
  try {
    await call('api/approve', { term: t.id, question: t.waiting.question, options: t.waiting.options, index: i, text });
    toast('好了：已选「' + L.text + '」');
  } catch (e) { toast(e.message, true); }
  waitSig = ''; setTimeout(refresh, 600);
}
function renderWaits(list) {
  const sig = JSON.stringify(list.map(t => [t.id, t.waiting]));
  if (sig === waitSig) return;
  waitSig = sig;
  const box = $('#waits');
  if (!list.length) { box.replaceChildren(); return; }
  box.replaceChildren(el('h2', {}, '等你批准'), ...list.map(t => {
    const w = t.waiting, card = el('div', { class: 'card wait' });
    const who = el('div', { class: 'who' }, badge(t), el('b', {}, t.name), el('span', { class: 'proj' }, t.project + (t.title ? ' · ' + t.title : '')));
    if (w.setup) {
      card.append(who, el('div', { class: 'q' }, t.name + ' 第一次在这个文件夹启动，问了一个设置问题'), w.hint || w.question ? el('code', {}, w.hint || w.question) : null,
        el('div', { class: 'note' }, '这类问题 Volvox 不替你选：请在电脑上的终端里选。'));
      return card;
    }
    const { items, plan, danger } = choices(t);
    const cmd = w.hint || '';
    card.append(who,
      el('div', { class: 'q' }, plan ? `${t.name} 的方案写好了，照这个做吗？` : danger && !w.blocked ? '⚠ 高风险操作，等你批准' : (danger ? '⚠ ' : '') + waitQ(t)),
      !plan && cmd ? el('code', {}, cmd) : null,
      items.length ? el('div', { class: 'acts' }, ...items.map(({ i, L }, k) => el('button', {
        class: (L.kind === 'yes' && k === 0 ? 'pri' : '') + (L.kind === 'no' ? ' no' : ''), onclick: () => answer(t, i, L, card) }, L.text)))
        : el('div', { class: 'note' }, '读不出选项：请在电脑上的终端里选。'));
    return card;
  }));
}

/* ---------- 对话列表 ---------- */
function msgView(id) {
  const d = msgCache[id];
  if (!d) return [el('div', { class: 'note' }, '在读最近几条…')];
  if (!d.messages?.length) return [el('div', { class: 'note' }, d.note || '还没有消息')];
  return d.messages.map(m => el('div', { class: 'm ' + m.role }, el('span', { class: 'r' }, m.role === 'user' ? '你' : '它'), m.text));
}
async function loadMsgs(id) {
  try { msgCache[id] = await call('api/messages?term=' + encodeURIComponent(id)); }
  catch (e) { msgCache[id] = { messages: [], note: '读不到：' + e.message }; }
  const box = document.querySelector(`.card[data-id="${CSS.escape(id)}"] .msgs`);
  if (box) box.replaceChildren(...msgView(id));
}
function renderList() {
  const sig = JSON.stringify([openId, $('#to').value, terms.map(t => [t.id, t.state, t.title, t.project])]);
  if (sig === listSig) return;
  listSig = sig;
  const box = $('#list');
  if (!terms.length) { box.replaceChildren(el('div', { class: 'empty' }, '现在没有开着的对话。')); return; }
  box.replaceChildren(...terms.map(t => {
    const card = el('div', { class: 'card' + (t.id === openId ? ' open' : '') + (t.id === $('#to').value ? ' sel' : ''), 'data-id': t.id },
      el('div', { class: 'row', onclick: () => toggle(t.id) }, badge(t),
        el('div', { class: 'main' }, el('div', { class: 'who' }, el('b', {}, t.name), el('span', { class: 'proj' }, t.project)), el('div', { class: 't' }, t.title || '（没有标题）')),
        el('span', { class: 'chip ' + t.state }, STATE[t.state])),
      el('div', { class: 'msgs' }, ...(t.id === openId ? msgView(t.id) : [])));
    return card;
  }));
}
function toggle(id) {
  openId = openId === id ? null : id;
  const t = terms.find(x => x.id === id);
  if (openId && t?.state !== 'done') $('#to').value = id;
  listSig = ''; renderList();
  if (openId) loadMsgs(openId);
}
function renderTo() {
  const sel = $('#to'), keep = sel.value;
  const live = terms.filter(t => t.state !== 'done');
  const sig = JSON.stringify(live.map(t => [t.id, t.state, t.title]));
  if (sel._sig !== sig) {
    sel._sig = sig;
    sel.replaceChildren(...(live.length ? live.map(t => el('option', { value: t.id }, `${t.name} · ${t.title || t.project}（${STATE[t.state]}）`))
      : [el('option', { value: '' }, '没有开着的对话')]));
    if (live.some(t => t.id === keep)) sel.value = keep;
  }
  const t = terms.find(x => x.id === sel.value);
  $('#send').disabled = !t || t.state !== 'idle';
  $('#send').textContent = !t ? '发送' : t.state === 'idle' ? '发送' : t.state === 'run' ? '在干活' : t.state === 'wait' ? '等批准' : '已结束';
}

/* ---------- 刷新 ---------- */
async function refresh() {
  if (busy) return;
  busy = true;
  try {
    const d = await call('api/state');
    terms = d.terms || [];
    $('#banner').className = 'banner';
    const n = s => terms.filter(t => t.state === s).length;
    $('#sum').textContent = [n('wait') ? n('wait') + ' 个等你批准' : '', n('run') ? n('run') + ' 个在干活' : '', n('idle') ? n('idle') + ' 个闲着' : ''].filter(Boolean).join(' · ') || '都没在干活';
    renderWaits(terms.filter(t => t.state === 'wait'));
    renderTo();
    renderList();
    if (openId && terms.some(t => t.id === openId)) loadMsgs(openId);
  } catch (e) {
    const b = $('#banner');
    b.textContent = /需要正确的链接|关闭/.test(e.message) ? e.message + '。手机访问可能已经关掉或换了链接，请在电脑上 Volvox 设置里重新扫码。'
      : '连不上电脑：手机和 Mac 要在同一个 Wi-Fi，并且 Volvox 设置里「手机」开关开着。';
    b.className = 'banner on';
    $('#sum').textContent = '没连上';
  } finally { busy = false; }
}
$('#to').addEventListener('change', () => { listSig = ''; renderTo(); renderList(); });
$('#send').addEventListener('click', async () => {
  const id = $('#to').value, text = $('#text').value.trim();
  if (!id) return toast('先选一个对话', true);
  if (!text) return toast('先写点什么', true);
  $('#send').disabled = true;
  try {
    await call('api/send', { term: id, text });
    $('#text').value = '';
    toast('发出去了');
    openId = id; listSig = '';
  } catch (e) { toast(e.message, true); }
  setTimeout(refresh, 800);
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
(function loop() { if (!document.hidden) refresh(); setTimeout(loop, 3000); })();
