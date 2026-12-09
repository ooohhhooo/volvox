// 开机动画样稿 · 公用：舞台缩放、时间轴（等后台时暂停 / 跳过 / 定格）、品牌记号
// 网址参数：?wait=3000 模拟后台 3 秒后才连上；?t=1200 定格在第 1200 毫秒（检查画面用）
const Q = new URLSearchParams(location.search);
const WAIT = +(Q.get('wait') || 0);
const SEEK = Q.has('t') ? +Q.get('t') : null;
// 在 Volvox 里（Swift 给了 boot 通道）：等 Swift 说「工作台好了」才往下播
const NATIVE = !!(window.webkit && webkit.messageHandlers && webkit.messageHandlers.boot);
const post = (action, d = {}) => { try { webkit.messageHandlers.boot.postMessage({ action, ...d }); } catch (e) {} };
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const MARK_DEFS = ["<linearGradient id=\"a0\" gradientUnits=\"userSpaceOnUse\" x1=\"69.69615506024417\" y1=\"46.52703644666139\" x2=\"38.528471272979075\" y2=\"33.616959114220165\"><stop stop-color=\"#FFB08A\"/><stop offset=\"1\" stop-color=\"#E2602F\"/></linearGradient>", "<linearGradient id=\"a1\" gradientUnits=\"userSpaceOnUse\" x1=\"31.23060179715305\" y1=\"72.36849773907416\" x2=\"78.2050341276408\" y2=\"57.557516116993604\"><stop stop-color=\"#9DBBFF\"/><stop offset=\"1\" stop-color=\"#3F6FF5\"/></linearGradient>", "<linearGradient id=\"a2\" gradientUnits=\"userSpaceOnUse\" x1=\"56.6854548401768\" y1=\"12.08490150902999\" x2=\"15.107150199088977\" y2=\"66.27080307701694\"><stop stop-color=\"#CDC2FF\"/><stop offset=\"1\" stop-color=\"#7A62F0\"/></linearGradient>"];
const MARK_PATHS = [["M39.8 50a10.2 10.2 0 1 0 20.4 0a10.2 10.2 0 1 0 -20.4 0Z", "#FF7A4A"], ["M74.41 45.61L74.23 44.89L74 44.09L73.74 43.3L73.46 42.53L73.14 41.77L72.81 41.02L72.44 40.28L72.06 39.56L71.64 38.85L71.21 38.16L70.75 37.49L70.27 36.83L69.77 36.2L69.25 35.58L68.71 34.98L68.16 34.4L67.58 33.85L66.98 33.31L66.37 32.79L65.75 32.3L65.11 31.83L64.45 31.39L63.79 30.97L63.11 30.57L62.42 30.2L61.71 29.85L61 29.52L60.28 29.22L59.56 28.95L58.82 28.7L58.08 28.48L57.34 28.29L56.59 28.12L55.83 27.97L55.08 27.85L54.32 27.76L53.57 27.69L52.81 27.65L52.05 27.64L51.3 27.65L50.55 27.69L49.81 27.75L49.06 27.84L48.33 27.95L47.6 28.08L46.88 28.24L46.16 28.43L45.46 28.64L44.76 28.87L44.08 29.12L43.41 29.4L42.74 29.7L42.09 30.01L41.46 30.35L40.84 30.71L40.23 31.09L39.64 31.49L39.06 31.91L38.5 32.35L37.97 32.79L37.77 32.96L37.63 33.18L37.55 33.43L37.53 33.69L37.58 33.94L37.7 34.18L37.87 34.37L38.09 34.52L38.34 34.6L38.6 34.61L38.85 34.56L39.09 34.45L39.67 34.14L40.24 33.86L40.82 33.61L41.41 33.37L42 33.16L42.59 32.96L43.19 32.79L43.79 32.64L44.4 32.51L45.01 32.4L45.62 32.31L46.22 32.24L46.83 32.19L47.44 32.16L48.05 32.15L48.65 32.17L49.25 32.2L49.85 32.25L50.44 32.32L51.02 32.42L51.61 32.53L52.18 32.66L52.75 32.81L53.31 32.97L53.86 33.16L54.41 33.36L54.94 33.58L55.47 33.82L55.98 34.07L56.49 34.34L56.98 34.63L57.46 34.93L57.93 35.24L58.39 35.57L58.83 35.91L59.26 36.27L59.68 36.64L60.08 37.02L60.47 37.41L60.84 37.82L61.2 38.23L61.55 38.65L61.87 39.09L62.19 39.53L62.48 39.98L62.76 40.44L63.03 40.91L63.27 41.38L63.5 41.86L63.72 42.34L63.92 42.83L64.1 43.33L64.26 43.82L64.41 44.32L64.54 44.83L64.66 45.33L64.76 45.84L64.84 46.35L64.91 46.85L64.98 47.44L65.38 48.63L66.07 49.67L67.01 50.5L68.13 51.06L69.36 51.32L70.61 51.24L71.8 50.84L72.84 50.15L73.67 49.21L74.23 48.09L74.48 46.87Z", "url(#a0)"], ["M27.83 76.56L28.69 77.2L29.64 77.85L30.61 78.47L31.61 79.06L32.62 79.6L33.65 80.11L34.69 80.59L35.75 81.02L36.82 81.42L37.9 81.79L39 82.11L40.1 82.39L41.2 82.64L42.32 82.85L43.43 83.02L44.55 83.15L45.67 83.25L46.79 83.3L47.91 83.32L49.03 83.3L50.15 83.24L51.25 83.15L52.36 83.01L53.45 82.84L54.54 82.64L55.61 82.39L56.68 82.11L57.73 81.8L58.77 81.45L59.8 81.07L60.8 80.65L61.8 80.2L62.77 79.72L63.72 79.21L64.66 78.66L65.57 78.09L66.46 77.49L67.33 76.86L68.17 76.2L68.99 75.51L69.79 74.8L70.55 74.07L71.29 73.31L72.01 72.53L72.69 71.72L73.35 70.9L73.97 70.05L74.56 69.19L75.13 68.31L75.66 67.42L76.16 66.51L76.63 65.58L77.06 64.64L77.47 63.69L77.83 62.73L78.17 61.76L78.47 60.79L78.74 59.8L78.97 58.81L79.17 57.83L79.2 57.57L79.18 57.31L79.08 57.07L78.92 56.86L78.72 56.7L78.48 56.6L78.22 56.56L77.96 56.59L77.72 56.68L77.51 56.84L77.35 57.04L77.24 57.28L76.9 58.18L76.54 59.05L76.14 59.9L75.72 60.74L75.27 61.56L74.8 62.36L74.3 63.15L73.78 63.91L73.23 64.66L72.66 65.38L72.07 66.08L71.46 66.76L70.82 67.42L70.17 68.05L69.5 68.66L68.8 69.25L68.1 69.81L67.37 70.34L66.63 70.85L65.88 71.33L65.11 71.79L64.33 72.21L63.54 72.62L62.74 72.99L61.93 73.33L61.11 73.65L60.28 73.94L59.45 74.2L58.61 74.43L57.77 74.63L56.92 74.8L56.07 74.95L55.21 75.06L54.36 75.15L53.51 75.21L52.65 75.24L51.8 75.24L50.95 75.21L50.11 75.16L49.27 75.07L48.44 74.96L47.61 74.83L46.79 74.66L45.98 74.47L45.18 74.26L44.38 74.01L43.6 73.75L42.83 73.45L42.07 73.14L41.33 72.8L40.59 72.43L39.88 72.05L39.17 71.64L38.48 71.21L37.81 70.76L37.16 70.29L36.52 69.8L35.9 69.29L35.29 68.77L34.63 68.17L33.43 67.44L32.08 67.04L30.67 67L29.3 67.33L28.06 68L27.04 68.97L26.3 70.17L25.9 71.52L25.86 72.93L26.19 74.3L26.86 75.54Z", "url(#a1)"], ["M57.62 6.16L56.12 5.97L54.51 5.84L52.9 5.77L51.29 5.76L49.68 5.81L48.08 5.92L46.48 6.09L44.89 6.32L43.32 6.61L41.76 6.95L40.22 7.35L38.7 7.81L37.19 8.33L35.71 8.89L34.26 9.51L32.83 10.18L31.42 10.91L30.05 11.68L28.71 12.5L27.41 13.37L26.13 14.28L24.9 15.24L23.7 16.24L22.55 17.28L21.43 18.37L20.36 19.49L19.33 20.64L18.35 21.83L17.41 23.06L16.52 24.31L15.68 25.59L14.89 26.91L14.14 28.24L13.45 29.6L12.81 30.98L12.23 32.39L11.69 33.81L11.21 35.24L10.78 36.69L10.41 38.15L10.09 39.62L9.83 41.09L9.62 42.58L9.47 44.06L9.37 45.55L9.32 47.04L9.33 48.52L9.39 50L9.51 51.47L9.68 52.94L9.91 54.39L10.18 55.83L10.51 57.26L10.89 58.67L11.32 60.06L11.8 61.44L12.33 62.79L12.91 64.11L13.53 65.42L14.19 66.68L14.33 66.9L14.52 67.08L14.75 67.2L15 67.27L15.26 67.26L15.51 67.18L15.74 67.05L15.92 66.86L16.04 66.63L16.1 66.38L16.09 66.12L16.02 65.86L15.55 64.57L15.13 63.27L14.75 61.96L14.43 60.65L14.16 59.33L13.93 58L13.76 56.66L13.63 55.33L13.55 53.99L13.52 52.66L13.54 51.33L13.61 50L13.72 48.68L13.88 47.37L14.09 46.07L14.35 44.78L14.65 43.5L15 42.24L15.39 41L15.82 39.77L16.3 38.56L16.82 37.38L17.39 36.21L17.99 35.07L18.63 33.96L19.31 32.87L20.03 31.81L20.78 30.78L21.57 29.78L22.39 28.81L23.25 27.88L24.13 26.98L25.05 26.11L25.99 25.28L26.96 24.49L27.96 23.73L28.98 23.01L30.02 22.33L31.09 21.69L32.17 21.1L33.27 20.54L34.39 20.02L35.53 19.55L36.68 19.11L37.84 18.72L39.01 18.38L40.19 18.07L41.38 17.81L42.57 17.59L43.77 17.42L44.97 17.29L46.17 17.2L47.37 17.15L48.57 17.15L49.76 17.19L50.95 17.27L52.14 17.4L53.31 17.56L54.48 17.76L55.75 18.01L57.32 18.05L58.84 17.68L60.22 16.94L61.35 15.86L62.17 14.52L62.61 13.02L62.65 11.45L62.29 9.93L61.54 8.55L60.46 7.42L59.12 6.6Z", "url(#a2)"]];
// 品牌记号「环伴·拖尾」：核心 + 三条拖尾，每条单独一个元素，好分开做动画
function markSVG(id) {
  const defs = MARK_DEFS.map(d => d.replace(/id="(a\d)"/, `id="${id}-$1"`)).join('');
  const ps = MARK_PATHS.map(([d, f], i) => `<path class="${i ? 'arc arc' + i : 'core'}" d="${d}" fill="${f.replace(/url\(#(a\d)\)/, `url(#${id}-$1)`)}"/>`).join('');
  return `<svg viewBox="0 0 100 100" class="mark"><defs>${defs}</defs>${ps}</svg>`;
}

const Boot = {
  total: 0, hold: 0, ready: WAIT === 0 && !NATIVE, holding: false, holdStart: 0, holdAcc: 0, done: false,
  main: [], cruise: [], loops: [], onHold: [], onResume: [],
  fit() { const s = (NATIVE ? Math.max : Math.min)(innerWidth / 1440, innerHeight / 900); this.s = s; $('#stage').style.setProperty('--s', s); },
  // 时间轴上的一段动画：delay 就是在第几毫秒开始
  a(el, kf, delay, duration, easing = 'cubic-bezier(.16,1,.3,1)', extra = {}) {
    const els = typeof el === 'string' ? $$(el) : [].concat(el);
    return els.map(e => { const an = e.animate(kf, { delay, duration, easing, fill: 'both', ...extra }); an.pause(); this.main.push(an); return an; });
  },
  // 等后台期间才放的循环动画
  c(el, kf, duration, extra = {}) {
    const els = typeof el === 'string' ? $$(el) : [].concat(el);
    els.forEach(e => { const an = e.animate(kf, { duration, iterations: Infinity, ...extra }); an.cancel(); this.cruise.push(an); });
  },
  now() { return this.master ? this.master.currentTime || 0 : 0; },
  holdT() { return this.holdAcc + (this.holding ? performance.now() - this.holdStart : 0); },
  loop(fn) { this.loops.push(fn); },
  start({ total, hold }) {
    this.total = total; this.hold = hold;
    this.master = document.body.animate([{ opacity: 1 }, { opacity: 1 }], { duration: total, fill: 'both' }); this.master.pause();
    this.main.push(this.master);
    $('#stage').insertAdjacentHTML('beforeend', '<div class="skip">点击 / <b>ESC</b> 跳过</div>');
    this.a('.skip', [{ opacity: 0 }, { opacity: 1 }], 450, 400, 'ease');
    if (SEEK !== null) { this.main.forEach(a => a.currentTime = SEEK); this.loops.forEach(f => f(SEEK, 0)); return; }
    if (!this.ready && WAIT) setTimeout(() => { this.ready = true; if (this.holding) this.resume(); }, WAIT);
    this.main.forEach(a => a.play());
    const tick = () => {
      if (this.done) return;
      const t = this.now();
      if (!this.ready && !this.holding && t >= hold) this.pause();
      this.loops.forEach(f => f(this.holding ? hold : t, this.holdT()));
      if (t >= total && !this.holding) return this.finish();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  },
  // 工作台好了（Swift 调）：停着就接着播；还没播到等待点就直接放行
  setReady() { if (this.ready) return; this.ready = true; if (this.holding) this.resume(); },
  pause() {
    this.holding = true; this.holdStart = performance.now();
    this.main.forEach(a => { a.pause(); a.currentTime = this.hold; });
    this.cruise.forEach(a => a.play()); this.onHold.forEach(f => f());
  },
  resume() {
    this.holdAcc += performance.now() - this.holdStart; this.holding = false;
    this.cruise.forEach(a => a.cancel()); this.onResume.forEach(f => f());
    this.main.forEach(a => a.play());
  },
  finish() {
    this.done = true; $('#boot').style.display = 'none'; $('.skip').style.display = 'none';
    if (NATIVE) return post('done');
    $('.again').style.display = 'block';
  },
  skip() {
    if (this.done) return;
    this.done = true; this.cruise.forEach(a => a.cancel());
    const f = $('#boot').animate([{ opacity: getComputedStyle($('#boot')).opacity }, { opacity: 0 }], { duration: 160, fill: 'forwards' });
    f.onfinish = () => { this.main.forEach(a => a.finish()); this.finish(); };
  },
};
addEventListener('resize', () => Boot.fit());
addEventListener('keydown', e => { if (e.key === 'Escape' || e.key === ' ' || e.key === 'Enter') Boot.skip(); if (!NATIVE && (e.key === 'r' || e.key === 'R')) location.reload(); });
addEventListener('message', e => { if (e.data === 'replay') location.reload(); });
addEventListener('DOMContentLoaded', () => {
  Boot.fit();
  $('#stage').addEventListener('click', () => Boot.skip());
  document.body.insertAdjacentHTML('beforeend', '<div class="again">R 重播</div>');
});
