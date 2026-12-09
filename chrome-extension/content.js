// 读页面上显示的积分 / 用量文字，交给 background.js 发到本机面板。
// Flow 已从 labs.google 搬到 flow.google.com；点数显示在右上角头像弹出的 Google 账号弹层里，
// 那是嵌在页面里的 ogs.google.com 小窗口，所以也要在里面运行，并按「外层页面」判断属于 Flow 还是 Gemini
const IN_FRAME = window.top !== window;
const OUTER = (location.ancestorOrigins && location.ancestorOrigins.length)
  ? location.ancestorOrigins[location.ancestorOrigins.length - 1] : location.origin;
const HOSTS = location.hostname + ' ' + OUTER;
// one.google.com/ai/activity 是「AI 点数活动」页（从 Flow 头像菜单点点数进去），余额就是 Flow 点数
const SITE = /flow\.google\.com|labs\.google|one\.google\.com/.test(HOSTS) ? 'flow' : /gemini\.google\.com/.test(HOSTS) ? 'gemini' : null;
const WORDS = SITE === 'flow'
  ? /credit|积分|点数|抵用金/i
  : /usage|limit|用量|限制|额度|已使用|剩余|重置|resets?|refresh/i;

// Gemini 只在「用量限额」页（gemini.google.com/usage，多账号时是 /u/1/usage）采集；
// 普通聊天页什么都不读、不挂 MutationObserver / message 监听，也不发任何东西（C5）
const GEMINI_USAGE = /^\/(u\/\d+\/)?usage(\/|$)/;
function active() {
  if (!SITE) return false;
  if (SITE === 'gemini') return !IN_FRAME && location.hostname === 'gemini.google.com' && GEMINI_USAGE.test(location.pathname);
  return true;
}

let jsonFields = [];
let lastSent = '';

function onPageMessage(e) {
  if (e.source !== window || !e.data || !e.data.__agentPanel) return;
  jsonFields = jsonFields.concat(e.data.fields.map(f => [e.data.url + ' :: ' + f[0], f[1]])).slice(-60);
  schedule();
}

function visibleLines() {
  const text = document.body ? document.body.innerText : '';
  return text.split('\n').map(s => s.trim()).filter(Boolean);
}

