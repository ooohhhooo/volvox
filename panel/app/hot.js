/* Volvox · 热榜（⌘5）：热榜、各平台榜单、监测账号、设置（原「选题台」，12-07 代码并进 Volvox 的 xuanti/）。
 * 抓取是 xuanti/server.js 在跑（这台 Mac 是「查看端」时在另一台电脑上），数据走后台转发 /api/ws/xt（xuanti.py）。
 * 选题池、排期、复盘、风格、出图不要了：这里没有「加入选题」「标为我的账号」这些入口。
 * 样式在 hot.css：Volvox 的 HUD（斜切面板、// 标题、机械数字）+ 选题台影院风的封面墙和头条。
 */
'use strict';

const Hot = (() => {
  const SOCIAL = ['douyin', 'xhs', 'bilibili', 'x', 'youtube'];
  const VIEW_BASED = ['youtube', 'bilibili'];   // 互动量看播放的平台
  const PATHS = {  "douyin": "M12.525.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07z",  "xhs": "M22.405 9.879c.002.016.01.02.07.019h.725a.797.797 0 0 0 .78-.972.794.794 0 0 0-.884-.618.795.795 0 0 0-.692.794c0 .101-.002.666.001.777zm-11.509 4.808c-.203.001-1.353.004-1.685.003a2.528 2.528 0 0 1-.766-.126.025.025 0 0 0-.03.014L7.7 16.127a.025.025 0 0 0 .01.032c.111.06.336.124.495.124.66.01 1.32.002 1.981 0 .01 0 .02-.006.023-.015l.712-1.545a.025.025 0 0 0-.024-.036zM.477 9.91c-.071 0-.076.002-.076.01a.834.834 0 0 0-.01.08c-.027.397-.038.495-.234 3.06-.012.24-.034.389-.135.607-.026.057-.033.042.003.112.046.092.681 1.523.787 1.74.008.015.011.02.017.02.008 0 .033-.026.047-.044.147-.187.268-.391.371-.606.306-.635.44-1.325.486-1.706.014-.11.021-.22.03-.33l.204-2.616.022-.293c.003-.029 0-.033-.03-.034zm7.203 3.757a1.427 1.427 0 0 1-.135-.607c-.004-.084-.031-.39-.235-3.06a.443.443 0 0 0-.01-.082c-.004-.011-.052-.008-.076-.008h-1.48c-.03.001-.034.005-.03.034l.021.293c.076.982.153 1.964.233 2.946.05.4.186 1.085.487 1.706.103.215.223.419.37.606.015.018.037.051.048.049.02-.003.742-1.642.804-1.765.036-.07.03-.055.003-.112zm3.861-.913h-.872a.126.126 0 0 1-.116-.178l1.178-2.625a.025.025 0 0 0-.023-.035l-1.318-.003a.148.148 0 0 1-.135-.21l.876-1.954a.025.025 0 0 0-.023-.035h-1.56c-.01 0-.02.006-.024.015l-.926 2.068c-.085.169-.314.634-.399.938a.534.534 0 0 0-.02.191.46.46 0 0 0 .23.378.981.981 0 0 0 .46.119h.59c.041 0-.688 1.482-.834 1.972a.53.53 0 0 0-.023.172.465.465 0 0 0 .23.398c.15.092.342.12.475.12l1.66-.001c.01 0 .02-.006.023-.015l.575-1.28a.025.025 0 0 0-.024-.035zm-6.93-4.937H3.1a.032.032 0 0 0-.034.033c0 1.048-.01 2.795-.01 6.829 0 .288-.269.262-.28.262h-.74c-.04.001-.044.004-.04.047.001.037.465 1.064.555 1.263.01.02.03.033.051.033.157.003.767.009.938-.014.153-.02.3-.06.438-.132.3-.156.49-.419.595-.765.052-.172.075-.353.075-.533.002-2.33 0-4.66-.007-6.991a.032.032 0 0 0-.032-.032zm11.784 6.896c0-.014-.01-.021-.024-.022h-1.465c-.048-.001-.049-.002-.05-.049v-4.66c0-.072-.005-.07.07-.07h.863c.08 0 .075.004.075-.074V8.393c0-.082.006-.076-.08-.076h-3.5c-.064 0-.075-.006-.075.073v1.445c0 .083-.006.077.08.077h.854c.075 0 .07-.004.07.07v4.624c0 .095.008.084-.085.084-.37 0-1.11-.002-1.304 0-.048.001-.06.03-.06.03l-.697 1.519s-.014.025-.008.036c.006.01.013.008.058.008 1.748.003 3.495.002 5.243.002.03-.001.034-.006.035-.033v-1.539zm4.177-3.43c0 .013-.007.023-.02.024-.346.006-.692.004-1.037.004-.014-.002-.022-.01-.022-.024-.005-.434-.007-.869-.01-1.303 0-.072-.006-.071.07-.07l.733-.003c.041 0 .081.002.12.015.093.025.16.107.165.204.006.431.002 1.153.001 1.153zm2.67.244a1.953 1.953 0 0 0-.883-.222h-.18c-.04-.001-.04-.003-.042-.04V10.21c0-.132-.007-.263-.025-.394a1.823 1.823 0 0 0-.153-.53 1.533 1.533 0 0 0-.677-.71 2.167 2.167 0 0 0-1-.258c-.153-.003-.567 0-.72 0-.07 0-.068.004-.068-.065V7.76c0-.031-.01-.041-.046-.039H17.93s-.016 0-.023.007c-.006.006-.008.012-.008.023v.546c-.008.036-.057.015-.082.022h-.95c-.022.002-.028.008-.03.032v1.481c0 .09-.004.082.082.082h.913c.082 0 .072.128.072.128V11.19s.003.117-.06.117h-1.482c-.068 0-.06.082-.06.082v1.445s-.01.068.064.068h1.457c.082 0 .076-.006.076.079v3.225c0 .088-.007.081.082.081h1.43c.09 0 .082.007.082-.08v-3.27c0-.029.006-.035.033-.035l2.323-.003c.098 0 .191.02.28.061a.46.46 0 0 1 .274.407c.008.395.003.79.003 1.185 0 .259-.107.367-.33.367h-1.218c-.023.002-.029.008-.028.033.184.437.374.871.57 1.303a.045.045 0 0 0 .04.026c.17.005.34.002.51.003.15-.002.517.004.666-.01a2.03 2.03 0 0 0 .408-.075c.59-.18.975-.698.976-1.313v-1.981c0-.128-.01-.254-.034-.38 0 .078-.029-.641-.724-.998z",  "bilibili": "M17.813 4.653h.854c1.51.054 2.769.578 3.773 1.574 1.004.995 1.524 2.249 1.56 3.76v7.36c-.036 1.51-.556 2.769-1.56 3.773s-2.262 1.524-3.773 1.56H5.333c-1.51-.036-2.769-.556-3.773-1.56S.036 18.858 0 17.347v-7.36c.036-1.511.556-2.765 1.56-3.76 1.004-.996 2.262-1.52 3.773-1.574h.774l-1.174-1.12a1.234 1.234 0 0 1-.373-.906c0-.356.124-.658.373-.907l.027-.027c.267-.249.573-.373.92-.373.347 0 .653.124.92.373L9.653 4.44c.071.071.134.142.187.213h4.267a.836.836 0 0 1 .16-.213l2.853-2.747c.267-.249.573-.373.92-.373.347 0 .662.151.929.4.267.249.391.551.391.907 0 .355-.124.657-.373.906zM5.333 7.24c-.746.018-1.373.276-1.88.773-.506.498-.769 1.13-.786 1.894v7.52c.017.764.28 1.395.786 1.893.507.498 1.134.756 1.88.773h13.334c.746-.017 1.373-.275 1.88-.773.506-.498.769-1.129.786-1.893v-7.52c-.017-.765-.28-1.396-.786-1.894-.507-.497-1.134-.755-1.88-.773zM8 11.107c.373 0 .684.124.933.373.25.249.383.569.4.96v1.173c-.017.391-.15.711-.4.96-.249.25-.56.374-.933.374s-.684-.125-.933-.374c-.25-.249-.383-.569-.4-.96V12.44c0-.373.129-.689.386-.947.258-.257.574-.386.947-.386zm8 0c.373 0 .684.124.933.373.25.249.383.569.4.96v1.173c-.017.391-.15.711-.4.96-.249.25-.56.374-.933.374s-.684-.125-.933-.374c-.25-.249-.383-.569-.4-.96V12.44c.017-.391.15-.711.4-.96.249-.249.56-.373.933-.373Z",  "x": "M14.234 10.162 22.977 0h-2.072l-7.591 8.824L7.251 0H.258l9.168 13.343L.258 24H2.33l8.016-9.318L16.749 24h6.993zm-2.837 3.299-.929-1.329L3.076 1.56h3.182l5.965 8.532.929 1.329 7.754 11.09h-3.182z",  "youtube": "M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z",  "github": "M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12",  "builders": "M12 2 3 7v10l9 5 9-5V7l-9-5Zm0 2.3 6.3 3.5L12 11.3 5.7 7.8 12 4.300ZM5 9.500l6 3.300v6.700l-6-3.300V9.500Zm14 0v6.700l-6 3.300v-6.700l6-3.300Z",  "aihot": "M13.2 2c.4 3.300 4.800 5.300 4.800 10.400A6 6 0 0 1 12 18.500a6 6 0 0 1-6-6.100c0-2.100.9-3.800 2.200-5.200.2 1.700.9 2.800 2 3.300C9.900 7.400 11.100 4.200 13.200 2ZM8 20.500h8V22H8v-1.500Z",  "papers": "M6 2h8l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm7 1.800V8h4.200L13 3.800ZM8 12h8v1.600H8V12Zm0 3.500h8v1.600H8v-1.600Z",  "douhot": "M12.525.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07z" };
  const TINT = { douyin: 'currentColor', xhs: '#ff2e4d', bilibili: '#23ade5', x: 'currentColor', youtube: '#ff3b30', github: 'currentColor', builders: '#bf8cff', aihot: '#ff9f0a', papers: '#64a8ff', douhot: 'currentColor' };
  const OVER = { board: 'HOT BOARD', accounts: 'WATCHLIST', account: 'WATCHLIST', settings: 'SETTINGS' };

  const load = (k, d) => { try { return { ...d, ...JSON.parse(localStorage.getItem(k) || '{}') }; } catch (e) { return { ...d }; } };
  const keep = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };
  const X = {
    meta: null, info: null, status: { modules: [], login: {} }, loginWaiting: new Set(),
    filters: load('vx-xt-filters', { kind: '', days: '', q: '', mode: '' }),
    route: load('vx-xt-route', { page: 'board', arg: '' }),
  };
  const saveFilters = () => keep('vx-xt-filters', X.filters);
  let root = null, side = null, main = null, banner = null, page = null, layer = null, booting = null, pollT = null;
  let hooks = { status: [], data: [], cleanup: [] };

  /* ---------- 小工具 ---------- */
  // 抓来的链接 / 封面只认 http(s)：javascript:、file://、别的 App 协议一律不当链接（不给 href，点了没反应）
  const webUrl = u => (typeof u === 'string' && /^https?:\/\//i.test(u.trim()) ? u.trim() : null);
  async function xt(path, opts = {}) {
    const method = opts.method || (opts.body !== undefined ? 'POST' : 'GET');
    return api('/api/ws/xt', { method, path, body: opts.body });
  }
  const qs = o => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== '' && v != null && v !== false)).toString();
  const trim = x => (x >= 100 ? x.toFixed(0) : x.toFixed(1)).replace(/\.0$/, '');
  function num(n) {
    if (n == null || isNaN(n)) return '–';
    const a = Math.abs(n);
    if (a >= 1e8) return trim(n / 1e8) + '亿';
    if (a >= 1e4) return trim(n / 1e4) + '万';
    return String(Math.round(n));
  }
  const times = r => r == null ? '' : r >= 10 ? r.toFixed(0) : r >= 1 ? r.toFixed(1).replace(/\.0$/, '') : r.toFixed(2).replace(/0$/, '');
  function ago(iso) {
    const t = Date.parse(iso);
    if (!t) return '';
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return '刚刚';
    if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
    if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
    if (s < 86400 * 30) return Math.floor(s / 86400) + ' 天前';
    return new Date(t).toLocaleDateString('zh-CN');
  }
  async function busy(btn, fn) {
    btn.disabled = true; btn.classList.add('busy');
    try { return await fn(); } finally { btn.disabled = false; btn.classList.remove('busy'); }
  }
  const spin = () => h('i', { class: 'xt-spin' });
  const clear = el => { el.replaceChildren(); return el; };
  const srcName = s => X.meta?.sources[s]?.name || { douhot: '抖音热点宝' }[s] || s;
  const chName = (s, c) => X.meta?.sources[s]?.channels?.[c] || c;
  const where = () => X.info?.remote ? `在 ${String(X.info.host || '').replace(/\.local$/, '')} 上` : '在这台电脑上';

  function logo(source) {
    const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('class', 'xt-logo'); svg.setAttribute('aria-hidden', 'true');
    svg.style.color = TINT[source] || 'currentColor';
    if (source === 'xhs') {   // 小红书字标太细，垫一块红底
      const r = document.createElementNS(NS, 'rect');
      for (const [k, v] of Object.entries({ x: 0, y: 0, width: 24, height: 24, rx: 5.5, fill: TINT.xhs })) r.setAttribute(k, v);
      svg.append(r);
    }
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', PATHS[source] || 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16Z');
    p.setAttribute('fill', source === 'xhs' ? '#fff' : 'currentColor');
    if (source === 'xhs') p.setAttribute('transform', 'translate(2.6 2.6) scale(.783)');
    p.setAttribute('fill-rule', 'evenodd');
    svg.append(p);
    return svg;
  }

  /* ---------- 状态：登录、抓取 ---------- */
  function loginState(p) {
    const v = X.status.login?.[p];
    if (v === undefined || v === null) return null;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'object') return !!(v.loggedIn ?? v.ok ?? v.logged_in);
    return !!v;
  }
  const modulesOf = s => X.status.modules.filter(m => m.source === s);
  const needsHuman = s => (X.status.modules.find(m => m.source === s && m.needsHuman) || {}).needsHuman || null;
  function sourceState(s) {
    const mods = modulesOf(s);
    const needLogin = X.meta?.sources[s]?.login === true;
    const softLogin = X.meta?.sources[s]?.login === 'optional' && loginState(s) === false;
    const login = needLogin ? loginState(s) : true;
    const running = mods.some(m => m.running);
    const errors = mods.filter(m => m.error);
    const lastOk = mods.map(m => (m.lastOkAt ? Date.parse(m.lastOkAt) || 0 : 0)).reduce((a, b) => Math.max(a, b), 0);
    const count = mods.reduce((a, m) => a + (m.count || 0), 0);
    const never = mods.length > 0 && !lastOk && !running && !errors.length;
    return { mods, needLogin, softLogin, login, running, errors, lastOk, count, never, noModule: mods.length === 0 };
  }
  const sig = st => JSON.stringify(st.modules.map(m => [m.id, m.lastOkAt, m.running, m.error, !!m.needsHuman])) + JSON.stringify(st.login);
  async function loadStatus() {
    const before = X.status;
    try { X.status = await xt('/api/status'); } catch (e) { return; }
    for (const p of [...X.loginWaiting]) if (loginState(p)) { X.loginWaiting.delete(p); toast(srcName(p) + ' 登录成功', 'ok'); }
    if (sig(before) !== sig(X.status)) { drawSide(); drawBanner(); hooks.status.forEach(f => f()); }
    const finished = X.status.modules.some(m => { const b = before.modules.find(x => x.id === m.id); return b && b.running && !m.running; });
    if (finished) hooks.data.forEach(f => f());
  }
  // 只在热榜页开着时轮询：有在抓的 / 等扫码时 3 秒一次，平时 30 秒
  function poll() {
    clearTimeout(pollT); pollT = null;
    if (S.mode !== 'hot' || !X.meta) return;
    loadStatus().finally(() => {
      if (S.mode !== 'hot') return;
      const fast = X.loginWaiting.size > 0 || X.status.modules.some(m => m.running);
      pollT = setTimeout(poll, fast ? 3000 : 30000);
    });
  }
  async function refresh(body = {}) {
    const r = await xt('/api/refresh', { body });
    toast(r.started?.length ? '已开始抓取' : '没有可以抓取的模块', r.started?.length ? 'ok' : '');
    setTimeout(poll, 600);
    return r;
  }
  async function startLogin(p) {
    await xt('/api/login', { body: { platform: p } });
    toast(`已${where()}打开登录窗口，用手机扫码`, 'ok');
    X.loginWaiting.add(p);
    hooks.status.forEach(f => f());
    poll();
    setTimeout(() => { if (X.loginWaiting.delete(p)) hooks.status.forEach(f => f()); }, 5 * 60e3);
  }

  /* ---------- 共用小件 ---------- */
  const loginButton = (p, label = '扫码登录') => {
    const waiting = X.loginWaiting.has(p);
    return h('button', { class: 'btn sm' + (label === '扫码登录' ? ' primary' : ''), disabled: waiting,
      onclick: e => busy(e.currentTarget, () => startLogin(p).catch(err => toast(err.message, 'err'))) }, icon('key'), waiting ? '等你扫码…' : label);
  };
  const refreshButton = (body, label = '立即抓取') =>
    h('button', { class: 'btn sm', onclick: e => busy(e.currentTarget, () => refresh(body).catch(err => toast(err.message, 'err'))) }, icon('refresh'), label);
  const empty = (title, text, actions = []) => h('div', { class: 'xt-empty' }, h('b', {}, title), text ? h('p', {}, text) : null, actions.length ? h('div', { class: 'xt-empty-a' }, ...actions) : null);
  const loading = (t = '读取中…') => h('div', { class: 'xt-loading' }, spin(), t);
  const errorBox = (msg, retry) => empty('读取失败', msg, retry ? [h('button', { class: 'btn sm', onclick: retry }, '重试')] : []);

  function statusLine(s) {
    const st = sourceState(s), bits = [];
    if (st.noModule) bits.push(h('span', { class: 'xt-st mute' }, '抓取模块还没装好'));
    else if (st.running) bits.push(h('span', { class: 'xt-st run' }, spin(), '正在抓取'));
    else if (st.lastOk) bits.push(h('span', { class: 'xt-st' }, '上次更新 ' + ago(new Date(st.lastOk).toISOString()), st.count ? ` · 抓到 ${st.count} 条` : ''));
    else bits.push(h('span', { class: 'xt-st mute' }, '还没抓过'));
    if (st.errors.length && !st.running) bits.push(h('span', { class: 'xt-st err', title: st.errors.map(m => m.name + '：' + m.error).join('\n') }, '抓取出错'));
    if (st.needLogin && st.login === false) bits.push(h('span', { class: 'xt-st err' }, '未登录'));
    const cd = st.mods.map(m => m.cooldownUntil).filter(t => t && Date.parse(t) > Date.now()).sort().pop();
    if (cd) bits.push(h('span', { class: 'xt-st err', title: '平台要求验证或限流时会自动歇一阵再抓，手动点「立即抓取」不受限' }, '被平台限制，自动歇到 ' + new Date(cd).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })));
    if (st.softLogin) bits.push(h('span', { class: 'xt-st mute' }, '未登录也能抓，登录后监测 UP 主更稳'));
    return h('span', { class: 'xt-stl' }, ...bits);
  }
  function emptyFor(s, { filtered, onClear } = {}) {
    const st = sourceState(s), name = srcName(s);
    if (st.needLogin && st.login === false) return empty(`${name} 还没登录`, `需要先登录才能抓取。点下面的按钮，抓取服务${where()}弹出一个浏览器窗口，用手机扫码即可。`, X.meta.features.browser ? [loginButton(s)] : []);
    if (st.noModule) return empty(`${name} 的抓取模块还没装好`, '装好之后这里会自动出现内容。');
    if (st.running) return empty('正在抓取…', `${name} 正在抓取，完成后这里会自动刷新。`);
    if (st.errors.length) return empty('上次抓取出错了', st.errors.map(m => m.error).join('；'), [refreshButton({ source: s }, '重试')]);
    if (st.never) return empty('还没抓过', `${name} 还没有抓取记录。`, [refreshButton({ source: s })]);
    if (filtered) return empty('没有符合条件的内容', '换个类型、拉长时间范围，或清掉搜索词试试。', onClear ? [h('button', { class: 'btn sm', onclick: onClear }, '清除筛选')] : []);
    return empty('最近没有抓到内容', `${name} 在这个时间范围里没有内容，可以拉长时间范围，或立即抓取一次。`, [refreshButton({ source: s })]);
  }

  const METRIC = { likes: '赞', comments: '评', shares: '转', collects: '藏', coins: '币', views: '播放', upvotes: '投票' };
  function metricCells(it, compact) {
    const m = it.metrics || {}, p = it.metricsPrev || {}, out = [];
    const grow = k => (!compact && p[k] != null && m[k] > p[k] ? h('em', { class: 'up', title: '比上次抓取增加' }, '+' + num(m[k] - p[k])) : null);
    if (it.source === 'github') {
      if (m.stars != null) out.push(h('span', { class: 'm' }, '★ ', h('b', {}, num(m.stars)), grow('stars')));
      if (m.starsToday != null) out.push(h('span', { class: 'm hot' }, '今日 +', h('b', {}, num(m.starsToday))));
      return out;
    }
    if (it.source === 'aihot') {
      if (m.sourceCount != null) out.push(h('span', { class: 'm hot' }, h('b', {}, m.sourceCount), ' 个信源在报'));
      return out;
    }
    const order = VIEW_BASED.includes(it.source) ? ['views', 'likes', 'coins', 'collects', 'comments'] : ['likes', 'comments', 'shares', 'collects', 'upvotes', 'views'];
    for (const k of order.slice(0, compact ? 3 : 9)) if (m[k] != null && METRIC[k]) out.push(h('span', { class: 'm' }, METRIC[k] + ' ', h('b', {}, num(m[k])), grow(k)));
    return out;
  }
  const tagChips = it => (it.tags || []).map(t => h('span', { class: 'xt-chip ' + (t === '低粉爆款' ? 'low' : t.endsWith('爆款') ? 'big' : 'new') }, t));
  const heatCell = v => h('div', { class: 'xt-heat', title: '热度 ' + v }, h('b', {}, v), h('i', {}, h('u', { style: { width: Math.max(4, v) + '%' } })));
  const ptag = s => h('span', { class: 'xt-ptag', title: srcName(s) }, logo(s), srcName(s));
  function authorLine(it) {
    const a = it.author;
    if (!a || (!a.name && !a.handle)) return null;
    return [h('span', { class: 'xt-au' }, a.name || a.handle), a.followers != null ? h('span', { class: 'fo' }, num(a.followers) + ' 粉') : null];
  }
  function watchButton(it) {
    const a = it.author;
    if (!SOCIAL.includes(it.source) || !a?.url) return null;
    return h('button', { class: 'btn sm ghost', title: '把这个作者加入监测账号',
      onclick: e => busy(e.currentTarget, async () => {
        try { await xt('/api/accounts', { body: { url: a.url, platform: it.source, name: a.name } }); toast('已开始监测 ' + (a.name || '这个作者'), 'ok'); }
        catch (err) { toast(err.message, 'err'); }
      }) }, icon('eye'), '监测作者');
  }
  const link = (it, cls, text) => h('a', { class: cls, href: webUrl(it.url), 'data-title': it.titleZh || it.title, target: '_blank', rel: 'noopener noreferrer', title: it.title }, text);

  // 一条榜单：文字平台是一行，社交平台在封面墙里是一张卡（同一份结构，hot.css 按页面换排法）
  function itemRow(it, rank, opts = {}) {
    const ch = it.channel ? chName(it.source, it.channel) : '';
    const ratioLabel = VIEW_BASED.includes(it.source) ? '播放' : '点赞';
    const showRatio = it.ratio != null && SOCIAL.includes(it.source);
    const meta = h('div', { class: 'xt-meta' },
      opts.showSource ? ptag(it.source) : null,
      it.source === 'papers' && ch ? h('span', { class: 'xt-badge' }, ch) : null,
      authorLine(it),
      it.publishedAt ? h('span', { class: 'ago', title: new Date(it.publishedAt).toLocaleString('zh-CN') }, ago(it.publishedAt)) : null,
      !opts.hideChannel && it.source !== 'papers' && ch && !opts.showSource ? h('span', { class: 'chn' }, ch) : null,
      it.kind && it.source !== 'papers' ? h('span', { class: 'kind' }, it.kind) : null,
      it.pick != null ? h('span', { class: 'pick' + (it.pick >= 80 ? ' hi' : ''), title: 'AI 按「对你的账号做选题有多大参考价值」打的分，80 以上可以直接做成一期' }, '选题分 ', h('b', {}, it.pick)) : null,
      ...tagChips(it));
    const cover = webUrl(it.cover) ? h('a', { class: 'xt-cv', href: webUrl(it.url), 'data-title': it.titleZh || it.title, target: '_blank', rel: 'noopener noreferrer', tabindex: '-1' },
      h('img', { referrerpolicy: 'no-referrer', loading: 'lazy', alt: '', onerror: e => e.currentTarget.parentElement.remove(), src: webUrl(it.cover) })) : null;
    // 头条用封面的模糊放大做背景（<img> 而不是 CSS 背景图：CSS 背景请求带来源地址，B站图床会拒）
    const backdrop = webUrl(it.cover) ? h('img', { class: 'bgimg', referrerpolicy: 'no-referrer', loading: 'lazy', alt: '', 'aria-hidden': 'true', onerror: e => e.currentTarget.remove(), src: webUrl(it.cover) }) : null;
    return h('article', { class: 'xt-row' + (cover ? ' has-cover' : '') },
      backdrop,
      h('div', { class: 'rk' + (rank <= 3 ? ' top' : '') }, String(rank).padStart(2, '0')),
      cover,
      h('div', { class: 'bd' },
        link(it, 'ti', it.titleZh || it.title),
        it.titleZh ? h('div', { class: 'orig', title: it.title }, it.title) : null,
        meta,
        it.brief ? h('div', { class: 'brief' }, it.brief) : it.summary ? h('div', { class: 'sum' }, it.summary) : null,
        it.reason ? h('div', { class: 'why' + (it.pick != null && it.pick < 60 ? ' low' : '') }, h('b', {}, it.pick != null && it.pick < 60 ? '没进精选' : '推荐理由'), it.reason) : null),
      h('div', { class: 'mt' },
        h('div', { class: 'ms' }, ...metricCells(it)),
        showRatio ? h('div', { class: 'ratio' + (it.ratio >= 1 ? ' hi' : '') }, ratioLabel + '是粉丝的 ', h('b', {}, times(it.ratio)), ' 倍') : null),
      heatCell(it.heat),
      h('div', { class: 'ac' }, watchButton(it)));
  }

  // 筛选条：精选 / 全部、类型、时间范围、搜索
  const DAYS = [['1', '24 小时'], ['3', '3 天'], ['7', '7 天'], ['30', '30 天']];
  let defaultDays = '';
  const filterQuery = () => ({ mode: X.filters.mode || '', kind: X.filters.kind, days: X.filters.days || defaultDays, q: X.filters.q });
  function seg(items, isOn, pick, cls = '') {
    const box = h('div', { class: 'seg xt-seg ' + cls });
    items.forEach(([v, l, extra]) => box.append(h('button', { class: (isOn(v) ? 'on ' : '') + (extra || ''), onclick: e => { box.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === e.currentTarget)); pick(v); } }, l)));
    return box;
  }
  function filterBar(onChange, ...extra) {
    const f = X.filters;
    const set = k => v => { f[k] = v; saveFilters(); onChange(); };
    const aiOn = X.meta.features.ai && X.meta.settings.ai?.enabled !== false;
    let timer;
    const input = h('input', { type: 'search', class: 'xt-search', placeholder: '搜标题、作者', value: f.q,
      oninput: e => { clearTimeout(timer); timer = setTimeout(() => { f.q = e.target.value; saveFilters(); onChange(); }, 250); } });
    return h('div', { class: 'xt-filters' },
      aiOn ? seg([['', '精选'], ['all', '全部']], v => (f.mode || '') === v, set('mode')) : null,
      seg([['', '全部类型'], ...(X.meta.kinds || []).map(k => [k, k])], v => f.kind === v, set('kind')),
      seg(DAYS, v => (f.days || defaultDays || String(X.meta.settings.windowDays)) === v, set('days')),
      ...extra,
      h('label', { class: 'xt-sbox' }, icon('search'), input));
  }
  const header = (over, title, sub, ...actions) => h('header', { class: 'xt-ph' },
    h('div', { class: 'xt-ph-t' }, h('div', { class: 'xt-over' }, over), h('h1', {}, ...title), sub ? h('div', { class: 'xt-sub' }, sub) : null),
    actions.filter(Boolean).length ? h('div', { class: 'xt-ph-a' }, ...actions) : null);

  /* ---------- 总热榜 ---------- */
  const openEv = new Set();
  function renderBoard(pg) {
    defaultDays = '';
    const evBox = h('div', { class: 'xt-events' }, loading());
    const srcBox = h('div', { class: 'xt-persrc' });
    let seq = 0;
    const go = async () => {
      const my = ++seq;
      try {
        const d = await xt('/api/board?' + qs({ ...filterQuery(), q: '', top: 5, limit: 60 }));
        if (my !== seq) return;
        const kw = X.filters.q.trim().toLowerCase();
        let events = d.events;
        if (kw) events = events.filter(e => e.members.some(m => [e.name || '', m.title, m.titleZh, m.author?.name].join(' ').toLowerCase().includes(kw)));
        drawEvents(evBox, events, !!(kw || X.filters.kind));
        drawPerSource(srcBox, d.perSource);
      } catch (e) { if (my === seq) clear(evBox).append(errorBox(e.message, go)); }
    };
    pg.append(
      header(OVER.board, ['总热榜'], '各平台说同一件事的内容合并成一个事件，多个平台同时在聊的排在前面'),
      h('div', { class: 'xt-bar' }, filterBar(go)),
      h('div', { class: 'xt-cols' }, h('section', { class: 'xt-col-main' }, evBox), h('aside', { class: 'xt-col-side' }, h('div', { class: 'xt-h2' }, '各平台前几名'), srcBox)));
    go();
    hooks.data.push(go);
  }
  function drawEvents(box, events, filtered) {
    clear(box);
    if (!events.length) {
      const any = Object.keys(X.meta.sources).some(s => sourceState(s).count > 0);
      box.append(empty(any || filtered ? '没有符合条件的事件' : '还没有抓到任何内容', any || filtered ? '换个类型、拉长时间范围，或清掉搜索词试试。' : '各平台的抓取在后台跑，抓到之后这里会自动出现。可以去左边各平台看看进度，或在设置里手动刷新。'));
      return;
    }
    events.forEach((ev, i) => box.append(eventRow(ev, i + 1)));
  }
  function eventRow(ev, rank) {
    const multi = ev.sources.length > 1, lead = ev.lead, id = lead.id;
    const canOpen = ev.members.length > 1 || !!ev.name;
    const row = h('article', { class: 'xt-ev' + (multi ? ' multi' : '') });
    const toggle = () => { openEv.has(id) ? openEv.delete(id) : openEv.add(id); sync(); };
    const tog = canOpen ? h('button', { class: 'btn sm ghost xt-tog', onclick: toggle }, '相关条目', icon('arrowDown')) : null;
    const head = h('div', { class: 'xt-ev-h' },
      h('div', { class: 'rk' + (rank <= 3 ? ' top' : '') }, String(rank).padStart(2, '0')),
      h('div', { class: 'bd' },
        ev.name ? h('button', { class: 'ti evname', title: '展开看相关条目', onclick: toggle }, ev.name) : link(lead, 'ti', lead.titleZh || lead.title),
        !ev.name && lead.titleZh ? h('div', { class: 'orig', title: lead.title }, lead.title) : null,
        lead.brief ? h('div', { class: 'brief' }, lead.brief) : null,
        lead.reason && lead.pick >= 60 ? h('div', { class: 'why' }, h('b', {}, '推荐理由'), lead.reason) : null,
        h('div', { class: 'xt-meta' },
          ...ev.sources.map(ptag),
          multi ? h('span', { class: 'many' }, ev.sources.length + ' 个平台在聊') : null,
          canOpen ? h('span', { class: 'cnt' }, `共 ${ev.members.length} 条`) : null,
          lead.author?.name ? h('span', { class: 'xt-au' }, lead.author.name) : null,
          h('span', { class: 'ago' }, ago(lead.publishedAt || lead.firstSeenAt)),
          ...tagChips(lead))),
      heatCell(ev.heat),
      h('div', { class: 'ac' }, tog));
    const list = h('div', { class: 'xt-mems' }, ...ev.members.map(it => h('div', { class: 'xt-mem' },
      ptag(it.source), link(it, 'ti', it.titleZh || it.title),
      h('span', { class: 'ms' }, ...metricCells(it, true)),
      it.author?.name ? h('span', { class: 'xt-au' }, it.author.name) : null,
      h('span', { class: 'ago' }, ago(it.publishedAt || it.firstSeenAt)))));
    function sync() { const on = openEv.has(id); row.classList.toggle('open', on); tog?.setAttribute('aria-expanded', String(on)); }
    row.append(head, list); sync();
    return row;
  }
  function drawPerSource(box, per) {
    clear(box);
    for (const [s, info] of Object.entries(X.meta.sources)) {
      const d = per[s] || { total: 0, top: [], viral: 0 }, st = sourceState(s);
      box.append(h('section', { class: 'xt-ps' },
        h('button', { class: 'xt-ps-h', onclick: () => go('p', s) }, logo(s), h('b', {}, info.name), h('span', { class: 'cnt' }, d.total + ' 条' + (d.viral ? ` · ${d.viral} 爆款` : '')), icon('arrowRight')),
        d.top.length ? h('ol', { class: 'xt-ps-l' }, ...d.top.map((it, i) => h('li', {}, h('span', { class: 'n' }, i + 1), link(it, '', it.titleZh || it.title), h('span', { class: 'hv' }, it.heat))))
          : h('div', { class: 'xt-ps-e' }, st.needLogin && st.login === false ? '还没登录' : st.noModule ? '抓取模块未就绪' : st.running ? '正在抓取…' : st.errors.length ? '抓取出错' : st.never ? '还没抓过' : '这个范围里没有内容')));
    }
  }

  /* ---------- 单个平台 ---------- */
  const pageState = {};
  const PAGE = 50;
  function renderPlatform(pg, source) {
    const info = X.meta.sources[source];
    const ps = pageState[source] || (pageState[source] = { channel: '', tag: '', sort: 'heat' });
    const social = SOCIAL.includes(source);
    defaultDays = social ? '30' : '';
    pg.dataset.source = source;
    if (social) pg.dataset.social = '1';
    const list = h('div', { class: 'xt-rows' }, loading());
    const more = h('div', { class: 'xt-more' });
    const head = h('div');
    const bar = h('div', { class: 'xt-bar' });
    const countEl = h('span', { class: 'xt-cnt' });
    let seq = 0, offset = 0, total = 0, shown = 0;
    const drawHead = () => clear(head).append(header(source.toUpperCase(), [logo(source), info.name], statusLine(source),
      info.login && X.meta.features.browser && loginState(source) !== true ? loginButton(source) : null, refreshButton({ source }, '立即抓取')));
    const fetchList = async (append = false) => {
      const my = ++seq;
      if (!append) { offset = 0; shown = 0; clear(list).append(loading()); clear(more); }
      try {
        const q = { ...filterQuery(), source, channel: ps.channel, tag: social ? ps.tag : '', sort: ps.sort, limit: PAGE, offset };
        const d = await xt('/api/items?' + qs(q));
        if (my !== seq) return;
        if (!append) clear(list);
        total = d.total;
        d.items.forEach(it => list.append(itemRow(it, ++shown, { hideChannel: !!ps.channel })));
        offset += d.items.length;
        clear(more);
        if (!d.items.length && !append) list.append(emptyFor(source, { filtered: !!(X.filters.kind || X.filters.q || ps.tag || ps.channel || !X.filters.mode), onClear: () => { X.filters.kind = ''; X.filters.q = ''; X.filters.mode = 'all'; ps.tag = ''; ps.channel = ''; saveFilters(); route(); } }));
        else if (offset < total) more.append(h('button', { class: 'btn', onclick: () => fetchList(true) }, `再加载 ${Math.min(PAGE, total - offset)} 条（还剩 ${total - offset}）`));
        else if (total > PAGE) more.append(h('span', { class: 'xt-end' }, `共 ${total} 条，已全部显示`));
        countEl.textContent = total ? `${total} 条` : '';
      } catch (e) { if (my === seq) clear(list).append(errorBox(e.message, () => fetchList())); }
    };
    const buildBar = () => {
      const chans = [['', '全部栏目'], ...Object.entries(info.channels || {})];
      const tabs = h('div', { class: 'xt-tabs' }, ...chans.map(([k, l]) => h('button', { class: ps.channel === k ? 'on' : '', onclick: () => { ps.channel = k; buildBar(); fetchList(); } }, l)));
      const tags = social ? seg([['', '全部'], ['低粉爆款', '低粉爆款', 'low'], ['高粉爆款', '高粉爆款', 'big']], v => ps.tag === v, v => { ps.tag = v; fetchList(); }) : null;
      const sorts = social ? [['heat', '热度'], ['time', '最新'], ['engage', VIEW_BASED.includes(source) ? '播放量' : '点赞量'], ['ratio', VIEW_BASED.includes(source) ? '播放粉丝比' : '赞粉比']] : [['heat', '热度'], ['time', '最新']];
      if (X.meta.features.ai) sorts.splice(1, 0, ['pick', '选题分']);
      const sortSeg = seg(sorts, v => ps.sort === v, v => { ps.sort = v; fetchList(); });
      sortSeg.prepend(h('span', { class: 'xt-lbl' }, '排序'));
      clear(bar).append(h('div', { class: 'xt-bar-r' }, tabs, countEl), h('div', { class: 'xt-bar-r' }, filterBar(() => fetchList(), tags, sortSeg)));
    };
    pg.append(head, bar, list, more);
    drawHead(); buildBar(); fetchList();
    hooks.status.push(drawHead);
    hooks.data.push(() => fetchList());
  }

  /* ---------- 监测账号 ---------- */
  function extractUrls(text) {
    const out = [];
    const re = /https?:\/\/[^\s　-〿＀-￯一-鿿<>"'“”‘’()（）【】\[\]]+/gi;
    for (const line of String(text || '').split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      const m = t.match(re);
      if (m) m.forEach(u => out.push(u.replace(/[.,;:!?，。；：！？、…]+$/, '')));
      else out.push(t);
    }
    return [...new Set(out)];
  }
  function archiveTag(a) {
    const ar = a.archive; if (!ar || !ar.state || ar.state === 'none') return null;
    const n = ar.count ?? 0;
    const t = { done: `全部 ${n} 条`, partial: `已存 ${n} 条，没翻到底`, running: '正在抓全部…', queued: needsHuman(a.platform) ? '等验证后继续' : '排队抓全部' }[ar.state];
    return t ? h('div', { class: 'xt-arc ' + ar.state }, ar.state === 'running' ? spin() : null, t) : null;
  }
  const accView = { platform: '', q: '', sort: 'default' };
  function renderAccounts(pg) {
    let list = [];
    const groups = h('div', {}, loading());
    const err = h('div', { class: 'xt-formerr', hidden: true });
    const fails = h('div', { class: 'xt-batch-fail', hidden: true });
    const url = h('textarea', { class: 'xt-in grow', rows: '1', placeholder: '贴账号主页地址，一行一个，可以一次贴很多个（抖音、小红书的分享文案也行）', 'aria-label': '账号主页地址，可多个', spellcheck: 'false',
      onkeydown: e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); add.click(); } },
      oninput: () => { url.style.height = 'auto'; url.style.height = Math.min(240, url.scrollHeight + 2) + 'px'; } });
    const note = h('input', { class: 'xt-in note', placeholder: '备注（可不填）', 'aria-label': '备注', onkeydown: e => { if (e.key === 'Enter' && !e.isComposing) add.click(); } });
    const setUrls = lines => { url.value = lines.join('\n'); url.dispatchEvent(new Event('input')); };
    const addLabel = t => clear(add).append(icon('plus'), t);
    const add = h('button', { class: 'btn primary', onclick: () => busy(add, async () => {
      err.hidden = true; fails.hidden = true;
      const urls = extractUrls(url.value);
      if (!urls.length) { url.focus(); return; }
      if (urls.length > 100) { err.textContent = `一次最多添加 100 个，现在有 ${urls.length} 个，分两次贴吧`; err.hidden = false; return; }
      const n = note.value.trim() || undefined;
      try {
        if (urls.length === 1) {
          addLabel('正在添加…');
          const a = await xt('/api/accounts', { body: { url: urls[0], note: n } });
          setUrls([]); note.value = ''; toast('已添加 ' + (a.name || a.handle || '账号') + '，下次抓取会带上它', 'ok');
        } else {
          addLabel(`正在添加 ${urls.length} 个…`);
          const r = await xt('/api/accounts/batch', { body: { urls, note: n } });
          const added = (r.added || []).length, skipped = (r.skipped || []).length, failed = r.failed || [];
          const bits = [`添加了 ${added} 个`];
          if (skipped) bits.push(`${skipped} 个已在名单里`);
          if (failed.length) bits.push(`${failed.length} 个没认出来`);
          toast(bits.join('，'), failed.length ? '' : 'ok');
          if (failed.length) {
            setUrls(failed.map(f => f.url));
            clear(fails).append(h('div', { class: 'bf-h' }, bits.join('，') + '。下面这些留在了输入框里，改好再试：'), ...failed.map(f => h('div', { class: 'bf-i' }, h('b', {}, f.url), h('span', {}, f.reason || '没认出来'))));
            fails.hidden = false;
          } else { setUrls([]); note.value = ''; }
        }
        await reload();
      } catch (e) { err.textContent = e.message; err.hidden = false; }
      finally { addLabel('添加监测'); }
    }) }, icon('plus'), '添加监测');
    const tools = h('div', { class: 'xt-acc-tools' });
    async function reload() { try { list = await xt('/api/accounts'); drawTools(); draw(); } catch (e) { clear(groups).append(errorBox(e.message, reload)); } }
    const SORTS = [['default', '默认'], ['fans', '粉丝多'], ['viral', '爆款多'], ['works', '作品多'], ['checked', '最近检查'], ['bad', '出错的']];
    const sorters = {
      default: (x, y) => SOCIAL.indexOf(x.platform) - SOCIAL.indexOf(y.platform) || (y.followers || 0) - (x.followers || 0),
      fans: (x, y) => (y.followers || 0) - (x.followers || 0),
      viral: (x, y) => (y.viral || 0) - (x.viral || 0) || (y.works || 0) - (x.works || 0),
      checked: (x, y) => Date.parse(y.lastCheckedAt || 0) - Date.parse(x.lastCheckedAt || 0),
      works: (x, y) => (y.archive?.count || 0) - (x.archive?.count || 0) || (y.followers || 0) - (x.followers || 0),
      bad: (x, y) => (y.lastError ? 1 : 0) - (x.lastError ? 1 : 0) || Date.parse(x.lastCheckedAt || 0) - Date.parse(y.lastCheckedAt || 0),
    };
    function drawTools() {
      const count = p => list.filter(x => !p || x.platform === p).length;
      if (accView.platform && !count(accView.platform)) accView.platform = '';
      let timer;
      const search = h('input', { type: 'search', class: 'xt-search', placeholder: '搜名字、备注', value: accView.q, oninput: e => { clearTimeout(timer); timer = setTimeout(() => { accView.q = e.target.value.trim().toLowerCase(); draw(); }, 200); } });
      const sortSeg = seg(SORTS, v => accView.sort === v, v => { accView.sort = v; draw(); });
      sortSeg.prepend(h('span', { class: 'xt-lbl' }, '排序'));
      clear(tools).append(
        h('div', { class: 'xt-tabs' }, ...[['', '全部'], ...SOCIAL.filter(p => count(p)).map(p => [p, srcName(p)])].map(([p, l]) =>
          h('button', { class: accView.platform === p ? 'on' : '', onclick: () => { accView.platform = p; drawTools(); draw(); } }, p ? logo(p) : null, l, h('span', { class: 'xt-tab-n' }, count(p))))),
        h('div', { class: 'xt-bar-r' }, sortSeg, accView.platform ? refreshButton({ source: accView.platform }, '立即检查' + srcName(accView.platform)) : null, h('label', { class: 'xt-sbox' }, icon('search'), search)));
    }
    function draw() {
      clear(groups);
      if (!list.length) { groups.append(empty('还没有监测的账号', '贴上抖音、小红书、B站、X 或 YouTube 的账号主页地址，Volvox 会定时看它们发了什么、哪条爆了。')); return; }
      const shown = list.filter(x => (!accView.platform || x.platform === accView.platform) && (!accView.q || ((x.name || '') + ' ' + (x.handle || '') + ' ' + (x.note || '')).toLowerCase().includes(accView.q))).sort(sorters[accView.sort]);
      if (!shown.length) { groups.append(empty('没有符合条件的账号', '换个搜索词，或切回「全部」。')); return; }
      groups.append(h('div', { class: 'xt-acc-grid' }, ...shown.map(card)));
    }
    const card = a => h('div', { class: 'xt-acc' + (a.lastError ? ' bad' : ''), onclick: e => { if (!e.target.closest('button, a')) go('account', a.id); } },
      h('div', { class: 'xt-acc-l' }, logo(a.platform)),
      h('div', { class: 'bd' },
        h('div', { class: 'an' }, h('b', { title: '看这个账号的全部作品' }, a.name || (a.platform === 'x' ? a.handle : '') || '还没读到名字'),
          webUrl(a.url) ? h('a', { class: 'ext', href: webUrl(a.url), target: '_blank', rel: 'noopener noreferrer', 'data-noplay': '', title: '去平台主页', 'aria-label': '去平台主页' }, icon('link')) : null),
        h('div', { class: 'as' },
          a.followers != null ? h('span', {}, h('b', {}, num(a.followers)), ' 粉') : h('span', {}, '粉丝数待抓'),
          a.works ? h('span', {}, '近 30 天 ', h('b', {}, a.works), ' 条') : null,
          a.viral ? h('span', { class: 'vi' }, h('b', {}, a.viral), ' 条爆款') : null),
        archiveTag(a),
        h('div', { class: 'nt' }, [a.note, a.lastCheckedAt ? '检查于 ' + ago(a.lastCheckedAt) : '还没检查过'].filter(Boolean).join(' · ')),
        a.lastError ? h('div', { class: 'er', title: a.lastError }, a.lastError) : null),
      h('button', { class: 'xt-ib', title: '不再监测', 'aria-label': '不再监测 ' + (a.name || a.handle || ''),
        onclick: e => busy(e.currentTarget, async () => {
          if (!await ask('不再监测这个账号？', (a.name || a.handle || '这个账号') + ' 会从监测名单里去掉，已经抓到的作品还留在榜单里。', '不再监测', true)) return;
          try { await xt('/api/accounts/' + encodeURIComponent(a.id), { method: 'DELETE' }); list = list.filter(x => x.id !== a.id); drawTools(); draw(); toast('已删除', 'ok'); }
          catch (er) { toast(er.message, 'err'); }
        }) }, icon('trash')));
    pg.append(header(OVER.accounts, ['监测账号'], '盯着同行和对标号，它们发的内容会进各平台的榜单'),
      h('div', { class: 'xt-addbar' }, url, note, add), err, fails, tools, groups);
    reload();
    hooks.status.push(reload);
  }

  /* ---------- 一个账号的全部作品 ---------- */
  const BATCH = 60;
  const isViral = it => (it.tags || []).some(t => t.endsWith('爆款'));
  const timeOf = it => Date.parse(it.publishedAt || it.firstSeenAt || '') || 0;
  const engage = it => (VIEW_BASED.includes(it.source) ? it.metrics?.views : it.metrics?.likes) ?? -1;
  const ADS = [
    ['new', '最新', (a, b) => timeOf(b) - timeOf(a)],
    ['old', '最早', (a, b) => (timeOf(a) || Infinity) - (timeOf(b) || Infinity)],
    ['top', '互动最高', (a, b) => engage(b) - engage(a) || timeOf(b) - timeOf(a)],
    ['cmt', '评论最多', (a, b) => (b.metrics?.comments ?? -1) - (a.metrics?.comments ?? -1) || timeOf(b) - timeOf(a)],
    ['viral', '爆款优先', (a, b) => (isViral(b) ? 1 : 0) - (isViral(a) ? 1 : 0) || timeOf(b) - timeOf(a)],
  ];
  function renderAccountDetail(pg, id) {
    let data = null, seq = 0, timer = null, dead = false, clickedAt = 0, quiet = 0, pollFails = 0;
    const view = { sort: 'new', q: '', viral: false };
    let shown = 0, filtered = [], io = null;
    const head = h('div'), stats = h('div', { class: 'xt-ad-stats' }), panel = h('div', { class: 'xt-ad-fetch' }), tools = h('div', { class: 'xt-bar xt-ad-tools' });
    const list = h('div', { class: 'xt-rows' }, loading()), more = h('div', { class: 'xt-more' }), countEl = h('span', { class: 'xt-cnt' });
    pg.append(head, stats, panel, tools, list, more);
    hooks.cleanup.push(() => { dead = true; clearTimeout(timer); io?.disconnect(); });
    const a = () => data.account;
    async function fetchWorks(first) {
      const my = ++seq;
      try {
        const prevRunning = !!data?.job?.running, prevLen = data?.items.length;
        const d = await xt('/api/accounts/' + encodeURIComponent(id) + '/works');
        if (dead || my !== seq) return;
        data = d;
        pg.dataset.source = d.account.platform; pg.dataset.social = '1';
        drawHead(); drawStats(); drawPanel();
        if (first) drawTools();
        if (first || d.items.length !== prevLen) applyView(first ? 0 : shown);
        pollFails = 0;
        const running = !!d.job?.running || !!d.job?.queued || (clickedAt && d.archive?.state === 'queued');
        if (running) schedule();
        else if (clickedAt && quiet < 3 && !(d.job?.finishedAt && Date.parse(d.job.finishedAt) >= clickedAt - 5000)) { quiet++; schedule(); }
        else if (prevRunning || clickedAt) {
          clickedAt = 0; quiet = 0;
          if (d.job?.error) toast('抓取没成功：' + d.job.error, 'err'); else toast(`全部作品抓完了，共 ${d.items.length} 条`, 'ok');
        }
      } catch (e) {
        if (dead || my !== seq) return;
        if (first || !data) { clear(head); clear(stats); clear(panel); clear(tools); clear(more); clear(list).append(errorBox(e.message, () => { clear(list).append(loading()); fetchWorks(true); })); }
        else if (++pollFails < 6) schedule();
      }
    }
    function schedule() { clearTimeout(timer); timer = setTimeout(() => fetchWorks(false), 4000); }
    function drawHead() {
      const ac = a();
      clear(head).append(
        h('button', { class: 'btn sm ghost xt-back', onclick: () => go('accounts') }, icon('arrowRight'), '监测账号'),
        header(ac.platform.toUpperCase() + ' // WATCHLIST', [logo(ac.platform), ac.name || (ac.platform === 'x' ? ac.handle : '') || '还没读到名字'],
          [ac.followers != null ? num(ac.followers) + ' 粉' : '粉丝数待抓', ac.platform === 'x' && ac.handle ? '@' + ac.handle : null, ac.note].filter(Boolean).join(' · '),
          webUrl(ac.url) ? h('a', { class: 'btn sm', href: webUrl(ac.url), target: '_blank', rel: 'noopener noreferrer', 'data-noplay': '' }, icon('link'), '去平台主页') : null));
    }
    function drawStats() {
      const items = data.items, ar = data.archive;
      const vals = items.map(engage).filter(v => v >= 0).sort((x, y) => x - y);
      const mid = vals.length ? (vals.length % 2 ? vals[(vals.length - 1) / 2] : (vals[vals.length / 2 - 1] + vals[vals.length / 2]) / 2) : null;
      const label = VIEW_BASED.includes(a().platform) ? '播放' : '点赞';
      const cell = (k, v, sub) => h('div', { class: 'xt-ad-s' }, h('span', {}, k), h('b', {}, v), sub ? h('em', {}, sub) : null);
      clear(stats).append(
        ar?.total && ar.total > items.length ? cell('作品', `${items.length} / ${ar.total}`, '已抓 / 共') : cell('作品', num(items.length), '条'),
        cell('爆款', String(items.filter(isViral).length), '条'),
        cell('中位数' + label, mid == null ? '–' : num(mid)),
        cell('最高' + label, vals.length ? num(vals[vals.length - 1]) : '–'));
    }
    function drawPanel() {
      const { archive: ar, job, canFetchAll: can } = data;
      const running = !!job?.running, kids = [];
      if (!can) kids.push(h('p', { class: 'xt-ad-note' }, '这个平台暂时只能看最近的作品，抓全部历史作品还不支持。'));
      else {
        const st = running ? 'running' : (ar?.state || (ar?.fetchedAt ? (ar.complete === false ? 'partial' : 'done') : 'none'));
        const queued = st === 'queued', done = st === 'done';
        const label = running ? `正在抓…已拿到 ${job.got ?? 0} 条` : queued ? '现在就抓' : ar?.fetchedAt ? '重新抓全部' : '抓取全部作品';
        const btn = h('button', { class: 'btn sm' + (!running && !ar?.fetchedAt && !queued && st !== 'partial' && st !== 'done' ? ' primary' : ''), disabled: running, onclick: e => start(e.currentTarget) },
          running ? spin() : icon('download'), label);
        let text;
        if (running) text = job.message || '正在抓取，请稍等';
        else if (queued && needsHuman(a().platform)) text = '这个平台正等你过一下验证，验证通过后会自动接着抓。';
        else if (queued) text = ar.auto !== false ? '已在排队，会自动把这个账号的全部作品抓下来。为了不触发平台验证，一次只抓一个账号、每个平台之间隔一阵，名单长的话要一两天才能全部轮完。' : '已在排队，前面的抓完就轮到它。';
        else if (done) text = `全部作品抓于 ${ago(ar.fetchedAt)}` + (ar.auto !== false ? '，之后新发的会自动补进来' : '');
        else if (ar?.fetchedAt) text = `全部作品抓于 ${ago(ar.fetchedAt)}。` + (ar.complete === false ? '没翻到底' + (ar.note ? '：' + ar.note : '') : '');
        else if (ar && ar.fetchedAt == null && ar.state !== 'none') text = '平时监测已攒下一些作品，还没有全量抓过。';
        else text = '平时只留最近一页作品。点一下，把这个账号的历史作品全部抓下来；作品多的账号要几分钟到几十分钟，期间会占用抓取用的浏览器。';
        kids.push(h('div', { class: 'xt-ad-fr' }, btn, h('p', { class: 'xt-ad-note' + (st === 'partial' ? ' warn' : '') }, text)));
      }
      if (job?.error && !running) kids.push(h('div', { class: 'xt-formerr' }, job.error));
      clear(panel).append(...kids);
    }
    async function start(btn) {
      await busy(btn, async () => {
        try {
          await xt('/api/accounts/' + encodeURIComponent(id) + '/works/fetch', { body: {} });
          clickedAt = Date.now(); quiet = 0;
          data.job = { running: true, startedAt: new Date().toISOString(), got: 0, message: '正在启动…' };
          drawPanel(); schedule();
        } catch (e) { if (/已经|正在|排队/.test(e.message)) { toast(e.message); fetchWorks(false); } else toast(e.message, 'err'); }
      });
    }
    function drawTools() {
      let t;
      const search = h('input', { type: 'search', class: 'xt-search', placeholder: '搜标题', value: view.q, oninput: e => { clearTimeout(t); t = setTimeout(() => { view.q = e.target.value.trim().toLowerCase(); applyView(0); }, 200); } });
      const sortSeg = seg(ADS.map(([k, l]) => [k, l]), v => view.sort === v, v => { view.sort = v; applyView(0); });
      sortSeg.prepend(h('span', { class: 'xt-lbl' }, '排序'));
      const vb = h('button', { class: 'btn sm xt-vir' + (view.viral ? ' on' : ''), 'aria-pressed': String(view.viral), onclick: () => { view.viral = !view.viral; vb.classList.toggle('on', view.viral); vb.setAttribute('aria-pressed', String(view.viral)); applyView(0); } }, icon('fire'), '只看爆款');
      clear(tools).append(h('div', { class: 'xt-bar-r' }, sortSeg, vb, countEl), h('label', { class: 'xt-sbox' }, icon('search'), search));
    }
    function applyView(keepN) {
      const cmp = ADS.find(s => s[0] === view.sort)[2];
      filtered = data.items.filter(it => (!view.viral || isViral(it)) && (!view.q || ((it.titleZh || '') + ' ' + (it.title || '')).toLowerCase().includes(view.q))).sort(cmp);
      countEl.textContent = filtered.length === data.items.length ? '' : `${filtered.length} 条符合`;
      io?.disconnect(); clear(list); clear(more); shown = 0;
      if (!filtered.length) {
        list.append(data.items.length ? empty('没有符合条件的作品', '换个搜索词，或关掉「只看爆款」。') : empty('还没有这个账号的作品', data.canFetchAll ? '平时抓取还没拿到它的作品。可以点上面的「抓取全部作品」，把历史作品都抓下来。' : '平时抓取到它的作品后会出现在这里。'));
        return;
      }
      drawMore(Math.max(BATCH, keepN || 0));
    }
    function drawMore(n) {
      const end = Math.min(filtered.length, shown + n), frag = document.createDocumentFragment();
      for (; shown < end; shown++) frag.append(itemRow(filtered[shown], shown + 1, { hideChannel: true }));
      list.append(frag);
      clear(more);
      if (shown < filtered.length) {
        const sentinel = h('button', { class: 'btn', onclick: () => drawMore(BATCH) }, `再显示 ${Math.min(BATCH, filtered.length - shown)} 条（还剩 ${filtered.length - shown}）`);
        more.append(sentinel);
        io?.disconnect();
        io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) { io.disconnect(); drawMore(BATCH); } }, { root: main, rootMargin: '700px 0px' });
        io.observe(sentinel);
      } else if (filtered.length > BATCH) more.append(h('span', { class: 'xt-end' }, `共 ${filtered.length} 条，已全部显示`));
    }
    hooks.status.push(() => { if (data) drawPanel(); });
    fetchWorks(true);
  }

  /* ---------- 设置 ---------- */
  const splitWords = s => s.split(/[,，、\n]+/).map(x => x.trim()).filter(Boolean);
  function renderSettings(pg) {
    const connBox = h('div'), loginBox = h('div'), statusBox = h('div'), formBox = h('div');
    pg.append(header(OVER.settings, ['设置'], '连接、登录、抓取状态、关键词和爆款标准'), h('div', { class: 'xt-set' }, connBox, loginBox, statusBox, formBox));
    const numIn = (v, min, step = 1) => h('input', { class: 'xt-in num', type: 'number', min, step, value: v ?? '' });
    const lab = (t, input) => h('label', { class: 'xt-lab' }, h('span', {}, t), input);
    const card = (title, ...kids) => h('section', { class: 'xt-card' }, h('div', { class: 'xt-card-h' }, h('b', {}, title)), ...kids);
    function connSec() {
      const i = X.info || {};
      return card('连接',
        h('div', { class: 'xt-kv' },
          h('span', {}, '抓取服务'), h('b', {}, i.remote ? `另一台电脑：${i.host}` : '这台电脑（127.0.0.1:4319）'),
          h('span', {}, 'AI 代跑'), i.remote ? h('b', { class: i.worker ? 'ok' : 'warn' }, i.worker ? '在跑：精选、合并事件、翻译标题用这台电脑的 Claude' : (i.project ? '没在跑，Volvox 一分钟内会自动起' : '运行目录里没有 xuanti/（重新运行 install.sh），精选暂停')) : h('b', {}, '服务在本机，直接用本机的 Claude')),
        h('p', { class: 'xt-note' }, i.remote ? '抓取、扫码登录、滑块验证都在那台电脑上进行：点「扫码登录」后，登录窗口会在那台电脑的屏幕上弹出。' : '抓取、扫码登录都在这台电脑上进行。'));
    }
    function loginSec() {
      const ps = Object.entries(X.meta.sources).filter(([, i]) => i.login);
      if ('douhot' in (X.status.login || {})) ps.splice(1, 0, ['douhot', { name: '抖音热点宝' }]);
      return card('平台登录',
        h('p', { class: 'xt-note' }, `抖音、小红书、X 要登录后才能抓，B站和抖音热点宝登录后能抓到更多。点「扫码登录」，抓取服务${where()}弹出一个浏览器窗口，登录完成后这里会自动变化。`),
        !X.meta.features.browser ? h('div', { class: 'xt-formerr' }, '浏览器模块还没就绪，暂时不能登录。') : null,
        h('div', { class: 'xt-logins' }, ...ps.map(([p, i]) => {
          const st = loginState(p);
          return h('div', { class: 'xt-lg' }, logo(p), h('b', {}, i.name),
            h('span', { class: 'xt-st ' + (st ? 'ok' : st === false ? 'err' : 'mute') }, st ? '已登录' : st === false ? '未登录' : '状态未知'),
            h('span', { class: 'fill' }), X.meta.features.browser ? (st ? loginButton(p, '重新登录') : loginButton(p)) : null);
        })));
    }
    function statusSec() {
      const mods = X.status.modules;
      const sec = card('抓取状态', mods.length ? h('div', { class: 'xt-mods' }, ...mods.map(m => h('div', { class: 'xt-mod' },
        h('div', { class: 'mn' }, logo(m.source), h('b', {}, m.name || m.id)),
        h('div', { class: 'ms2' }, m.running ? h('span', { class: 'xt-st run' }, spin(), '正在抓取') : m.error ? h('span', { class: 'xt-st err' }, '出错') : m.lastOkAt ? h('span', { class: 'xt-st' }, '上次成功 ' + ago(m.lastOkAt) + (m.count != null ? ` · ${m.count} 条` + (m.fresh ? `（新增 ${m.fresh}）` : '') : '')) : h('span', { class: 'xt-st mute' }, '还没抓过'),
          m.everyMinutes ? h('span', { class: 'cnt' }, '每 ' + (m.everyMinutes >= 60 ? m.everyMinutes / 60 + ' 小时' : m.everyMinutes + ' 分钟') + '一次') : null),
        m.error ? h('div', { class: 'er' }, m.error) : null,
        refreshButton({ id: m.id }, '刷新')))) : h('p', { class: 'xt-note' }, '还没有装好的抓取模块。'));
      sec.querySelector('.xt-card-h').append(refreshButton({}, '全部刷新'));
      return sec;
    }
    function formSec() {
      const cfg = X.meta.settings, kw = {}, vi = {};
      const aiOn = h('input', { type: 'checkbox', checked: cfg.ai?.enabled !== false });
      const arc = cfg.archive || { auto: true, refreshDays: 30 };
      const arcOn = h('input', { type: 'checkbox', checked: arc.auto !== false });
      const arcDays = numIn(arc.refreshDays ?? 30, 1);
      const wd = numIn(cfg.windowDays, 1);
      const low = numIn(cfg.viral?.lowFanMax, 0), mul = numIn(cfg.viral?.multiple, 0, 0.5);
      const kwRows = Object.entries(cfg.keywords || {}).map(([p, words]) => { kw[p] = h('textarea', { class: 'xt-in', rows: '2', 'aria-label': srcName(p) + '关键词', value: words.join('、') }); return h('div', { class: 'xt-kr' }, h('div', { class: 'kl' }, logo(p), srcName(p)), kw[p]); });
      const viRows = SOCIAL.filter(p => cfg.viral?.[p]).map(p => { vi[p] = { minE: numIn(cfg.viral[p].minE, 0), ratio: numIn(cfg.viral[p].ratio, 0, 0.01) };
        return h('div', { class: 'xt-vr' }, h('div', { class: 'kl' }, logo(p), srcName(p)), lab(VIEW_BASED.includes(p) ? '播放至少' : '点赞至少', vi[p].minE), lab(VIEW_BASED.includes(p) ? '播放 ÷ 粉丝 至少' : '点赞 ÷ 粉丝 至少', vi[p].ratio)); });
      const sw = (input, text, small) => h('label', { class: 'xt-switch' }, input, h('i'), h('span', {}, text, small ? h('small', {}, small) : null));
      const save = h('button', { class: 'btn primary', onclick: () => busy(save, async () => {
        const keywords = {}; for (const p in kw) keywords[p] = splitWords(kw[p].value);
        const viral = { ...cfg.viral, lowFanMax: +low.value, multiple: +mul.value };
        for (const p in vi) viral[p] = { ...cfg.viral[p], minE: +vi[p].minE.value, ratio: +vi[p].ratio.value };
        try {
          X.meta.settings = await xt('/api/settings', { body: { keywords, viral, windowDays: +wd.value, ai: { ...(cfg.ai || {}), enabled: aiOn.checked }, archive: { ...arc, auto: arcOn.checked, refreshDays: Math.max(1, +arcDays.value || 30) } } });
          toast('设置已保存', 'ok'); draw();
        } catch (e) { toast(e.message, 'err'); }
      }) }, icon('check'), '保存设置');
      return h('div', { class: 'xt-set' },
        card('账号全部作品',
          sw(arcOn, '自动抓取监测账号的全部作品', '新加的账号会自动排队抓一遍历史作品，之后新发的自动补进来；一次只抓一个账号，慢慢轮'),
          h('div', { class: 'xt-fgrid' }, lab('每隔多少天重新抓一遍，刷新旧作品的数据', arcDays))),
        card('榜单与爆款标准',
          sw(aiOn, '用 AI 合并同一事件、翻译英文标题', '消耗少量 Claude 额度'),
          h('div', { class: 'xt-fgrid' }, lab('榜单默认看最近几天', wd), lab('粉丝不超过多少算「低粉」', low), lab('超过该账号平时的几倍算爆款', mul)),
          h('p', { class: 'xt-note' }, '爆款：互动量达到下面的最低值，并且「互动 ÷ 粉丝」达到比值，或超过该账号平时水平的若干倍'),
          h('div', { class: 'xt-vtable' }, ...viRows)),
        card('关键词发现',
          h('p', { class: 'xt-note' }, '用这些词去找监测名单之外的爆款，用顿号或逗号隔开。抖音是按「话题标签」找（#AI科普 这种），其它平台是搜索。'),
          h('div', { class: 'xt-ktable' }, ...kwRows)),
        h('div', { class: 'xt-save' }, save));
    }
    const drawLive = () => { clear(connBox).append(connSec()); clear(loginBox).append(loginSec()); clear(statusBox).append(statusSec()); };
    const draw = () => { drawLive(); clear(formBox).append(formSec()); };
    draw();
    hooks.status.push(drawLive);
    api('/api/ws/xt', { info: 1 }).then(i => { X.info = i; drawLive(); }).catch(() => {});
  }

  /* ---------- 页面里播放 ---------- */
  function embedOf(url) {
    let u;
    try { u = new URL(url); } catch (e) { return null; }
    const host = u.hostname.replace(/^www\.|^m\./, '');
    let m;
    if (host === 'youtube.com' || host === 'youtu.be') {
      const vid = host === 'youtu.be' ? u.pathname.slice(1) : u.searchParams.get('v') || (u.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{6,})/) || [])[1];
      return vid ? { src: `https://www.youtube.com/embed/${vid}?autoplay=1&rel=0`, shape: u.pathname.startsWith('/shorts/') ? 'tall' : 'wide', name: 'YouTube' } : null;
    }
    if (host === 'douyin.com' && (m = u.pathname.match(/^\/video\/(\d+)/))) return { src: `https://open.douyin.com/player/video?vid=${m[1]}&autoplay=1`, shape: 'wide', name: '抖音' };
    if (host === 'bilibili.com' && (m = u.pathname.match(/^\/video\/(BV\w+)/))) return { src: `https://player.bilibili.com/player.html?isOutside=true&bvid=${m[1]}&autoplay=1&p=1`, shape: 'wide', name: 'B站' };
    if ((host === 'x.com' || host === 'twitter.com') && (m = u.pathname.match(/^\/\w+\/status\/(\d+)/))) {
      const dark = document.documentElement.dataset.theme !== 'light';
      return { src: `https://platform.twitter.com/embed/Tweet.html?id=${m[1]}&dnt=true&theme=${dark ? 'dark' : 'light'}`, shape: 'post', name: 'X' };
    }
    return null;
  }
  let player = null;
  function closePlayer() {
    if (!player) return;
    document.removeEventListener('keydown', player.onKey, true);
    player.el.remove(); player = null;
  }
  function openPlayer(url, title) {
    if (!webUrl(url)) return false;
    const e = embedOf(url);
    if (!e) return false;
    closePlayer();
    const el = h('div', { class: 'xt-player', role: 'dialog', 'aria-modal': 'true', 'aria-label': '播放', onmousedown: ev => { if (ev.target === el) closePlayer(); } },
      h('div', { class: 'xt-player-box ' + e.shape },
        h('div', { class: 'xt-player-h' },
          h('b', { title: title || '' }, title || e.name),
          h('a', { class: 'btn sm ghost', href: url, target: '_blank', rel: 'noopener noreferrer', 'data-noplay': '' }, icon('link'), '去原页面'),
          h('button', { class: 'btn sm ghost', 'aria-label': '关闭', onclick: closePlayer }, icon('x'))),
        h('div', { class: 'xt-player-v' }, h('iframe', { title: title || e.name, allow: 'autoplay; encrypted-media; fullscreen; picture-in-picture', allowfullscreen: true, referrerpolicy: 'strict-origin-when-cross-origin', src: e.src })),
        h('div', { class: 'xt-player-f' }, '播放不了？可能是作者关闭了站外播放，点「去原页面」看。按 Esc 关闭。')));
    const onKey = ev => { if (ev.key === 'Escape') { ev.stopPropagation(); closePlayer(); } };
    document.addEventListener('keydown', onKey, true);
    layer.append(el);
    player = { el, onKey };
    return true;
  }

  /* ---------- 外框：侧栏、提示条、路由 ---------- */
  function drawSide() {
    if (!side || !X.meta) return;
    const { page: pg, arg } = X.route;
    const nav = (p, a, on, ...kids) => h('button', { class: 'xt-nav' + (on ? ' on' : ''), onclick: () => go(p, a) }, ...kids);
    const flag = s => { const st = sourceState(s);
      if (st.running) return spin();
      if (needsHuman(s)) return h('i', { class: 'xt-flag warn', title: '等你过验证' });
      if (st.needLogin && st.login === false) return h('i', { class: 'xt-flag warn', title: '未登录' });
      if (st.errors.length) return h('i', { class: 'xt-flag err', title: '抓取出错' });
      return null; };
    const anyRun = X.status.modules.some(m => m.running);
    clear(side).append(
      h('div', { class: 'xt-side-h' }, h('b', {}, '热榜'), h('span', { class: 'xt-side-sub' }, X.info?.remote ? '抓取机 @ ' + String(X.info.host || '').replace(/\.local$/, '') : '本机抓取')),
      h('nav', { class: 'xt-navs' },
        nav('board', '', pg === 'board', icon('fire'), h('span', { class: 'ni' }, '总热榜')),
        h('div', { class: 'xt-nh' }, '各平台'),
        ...Object.entries(X.meta.sources).map(([s, i]) => nav('p', s, pg === 'p' && arg === s, logo(s), h('span', { class: 'ni' }, i.name), flag(s))),
        h('div', { class: 'xt-nh' }, '管理'),
        nav('accounts', '', pg === 'accounts' || pg === 'account', icon('users'), h('span', { class: 'ni' }, '监测账号')),
        nav('settings', '', pg === 'settings', icon('gear'), h('span', { class: 'ni' }, '设置'))),
      h('div', { class: 'xt-side-f' },
        h('button', { class: 'btn sm xt-all', disabled: anyRun, onclick: e => busy(e.currentTarget, () => refresh({}).catch(er => toast(er.message, 'err'))) }, anyRun ? spin() : icon('refresh'), anyRun ? '正在抓取…' : '全部刷新')));
  }
  function drawBanner() {
    if (!banner) return;
    clear(banner);
    for (const src of [...new Set(X.status.modules.filter(m => m.needsHuman).map(m => m.source))]) {
      const nh = needsHuman(src);
      const btn = h('button', { class: 'btn sm' }, '去验证');
      btn.onclick = async () => {
        btn.disabled = true;
        try { await xt('/api/verify', { body: { platform: src } }); btn.textContent = `已${where()}打开浏览器窗口，去滑一下`; setTimeout(() => { btn.disabled = false; btn.textContent = '去验证'; }, 10000); }
        catch (e) { toast(e.message, 'err'); btn.disabled = false; }
      };
      banner.append(h('div', { class: 'xt-vbar', role: 'status' }, logo(src), h('span', {}, srcName(src) + ' 在等你滑一下验证，滑完会自动接着抓' + (nh?.since ? '（从 ' + ago(nh.since) + ' 开始等）' : '')), btn));
    }
  }
  function go(p, a = '') {
    X.route = { page: p, arg: a };
    keep('vx-xt-route', X.route);
    if (main && X.meta) route();
  }
  function route() {
    hooks.cleanup.forEach(f => f());
    hooks = { status: [], data: [], cleanup: [] };
    closePlayer();
    let { page: pg, arg } = X.route;
    if (pg === 'p' && !X.meta.sources[arg]) pg = 'board';
    drawSide();
    page = h('div', { class: 'xt-page xt-page-' + pg });
    clear(main).append(banner, page);
    main.scrollTop = 0;
    drawBanner();
    try {
      if (pg === 'p') renderPlatform(page, arg);
      else if (pg === 'account' && arg) renderAccountDetail(page, arg);
      else if (pg === 'accounts') renderAccounts(page);
      else if (pg === 'settings') renderSettings(page);
      else renderBoard(page);
    } catch (e) { console.error(e); page.append(errorBox('页面出错：' + e.message, route)); }
  }

  // 连不上抓取服务：新用户多半是根本没装（热榜是可选功能）。以前只有一句「连不上抓取服务 / 400」加一个点了还是失败的「重试」，像软件坏了。
  // 现在说清：这是什么、没装不影响别的、现在能做什么（Volvox 里没有启动它的办法，照实说）；报错原文和路径收在「技术细节」里
  function offPage(e) {
    const remote = !!X.info?.remote, host = String(X.info?.host || '').replace(/\.local$/, '');
    const li = (...t) => h('li', {}, ...t);
    const row = (k, ...v) => h('div', {}, k, ...v);
    clear(side).append(h('div', { class: 'xt-side-h' }, h('b', {}, '热榜'), h('span', { class: 'xt-side-sub' }, remote ? '抓取机连不上' : '可选功能 · 还没装')));
    clear(main).append(h('div', { class: 'xt-page' }, h('div', { class: 'xt-empty xt-off' },
      h('b', {}, remote ? `连不上抓取机「${host}」上的抓取服务` : '热榜是可选功能，这台电脑上还没有它的抓取服务'),
      h('p', {}, remote ? '热榜的内容是那台电脑在抓，这台电脑只负责看。现在连不上它，所以这一页暂时没有内容。'
        : '热榜把抖音、小红书、B 站、X、YouTube 这些平台上和 AI 有关的热门内容抓到一处看。它靠一个要另外安装的抓取服务（原来叫「选题台」）在后台一直抓，Volvox 自己不带这个服务。'),
      h('ul', {},
        li(remote ? '别的功能不受影响：派活、对话、额度、工具箱都照常用。' : '没装不影响别的功能：派活、对话、额度、工具箱都照常用，这一页可以先不管。'),
        remote ? li('先看那台电脑是不是开着、和这台电脑在同一个网络里，然后点「再连一次」。')
          : li('Volvox 里现在没有「一键安装」或「启动」它的按钮：它要手动部署在一台常开的电脑上（要有 Node 22 以上和 Google Chrome），部署说明的位置在下面「技术细节」里。'),
        remote ? li('那台电脑开着还是连不上：多半是抓取服务没在跑。Volvox 不能从这里启动它，要重新部署一次（办法在下面「技术细节」里）。')
          : li('已经装过的话：确认抓取服务正在运行，再点「再连一次」。')),
      h('div', { class: 'xt-empty-a' },
        h('button', { class: 'btn sm on', onclick: () => setMode('work') }, '回工作台'),
        h('button', { class: 'btn sm', onclick: () => { booting = null; mount(root); } }, icon('refresh'), '再连一次')),
      h('details', {}, h('summary', {}, '技术细节'),
        row('报错原文：', h('code', {}, e?.message || String(e))),
        row('Volvox 在连：', h('code', {}, remote ? String(X.info.host || '') : 'http://127.0.0.1:4319'), remote ? '（另一台电脑上的抓取服务）' : '（这台电脑；没有连接配置文件时默认连本机）'),
        row('抓取服务不在开源版里，需要自己部署一个兼容的服务（默认连本机 http://127.0.0.1:4319）。'),
        row('抓取服务在另一台电脑上时，这台电脑的连接配置文件：', h('code', {}, '~/Library/Application Support/选题台/remote.json'))))));
  }

  async function start() {
    const wrap = main.parentElement;
    wrap?.classList.remove('no-i18n');   // 连接中 / 连不上的说明是界面文字，跟着中英切换走；连上以后整页是抓来的内容，才标成不翻译
    clear(main).append(h('div', { class: 'xt-page' }, loading('正在连接抓取服务…')));
    try {
      X.info = await api('/api/ws/xt', { info: 1 }).catch(() => null);
      X.meta = await xt('/api/meta');
    } catch (e) {
      X.meta = null;
      offPage(e);
      throw e;
    }
    wrap?.classList.add('no-i18n');
    await loadStatus();
    route();
  }

  function mount(el) {
    if (root !== el) {
      root = el;
      side = h('aside', { class: 'xt-side' });
      main = h('div', { class: 'xt-main' });
      banner = h('div', { class: 'xt-banner' });
      layer = h('div', { class: 'xt-layer' });
      el.replaceChildren(h('div', { class: 'xt no-i18n' }, side, main), layer);
      // 点视频：能嵌入的在页面里播，其它照常新开（按住 ⌘ 也是新开）
      el.addEventListener('click', ev => {
        if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
        const a = ev.target.closest?.('a[href][target="_blank"]');
        if (!a || a.hasAttribute('data-noplay')) return;
        if (openPlayer(a.href, a.dataset.title || a.getAttribute('title') || a.textContent.trim())) ev.preventDefault();
      });
    }
    if (!booting) booting = start().catch(() => { booting = null; });
    else if (X.meta) { api('/api/ws/xt', { info: 1 }).then(i => { X.info = i; drawSide(); }).catch(() => {}); hooks.data.forEach(f => f()); }
    booting.then(() => poll());
  }
  return { mount, go };
})();
