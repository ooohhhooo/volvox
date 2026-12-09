/* Volvox · 主程序
 * 布局：每个项目一棵「格子树」（左右/上下分割），格子里放终端或查看器。
 * 状态存到后台（/api/ws/state），开机打开就是上次的样子。
 * 终端跑在独立的守护进程（127.0.0.1:8791），这里只是接上去看和打字。
 *
 * app.js 太长，2026-12-07 按功能拆成 7 个文件，app.html 里按这个顺序加载（顺序不能换）：
 *   app.js（常量、图标、小工具、状态）→ app-panes.js → app-term.js → app-side.js → app-dispatch.js → app-shell.js → app-boot.js
 * 它们共用一个全局空间：函数、常量照旧直接互相调用。注意：加载时就执行的代码（顶层语句、常量初始值）只能用
 * 前面文件里的名字；函数里面用到后面文件的名字没关系（调用时都加载完了）。boot() 在 app-boot.js 最后。
 */
'use strict';

const TERM_PORT = /^\d+$/.test(window.TERM_PORT || '') ? window.TERM_PORT : '8791';   // 后台填进页面的（测试时另开一套，不碰正在用的那个）
const TERM_HTTP = 'http://127.0.0.1:' + TERM_PORT;
const TERM_WS = 'ws://127.0.0.1:' + TERM_PORT;
const AGENTS = {
  claude: { name: 'Claude', logo: '/assets/agent-claude.png', color: 'var(--claude)' },
  codex: { name: 'Codex', logo: '/assets/agent-codex.png', color: 'var(--codex)' },
  gemini: { name: 'Gemini', logo: '/assets/agent-gemini.svg', color: 'var(--gemini)' },
  grok: { name: 'Grok Bot', logo: '/assets/agent-grok.png', color: 'var(--grok)' },
  grokbuild: { name: 'Grok Build', logo: '/assets/agent-grok.png', color: 'var(--grok)' },
  chatcut: { name: 'ChatCut', logo: '/assets/agent-chatcut.png', color: 'var(--chatcut)' },
  doubao: { name: '豆包语音', logo: '/assets/agent-doubao.svg', color: 'var(--doubao)' },
  shell: { name: '终端', logo: null, color: 'var(--tx2)' },
};
// 终端 → 后台整理出来的任务编号（Claude 是 claude:<会话>，Grok Build 是 grokbuild:<会话>）
const tidOf = term => term?.session_id ? ({ codex: 'codex:', gemini: 'gemini:', grokbuild: 'grokbuild:' }[term.agent] || 'claude:') + term.session_id : (TERM_TID[term?.id] || '');
/* Codex / Gemini 开终端时没有会话编号：问后台它对应哪段对话（后台记下来，问到一次就不变） */
const TERM_TID = {}, TERM_TID_ASKED = {};
function resolveTermTid(term) {
  if (!term?.id || term.session_id || TERM_TID[term.id] || !['codex', 'gemini'].includes(term.agent)) return;
  // 结束一天以上的旧终端不问（找不到的）；问不到就越隔越久：3 秒、6 秒、12 秒…最长 1 分钟（以前固定 3 秒，几十个旧任务一起问把后台拖死）
  if (!term.alive && Date.now() / 1000 - (term.created || 0) > 86400) return;
  const a = TERM_TID_ASKED[term.id] || { at: 0, n: 0 };
  if (Date.now() - a.at < Math.min(60000, 3000 * 2 ** a.n)) return;
  TERM_TID_ASKED[term.id] = { at: Date.now(), n: a.n + 1 };
  api('/api/ws/termsession?term=' + encodeURIComponent(term.id)).then(r => {
    if (!r.tid) return;
    TERM_TID[term.id] = r.tid;
    for (const t of Object.values(S.local || {})) if (!t.tg && (t.terms || []).includes(term.id)) { t.tg = r.tid; save(); }
  }).catch(() => {});
}
// 能派活的 Agent（Grok Build 要终端守护进程支持；装了才出现）
const WORKERS = () => ['claude', 'codex', 'gemini', ...(S.termFeatures?.includes('grokbuild') && S.setup?.agents?.grokbuild?.installed ? ['grokbuild'] : [])];
const TYPE_NAME = { video: '视频', post: '图文', software: '软件', data: '数据', research: '调研', library: '其他' };