function collect() {
  const lines = visibleLines();
  const snippets = [];
  lines.forEach((line, i) => {
    if (line.length < 120 && WORDS.test(line)) {
      // 关键词所在行加上前后各一行，数字常在相邻行
      snippets.push([lines[i - 1] || '', line, lines[i + 1] || ''].join(' ¦ ').slice(0, 240));
    }
  });
  let credits = null;
  if (SITE === 'flow') {
    // 先看写着「余额 / 可用 / 剩余」的行，再看其他行；跳过「-20 点数」这类扣点记录和套餐介绍
    const ranked = [...snippets.filter(s => /余额|可用|剩余|balance|available/i.test(s)),
                    ...snippets.filter(s => !/余额|可用|剩余|balance|available/i.test(s))];
    for (const s of ranked) {
      if (/每天|每月|per (day|month)|\/月/i.test(s)) continue;   // 跳过套餐介绍里的「每天 50 个点数」
      if (/[-+−]\s?\d/.test(s)) continue;                       // 跳过扣点 / 加点记录
      const m = s.match(/(\d[\d,]*)\s*(?:个\s*)?(?:Google\s*Flow\s*)?(?:AI\s*)?(?:credits?|积分|点数)/i) || s.match(/(?:credits?|积分|点数)[^\d]{0,8}(\d[\d,]*)/i);
      if (m) { credits = Number(m[1].replace(/,/g, '')); break; }
    }
  }
  // one.google.com 的「Google Flow 活动记录」页：按标题取它下面那行的数字，最准
  let dailyLeft = null, aiCredits = null;
  if (/one\.google\.com/.test(location.hostname)) {
    const numAfter = re => {
      const i = lines.findIndex(l => re.test(l));
      if (i < 0) return null;
      for (const l of lines.slice(i + 1, i + 3)) if (/^[\d,]+$/.test(l)) return Number(l.replace(/,/g, ''));
      return null;
    };
    const flow = numAfter(/抵用金|Flow credits?$/i);
    if (flow != null) credits = flow;
    aiCredits = numAfter(/^AI\s*(点数|credits?)$/i);
    const d = lines.join('\n').match(/今天还剩\s*([\d,]+)\s*个|([\d,]+)\s*(?:Flow\s*)?credits?\s*left today/i);
    if (d) dailyLeft = Number((d[1] || d[2]).replace(/,/g, ''));
  }
  // gemini.google.com/usage「用量限额」页：按「当前用量」「每周限额」两个标题分块读
  let geminiWindows = null;
  if (SITE === 'gemini' && /\/usage/.test(location.pathname)) {
    const blocks = [];
    let cur = null;
    for (const l of lines) {
      if (/^当前用量|^Current usage/i.test(l)) { cur = {label: '5 小时', used: null, reset: null}; blocks.push(cur); continue; }
      if (/^每周限额|^Weekly limit/i.test(l)) { cur = {label: '本周', used: null, reset: null}; blocks.push(cur); continue; }
      if (!cur) continue;
      const u = l.match(/已使用\s*(\d{1,3}(?:\.\d+)?)\s*%|(\d{1,3}(?:\.\d+)?)\s*%\s*used/i);
      if (u && cur.used == null) cur.used = Number(u[1] || u[2]);
      const r = l.match(/重置时间[：:]\s*(.+)$|Resets?\s+(?:at|on)?\s*(.+)$/i);
      if (r && cur.reset == null) cur.reset = (r[1] || r[2]).trim();
    }
    const ok = blocks.filter(b => b.used != null);
    if (ok.length) geminiWindows = ok;
  }
  // 没认出时，带上页面里「含数字的短行」作样本，方便在本机调准解析
  const digits = credits == null ? lines.filter(l => l.length <= 40 && /\d/.test(l)).slice(0, 40) : [];
  return {site: SITE, url: location.pathname, credits, dailyLeft, aiCredits, geminiWindows, snippets: snippets.slice(0, 30),
          json: jsonFields.slice(-30), digits};
}

// 节流而不是防抖：Flow 页面一直有动画，防抖会被无限推迟、永远发不出去
let timer = null;
function schedule() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    if (!active()) return;
    const data = collect();
    if (IN_FRAME && !data.snippets.length) return;   // 小窗口里没找到相关文字就不发
    // 每个页面至少报一次（哪怕什么都没认出），之后只在内容变化时再发
    const sig = JSON.stringify([data.credits, data.dailyLeft, data.aiCredits, data.geminiWindows, data.snippets, data.json, data.digits.length ? 1 : 0]);
    if (sig === lastSent) return;
    lastSent = sig;
    chrome.runtime.sendMessage({type: 'google-usage', data}).catch(() => {});
  }, 2000);
}

// 只在该采集的页面上才挂监听；离开（Gemini 是单页应用，点到聊天页不会重新加载）就全部拆掉
let observer = null;
function start() {
  if (observer) return;
  window.addEventListener('message', onPageMessage);
  observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, {subtree: true, childList: true, characterData: true});
  schedule();
}
function stop() {
  if (!observer) return;
  observer.disconnect(); observer = null;
  window.removeEventListener('message', onPageMessage);
  clearTimeout(timer); timer = null;
  jsonFields = []; lastSent = '';
}
function check() { active() ? start() : stop(); }
check();
// Gemini 顶层页：只看地址有没有变成 /usage（不读页面内容），变了再开始 / 停止
if (SITE === 'gemini' && !IN_FRAME) {
  if (window.navigation && window.navigation.addEventListener) window.navigation.addEventListener('currententrychange', () => setTimeout(check, 300));
  window.addEventListener('popstate', () => setTimeout(check, 300));
  setInterval(check, 5000);   // 兜底：只比较 location.pathname，很轻
}
