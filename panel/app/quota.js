/* Volvox · 额度页（⌘3）
 * 方向：B「点阵数据仪表」（参考 Conductor 用量页）+ C 的「即将加满时刻表」（设计评审/工作台/Gemini-额度页三个方向.md）
 *   顶部：一句话结论 + 7/14/30 天切换
 *   第一排：三个大数字 + 每天用量点阵图 ｜ 模型占比 + 最烧额度的项目
 *   第二排：六家的每个额度窗口（点阵条 + 匀速参考线 + 人话状态）｜ 即将加满时刻表
 */
'use strict';

const QuotaView = (() => {
  const SVC = {
    claude: { name: 'Claude', logo: 'claude', color: '#E87B55' },
    codex: { name: 'Codex', logo: 'codex', color: '#5E8BFF' },
    gemini: { name: 'Gemini', logo: 'gemini', color: '#8E7BFF' },
    grok: { name: 'Grok Bot', logo: 'grok', color: 'var(--grok)' },
    grokbuild: { name: 'Grok Build', logo: 'grokbuild', color: 'var(--grok)' },
    chatcut: { name: 'ChatCut', logo: 'chatcut', color: '#F45D9A' },
    google: { name: 'Flow / Google', logo: 'gemini', color: '#F5C02F' },
    doubao: { name: '豆包语音', logo: 'doubao', color: '#2F7BF6' },
  };
  const TOK = ['claude', 'gemini', 'codex', 'grokbuild'];   // 有本机 token 记录的三家（点阵图堆叠顺序）
  let root = null, state = null, timer = null, range = 14;
  const now = () => Date.now() / 1000;
  const pct = n => Math.max(0, Math.min(100, Math.round(n)));
  // 中英：界面文字在这里直接按语言生成；后端给的中文标签用 tx() 换成英文
  const en = () => S.lang === 'en';
  const L = (zh, e) => en() ? e : zh;
  const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const cap = s => s ? s[0].toUpperCase() + s.slice(1) : s;
  const SRC = { '用量 API': 'usage API', '账号接口': 'account API', '账户': 'account', '官方接口': 'official API', '本地缓存': 'local cache', '本机': 'this Mac', '扩展': 'extension', '网页': 'web', '日志': 'logs', '对话库': 'chat history', '钥匙串': 'keychain', '状态栏': 'status line', '接口': 'API' };
  const tx = s => {
    if (!en() || !s) return s || '';
    return String(s)
      .replace(/(\S+) 已占本周总额度 ([\d.]+)%（最多 ([\d.]+)%）/, '$1 has used $2% of the weekly total (cap $3%)')
      .replace(/近 7 天花了 ([\d.]+) 积分/, '$1 credits in the last 7 days')
      .replace(/剩余 ([\d.]+) 积分/, '$1 credits left').replace(/剩余 ([\d.]+) 点数/, '$1 points left').replace(/ \/ 每月 ([\d.]+)/, ' / $1 per month')
      .replace(/预付余额 ?/, 'Prepaid ')
      .replace(/重置卡 (\d+) 张/, (_, n) => `${n} reset card${n > 1 ? 's' : ''}`).replace(/（最早 (.+?) 到期）/, ' (first expires $1)').replace(/ · (.+?) 到期/, ' · expires $1')
      .replace(/(\d+)月(\d+)日/g, (_, m, d) => MON[m - 1] + ' ' + d)
      .replace('Gemini 网页', 'Gemini web').replace('今日赠送点数', 'Free daily points').replace('Flow 点数', 'Flow points').replace('本月积分', 'Monthly credits')
      .replace('Flow 剩余 ', 'Flow ').replace(/点数/g, 'points').replace(/积分/g, 'credits')
      .replace(/(\d+) ?小时/g, '$1h').replace(/本周/g, 'this week').replace(/ 模型/g, ' models')
      .replace(new RegExp(Object.keys(SRC).join('|'), 'g'), m => ' ' + SRC[m] + ' ')
      .replace(/（/g, ' (').replace(/）/g, ')').replace(/，/g, ', ').replace(/、/g, ', ').replace(/ {2,}/g, ' ').trim();
  };
  const hm = t => new Date(t * 1000).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const dayName = t => {
    const d = new Date(t * 1000), td = new Date();
    const diff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(td.getFullYear(), td.getMonth(), td.getDate())) / 864e5);
    if (en()) return diff === 0 ? 'Today' : diff === 1 ? 'Tomorrow' : diff < 7 ? WD[d.getDay()] : `${MON[d.getMonth()]} ${d.getDate()}`;
    return diff === 0 ? '今天' : diff === 1 ? '明天' : diff === 2 ? '后天' : diff < 7 ? '周' + '日一二三四五六'[d.getDay()] : `${d.getMonth() + 1}月${d.getDate()}日`;
  };
  const rel = t => {
    const d = t - now();
    const n1 = (d / 86400).toFixed(1).replace(/\.0$/, '');
    if (en()) return d <= 0 ? 'due, refreshing' : d < 3600 ? `in ${Math.ceil(d / 60)}m` : d < 86400 ? `in ${Math.round(d / 3600)}h` : `in ${n1}d`;
    if (d <= 0) return '已到点，等刷新';
    if (d < 3600) return Math.ceil(d / 60) + ' 分后';
    if (d < 86400) return Math.round(d / 3600) + ' 时后';
    return n1 + ' 天后';
  };
  const when = t => t ? `${dayName(t)} ${hm(t)}` : L('无固定重置', 'no fixed reset');
  const resetTxt = t => L(`${when(t)} 重置`, `resets ${when(t)}`);
  const wan = n => S.lang === 'en' ? (n >= 1e9 ? (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'K' : String(Math.round(n || 0))) : n >= 1e8 ? (n / 1e8).toFixed(2).replace(/\.?0+$/, '') + ' 亿' : n >= 1e4 ? Math.round(n / 1e4).toLocaleString() + ' 万' : String(Math.round(n || 0));

  // 照现在的速度：到重置时还剩多少 / 什么时候用完（把「富余 / 超速」翻成人话）
  function verdict(w) {
    const left = 100 - w.used;
    if (!w.minutes || !w.resets) return { text: '', cls: '' };
    const total = w.minutes * 60, remain = w.resets - now();
    if (remain <= 0) return { text: L('已到重置时间', 'Reset due'), cls: 'ok' };
    const elapsed = Math.min(1, Math.max(0, 1 - remain / total));
    if (left >= 99) return { text: L('满额待命', 'Full'), cls: 'ok', elapsed };
    if (elapsed < 0.06) return { text: L('刚重置', 'Just reset'), cls: '', elapsed };
    const rate = w.used / (elapsed * total);   // 每秒用掉的百分比
    const runOut = rate > 0 ? left / rate : Infinity;
    if (runOut < remain) return { text: L(`偏快 · 约${when(now() + runOut)}用完`, `Burning fast · runs out ~${when(now() + runOut)}`), cls: 'bad', elapsed };
    const proj = Math.round(left - rate * remain);
    if (proj >= 20) return { text: L(`稳撑 · 预计余 ${proj}%`, `On track · ~${proj}% left at reset`), cls: 'ok', elapsed };
    return { text: proj >= 5 ? L(`刚好够用 · 预计余 ${proj}%`, `Just enough · ~${proj}% left at reset`) : L('紧 · 刚好撑到重置', 'Tight · barely lasts to reset'), cls: 'warn', elapsed };
  }
  const lvl = left => left < 20 ? 'bad' : left < 40 ? 'warn' : '';
  const short = l => en() ? cap(tx(l.replace(' 模型', ''))) : l.replace(' 模型', '').replace('Gemini 网页', '网页版');
  const nm = x => { const own = x.w.label.startsWith(x.svc.name) || /^(Gemini|Claude|Flow)/.test(x.w.label) && x.k !== 'claude'; return en() ? (own ? tx(x.w.label) : x.svc.name + ' · ' + tx(x.w.label)) : own ? x.w.label : x.svc.name + ' ' + x.w.label; };
  const agoTxt = t => {
    if (en()) { const d = now() - t; return !t ? '—' : d < 60 ? 'just now' : d < 3600 ? `${Math.floor(d / 60)}m ago` : d < 86400 ? `${Math.floor(d / 3600)}h ago` : `${Math.floor(d / 86400)}d ago`; }
    const a = ago(t); return a === '刚刚' ? '刚刚' : a + '前';
  };

  // 点阵条：剩下的格子亮，白色竖线 = 照匀速现在该剩多少
  function dots(left, color, elapsed, n = 30) {
    const on = Math.round(pct(left) / 100 * n);
    const box = h('span', { class: 'qd', style: { '--c': color } }, ...Array.from({ length: n }, (_, i) => h('i', { class: i < on ? 'on' : '' })));
    if (elapsed != null) box.append(h('em', { class: 'qd-pace', style: { left: (100 - elapsed * 100) + '%' }, title: L('照匀速用，现在应该剩到这里；亮格超过这条线 = 用得比匀速省', 'At an even pace you\'d be here now. Lit dots past this line = you\'re ahead of pace') }));
    return box;
  }

  function allWindows(q) {
    const out = [];
    for (const [k, svc] of Object.entries(SVC)) for (const w of q[k]?.windows || []) out.push({ k, svc, w, left: 100 - w.used });
    return out;
  }

  function headline(q) {
    const ws = allWindows(q).filter(x => x.w.minutes && x.w.resets > now());
    if (!ws.length) return { text: L('还没有额度数据：连接并登录任意一家 AI 帮手后，这里会显示它还剩多少', 'No quota data yet. Connect and sign in to any AI agent and its remaining quota shows up here'), cls: '' };   // cls 留空 = 没数据（不是「都正常」）
    const worst = ws.slice().sort((a, b) => a.left - b.left)[0];
    const fast = ws.filter(x => verdict(x.w).cls === 'bad');
    const head = fast.length ? L(`${fast.map(nm).join('、')} 用得偏快，照这速度会在重置前用完`, `${fast.map(nm).join(', ')} ${fast.length > 1 ? 'are' : 'is'} burning fast and will run out before reset`) : L('照现在的速度都能撑到重置', 'Everything lasts until reset at this pace');
    return { text: head, worst, cls: fast.length ? 'bad' : 'ok', fast: fast.length };
  }

  // 每天用量点阵图（按家堆叠）
  function chart(daily) {
    const days = daily.slice(-range);
    const total = d => TOK.reduce((n, a) => n + (d[a] || 0), 0);
    const max = Math.max(1, ...days.map(total));
    const ROWS = 20, COLS = 3, unit = max / (ROWS * COLS);
    const svgNS = 'http://www.w3.org/2000/svg';
    const cw = 26, rh = 9.6, W = days.length * cw, H = ROWS * rh;
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('class', 'qc-svg');
    svg.setAttribute('preserveAspectRatio', 'none');
    const cell = 5.4, gap = 2.2, x0 = (cw - (COLS * cell + (COLS - 1) * gap)) / 2;
    let html = '';
    days.forEach((d, i) => {
      const seq = [];
      for (const a of TOK) { const n = Math.round((d[a] || 0) / unit); for (let j = 0; j < n; j++) seq.push(SVC[a].color); }
      for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
        const col = seq[r * COLS + c];
        const x = i * cw + x0 + c * (cell + gap), y = H - (r + 1) * rh + 1.5;
        html += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${cell}" height="${(rh - 3).toFixed(1)}" rx="1.4" fill="${col || 'currentColor'}" fill-opacity="${col ? (i === days.length - 1 ? 1 : .8) : .06}"/>`;
      }
    });
    svg.innerHTML = html;
    const peak = days.reduce((m, d) => total(d) > total(m) ? d : m, days[0]);
    const label = d => { const [, m, dd] = d.day.split('-'); return `${+m}/${+dd}`; };
    const step = Math.ceil(days.length / 7);
    const colW = 100 / days.length;
    return h('div', { class: 'qc' },
      h('div', { class: 'qc-y' }, h('span', {}, wan(max)), h('span', {}, wan(max / 2)), h('span', {}, '0')),
      h('div', { class: 'qc-plot' }, svg,
        h('div', { class: 'qc-hit' }, ...days.map(d => h('i', { title: L(`${label(d)}　共 ${wan(total(d))} token\n`, `${label(d)}  ${wan(total(d))} tokens total\n`) + TOK.map(a => `${SVC[a].name} ${wan(d[a] || 0)}`).join('\n') }))),
        peak && total(peak) ? h('span', { class: 'qc-peak', style: { left: ((days.indexOf(peak) + .5) * colW) + '%', bottom: (total(peak) / max * 100) + '%' } }, wan(total(peak))) : null),
      h('div', { class: 'qc-x' }, ...days.map((d, i) => h('span', {}, i === days.length - 1 ? L('今天', 'Today') : (days.length - 1 - i) % step === 0 ? label(d) : ''))));
  }

  function draw() {
    if (!root || !state) return;
    const q = state.quota || {}, use = state.usage || {};
    const daily = use.daily || [];
    const days = daily.slice(-range);
    const total = days.reduce((n, d) => n + TOK.reduce((m, x) => m + (d[x] || 0), 0), 0);
    const today = daily.length ? TOK.reduce((m, x) => m + (daily[daily.length - 1][x] || 0), 0) : 0;
    const hl = headline(q);
    const w0 = hl.worst;
    const cc = q.chatcut?.extra || {}, gg = q.google?.extra || {}, cx = q.codex?.extra || {}, gk = q.grok?.extra || {};

    // 一个服务一块：每个窗口一行
    const svcBlock = k => {
      const d = q[k], svc = SVC[k];
      if (!d?.windows?.length) return null;
      const ex = d.extra || {};
      const isWorst = w0 && w0.k === k;
      const meta = use[k]?.week != null ? L(`今天 ${wan(use[k].today)} · 7 天 ${wan(use[k].week)} token`, `Today ${wan(use[k].today)} · 7 days ${wan(use[k].week)} tokens`) : k === 'chatcut' ? tx(ex.week_spend || '') : k === 'grok' ? L('云端运行 · 本机没有 token 记录', 'Runs in the cloud · no local token log') : '';
      // 三家：卡片上放角色立绘 + 最紧那个窗口还剩多少（大字）
      const hero = TOK.includes(k) ? (() => {
        const ws = d.windows.filter(w => w.minutes && w.resets), m = ws.slice().sort((a, b) => a.used - b.used).pop();
        if (!m) return null;
        const left = 100 - m.used, v = verdict(m);
        return h('div', { class: 'qs-hero' },
          h('b', { class: 'qs-big ' + lvl(left) }, pct(left), h('small', {}, '%')),
          h('div', { class: 'qs-hl' }, h('span', {}, L('最紧：', 'Tightest: ') + short(m.label)), h('em', {}, `${resetTxt(m.resets)} · ${rel(m.resets)}`), v.text ? h('i', { class: 'qw-v ' + v.cls }, v.text) : null));
      })() : null;
      return h('div', { class: 'qs' + (isWorst ? ' worst' : '') + (hero ? ' has-hero' : ''), style: { '--c': svc.color } },
        hero ? h('span', { class: 'qs-pic', style: { backgroundImage: `url(/assets/char-${k === 'grokbuild' ? 'grok' : k}.png)` } }) : null,
        h('div', { class: 'qs-h' }, logoImg(svc.logo, 'logo lg'), h('b', {}, svc.name), ex.plan ? h('span', { class: 'qs-tag' }, ex.plan) : null,
          isWorst ? h('span', { class: 'qs-tag worst' }, L('最紧', 'Tightest')) : null,
          k === 'codex' && ex.reset_cards ? h('span', { class: 'qs-tag ticket', title: tx(ex.reset_cards) }, (() => { const n = (ex.reset_cards.match(/(\d+)\s*张/) || [])[1], m = ex.reset_cards.match(/(\d+)月(\d+)日/); return L('重置卡', 'Reset card') + ' ×' + (n || 1) + (m ? ' · ' + m[1] + '/' + m[2] : ''); })()) : null,
          k === 'grok' && d.windows.some(w => w.resets && w.resets * 1000 < Date.now()) ? h('span', { class: 'qs-tag stale', title: L('Grok Bot 只在打开时更新这份数据', 'Grok Bot only updates this while it is open') }, L('较早的数据 · 打开 Grok Bot 后更新', 'Stale · updates when Grok Bot is open')) : null,
          h('span', { class: 'qs-meta' }, meta)),
        hero,
        ...d.windows.map(w => {
          const left = 100 - w.used;
          if (k === 'doubao') {   // 剩多少字、哪天到期
            const have = +ex.available_value || 0, all = +ex.total_value || 1, left = have / all * 100;
            return h('div', { class: 'qw' }, h('span', { class: 'qw-l' }, L('剩余字数', 'Characters left')), dots(left, svc.color, null),
              h('b', { class: 'qw-n ' + lvl(left) }, L((have / 1e4).toFixed(2) + ' 万字', (have / 1000).toFixed(1) + 'k chars')),
              h('div', { class: 'qw-sub' }, h('span', { class: 'qw-v ' + (left < 10 ? 'bad' : left < 30 ? 'warn' : 'ok') }, left < 10 ? L('快用完了：该买字数包了（30 元 / 20 万字）', 'Almost out: buy a pack') : L(`共 ${(all / 1e4).toFixed(1)} 万字`, `${all} total`)),
                h('span', { class: 'qw-t' }, w.resets ? L(when(w.resets) + ' 到期', 'expires ' + when(w.resets)) : L('不限期', 'no expiry'))));
          }
          if (k === 'chatcut') {
            const have = +cc.available_value || 0, per = +cc.allowance_value || 100;
            return h('div', { class: 'qw' }, h('span', { class: 'qw-l' }, L('积分余额', 'Credits')), dots(Math.min(100, have / per * 100), svc.color, null),
              h('b', { class: 'qw-n' }, have.toFixed(2).replace(/\.00$/, '')), h('div', { class: 'qw-sub' }, h('span', { class: 'qw-v ok' }, L(`每月补 ${per}`, `${per} added monthly`) + (have > per ? L(` · 结余 ${Math.round(have - per)}`, ` · ${Math.round(have - per)} carried over`) : '')), h('span', { class: 'qw-t' }, L(when(w.resets) + ' 补', 'refills ' + when(w.resets)))));
          }
          const v = verdict(w);
          return h('div', { class: 'qw' + (w.model ? ' model' : '') },
            h('span', { class: 'qw-l', title: w.label }, short(w.label)),
            dots(left, svc.color, v.elapsed),
            h('b', { class: 'qw-n ' + lvl(left) }, pct(left) + '%'),
            h('div', { class: 'qw-sub' }, h('span', { class: 'qw-v ' + v.cls }, w.minutes ? v.text : k === 'google' ? tx((gg.balance || '').replace('Flow ', '').replace(/（.*/, '')) : ''),
              h('span', { class: 'qw-t' }, w.resets ? `${resetTxt(w.resets)} · ${rel(w.resets)}` : '')));
        }),
        k === 'claude' && ex.share ? h('div', { class: 'qs-note' }, tx(ex.share)) : null,
        k === 'doubao' && ex.login ? h('div', { class: 'qs-note' }, ex.login) : null,
        k === 'doubao' ? h('div', { class: 'qs-note' }, L('Claude / Codex / Gemini / Grok 四个角色念提醒、对话模式念回复都用它；同一句话有缓存，不重复扣字', 'Used for the four character voices; repeated lines are cached')) : null,
        h('div', { class: 'qs-src' }, L(`更新于 ${agoTxt(d.updated)} · ${d.source || ''}`, `Updated ${agoTxt(d.updated)} · ${tx(d.source || '')}`)));
    };

    // 即将加满时刻表
    const upcoming = allWindows(q).filter(x => x.w.resets && x.w.resets > now() && x.w.minutes).sort((a, b) => a.w.resets - b.w.resets).slice(0, 12);
    const tt = h('div', { class: 'qcard qt' },
      h('div', { class: 'qcard-h' }, h('b', {}, L('即将加满时刻表', 'Refill timetable')), h('em', {}, L('按时间先后', 'Soonest first'))),
      h('div', { class: 'qt-sub' }, L('决定今晚什么时候开大活：快加满的窗口可以放开用', 'Plan the big runs: windows about to refill are safe to spend')),
      ...upcoming.map(x => h('div', { class: 'qt-row' + (w0 && x.w === w0.w ? ' worst' : '') + (x.left >= 99 ? ' full' : '') },
        h('span', { class: 'qt-when' }, h('b', {}, dayName(x.w.resets)), hm(x.w.resets)),
        h('i', { class: 'qt-dot', style: { background: x.svc.color } }),
        h('span', { class: 'qt-what' }, h('span', { title: nm(x) }, x.svc.name.split(' ')[0] + ' · ' + short(x.w.label).replace(/^(Gemini|Claude|Flow)\s*·?\s*/, '')), h('em', {}, x.left >= 99 ? L('本来就满', 'Already full') : L(`现在剩 ${pct(x.left)}%`, `${pct(x.left)}% left now`))),
        h('span', { class: 'qt-rel' }, rel(x.w.resets)))),
      upcoming.length ? null : h('div', { class: 'cv-empty sm' }, L('还没有额度数据。有了以后，这里按时间先后列出各家什么时候加满', 'No quota data yet. Once there is, this lists when each quota refills, soonest first')));

    // 模型占比 + 最烧额度的项目（近 7 天）
    const wk = TOK.map(a => ({ a, n: use[a]?.week || 0 }));
    const wkSum = wk.reduce((n, x) => n + x.n, 0), wkTotal = wkSum || 1;
    const none = t => h('div', { class: 'cv-empty sm' }, t);   // 空卡片里的一句说明
    const projs = (use.projects || []).slice(0, 6);
    const pmax = Math.max(1, ...projs.map(p => p.total));
    const share = h('div', { class: 'qcard qm' },
      h('div', { class: 'qcard-h' }, h('b', {}, L('模型占比', 'Model mix')), h('em', {}, L('近 7 天 · 本机对话记录', 'Last 7 days · local chat logs'))),
      ...(wkSum ? wk.map(({ a, n }) => h('div', { class: 'qm-row' }, h('i', { class: 'qt-dot', style: { background: SVC[a].color } }), h('span', {}, SVC[a].name),
        dots(n / wkTotal * 100, SVC[a].color, null, 24), h('b', {}, wan(n)), h('em', {}, Math.round(n / wkTotal * 100) + '%')))
        : [none(L('近 7 天还没有用量，用过之后这里显示各家各占多少', 'No usage in the last 7 days. Once you use them, this shows each agent\'s share'))]),
      h('div', { class: 'qcard-h sub' }, h('b', {}, L('最烧额度的项目', 'Top projects by usage')), h('em', {}, L('近 7 天 · 点一下进项目', 'Last 7 days · click to open'))),
      ...projs.map(p => h('div', { class: 'qp-row', title: p.project || L('不在任何项目文件夹里（比如在家目录直接开的对话）', 'Not inside any project folder (e.g. chats started in your home folder)'), onclick: () => { if (p.project && S.projects.some(x => x.path === p.project)) { setMode('work'); switchProject(p.project, null); } } },
        h('span', { class: 'qp-n' }, Direct.isChatPath(p.project) ? L('直接聊', 'Direct chats') : p.project ? base(p.project) : L('不在项目里的对话', 'Chats outside projects')),
        h('span', { class: 'qp-bar' }, ...TOK.filter(a => p[a]).map(a => h('i', { style: { width: (p[a] / pmax * 100) + '%', background: SVC[a].color } }))),
        h('b', {}, wan(p.total)))),
      projs.length ? null : none(L('还没有项目用过额度，派出任务后这里列出最费额度的几个项目', 'No project has used quota yet. After you run tasks, the heaviest projects are listed here')));
    // 额度条上有没有画「匀速参考线」（白色竖线）：一条都没有时，页脚那句图例说明就不出现
    const hasPace = allWindows(q).some(x => !['doubao', 'chatcut'].includes(x.k) && verdict(x.w).elapsed != null);
    const anySvc = Object.keys(SVC).some(k => q[k]?.windows?.length) || !!use.grokbuild;

    root.replaceChildren(h('div', { class: 'qv2' },
      h('div', { class: 'qv2-head' },
        hl.cls ? h('span', { class: 'qv2-pill ' + hl.cls }, h('i', {}), hl.cls === 'bad' ? L(`${hl.fast} 项用得偏快`, `${hl.fast} burning fast`) : L('都能撑到重置', 'All last to reset'))
          : h('span', { class: 'qv2-pill', style: { color: 'var(--ink-3)', background: 'var(--hud-chip, rgba(127,127,127,.08))', borderColor: 'var(--border)' } }, h('i', { style: { boxShadow: 'none' } }), L('还没数据', 'No data yet')),   // 没数据：灰牌（默认的牌是绿的，会被当成「一切正常」）
        h('h1', {}, hl.text + (w0 ? L('，最紧的是 ', '. Tightest: ') : ''), w0 ? h('span', { class: 'hot' }, L(`${nm(w0)}（剩 ${pct(w0.left)}% · ${when(w0.w.resets)} 重置）`, `${nm(w0)} (${pct(w0.left)}% left · ${resetTxt(w0.w.resets)})`)) : null),
        h('div', { class: 'seg' }, ...[7, 14, 30].map(n => h('button', { class: range === n ? 'on' : '', onclick: () => { range = n; draw(); } }, n + L(' 天', 'd')))),
        h('button', { class: 'btn', onclick: refresh }, L('立刻刷新', 'Refresh now'))),
      h('div', { class: 'qv2-row1' },
        h('div', { class: 'qcard qk' },
          h('div', { class: 'qk-trio' },
            h('div', {}, h('em', {}, L(`近 ${range} 天总消耗`, `Used in ${range} days`)), h('b', {}, wan(total), h('small', {}, ' tokens')), h('span', {}, L(`今天 ${wan(today)} · 日均 ${wan(total / Math.max(1, days.length))}`, `Today ${wan(today)} · daily avg ${wan(total / Math.max(1, days.length))}`))),
            h('div', { class: 'hot' }, h('em', {}, L('最紧的额度', 'Tightest quota')), w0 ? h('b', {}, L('剩 ' + pct(w0.left) + '%', pct(w0.left) + '% left'), h('small', {}, ' ' + nm(w0))) : h('b', {}, '—'), h('span', {}, w0 ? `${resetTxt(w0.w.resets)} · ${verdict(w0.w).text}` : '')),
            h('div', {}, h('em', {}, L('储值与备用', 'Credits & spares')), q.chatcut?.windows?.length ? h('b', {}, (+cc.available_value || 0).toFixed(0), h('small', {}, L(' ChatCut 积分', ' ChatCut credits'))) : h('b', {}, '—'),
              h('span', {}, [gg.balance ? tx(gg.balance.replace(/（.*/, '').replace('Flow 剩余 ', 'Flow ')) : '', cx.reset_count ? L(`Codex 重置卡 ${cx.reset_count} 张`, `Codex ${cx.reset_count} reset card${cx.reset_count > 1 ? 's' : ''}`) : '', gk.balance ? 'xAI\u00a0API\u00a0' + gk.balance.replace('预付余额 ', '').replace(/ /g, '\u00a0') : '', q.doubao?.extra?.available_value ? L('豆包语音 ' + (+q.doubao.extra.available_value / 1e4).toFixed(1) + ' 万字', 'Doubao voice ' + q.doubao.extra.available_value + ' chars') : ''].filter(Boolean).join(' · ')))),
          h('div', { class: 'qcard-h sub' }, h('b', {}, L('每天用了多少', 'Daily usage')), h('em', {}, L('鼠标放到某一天上看明细', 'Hover a day for details')),
            h('span', { class: 'qk-leg' }, ...TOK.map(a => h('span', {}, h('i', { class: 'qt-dot', style: { background: SVC[a].color } }), SVC[a].name)))),
          !daily.length ? h('div', { class: 'cv-empty sm' }, L('还没整理出每天的用量（后台第一次整理要半分钟）', 'Daily usage isn\'t ready yet (the first pass takes about 30 seconds)'))
            : total > 0 ? chart(daily)
            : h('div', { class: 'cv-empty sm' }, L(`这 ${range} 天还没有用量：派出第一个任务后，这里会按天画出各家用了多少`, `No usage in these ${range} days. After your first task, this chart shows how much each agent used per day`))),   // 全是 0 就不画空坐标
        share),
      h('div', { class: 'qv2-row2' },
        h('div', { class: 'qv2-col' }, svcBlock('claude'), svcBlock('gemini'), svcBlock('chatcut'), svcBlock('doubao'),
          anySvc ? null : h('div', { class: 'qcard' }, h('div', { class: 'cv-empty sm' }, h('b', {}, L('这里会放各家的额度条', 'Each agent\'s quota bars go here')),
            L('现在一家的额度都还没拿到：没装、没登录，或者刚连上还没来得及取。连好之后点右上角「立刻刷新」，十几秒后更新。', 'No quota has been fetched yet: not installed, not signed in, or only just connected. Once connected, click “Refresh now” at the top right; it updates in about 15 seconds.')))),   // 「在设置里检查」的按钮在页面底下那一条里
        h('div', { class: 'qv2-col' }, svcBlock('codex'), svcBlock('grok'), (() => {
          if (q.grokbuild?.windows?.length) return svcBlock('grokbuild');
          const gb = use.grokbuild;
          if (!gb) return null;
          return h('div', { class: 'qs', style: { '--c': 'var(--grok)' } },
            h('div', { class: 'qs-h' }, logoImg('grokbuild', 'logo lg'), h('b', {}, 'Grok Build'), h('span', { class: 'qs-tag' }, L('命令行', 'CLI')),
              h('span', { class: 'qs-meta' }, L(`今天 ${wan(gb.today)} · 7 天 ${wan(gb.week)} token`, `Today ${wan(gb.today)} · 7 days ${wan(gb.week)} tokens`))),
            h('div', { class: 'qs-gb' }, h('b', {}, '$' + (gb.cost_week || 0).toFixed(2)), h('span', {}, L(`近 7 天名义成本 · ${gb.sessions_week} 段对话`, `Nominal cost, 7 days · ${gb.sessions_week} sessions`))),
            h('div', { class: 'qs-src' }, L('剩余额度：Grok 账号的订阅额度，命令行读不到，打开 grok 输入 /usage 查看', 'Remaining quota: your Grok subscription; not readable from the CLI — run /usage inside grok')));
        })(), svcBlock('google')),
        tt),
      // 没数据的服务不占卡片位，在这里说一声（新用户知道是没接上，不是坏了）
      (() => {
        const miss = ['claude', 'codex', 'gemini', 'grokbuild', 'grok', 'chatcut', 'google'].filter(k => !q[k]?.windows?.length);
        if (!miss.length) return null;
        return h('div', { class: 'qv2-miss' }, h('span', {}, L('没显示的：', 'Not shown: ') + miss.map(k => SVC[k]?.name || k).join(L('、', ', ')) + L('（没装、没登录，或还没用过）', ' (not installed, not signed in, or not used yet)')),
          typeof Setup !== 'undefined' ? h('button', { class: 'btn ghost', onclick: () => Setup.settings() }, L('在设置里检查', 'Check in Settings')) : null);
      })(),
      !hasPace ? null : h('div', { class: 'qv2-foot' }, h('span', { class: 'qd-legend' }, h('em', {}), L('白色竖线 = 照匀速用，现在应该剩到的位置；亮格超过它，说明用得比匀速省', 'White line = where you\'d be at an even pace. Lit dots past it mean you\'re ahead of pace')))));
  }
  async function load() { try { state = await api('/api/state'); draw(); } catch (e) {} }
  async function refresh() { try { await fetch('/api/refresh', { method: 'POST', headers: { 'X-App-Token': APP_TOKEN } }); toast(L('已让后台去拿最新的，十几秒后更新', 'Fetching the latest — updates in about 15 seconds')); setTimeout(load, 12000); } catch (e) {} }
  function mount(el) {
    root = el;
    load();
    clearInterval(timer);
    timer = setInterval(() => { if (S.mode === 'quota' && !document.hidden) load(); }, 15000);
  }
  return { mount };
})();