/* ---------------- 线框图标（不用 emoji） ---------------- */
const ICONS = {
  splitH: '<path d="M3 4h18v16H3z"/><path d="M12 4v16"/>',
  splitV: '<path d="M3 4h18v16H3z"/><path d="M3 12h18"/>',
  max: '<path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  folder: '<path d="M3 5h7l2 2.5h9V20H3z"/><path d="M3 10.5h18"/>',
  search: '<path d="M6 3h7l3 3v7l-3 3H6l-3-3V6z"/><path d="M15.5 15.5L21 21"/>',
  pin: '<path d="M9 3h6l-1 6 3 3.5H7L10 9z"/><path d="M12 12.5V21"/>',
  reveal: '<path d="M14 3h7v7M21 3l-9 9"/><path d="M19 14v7H3V5h7"/>',
  video: '<path d="M3 5h18v14H3z"/><path d="M10 9v6l5-3z"/>',
  image: '<path d="M3 4h18v16H3z"/><path d="M7.5 8h3v3h-3z"/><path d="M21 15l-5-5L6 20"/>',
  gallery: '<path d="M3 3h7.5v7.5H3zM13.5 3H21v7.5h-7.5zM3 13.5h7.5V21H3zM13.5 13.5H21V21h-7.5z"/>',
  doc: '<path d="M6 3h8.5L19 7.5V21H6z"/><path d="M14 3v5h5M9 13h7M9 17h4.5"/>',
  code: '<path d="M9 7l-5 5 5 5M15 7l5 5-5 5"/>',
  web: '<path d="M7 3h10l4 4v10l-4 4H7l-4-4V7z"/><path d="M3 12h18M12 3L8.5 7.5v9L12 21M12 3l3.5 4.5v9L12 21"/>',
  table: '<path d="M3 4h18v16H3z"/><path d="M3 10h18M3 15h18M9 4v16"/>',
  audio: '<path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2"/>',
  pdf: '<path d="M6 3h8.5L19 7.5V21H6z"/><path d="M14 3v5h5M9 16h6"/>',
  overview: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/>',
  text: '<path d="M5 6h14M5 10h14M5 14h10M5 18h7"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  plugin: '<path d="M9 3v4M15 3v4M7 7h10v5l-3 4h-4l-3-4z"/><path d="M12 16v5"/>',
  term: '<path d="M3 4h18v16H3z"/><path d="M7 9l3 3-3 3M12 15h5"/>',
  stop: '<path d="M6 6h12v12H6z"/>',
  chat: '<path d="M3 4h18v12h-8l-5 4v-4H3z"/><path d="M7 9h10M7 12h6"/>',
  mic: '<path d="M9 3h6v10l-3 2-3-2z"/><path d="M5.5 11v2l3.5 4h6l3.5-4v-2M12 17v4M8.5 21h7"/>',
  headset: '<path d="M4 15V9l3-5h10l3 5v6"/><path d="M4 14h4v7H4zM16 14h4v7h-4z"/>',
  schedule: '<path d="M11 19H3V6h15v4.5"/><path d="M7 3v4M14 3v4M3 10h15"/><path d="M15.5 12.5h4l2 2v4l-2 2h-4l-2-2v-4z"/><path d="M17.5 14.5v2.2l1.4 1"/>',
  power: '<path d="M12 3v8"/><path d="M7 6.5L4.5 9.5v6L8 19.5h8l3.5-4v-6L17 6.5"/>',
  play: '<path d="M7 4.5v15l12.5-7.5z" fill="currentColor" stroke="none"/>',
  pause: '<path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor" stroke="none"/>',
  // 对话里的表情符号换成这套线条图标（Chat.emojify）
  chart: '<path d="M3 21h18"/><path d="M6 17v-6h3v6M11 17V5h3v12M16 17V9h3v8"/>',
  trend: '<path d="M3 17l6-6 4 3 8-8"/><path d="M15 6h6v6"/>',
  trendDown: '<path d="M3 7l6 6 4-3 8 8"/><path d="M15 18h6v-6"/>',
  film: '<path d="M3 9h18v11H3z"/><path d="M3 9l2-5h14l2 5"/><path d="M9 4L7 9M14 4l-2 5M19 4l-2 5M10 13l4 2-4 2z"/>',
  check: '<path d="M4 12.5l5 5L20 6"/>',
  checkBox: '<path d="M4 4h16v16H4z"/><path d="M8 12l3 3 5-6"/>',
  warn: '<path d="M12 3l10 18H2z"/><path d="M12 9v6M12 17.5v1.5"/>',
  fire: '<path d="M12 21H7.5L5 15.5 8 9l2 3 2-9 4.5 6 1.5-2 2.5 8.5L17 21z"/><path d="M12 21l-2-3 2-4 2 4z"/>',
  bulb: '<path d="M8 15l-2.5-4.5V6.5L9 3h6l3.5 3.5v4L16 15z"/><path d="M9 18h6M10 21h4M10 11l2 2 2-2"/>',
  rocket: '<path d="M9 12l3-6 8.5-2.5L18 12l-6 3z"/><path d="M9 12l-5 1 2 2.5M12 15l-1 5 2.5-2"/><path d="M14.5 8h2v2h-2z"/>',
  wrench: '<path d="M15 3l-3 3v4l-8 8 2 2 8-8h4l3-3-2-2-2 2-2-2 2-2z"/>',
  gear: '<path d="M10 2.5h4l.8 2.7 2.6-1.1 2.8 2.8-1.1 2.6 2.4.8v4l-2.4.8 1.1 2.6-2.8 2.8-2.6-1.1-.8 2.4h-4l-.8-2.4-2.6 1.1-2.8-2.8 1.1-2.6-2.4-.8v-4l2.4-.8-1.1-2.6 2.8-2.8 2.6 1.1z"/><path d="M10 9.5h4l1.5 2.5-1.5 2.5h-4L8.5 12z"/>',
  link: '<path d="M10 14l-1.5 1.5H6L3.5 13v-2.5L8 6h2.5L13 8.5"/><path d="M14 10l1.5-1.5H18l2.5 2.5v2.5L16 18h-2.5L11 15.5"/><path d="M9 15l6-6"/>',
  lock: '<path d="M5 11h14v10H5z"/><path d="M8 11V6l2-2.5h4L16 6v5"/><path d="M12 15v2"/>',
  unlock: '<path d="M5 11h14v10H5z"/><path d="M8 11V6l2-2.5h4L16 6"/>',
  key: '<path d="M4 13l2-2h4l2 2v4l-2 2H6l-2-2z"/><path d="M11 11l9-8M16 7l2.5 2.5M14 9l2 2"/>',
  user: '<path d="M9 3h6l2 3v3l-2 3H9L7 9V6z"/><path d="M4 21v-3l4-4h8l4 4v3"/>',
  users: '<path d="M6.5 4h5L13 6.5V9l-1.5 2.5h-5L5 9V6.5z"/><path d="M2 20v-3l3-3h7.5l3 3v3"/><path d="M15.5 4.5h2L19 7v2l-1.5 2.5h-2M18.5 14.5l3 3V20"/>',
  star: '<path d="M12 3l2.6 5.6 6 .7-4.5 4.1 1.2 6-5.3-3-5.3 3 1.2-6L3.4 9.3l6-.7z"/>',
  target: '<path d="M7 3h10l4 4v10l-4 4H7l-4-4V7z"/><path d="M10 8h4l2 2v4l-2 2h-4l-2-2v-4z"/><path d="M12 11.5v1"/>',
  box: '<path d="M12 3l8.5 4.5v9L12 21l-8.5-4.5v-9z"/><path d="M3.5 7.5L12 12l8.5-4.5M12 12v9"/>',
  brain: '<path d="M12 4.5L9 3 5.5 5v3.5L3.5 11v3.5L6 17v2.5L9.5 21l2.5-1.5z"/><path d="M12 4.5L15 3l3.5 2v3.5l2 2.5v3.5L18 17v2.5L14.5 21 12 19.5"/><path d="M12 4.5v15"/>',
  robot: '<path d="M4.5 8h15v11h-15z"/><path d="M12 4v4M9 12v2M15 12v2M9.5 16.5h5M10.5 2.5h3V4h-3z"/>',
  money: '<path d="M3 6h18v12H3z"/><path d="M10 9.5h4l1.5 2.5-1.5 2.5h-4L8.5 12z"/><path d="M6 9v6M18 9v6"/>',
  calendar: '<path d="M3.5 5h17v15.5h-17z"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
  clock: '<path d="M7 3h10l4 4v10l-4 4H7l-4-4V7z"/><path d="M12 7v5l3 2"/>',
  hourglass: '<path d="M6 3h12M6 21h12M7 3v4l5 5-5 5v4M17 3v4l-5 5 5 5v4"/>',
  megaphone: '<path d="M4 10v4h3l9 5V5L7 10z"/><path d="M7 14l1.5 5h3l-1.2-4"/><path d="M19 9.5l1.5 2.5-1.5 2.5"/>',
  bell: '<path d="M6 17v-6l2-5 4-2 4 2 2 5v6l2 2H4z"/><path d="M10 21h4"/>',
  music: '<path d="M9 18V5.5l11-2.5V16"/><path d="M4 16h5v4H4zM15 14h5v4h-5z"/>',
  palette: '<path d="M8 3h8l5 5v5l-3 3h-3l-1 2 1 3H8l-5-5V8z"/><path d="M7.5 10H9v1.5H7.5zM10.5 6.5H12V8h-1.5zM15 7.5h1.5V9H15z"/>',
  camera: '<path d="M3 8h4l2-3h6l2 3h4v12H3z"/><path d="M10 10.5h4l2 2.5-2 2.5h-4L8 13z"/>',
  monitor: '<path d="M3 4.5h18v12H3z"/><path d="M9 20.5h6M12 16.5v4"/>',
  phone: '<path d="M7 2.5h10v19H7z"/><path d="M11 18.5h2"/>',
  pencil: '<path d="M4 20l1-4.5L16 4.5l3.5 3.5-11 11z"/><path d="M13.5 7l3.5 3.5"/>',
  trash: '<path d="M4.5 6.5h15M9.5 6.5V4h5v2.5M6.5 6.5l1 14h9l1-14M10 10.5v6.5M14 10.5v6.5"/>',
  minus: '<path d="M5 12h14"/>',
  question: '<path d="M7 3h10l4 4v10l-4 4H7l-4-4V7z"/><path d="M9.5 9.5L11 8h2.5L15 9.5V11l-3 2v1.5M12 16.8v1"/>',
  info: '<path d="M7 3h10l4 4v10l-4 4H7l-4-4V7z"/><path d="M12 11v6M12 7.5v1.2"/>',
  refresh: '<path d="M19.5 12l-2 5-5 2.5-5.5-2M4.5 12l2-5 5-2.5 5.5 2"/><path d="M18 3v4h-4M6 21v-4h4"/>',
  arrowRight: '<path d="M4 12h15M13.5 6.5L19 12l-5.5 5.5"/>',
  arrowUp: '<path d="M12 20V5M6.5 10.5L12 5l5.5 5.5"/>',
  arrowDown: '<path d="M12 4v15M6.5 13.5L12 19l5.5-5.5"/>',
  trophy: '<path d="M7.5 4h9v5L14 12h-4L7.5 9z"/><path d="M7.5 5.5H4v3l3.5 2M16.5 5.5H20v3l-3.5 2M12 12v5M8.5 20.5h7M9.5 17h5v3.5h-5z"/>',
  sparkle: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/><path d="M18.5 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"/>',
  thumb: '<path d="M7.5 11v9.5h-3V11zM7.5 11L11 4h1.5L14 5.5 13 10h6l1.5 1.5L19 19l-1.5 1.5H7.5"/>',
  flask: '<path d="M9.5 3.5h5M10.5 3.5v5.5L5 18.5A1.5 1.5 0 0 0 6.3 20.5h11.4a1.5 1.5 0 0 0 1.3-2L13.5 9V3.5"/><path d="M7.5 14.5h9"/>',
  book: '<path d="M4 4h14v14H6.5L4 20.5z"/><path d="M4 20.5h15V18M8 8h6M8 11h4"/>',
  tag: '<path d="M3.5 12.5V4h8.5l8.5 8.5-8 8z"/><path d="M7 7.5h2v2H7z"/>',
  upload: '<path d="M12 15.5V4M7 8.5L12 4l5 4.5M4.5 15v4.5h15V15"/>',
  download: '<path d="M12 4v11.5M7 11l5 4.5 5-4.5M4.5 15v4.5h15V15"/>',
  shield: '<path d="M12 3l7.5 3v6l-2.5 5-5 4-5-4-2.5-5V6z"/>',
  ban: '<path d="M7 3h10l4 4v10l-4 4H7l-4-4V7z"/><path d="M5 5l14 14"/>',
  heart: '<path d="M12 20l-8-8V7.5L7 5h3l2 2.5L14 5h3l3 2.5V12z"/>',
  eye: '<path d="M2.5 12L7 6.5h10l4.5 5.5L17 17.5H7z"/><path d="M10 10h4l1.5 2-1.5 2h-4L8.5 12z"/>',
  flag: '<path d="M5 21V4M5 4.5h11l-2 4 2 4H5"/>',
  zap: '<path d="M13 3L5 13.5h6L10 21l8-10.5h-6z"/>',
  puzzle: '<path d="M5 8h3.5a2 2 0 1 1 4 0H16v3.5a2 2 0 1 1 0 4V19H5z"/>',
  cloud: '<path d="M6 18.5l-3-3v-3L6 10h1l2-3.5h5L16.5 9H19l2.5 3v3.5l-3 3z"/>',
  mail: '<path d="M3 5.5h18v13H3z"/><path d="M3.5 6.5L12 13l8.5-6.5"/>',
  gift: '<path d="M3.5 8.5h17v4h-17z"/><path d="M5 12.5v8h14v-8M12 8.5v12"/><path d="M12 8.5L9 4.5 6.5 6 8 8.5M12 8.5l3-4L17.5 6 16 8.5"/>',
  home: '<path d="M4 11l8-7 8 7v9.5h-5.5V15h-5v5.5H4z"/>',
  list: '<path d="M9 6.5h11M9 12h11M9 17.5h11"/><path d="M4 5.5h2v2H4zM4 11h2v2H4zM4 16.5h2v2H4z"/>',
  pinMap: '<path d="M12 21l-6-8V7l3-4h6l3 4v6z"/><path d="M10.5 8.5h3v3h-3z"/>',
  speaker: '<path d="M4 9.5v5h4l5 4.5V5L8 9.5z"/><path d="M16.5 9l1.5 3-1.5 3M19 6.5l2 5.5-2 5.5"/>',
  pause2: '<rect x="6.5" y="5" width="3.5" height="14" rx=".5"/><rect x="14" y="5" width="3.5" height="14" rx=".5"/>',
  diamond: '<path d="M12 5l7 7-7 7-7-7z"/>',
};
const icon = (name, cls = 'ic') => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('class', cls); s.innerHTML = ICONS[name] || ICONS.doc; return s; };

/* ---------------- 小工具 ---------------- */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') { for (const [sk, sv] of Object.entries(v)) { if (sk.startsWith('--')) el.style.setProperty(sk, sv); else el.style[sk] = sv; } }
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(kid));
  // 多行输入框（textarea）/ 下拉框的内容要设 .value，setAttribute('value') 对它们无效（以前页面一重画，没发出去的草稿就没了）
  if (attrs && attrs.value != null && /^(TEXTAREA|SELECT)$/.test(el.tagName)) el.value = attrs.value;
  return el;
};
const native = (action, data = {}) => { try { window.webkit?.messageHandlers?.workbench?.postMessage({ action, ...data }); } catch (e) {} };
// 开机动画（应用里叠在上面的那层）要的真数据：四位伙伴立绘名牌上的剩余额度和状态
window.volvoxBootInfo = () => {
  const out = {};
  for (const [w, a] of [['claude', 'claude'], ['codex', 'codex'], ['gemini', 'gemini'], ['grok', 'grokbuild']]) {
    const ws = (S.quota?.[a]?.windows || []).filter(x => x.minutes);
    const tight = ws.slice().sort((x, y) => y.used - x.used)[0];
    const st = (S.terms || []).filter(t => t.alive && t.agent === a).map(t => termStatus(t).cls);
    out[w] = { left: tight ? Math.max(0, Math.round(100 - tight.used)) + '%' : '—', state: st.includes('wait') ? '等你' : st.includes('run') ? '在跑' : '待命' };
  }
  return out;
};
const uid = () => Math.random().toString(36).slice(2, 9);
const base = p => String(p || '').split('/').pop();
const dirOf = p => String(p || '').replace(/\/[^/]*$/, '');
const extOf = p => (String(p).match(/\.([^./]+)$/) || [, ''])[1].toLowerCase();
const raw = p => '/fs/raw?path=' + encodeURIComponent(p);
const thumb = (p, s = 360) => `/fs/thumb?s=${s}&path=` + encodeURIComponent(p);
function ago(t) {
  if (!t) return '';
  const d = Date.now() / 1000 - t;
  if (d < 60) return '刚刚';
  if (d < 3600) return Math.floor(d / 60) + ' 分';
  if (d < 86400) return Math.floor(d / 3600) + ' 时';
  if (d < 86400 * 7) return Math.floor(d / 86400) + ' 天';
  return new Date(t * 1000).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}
function fmtSize(b) {
  if (!b) return '';
  if (b < 1024) return b + ' B';
  if (b < 1048576) return (b / 1024).toFixed(0) + ' KB';
  if (b < 1073741824) return (b / 1048576).toFixed(1) + ' MB';
  return (b / 1073741824).toFixed(2) + ' GB';
}
function fmtTok(n) {
  if (!n) return '';
  if (S.lang === 'en') return n >= 1e9 ? (n / 1e9).toFixed(1) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'K' : String(n);
  if (n >= 1e8) return (n / 1e8).toFixed(1) + ' 亿';
  if (n >= 1e4) return Math.round(n / 1e4) + ' 万';
  return String(n);
}
// 「⠿ 拖出」把手：按住往剪映、微信、访达里拖，拖过去的是文件本身（只在工作台应用里有）
function dragOut(path, label = '⠿ 拖出') {
  const native_ = !!window.webkit?.messageHandlers?.workbench;
  return h('button', { class: 'drag-out', title: native_ ? '按住往剪映、微信、访达里拖（拖的是文件本身）' : '只在工作台应用里能拖出',
    onmousedown: e => { e.preventDefault(); e.stopPropagation(); if (native_) native('dragOut', { paths: [path] }); },
    onclick: e => { e.preventDefault(); e.stopPropagation(); if (native_) toast('按住别松手，直接拖到剪映 / 微信 / 访达里'); } }, label);
}
function logoImg(agent, cls = 'logo') {
  const a = AGENTS[agent] || AGENTS.shell;
  if (!a.logo) { const el = h('span', { class: cls + ' logo-shell' }); el.append(icon('term')); return el; }
  return h('img', { class: cls, src: a.logo, alt: a.name, draggable: 'false' });
}

// 子任务是按时间和文件夹「猜」出来的（老办法在命令行里跑 codex exec / agy -p，没有编号可对）：标一下，免得当成确定的
const kidGuess = k => k?.guess ? h('span', { class: 'kid-guess', title: '这个子任务是按「同一时间、同一文件夹」推测出来的（在命令行里直接跑的 codex exec / agy -p 没有编号可对），可能对错。用派活工具派的活是按编号对上的，不会错。' }, '推测') : null;
/* 确认框。opt.safe：高危操作用——默认焦点在「取消」那一边，回车 = 不做（要做必须点一下或 Tab 过去再回车）；
 * opt.cancelText：取消按钮上的字（「先不删」）；opt.rows：[[名字, 说明]…] 列出会动到的东西；opt.note：最后一行「能不能找回」 */
function ask(title, text, okText = '确定', danger = false, opt = {}) {
  return new Promise(res => {
    const ov = $('#overlay');
    const done = v => { document.removeEventListener('keydown', key, true); ov.classList.remove('on'); ov.replaceChildren(); res(v); };
    const key = e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
      else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); done(opt.safe ? document.activeElement === ok : true); }
    };
    const ok = h('button', { class: danger ? 'ask-ok danger' : 'ask-ok', onclick: () => done(true) }, okText);
    const no = h('button', { class: 'btn ask-no', onclick: () => done(false) }, opt.cancelText || '取消');
    ov.replaceChildren(h('div', { class: 'q-box ask' + (opt.safe ? ' safe' : ''), role: 'alertdialog', 'aria-label': title }, h('b', {}, title), text ? h('p', {}, text) : null,
      opt.rows?.length ? h('div', { class: 'ask-rows' }, ...opt.rows.map(([n, d]) => h('div', {}, h('code', {}, n), d ? h('span', {}, d) : null))) : null,
      opt.note ? h('p', { class: 'ask-note' }, opt.note) : null,
      h('div', { class: 'ask-btns' }, no, ok)),
      h('div', { class: 'q-bg', onclick: () => done(false) }));
    ov.classList.add('on');
    document.addEventListener('keydown', key, true);
    setTimeout(() => (opt.safe ? no : ok).focus(), 10);
  });
}
// 让你写一段话的小弹窗（程序模式的「我来说…」用）：↵ 发出，⇧↵ 换行，Esc 取消；返回写的字（取消返回 null）
function askText(title, text, placeholder = '', okText = '发给它') {
  return new Promise(res => {
    const ov = $('#overlay');
    const ta = h('textarea', { class: 'ask-ta', rows: 4, placeholder });
    const done = v => { document.removeEventListener('keydown', key, true); ov.classList.remove('on'); ov.replaceChildren(); res(v); };
    const send = () => { const v = ta.value.trim(); if (v) done(v); else ta.focus(); };
    const key = e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(null); }
      else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && e.target === ta) { e.preventDefault(); e.stopPropagation(); send(); }
    };
    ov.replaceChildren(h('div', { class: 'q-box ask' }, h('b', {}, title), text ? h('p', {}, text) : null, ta,
      h('div', { class: 'ask-btns' }, h('button', { class: 'btn', onclick: () => done(null) }, '取消'), h('button', { class: 'ask-ok', onclick: send }, okText))),
      h('div', { class: 'q-bg', onclick: () => done(null) }));
    ov.classList.add('on');
    document.addEventListener('keydown', key, true);
    setTimeout(() => ta.focus(), 10);
  });
}
async function api(path, body) {
  const r = await fetchRetry(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'X-App-Token': APP_TOKEN, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.status);
  return r.json();
}
/* 输入法（拼音、日文等）组词时按回车 = 把字母上屏，不是发送。
 * Mac 的网页引擎（WKWebView / Safari）会先结束组词再发回车键事件，这时 e.isComposing 已经是 false，
 * 各个输入框自己的 !e.isComposing 判断就失效了，结果「打了个 x 按回车上屏」直接把 x 发出去。
 * 这里在最外层先拦：组词中（isComposing / keyCode 229）或组词刚结束 80 毫秒内的回车，不交给页面的发送逻辑（字照常上屏）。
 * 终端（xterm）和代码编辑器有自己的输入法处理，不拦。 */
// 对话页的兜底：回车落在页面空白处（比如刚打开、页面正在重画那一瞬间输入框被换掉了），而输入框里有字 → 照常发出去
window.addEventListener('keydown', e => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
  if (e.target !== document.body && e.target !== document.documentElement) return;
  if (!(S.atDirect || S.atHub) || $('#overlay.on')) return;
  const i = $('.hub-input');
  if (!i?.value.trim()) return;
  e.preventDefault();
  i.focus();
  (S.atHub ? Hub : Direct).submit(e.metaKey);
});
let imeEndAt = 0;
window.addEventListener('compositionend', () => { imeEndAt = performance.now(); }, true);
window.addEventListener('keydown', e => {
  if (e.key !== 'Enter' && e.keyCode !== 229) return;
  const el = e.target;
  if (!el || el.closest?.('.xterm, .monaco-editor')) return;
  if (e.isComposing || e.keyCode === 229 || performance.now() - imeEndAt < 80) e.stopImmediatePropagation();
}, true);

// 连接层面没连上（Failed to fetch：服务正忙着开别的终端、连接被重置）：隔 0.8 秒再试一次。服务回了错误（4xx/5xx）不重试
async function fetchRetry(url, init) {
  try { return await fetch(url, init); }
  catch (e) { await new Promise(r => setTimeout(r, 800)); return fetch(url, init); }
}
async function termApi(path, body) {
  const r = await fetchRetry(TERM_HTTP + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'X-Term-Token': TERM_TOKEN, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.status);
  return j;
}
function toast(text, kind = '') {
  if (kind === 'err') toast.lastErr = { text, at: Date.now() };   // 派活栏「发给谁」那一行要说清上一句为什么没发出去
  const t = h('div', { class: 'toast ' + kind }, text);
  $('#toasts').append(t);
  requestAnimationFrame(() => t.classList.add('in'));
  setTimeout(() => { t.classList.remove('in'); setTimeout(() => t.remove(), 300); }, 3200);
}

/* ---------------- 状态 ---------------- */
const S = {
  mode: 'work',
  project: null,          // 当前项目路径
  projects: [],
  pinfo: {},              // 项目详情缓存：path → /api/ws/project
  ws: {},                 // path → { root, panes, focus, lastTerm, lastViewer, zoom }
  terms: [],              // 守护进程里的所有终端
  live: {},               // 会话 ID → 钩子状态（approval / waiting / running）
  quota: {},
  tasks: [],              // /api/tasks 的摘要（给终端卡片显示子任务数和 token）
  side: { collapsed: false, all: false },
  theme: 'dark',
  font: 13,
  strip: false,
  local: {},              // 工作台里的任务（taskpage.js 的 TM）
  cur: {},                // 每个项目当前打开的任务（null = 项目首页）
  atOverview: true,       // 第 ① 层：全部项目总览（打开工作台就在这里）
  roots: [],              // 项目总文件夹（总调度在这里跑）
  online: { term: false, monitor: false },
};
let saveTimer = null;
const NOSAVE = /[?&]nosave=1/.test(location.search);   // 测试用：不覆盖你保存的布局
function save() {
  if (NOSAVE) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 700);
}
// 要存的那一份（和原来一样的字段）
function statePayload() {
  const ws = {};
  for (const [p, w] of Object.entries(S.ws)) ws[p] = { root: w.root, panes: w.panes, focus: w.focus, lastTerm: w.lastTerm, lastViewer: w.lastViewer, slim: w.slim };
  return { v: 3, mode: S.mode, project: S.project, ws, side: S.side, recent: S.recent || [], theme: S.theme, font: S.font, local: S.local, cur: S.cur, removed: (S.removed || []).slice(-200), seen: S.seen || {}, hiddenTasks: (S.hiddenTasks || []).slice(-500), hubs: S.hubs || {}, hubAgent: S.hubAgent || 'claude', hubModels: S.hubModels || {}, hubEfforts: S.hubEfforts || {}, ctxCfg: S.ctxCfg || null, lang: S.lang || 'zh', skin: S.skin || null, skinClear: S.skinClear || 'balanced', railOff: !!S.railOff, plans: S.plans || {}, planHint: S.planHint || {}, routeHint: S.routeHint || {}, refs: S.refs || [], chats: (S.chats || []).slice(0, 5000), chatModels: S.chatModels || {}, chatEfforts: S.chatEfforts || {}, home: S.home || 'hub', lastView: S.lastView || '',
    perms: S.perms || {}, fast: S.fast || {}, pc: S.pc || {} };   // 新对话的默认权限档 / 快速档 / 操作电脑（每家一项；以前漏存，重启就丢）
}
// 多个页面同时开着（应用窗口 + 浏览器）时不互相覆盖：每次保存带上「我读到的版本」；
// 后台说别人已经存过新的（409），就三方合并——我改过的用我的，别人改过的用别人的，再存一次
const Sync = {
  rev: 0, base: null, busy: null,
  DICTS: ['ws', 'local', 'cur', 'seen', 'hubs', 'hubModels', 'hubEfforts', 'plans', 'planHint', 'routeHint', 'chatModels', 'chatEfforts', 'perms', 'fast', 'pc'],
  UNION: ['removed', 'hiddenTasks'],
  loaded(saved) { this.rev = saved?._rev || 0; this.base = JSON.parse(JSON.stringify(statePayload())); },
  merge(base, mine, theirs) {
    const out = { ...mine }, same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
    for (const f of Object.keys(mine)) {
      if (this.DICTS.includes(f)) {
        const r = { ...(theirs[f] || {}) }, b = base[f] || {}, m = mine[f] || {};
        for (const key of new Set([...Object.keys(b), ...Object.keys(m)])) {
          if (same(m[key], b[key])) continue;          // 我没动过：用别人的
          if (key in m) r[key] = m[key]; else delete r[key];   // 我改了 / 我删了
        }
        out[f] = r;
      } else if (this.UNION.includes(f)) out[f] = [...new Set([...(theirs[f] || []), ...(mine[f] || [])])];
      else out[f] = same(mine[f], base[f]) && f in theirs ? theirs[f] : mine[f];
    }
    return out;
  },
  // 把别的窗口改过的东西拿进当前页面（只碰别人改过的那几条，正在看的格子不换对象）
  adopt(merged, mine) {
    let changed = false;
    for (const f of this.DICTS) {
      const r = merged[f] || {}, m = mine[f] || {};
      if (!S[f]) S[f] = {};
      for (const key of new Set([...Object.keys(r), ...Object.keys(m)])) {
        if (JSON.stringify(r[key]) === JSON.stringify(m[key])) continue;
        if (f === 'cur' && key === S.project) { merged.cur[key] = m[key]; continue; }   // 当前项目正在看的任务不被换掉
        if (key in r) S[f][key] = r[key]; else delete S[f][key];
        changed = true;
      }
    }
    for (const f of this.UNION) S[f] = merged[f];
    if (changed) { try { renderTaskSide(true); } catch (e) {} }
  },
  async push() {
    for (let i = 0; i < 4; i++) {
      const mine = statePayload();
      try {
        const r = await api('/api/ws/state', { ...mine, _base: this.rev });
        this.rev = r.rev; this.base = JSON.parse(JSON.stringify(mine)); return;
      } catch (e) {
        if (String(e.message) !== 'stale') return;
        const theirs = await api('/api/ws/state').catch(() => null);
        if (!theirs) return;
        const merged = this.merge(this.base || {}, mine, theirs);
        this.adopt(merged, mine);
        this.rev = theirs._rev || 0;
        this.base = JSON.parse(JSON.stringify(Object.fromEntries(Object.keys(mine).map(f => [f, theirs[f]]))));
      }
    }
  },
};
// 立刻写入（要马上刷新页面时用，比如切换语言）
function saveNow() {
  clearTimeout(saveTimer);
  if (NOSAVE) return Promise.resolve();
  // 一次只存一份，存的时候又改了就接着再存
  if (Sync.busy) { Sync.again = true; return Sync.busy; }
  Sync.busy = Sync.push().finally(() => { Sync.busy = null; if (Sync.again) { Sync.again = false; saveNow(); } });
  return Sync.busy;
}
window.S = S;   // 应用（Swift）检查 window.S：const 不会挂到 window 上
// 打开 Volvox 时先进哪一页（设置 → 打开时先进）：总调度对话 / 全部项目总览 / 日常聊天 / 上次离开的地方
const HOME_PAGES = [['hub', '总调度对话'], ['overview', '全部项目总览'], ['chats', '日常聊天'], ['last', '上次离开的地方']];
const StartPage = {
  go(where, first) {
    if (where === 'hub' && HUB()) return Hub.open();
    if (where === 'chats') return Direct.open('all');
    if (String(where).startsWith('direct:') && TM.get(where.slice(7))) return Direct.open(where.slice(7));
    goOverview();   // 兜底总进总览（以前没有项目文件夹时四个条件全不命中，下次打开直接一片空白）
  },
};
