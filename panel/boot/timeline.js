// 样稿 F 的时间轴：D 的开场和收尾 + 中间镜头逐个推近四位伙伴，每人说一句带情绪的台词
// ---------------- 炫酷版 logo：三道弧各由一支发光笔头顺时针「画」出来，再一道扫光 ----------------
// 每道弧的中线近似成以 (50,50) 为圆心的圆弧：半径、起止角（度，顺时针，从细尾画到圆头）、遮罩笔宽、笔头颜色
const ARCS = [
  { r: 20, a0: 226, a1: 366, w: 13, c: '#FF9A5C' },
  { r: 29.5, a0: 6, a1: 146, w: 17, c: '#6FA8FF' },
  { r: 38.6, a0: 148, a1: 296, w: 19, c: '#B49CFF' },
];
function markFX(id) {
  const defs = MARK_DEFS.map(d => d.replace(/id="(a\d)"/, `id="${id}-$1"`)).join('');
  const masks = ARCS.map((a, i) => `<mask id="${id}-m${i + 1}" maskUnits="userSpaceOnUse" x="-20" y="-20" width="140" height="140"><circle class="mpen" cx="50" cy="50" r="${a.r}" fill="none" stroke="#fff" stroke-width="${a.w}" stroke-linecap="round" pathLength="360" transform="rotate(${a.a0} 50 50)" style="stroke-dasharray: ${a.a1 - a.a0} 360"/></mask>`).join('');
  const clip = `<clipPath id="${id}-cl">${MARK_PATHS.map(([d]) => `<path d="${d}"/>`).join('')}</clipPath>`;
  const grad = `<linearGradient id="${id}-sh" x1="0" x2="1"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".5" stop-color="#fff" stop-opacity=".9"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>`;
  const ps = MARK_PATHS.map(([d, f], i) => `<path class="${i ? 'arc arc' + i : 'core'}" d="${d}" fill="${f.replace(/url\(#(a\d)\)/, `url(#${id}-$1)`)}"${i ? ` mask="url(#${id}-m${i})"` : ''}/>`).join('');
  const shine = `<g clip-path="url(#${id}-cl)"><rect class="sheen" x="0" y="-20" width="18" height="140" fill="url(#${id}-sh)"/></g>`;
  const pens = ARCS.map((a, i) => `<g class="pen pen${i + 1}" style="--pc:${a.c}; transform: rotate(${a.a0}deg)"><circle cx="${50 + a.r}" cy="50" r="2.4" fill="#fff"/></g>`).join('');
  return `<svg viewBox="0 0 100 100" class="mark"><defs>${defs}${masks}${clip}${grad}</defs>${ps}${shine}${pens}</svg>`;
}
// 在 root 里把三道弧从 t0 开始依次画出来：每道 dur 毫秒、间隔 gap
function traceArcs(root, t0, dur, gap, ease = 'cubic-bezier(.45,0,.2,1)') {
  ARCS.forEach((a, i) => {
    const s = t0 + i * gap, len = a.a1 - a.a0;
    // 长度为 0 时圆头还会留一个点，所以起笔前先把遮罩笔画整个藏起来
    Boot.a($$(`${root} .mpen`)[i], [{ strokeDasharray: `0 360`, strokeOpacity: 0 }, { strokeDasharray: `${len * .02} 360`, strokeOpacity: 1, offset: .02 }, { strokeDasharray: `${len} 360`, strokeOpacity: 1 }], s, dur, ease);
    Boot.a(`${root} .pen${i + 1}`, [{ transform: `rotate(${a.a0}deg)`, opacity: 1 }, { transform: `rotate(${a.a0 + len}deg)`, opacity: 1, offset: .9 }, { transform: `rotate(${a.a0 + len}deg)`, opacity: 0 }], s, dur + 60, ease, { fill: 'none' });
  });
}
$('#mk').innerHTML = markFX('b');
$('#mk2').innerHTML = markFX('t');
const B = Boot, S = Sound, E = 'cubic-bezier(.16,1,.3,1)', IN = 'cubic-bezier(.7,0,.84,0)';
const W = ['claude', 'codex', 'gemini', 'grok'];
const PAN = { claude: -.1, codex: -.06, gemini: .06, grok: .1 };
const VGAIN = { claude: 1.35, codex: 1.3, gemini: 1.05, grok: 1.15 };

// ---------------- 时间轴 ----------------
const CONV = 950;                 // 光点汇聚、记号点燃（踩配乐 0.95 秒的重击）
const ARR = [500, 570, 640, CONV];   // 四颗光点落位：前三颗落到弧的起笔点、接着画弧；第四颗撞进核心
const TRACE = 290;                   // 每道弧画多久
const HOLD = 1600;                // 后台没好就停在这：记号点亮、光点绕圈、等待配乐循环
const SL = 1650;                  // 一刀劈开（踩配乐 1.65 秒主律动的第一拍）
const LEAD = { claude: 420, codex: 330, gemini: 300, grok: 330 };   // 砸进来后多久开口
const GAP = { claude: 60, codex: 80, gemini: 200 };                 // 上一位说完前多少毫秒下一位砸进来（Grok 抢话最狠）
const SEG = {}; let tt = SL + 140;
W.forEach(w => {
  const s = tt, v = s + LEAD[w], d = (window.AUDIO_DUR && AUDIO_DUR['v-' + w]) || 2400, e = v + d;
  SEG[w] = { s, v, d, e };
  tt = e - (GAP[w] || 0);
});
const P = SEG.grok.e + 120, PD = 700;   // 镜头拉远成四人阵容
const R = P + PD - 60;                  // 横幅「欢迎回来」
const X = R + 950, FD = 600;            // 记号飞回顶栏、立绘撕开
const TOTAL = X + FD + 160;
const nextS = w => { const n = W[W.indexOf(w) + 1]; return n ? SEG[n].s : P; };

// ---------------- 会动的立绘：Chrome 用 WebM（VP9 透明），Safari / WKWebView 用 HEVC 透明 ----------------
const USE_WEBM = /Chrome/.test(navigator.userAgent);
const VID = {};
$$('.strip').forEach((st, i) => {
  const w = W[i], img = st.querySelector('img'), pic = document.createElement('div');
  pic.className = 'pic';
  img.parentNode.insertBefore(pic, img);
  pic.appendChild(img);
  const v = document.createElement('video');
  // 先不给 src：4 段透明视频共 70 多 MB，以前一开场同时 preload=auto 全部去读；现在按时间轴快轮到谁再给谁（见下面 needVid）
  v.muted = true; v.playsInline = true; v.preload = 'none'; v.loop = true;
  v.dataset.src = `assets/flow/${w}-loop.mov`;
  v.style.visibility = 'hidden';
  v.addEventListener('loadeddata', () => { v.style.visibility = ''; img.style.visibility = 'hidden'; }, { once: true });   // 没加载好之前显示静态立绘
  // 定格截图（?t=）只在开头按时间轴算一次，那时视频还没加载、没有时长，会停在第 0 帧：拿到时长后按定格时间再对一次
  if (SEEK !== null) v.addEventListener('loadedmetadata', () => B.loops.forEach(f => f(SEEK, 0)), { once: true });
  pic.appendChild(v); VID[w] = v;
});
const VLEAD = 1500;   // 提前多少毫秒开始加载（外接盘上读十几 MB 要一会儿）
function needVid(w) { const v = VID[w]; if (v && !v.getAttribute('src')) { v.preload = 'auto'; v.src = v.dataset.src; } }

// ---------------- 镜头：对准第 i 条立绘的胸口，把人放在画面偏右，左边留给名牌 ----------------
const FXS = [185, 544, 916, 1270], FY = 354, K0 = 1.5, K1 = 1.58;
const shot = (i, k) => `translate(${940 - k * FXS[i]}px, ${450 - k * FY}px) scale(${k})`;
const WIDE = 'translate(0px, 0px) scale(1)';

// 横幅里「记号 + VOLVOX」排成一行，顺着横幅 -6° 的斜度摆（字体加载完才量得准）
const CENTER = {};
function layout() {
  const mk = $('.tmk'), wd = $('.tword'), GP = 34, tan = Math.tan(6 * Math.PI / 180);
  const x0 = 720 - (mk.offsetWidth + GP + wd.offsetWidth) / 2;
  [[mk, '.tmk', x0 + mk.offsetWidth / 2], [wd, '.tword', x0 + mk.offsetWidth + GP + wd.offsetWidth / 2]].forEach(([el, k, cx]) => {
    const cy = 445 - (cx - 720) * tan - 16;
    el.style.left = cx - el.offsetWidth / 2 + 'px'; el.style.top = cy - el.offsetHeight / 2 + 'px';
    CENTER[k] = [cx, cy];
  });
}

// 记号和 VOLVOX 飞去的位置（舞台坐标：中心 x、y、宽）；Swift 量好真顶栏后用 bootTarget 改，已经开播就重建这两段动画
let FLYT = { icon: [107, 23, 19], word: [161, 23, 74] }, FLYA = [];
function inkBox(el) {
  const cs = getComputedStyle(el), c = document.createElement('canvas').getContext('2d');
  c.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  if ('letterSpacing' in c) c.letterSpacing = cs.letterSpacing;
  let t = el.textContent; if (cs.textTransform === 'uppercase') t = t.toUpperCase();
  const m = c.measureText(t), base = (el.offsetHeight - m.fontBoundingBoxAscent - m.fontBoundingBoxDescent) / 2 + m.fontBoundingBoxAscent;
  const l = -m.actualBoundingBoxLeft, r = m.actualBoundingBoxRight;
  return [(l + r) / 2, base - (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2, r - l];
}
function buildFly() {
  FLYA.forEach(a => { a.cancel(); const k = B.main.indexOf(a); if (k >= 0) B.main.splice(k, 1); });
  FLYA = [];
  const atRest = 'translate(0px, 0px) rotate(-6deg) scale(1)';
  // 对齐的是「看得见的部分」：记号就是整个盒子；VOLVOX 用字形墨迹的中心和宽（斜体、字间距、行高都会让盒子和字对不上）
  const fly = (sel, [tx, ty, tw], [dx, dy, w]) => {
    const [cx, cy] = CENTER[sel], k = tw / w;
    FLYA.push(...B.a(sel, [{ transform: atRest }, { transform: `translate(${tx - cx - k * dx}px, ${ty - cy - k * dy}px) rotate(0deg) scale(${k})` }], X + 20, FD, 'cubic-bezier(.7,0,.2,1)', { fill: 'forwards' }));
  };
  const mk = $('.tmk'), wd = $('.tword'), b = $('.tword b'), g = inkBox(b);
  fly('.tmk', FLYT.icon, [0, 0, mk.offsetWidth]);
  fly('.tword', FLYT.word, [b.offsetLeft + g[0] - wd.offsetWidth / 2, b.offsetTop + g[1] - wd.offsetHeight / 2, g[2]]);
  if (B.master) { const t = B.holding ? B.hold : B.now(); FLYA.forEach(a => { a.currentTime = t; if (B.master.playState === 'running') a.play(); }); }
}
// Swift 传进来：真顶栏 logo / 字标在窗口里的位置（中心 x、y、宽，CSS 像素），和四位伙伴的真额度、状态
window.bootTarget = d => {
  const s = B.s || 1, x0 = innerWidth / 2 - 720 * s, y0 = innerHeight / 2 - 450 * s;
  const conv = r => r && [(r[0] - x0) / s, (r[1] - y0) / s, r[2] / s];
  if (d.icon) FLYT.icon = conv([d.icon[0], d.icon[1], d.icon[2] * 660 / 1024]);   // 应用图标里记号只占 660/1024（外面是圆角底板）
  if (d.word) FLYT.word = conv(d.word);
  if (CENTER['.tmk']) buildFly();
  W.forEach((w, i) => { const a = d.agents && d.agents[w], lab = $$('.strip .lab')[i]; if (!a || !lab) return;
    if (a.left != null) lab.querySelector('em').textContent = a.left;
    if (a.state) lab.querySelector('i').textContent = a.state; });
};

function build() {
  // ========== 第一幕（B）：四颗光点螺旋汇聚，点燃记号 ==========
  B.a('.rings svg', [{ opacity: 0, transform: 'scale(.85) rotate(-20deg)' }, { opacity: 1, transform: 'none' }], 120, 900, E);
  const cv = $('.pb canvas'), g = cv.getContext('2d');
  // 四颗光点螺旋飞进来：前三颗各落到一道弧的起笔点（接着变成笔头画弧），第四颗最后撞进核心点燃
  const COLS = ['#FF9A5C', '#6FA8FF', '#B49CFF', '#FFE2B0'], CX = 720, CY = 410, R0 = 820, PX = 2.3;
  const END = ARCS.map(a => [a.r * PX, a.a0 * Math.PI / 180]).concat([[0, Math.PI / 4]]);
  const pos = (i, t) => {
    const u = Math.max(0, Math.min(1, t / ARR[i])), [re, te] = END[i];
    const r = re + (R0 - re) * Math.pow(1 - u, 1.55), th = te - 3.4 * Math.PI * (1 - Math.pow(u, 1.7)), sq = .82 + .18 * Math.pow(u, 3);
    return [CX + r * Math.cos(th), CY + r * Math.sin(th) * sq];
  };
  // —— 点燃时的火星和冲击波：位置按时间直接算出来，定格（?t=）和跳转都准 ——
  const rnd = n => { const v = Math.sin(n * 127.1 + 311.7) * 43758.5453; return v - Math.floor(v); };
  const SPARKS = [];
  ARCS.forEach((a, ai) => { for (let k = 0; k < 80; k++) {   // 顺着画弧的方向从三道弧上甩出去，像涡轮甩出的火星
    const s = ai * 100 + k, th = (a.a0 + (a.a1 - a.a0) * rnd(s)) * Math.PI / 180, r = a.r * PX;
    const sp = 420 + 1300 * rnd(s + .3), tg = .55 + .5 * rnd(s + .7);
    SPARKS.push({ x: CX + r * Math.cos(th), y: CY + r * Math.sin(th), vx: sp * (Math.cos(th) - tg * Math.sin(th)), vy: sp * (Math.sin(th) + tg * Math.cos(th)),
      life: 400 + 240 * rnd(s + .9), c: COLS[ai], w: .8 + 1.4 * rnd(s + 1.3), d: 20 * rnd(s + 1.7) });
  } });
  for (let k = 0; k < 70; k++) {   // 核心直接向四周迸出的暖白火星
    const th = rnd(2000 + k) * Math.PI * 2, sp = 600 + 1400 * rnd(3000 + k);
    SPARKS.push({ x: CX, y: CY, vx: sp * Math.cos(th), vy: sp * Math.sin(th), life: 360 + 280 * rnd(4000 + k), c: '#FFE2B0', w: 1 + rnd(k + 5), d: 0 });
  }
  for (let k = 0; k < 90; k++) {   // 一层更细更慢的光尘，把散开的范围铺满
    const th = rnd(5000 + k) * Math.PI * 2, r0 = 20 + 80 * rnd(6000 + k), sp = 180 + 700 * rnd(7000 + k);
    SPARKS.push({ x: CX + r0 * Math.cos(th), y: CY + r0 * Math.sin(th), vx: sp * Math.cos(th), vy: sp * Math.sin(th), life: 420 + 220 * rnd(8000 + k), c: COLS[k % 4], w: .6 + .6 * rnd(9000 + k), d: 10 + 30 * rnd(9500 + k) });
  }
  const DRAG = 3, at = (p, dt) => { const f = (1 - Math.exp(-DRAG * dt / 1000)) / DRAG; return [p.x + p.vx * f, p.y + p.vy * f]; };
  function burst(t) {
    const t0 = t - CONV; if (t0 < 0 || t0 > 700) return;
    // 冲击波：一圈很细的亮边 + 内侧一层柔光，快速扩开后淡掉；隔 90 毫秒再来一圈更淡的暖色回波
    [[0, '255,255,255', '150,200,255', .8], [90, '255,236,214', '255,150,100', .28]].forEach(([d, core, glow, k]) => {
      const dt = t0 - d; if (dt < 0 || dt > 520) return;
      const r = 70 + 540 * (1 - Math.exp(-dt / 160)), a = Math.pow(1 - dt / 520, 3) * k;
      g.globalAlpha = a * .12; g.strokeStyle = `rgb(${glow})`; g.lineWidth = 16 * (1 - dt / 520) + 4; g.beginPath(); g.arc(CX, CY, Math.max(1, r - 8), 0, 7); g.stroke();
      g.globalAlpha = a; g.strokeStyle = `rgb(${core})`; g.lineWidth = 1.6; g.beginPath(); g.arc(CX, CY, r, 0, 7); g.stroke();
    });
    g.lineCap = 'round';
    SPARKS.forEach(p => {
      const dt = t0 - p.d; if (dt < 0 || dt > p.life) return;
      const u = dt / p.life, [x, y] = at(p, dt), [x2, y2] = at(p, Math.max(0, dt - 28));
      g.globalAlpha = Math.pow(1 - u, 1.6); g.strokeStyle = u < .18 ? '#fff' : p.c; g.lineWidth = p.w * (1 - u * .6);
      g.beginPath(); g.moveTo(x2, y2); g.lineTo(x, y); g.stroke();
    });
    g.lineCap = 'butt';
  }
  const orbit = (i, h) => { const th = i * Math.PI / 2 + h * 2 * Math.PI / 1600; return [CX + 168 * Math.cos(th), CY + 168 * Math.sin(th) * .82]; };
  B.loop((t, h) => {
    g.clearRect(0, 0, 1440, 900);
    g.globalCompositeOperation = 'lighter'; g.lineCap = 'butt';
    if (B.holding) {   // 等后台：四颗小光点绕着记号转
      COLS.forEach((c, i) => {
        for (let k = 1; k < 22; k++) {
          const a = orbit(i, h - (k - 1) * 14), b = orbit(i, h - k * 14);
          g.strokeStyle = c; g.globalAlpha = .7 * (1 - k / 22); g.lineWidth = 4 * (1 - k / 22) + .5;
          g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke();
        }
        const [x, y] = orbit(i, h); g.globalAlpha = 1;
        const gr = g.createRadialGradient(x, y, 0, x, y, 14); gr.addColorStop(0, '#fff'); gr.addColorStop(.3, c); gr.addColorStop(1, 'transparent');
        g.fillStyle = gr; g.beginPath(); g.arc(x, y, 14, 0, Math.PI * 2); g.fill();
      });
    } else if (t <= CONV + 420) {
      COLS.forEach((c, i) => {
        const end = ARR[i], fade = t > end ? Math.max(0, 1 - (t - end) / (i < 3 ? 160 : 420)) : Math.min(1, t / 160);
        if (fade <= 0) return;
        const N = 34, pts = [];
        for (let k = 0; k <= N; k++) { const tk = t - k * 11; if (tk < 0) break; pts.push(pos(i, Math.min(tk, end))); }
        for (let k = 1; k < pts.length; k++) {
          g.strokeStyle = c; g.globalAlpha = (1 - k / N) * fade * .85; g.lineWidth = 6 * (1 - k / N) + .5;
          g.beginPath(); g.moveTo(pts[k - 1][0], pts[k - 1][1]); g.lineTo(pts[k][0], pts[k][1]); g.stroke();
        }
        if (t < end && pts.length) {
          const [x, y] = pts[0]; g.globalAlpha = fade;
          const gr = g.createRadialGradient(x, y, 0, x, y, 26); gr.addColorStop(0, '#fff'); gr.addColorStop(.25, c); gr.addColorStop(1, 'transparent');
          g.fillStyle = gr; g.beginPath(); g.arc(x, y, 26, 0, Math.PI * 2); g.fill();
        }
      });
    }
    if (!B.holding) burst(t);
    g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
  });
  // 柔和光晕：从核心向外晕开，不是一整片白
  B.a('.flash', [{ opacity: 0, transform: 'scale(.5)' }, { opacity: 1, transform: 'scale(1)', offset: .12 }, { opacity: 0, transform: 'scale(1.25)' }], CONV - 10, 620, 'cubic-bezier(.2,.7,.3,1)', { fill: 'forwards' });
  // 点燃前「吸一口气」：背景压暗；点燃那一下曝光抬起再落回
  B.a('.pb .bg', [{ filter: 'brightness(1)' }, { filter: 'brightness(.55)', offset: .167 }, { filter: 'brightness(1.8)', offset: .21 }, { filter: 'brightness(1)' }], CONV - 150, 900, 'ease-out', { fill: 'none' });
  // 三支笔头依次画出三道弧；第四颗光点撞进来，核心爆亮
  traceArcs('#mk', ARR[0], TRACE, ARR[1] - ARR[0]);
  B.a('#mk .core', [{ transform: 'scale(0)' }, { transform: 'scale(1.4)', offset: .4 }, { transform: 'scale(1)' }], CONV - 20, 420, 'cubic-bezier(.3,1.4,.5,1)');
  // 点燃：logo 先往里收（蓄力）再弹开回稳；只留一点点色散，细的横向光斑，轻微震屏；粒子和冲击波在画布上画（见 burst）
  const GLOW = 'drop-shadow(0 0 22px rgba(255,122,74,.45)) drop-shadow(0 0 60px rgba(111,160,255,.18))';
  B.a('#mk svg', [{ transform: 'scale(1)', easing: 'cubic-bezier(.5,0,.9,.4)' }, { transform: 'scale(.9)', offset: .2, easing: 'cubic-bezier(.15,.9,.3,1)' },
    { transform: 'scale(1.1)', offset: .38, easing: 'ease-in-out' }, { transform: 'scale(.985)', offset: .68, easing: 'ease-in-out' }, { transform: 'scale(1)' }], CONV - 150, 750, 'linear', { fill: 'forwards' });
  B.a('#mk svg', [{ filter: `drop-shadow(3px 0 0 rgba(255,60,110,.5)) drop-shadow(-3px 0 0 rgba(60,210,255,.5)) ${GLOW}` },
    { filter: `drop-shadow(0px 0 0 rgba(255,60,110,0)) drop-shadow(0px 0 0 rgba(60,210,255,0)) ${GLOW}` }], CONV, 280, 'cubic-bezier(.2,.7,.3,1)', { fill: 'forwards' });
  B.a('.flare', [{ opacity: 0, transform: 'scaleX(.2)' }, { opacity: .55, transform: 'scaleX(1)', offset: .15 }, { opacity: 0, transform: 'scaleX(1.15)' }], CONV, 620, 'ease-out', { fill: 'forwards' });
  B.a('.flare.f2', [{ opacity: 0, transform: 'scaleX(.1)' }, { opacity: .85, transform: 'scaleX(1)', offset: .12 }, { opacity: 0, transform: 'scaleX(1.1)' }], CONV, 520, 'ease-out', { fill: 'forwards' });
  B.a('.pb', [{ translate: '0 0' }, { translate: '0 3px' }, { translate: '-2px -2px' }, { translate: '1px 1px' }, { translate: '0 0' }], CONV, 160, 'linear', { fill: 'none' });
  B.a('#mk .sheen', [{ transform: 'translateX(-40px) skewX(-22deg)' }, { transform: 'translateX(135px) skewX(-22deg)' }], CONV + 240, 560, 'cubic-bezier(.5,0,.3,1)', { fill: 'forwards' });
  // 「SQUAD LINK」像解码一样从乱码跳成正确的字
  const SUBT = 'SQUAD LINK', GLY = '#%&@$*+=<>/\\01XZ';
  const hash = n => { const v = Math.sin(n * 91.7) * 43758.5; return v - Math.floor(v); };
  B.loop(t => {
    const el = $('.sub span'), p = (t - 1130) / 420;
    const s = B.holding || p >= 1 ? SUBT : [...SUBT].map((ch, i) => ch === ' ' || i / SUBT.length < p ? ch : GLY[Math.floor(hash(i * 7 + Math.floor(t / 45)) * GLY.length)]).join('');
    if (el.textContent !== s) el.textContent = s;
  });
  B.a('#mk', [{ filter: 'brightness(1.5)' }, { filter: 'brightness(1)' }], CONV, 500, 'ease-out', { fill: 'forwards' });   // 点燃之后才提亮，画弧时保持原来的橙蓝紫
  B.a('.sub', [{ opacity: 0 }, { opacity: 1 }], 1100, 300, 'ease');
  $$('.sub i').forEach((d, i) => B.a(d, [{ opacity: .15 }, { opacity: 1 }], 1130 + (i % 4) * 60, 140, 'ease-out'));
  B.c('#mk', [{ transform: 'scale(1)' }, { transform: 'scale(1.045)' }, { transform: 'scale(1)' }], 1600);
  B.c('.ticker div', [{ transform: 'translateX(0)' }, { transform: 'translateX(-50%)' }], 9000);
  B.onHold.push(() => { $('.ticker').style.opacity = 1; S.holdAt(HOLD); });
  B.onResume.push(() => { $('.ticker').style.opacity = 0; S.resumeAt(HOLD); });

  // ========== 第二幕（C）：一刀劈开 ==========
  B.a('.slash', [{ transform: 'rotate(-12deg) translateX(-2400px)' }, { transform: 'rotate(-12deg) translateX(0)' }], SL, 190, 'cubic-bezier(.5,0,.2,1)');
  B.a('.slash', [{ transform: 'rotate(-12deg) scaleY(1)', opacity: 1 }, { transform: 'rotate(-12deg) scaleY(0)', opacity: 0 }], SL + 230, 240, 'ease-in', { fill: 'forwards' });
  B.a('.pb', [{ opacity: 1, transform: 'none', filter: 'none' }, { opacity: 0, transform: 'scale(1.12)', filter: 'brightness(2)' }], SL + 120, 260, 'ease-in', { fill: 'forwards' });

  // ========== 镜头：推近第一位 → 每人说完甩到下一位 → 拉远成阵容 ==========
  // 按时间先后建动画：后建的在它开始之后盖住先建的，所以任何时刻生效的都是「最近开始的那一段」
  B.a('.cam', [{ transform: shot(0, K0) }, { transform: shot(0, K0) }], 0, 1, 'linear');
  W.forEach((w, i) => {
    const { s } = SEG[w], ps = i === 3 ? 140 : 220, pd = i === 3 ? 280 : 420;   // Grok 那一下甩得更快
    if (i > 0) {
      B.a('.cam', [{ transform: shot(i - 1, K1) }, { transform: shot(i, K0) }], s - ps, pd, 'cubic-bezier(.75,0,.2,1)', { fill: 'forwards' });
      B.a('.cam', [{ filter: 'blur(0px)' }, { filter: 'blur(8px)', offset: .5 }, { filter: 'blur(0px)' }], s - ps, pd, 'linear', { fill: 'none' });
    }
    const a = i ? s - ps + pd : s, b = i < 3 ? SEG[W[i + 1]].s - (i + 1 === 3 ? 140 : 220) : P;
    B.a('.cam', [{ transform: shot(i, K0) }, { transform: shot(i, K1) }], a, b - a, 'linear', { fill: 'forwards' });
  });
  B.a('.cam', [{ transform: shot(3, K1) }, { transform: WIDE }], P, PD, 'cubic-bezier(.6,0,.2,1)', { fill: 'forwards' });

  // 立绘逐条砸进来（上下交替），说话的那位亮，其余的压暗；拉远时全部亮起
  $$('.strip').forEach((st, i) => {
    const w = W[i], { s } = SEG[w], dy = i % 2 ? 1100 : -1100;
    B.a(st, [{ transform: `skewX(-12deg) translateY(${dy}px)` }, { transform: 'skewX(-12deg) translateY(0)' }], s, 480, E);
    B.a(st, [{ filter: 'brightness(1.45)' }, { filter: 'brightness(1)' }], s + 110, 320, 'ease-out');
    B.a(st.querySelector('.pic'), [{ opacity: 0, transform: `translateY(${dy * .16}px) scale(1.08)` }, { opacity: 1, transform: 'translateY(0) scale(1)' }], s + 90, 640, E);
    B.a(st.querySelector('.num'), [{ opacity: 0, transform: 'translateX(-60px)' }, { opacity: 1, transform: 'none' }], s + 160, 500, E);
    B.a(st.querySelector('.lab'), [{ opacity: 0, transform: 'translateX(-80px)' }, { opacity: 1, transform: 'none' }], s + 200, 420, E);
    if (i < 3) {
      B.a(st.querySelector('.dim'), [{ opacity: 0 }, { opacity: .6 }], nextS(w) - 160, 300, 'ease', { fill: 'forwards' });
      B.a(st.querySelector('.dim'), [{ opacity: .6 }, { opacity: 0 }], P + 120, 520, 'ease', { fill: 'forwards' });
    }
  });
  // Gemini 弹跳登场、Grok 戟尖一顿
  B.a($$('.strip .pic')[2], [{ scale: '1' }, { scale: '1.06', offset: .35 }, { scale: '.98', offset: .7 }, { scale: '1' }], SEG.gemini.s + 420, 520, 'ease-out');

  // 名牌：每人一块，砸进来时打出来，换人时退场
  W.forEach(w => {
    const { s } = SEG[w], el = `.nmp[data-w="${w}"]`, out = nextS(w) - 120;
    B.a(el + ' small', [{ opacity: 0, transform: 'translateX(-40px)' }, { opacity: 1, transform: 'none' }], s + 200, 400, E);
    B.a(el + ' b', [{ opacity: 0, transform: 'translateX(-120px) skewX(-10deg)' }, { opacity: 1, transform: 'none' }], s + 230, 420, E);
    B.a(el + ' i', [{ opacity: 0, transform: 'skewX(-12deg) scaleX(0)' }, { opacity: 1, transform: 'skewX(-12deg) scaleX(1)' }], s + 340, 360, E);
    B.a(el, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateX(-60px)' }], out, 180, 'ease-in', { fill: 'forwards' });
  });
  // 台词框：开口时出现，字随着声音一个个打出来
  W.forEach(w => {
    const { v, d } = SEG[w], el = `.dlg[data-w="${w}"]`, n = $(el + ' .tx').textContent.length;
    const nx = W[W.indexOf(w) + 1], out = nx ? SEG[nx].v - 330 : P;   // 下一位的台词框出来前先退干净
    B.a(el, [{ opacity: 0, transform: 'translateY(20px)' }, { opacity: 1, transform: 'none' }], v - 160, 200, E);
    B.a(el + ' .tx', [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0 0 0)' }], v, d * .9, `steps(${n})`);
    B.a(el + ' .tri', [{ opacity: 0 }, { opacity: 1 }], v + d * .9, 120, 'linear');
    B.a(el, [{ opacity: 1 }, { opacity: 0 }], out, 120, 'ease-in', { fill: 'forwards' });
  });
  // Codex：一道扫描线从左扫到右
  const x = SEG.codex, k = SEG.grok;
  B.a('.scan', [{ opacity: 0, left: '-10px' }, { opacity: 1, offset: .1 }, { opacity: 1, offset: .85 }, { opacity: 0, left: '1450px' }], x.s + 200, 620, 'cubic-bezier(.5,0,.3,1)', { fill: 'none' });
  // Grok：X 斩劈断 Gemini 的尾音 + 黑白反色一帧 + 震屏
  B.a($$('.xs')[0], [{ opacity: 1, transform: 'rotate(32deg) scaleX(0)' }, { opacity: 1, transform: 'rotate(32deg) scaleX(1)' }], k.s - 60, 110, 'cubic-bezier(.7,0,.3,1)');
  B.a($$('.xs')[1], [{ opacity: 1, transform: 'rotate(-32deg) scaleX(0)' }, { opacity: 1, transform: 'rotate(-32deg) scaleX(1)' }], k.s + 10, 100, 'cubic-bezier(.7,0,.3,1)');
  B.a('.xs', [{ opacity: 1 }, { opacity: 0 }], k.s + 150, 260, 'ease-in', { fill: 'forwards' });
  B.a('#boot', [{ filter: 'none' }, { filter: 'grayscale(1) contrast(5) invert(1)', offset: .02 }, { filter: 'grayscale(1) contrast(5) invert(1)', offset: .98 }, { filter: 'none' }], k.s + 90, 70, 'linear', { fill: 'none' });
  B.a('#boot', [{ transform: 'translate(0,0)' }, { transform: 'translate(-7px,5px)' }, { transform: 'translate(6px,-4px)' }, { transform: 'translate(-4px,2px)' }, { transform: 'translate(2px,-1px)' }, { transform: 'translate(0,0)' }], k.s + 90, 240, 'linear', { fill: 'none' });

  // ========== 第三幕：拉远成阵容，黑色横幅带着记号和 VOLVOX 扫进来，白闪 ==========
  const slideIn = 'translate(-1890px, 199px) rotate(-6deg) scale(1)', atRest = 'translate(0px, 0px) rotate(-6deg) scale(1)';
  B.a('.band', [{ transform: 'rotate(-6deg) translateX(-1900px)' }, { transform: 'rotate(-6deg) translateX(0)' }], R - 100, 240, 'cubic-bezier(.2,.9,.3,1)');
  B.a('.tmk, .tword', [{ transform: slideIn }, { transform: atRest }], R - 90, 240, 'cubic-bezier(.2,.9,.3,1)');
  B.a('.whiteout', [{ opacity: 0 }, { opacity: .6, offset: .12 }, { opacity: 0 }], R + 50, 190, 'ease-out');
  // VOLVOX 六个字母一个个斜着砸进来，落定后红蓝错位一闪；logo 三道弧快速重画一遍、核心弹出、扫光
  $$('.tword b i').forEach((el, i) => B.a(el, [{ opacity: 0, transform: 'translateX(110px) skewX(-28deg) scale(1.35)', filter: 'blur(5px)' }, { opacity: 1, transform: 'translateX(-8px) skewX(6deg) scale(1)', filter: 'blur(0px)', offset: .7 }, { opacity: 1, transform: 'none', filter: 'blur(0px)' }], R - 30 + i * 42, 300, 'cubic-bezier(.2,.8,.3,1)'));
  B.a('.tword b', [
    { filter: 'drop-shadow(7px 0 0 rgba(255,40,90,.85)) drop-shadow(-7px 0 0 rgba(40,220,255,.85))' },
    { filter: 'drop-shadow(-4px 0 0 rgba(255,40,90,.6)) drop-shadow(4px 0 0 rgba(40,220,255,.6))', offset: .4 },
    { filter: 'drop-shadow(0 0 0 rgba(255,40,90,0)) drop-shadow(0 0 0 rgba(40,220,255,0))' }], R + 250, 280, 'steps(5, end)', { fill: 'forwards' });
  traceArcs('#mk2', R - 70, 240, 45);
  B.a('#mk2 .core', [{ transform: 'scale(0)' }, { transform: 'scale(1.35)', offset: .45 }, { transform: 'scale(1)' }], R + 40, 340, 'cubic-bezier(.3,1.4,.5,1)');
  B.a('#mk2 .sheen', [{ transform: 'translateX(-40px) skewX(-22deg)' }, { transform: 'translateX(135px) skewX(-22deg)' }], R + 330, 460, 'cubic-bezier(.5,0,.3,1)', { fill: 'forwards' });
  B.a('.band .s', [{ opacity: 0, letterSpacing: '1em' }, { opacity: 1, letterSpacing: '.5em' }], R + 160, 360, E);
  B.a('.strips', [{ filter: 'none' }, { filter: 'brightness(.5)' }], R - 20, 260, 'ease-out');

  // ========== 第四幕：记号和字标飞回顶栏品牌位，立绘交错撕开，工作台推出来 ==========
  buildFly();
  B.a('.tmk, .tword', [{ opacity: 1 }, { opacity: 0 }], X + FD - 130, 140, 'ease', { fill: 'forwards' });
  B.a('.band', [{ transform: 'rotate(-6deg) translateX(0)' }, { transform: 'rotate(-6deg) translateX(2200px)' }], X, 280, IN, { fill: 'forwards' });
  $$('.strip').forEach((st, i) => {
    const dy = i % 2 ? -1150 : 1150;
    B.a(st, [{ transform: 'skewX(-12deg) translateY(0)' }, { transform: `skewX(-12deg) translateY(${dy}px)` }], X + 70 + i * 45, 400, IN, { fill: 'forwards' });
  });
  B.a('.bgc', [{ opacity: 1 }, { opacity: 0 }], X + 200, 320, 'ease-in-out', { fill: 'forwards' });
  B.a('#wb', [{ transform: 'scale(1.08)', filter: 'blur(14px) brightness(.3)' }, { transform: 'none', filter: 'none' }], X + 60, FD + 100, 'cubic-bezier(.4,0,.2,1)');

  // ========== 会动的立绘：从砸进来那一刻开始播，循环；等后台、定格截图时按时间轴停在对应那一帧 ==========
  B.loop(t => {
    W.forEach(w => {
      if (t >= SEG[w].s - VLEAD) needVid(w);   // 快轮到这一位了：开始加载它的视频
      const v = VID[w]; if (!v || !v.duration) return;
      const t0 = SEG[w].s + 90, on = t >= t0 && t < X + 600;
      const want = Math.max(0, t - t0) / 1000 % v.duration;
      if (SEEK !== null || B.holding || !on) {
        if (!v.paused) v.pause();
        if (Math.abs(v.currentTime - want) > .02) v.currentTime = want;
        return;
      }
      if (v.paused) { v.currentTime = want; v.play().catch(() => {}); }
      else { const dd = Math.abs(v.currentTime - want); if (Math.min(dd, v.duration - dd) > .25) v.currentTime = want; }
    });
  });

  // ========== 特写时的画布特效（按时间算，定格、暂停都对得上） ==========
  const fx = $('#fx'), q = fx.getContext('2d');
  const RN = (i, s = 0) => { const v = Math.sin(i * 127.1 + s * 311.7) * 43758.5453; return v - Math.floor(v); };
  const glow = (x, y, r, c, a) => { const gr = q.createRadialGradient(x, y, 0, x, y, r); gr.addColorStop(0, `rgba(255,255,255,${a})`); gr.addColorStop(.3, c); gr.addColorStop(1, 'transparent'); q.globalAlpha = a; q.fillStyle = gr; q.beginPath(); q.arc(x, y, r, 0, 7); q.fill(); };
  const inSeg = w => t0 => t0 >= SEG[w].s && t0 < nextS(w) + 150;
  B.loop(t => {
    q.clearRect(0, 0, 1440, 900);
    if (B.holding) return;
    q.globalCompositeOperation = 'lighter'; q.lineCap = 'round';
    if (inSeg('claude')(t)) {   // 金色光尘往上飘
      const u = t - SEG.claude.s;
      for (let i = 0; i < 60; i++) { const y = 920 - ((u * (.05 + RN(i, 1) * .12) + RN(i, 2) * 950) % 980), xx = RN(i) * 1440 + Math.sin(u * .002 + i) * 14; glow(xx, y, 2 + RN(i, 3) * 5, '#FFD27A', .3 + .35 * Math.sin(u * .006 + i * 2)); }
    }
    if (inSeg('codex')(t)) {   // 冷蓝数据流往下落
      const u = t - SEG.codex.s; q.fillStyle = '#7FDBFF';
      for (let i = 0; i < 40; i++) { const xx = Math.round(RN(i) * 48) * 30, y = ((u * (.15 + RN(i, 1) * .25) + RN(i, 2) * 900) % 960) - 40; q.globalAlpha = .12 + .3 * RN(i, 3); q.fillRect(xx, y, 3, 16 + RN(i, 4) * 40); }
    }
    if (inSeg('gemini')(t)) {   // 星星眨眼 + 流星
      const u = t - SEG.gemini.s;
      for (let i = 0; i < 80; i++) glow(RN(i) * 1440, RN(i, 1) * 900, 1.5 + RN(i, 2) * 3.5, i % 5 ? '#E8D8FF' : '#FF9BE0', Math.max(0, .15 + .6 * Math.sin(u * .005 + i * 1.7)));
      [[300, 1300, 80], [1100, 1000, 40], [2000, 1350, 200]].forEach(([t0, x0, y0]) => {
        const p = (u - t0) / 520; if (p < 0 || p > 1) return;
        const xx = x0 - p * 700, y = y0 + p * 380; q.globalAlpha = 1 - p; q.strokeStyle = '#fff'; q.lineWidth = 3;
        q.beginPath(); q.moveTo(xx, y); q.lineTo(xx + 160, y - 87); q.stroke(); glow(xx, y, 16, '#FFB8F0', 1 - p);
      });
    }
    if (inSeg('grok')(t)) {   // X 斩炸出的金色火花 + 闪电
      const u = t - SEG.grok.s - 90;
      if (u > 0) for (let i = 0; i < 80; i++) {
        const a = RN(i, 8) * 7, sp = .5 + RN(i, 9) * 1.4, life = 700 + RN(i, 1) * 500; if (u > life) continue;
        glow(720 + Math.cos(a) * sp * u, 450 + Math.sin(a) * sp * u + .0009 * u * u, 3 + RN(i, 2) * 3, i % 4 ? '#FFC94D' : '#FF4D5E', 1 - u / life);
      }
      const f = Math.floor(t / 70);
      if (RN(f, 11) > .74) {
        let xx = RN(f, 12) > .5 ? 60 + RN(f, 13) * 300 : 1080 + RN(f, 13) * 300, y = -10;
        q.globalAlpha = .85; q.strokeStyle = '#FFE7A8'; q.lineWidth = 2.5; q.beginPath(); q.moveTo(xx, y);
        for (let s = 0; s < 9; s++) { xx += (RN(f * 9 + s, 14) - .5) * 90; y += 60 + RN(f * 9 + s, 15) * 40; q.lineTo(xx, y); }
        q.stroke();
      }
    }
    if (t >= P && t < X + 300) {   // 拉远成阵容：四色光点从下往上飘
      const u = t - P, CC = ['#FF8A4C', '#4FA3FF', '#B07CFF', '#E2B55E'];
      for (let i = 0; i < 50; i++) glow(RN(i) * 1440, 900 - ((u * (.08 + RN(i, 1) * .1) + RN(i, 2) * 400) % 700), 2 + RN(i, 3) * 4, CC[i % 4], .45 * Math.max(0, 1 - Math.max(0, t - X) / 300));
    }
    q.globalAlpha = 1; q.globalCompositeOperation = 'source-over';
  });

  // ========== 声音：配乐 + 游戏音效 + 配音（和画面一一对应） ==========
  S.bgm = window.MUSIC ? { ...MUSIC, duck: .38, ducks: [...W.map(w => [SEG[w].v, SEG[w].d]), [SEG.grok.v, P - SEG.grok.v]], endAt: X - 50, endFade: 750 } : null;
  S.waitLoop = window.WAITLOOP || null;
  S.cue(0, (c, w, o) => S.whoosh(c, w, o, CONV / 1000, 220, 5400, .35, 1.1, .94));
  S.cue(CONV - 320, (c, w, o) => S.cymbal(c, w, o, .32, .135, true));
  [1046.5, 1318.51, 1567.98].forEach((f, i) => S.cue(ARR[i], (c, w, o) => { S.bell(c, w, o, f, .05, .7, .7); S.whoosh(c, w, o, TRACE / 1000, 1800, 5200, .1, 1, .6); }));   // 三支笔头起笔：C E G 上行
  S.cue(CONV - 20, (c, w, o) => { S.sample(c, w, o, 'sfx-ignite', 1.12); S.boom(c, w + .02, o, .58); });
  S.cue(CONV + 10, (c, w, o) => S.whoosh(c, w, o, .35, 6500, 1800, .07, .8, .6));   // 火星甩出去的嘶声
  S.cue(CONV + 240, (c, w, o) => { S.bell(c, w, o, 2093, .03, .8, .6); S.bell(c, w + .07, o, 2637, .022, .8, .6); });   // 扫光
  S.cue(1100, (c, w, o) => { S.bell(c, w, o, 1567.98, .055, 1.2, .8); S.bell(c, w + .09, o, 2093, .04, 1.2, .8); });
  S.cue(SL - 30, (c, w, o) => S.sample(c, w, o, 'sfx-blade', 1));
  S.cue(SL + 120, (c, w, o) => S.whoosh(c, w, o, .36, 900, 160, .22, 1, .3));
  const c0 = SEG.claude, g0 = SEG.gemini;
  W.forEach((w, i) => S.cue(SEG[w].s - 40, (c, wh, o) => S.whoosh(c, wh, o, .2, 400, 2800, .22, 1, .9)));   // 每条立绘砸进来 / 镜头甩过去
  S.cue(c0.s + 80, (c, w, o) => S.sample(c, w, o, 'sfx-claude', .45, .1));
  S.cue(x.s + 30, (c, w, o) => S.sample(c, w, o, 'sfx-codex', .6, -.1));
  S.cue(g0.s - 30, (c, w, o) => S.sample(c, w, o, 'sfx-gemini', .6, .15));
  S.cue(k.s - 90, (c, w, o) => { S.sample(c, w, o, 'sfx-grok', .8); S.boom(c, w + .18, o, .68); });
  W.forEach(w => S.cue(SEG[w].v, (c, wh, o) => S.sample(c, wh, o, 'v-' + w, VGAIN[w], PAN[w], .05)));
  S.cue(P, (c, w, o) => S.whoosh(c, w, o, .7, 300, 3200, .3, 1, .85));
  S.cue(R - 350, (c, w, o) => S.cymbal(c, w, o, .33, .14, true));
  S.cue(R + 40, (c, w, o) => {   // 终幕定音：有生成的就用，没有就现场合成 C 大九和弦（和配乐同调）+ 低鼓 + 镲
    if (S.voice['sfx-final']) return S.sample(c, w, o, 'sfx-final', 1);
    S.boom(c, w, o, 1.1); S.chord(c, w, o, [130.81, 261.63, 329.63, 392, 493.88, 587.33], .035, 2.2, 2400); S.cymbal(c, w, o, 1.8, .1);
    S.bell(c, w + .02, o, 1567.98, .035, 2, .8);
  });
  S.cue(X - 20, (c, w, o) => S.whoosh(c, w, o, .55, 5200, 240, .3, 1, .3));
  S.cue(X + 110, (c, w, o) => S.whoosh(c, w, o, .45, 1400, 140, .18, 1, .4));
  S.cue(X + FD - 60, (c, w, o) => S.sample(c, w, o, 'sfx-confirm', 1));
}

// 跳过时声音一起淡掉；开始之前按键不算
let started = false;
const skip0 = B.skip;
B.skip = function () { if (!started || this.done) return; S.stop(); skip0.call(this); };
async function go() {
  await document.fonts.ready;
  layout(); build(); started = true;
  B.start({ total: TOTAL, hold: HOLD });
  if (SEEK === null && S.ctx && S.ctx.state === 'running') S.play(0);
}
const DATA = window.AUDIO || {};
if (Q.has('render')) { layout(); build(); window.RENDER = S.render(DATA, TOTAL / 1000 + 1.5); }   // 离线把整段声音渲染成 WAV（检查用）
else if (SEEK !== null || Q.has('mute')) go();
else S.init(DATA).then(ok => {
  if (ok || NATIVE) return go();   // 应用里不弹「点击开始」：声音放不出来就静音播
  const gt = $('.gate'); gt.style.display = 'grid';
  gt.addEventListener('click', e => { e.stopPropagation(); gt.style.display = 'none'; S.unlock().then(go); }, { once: true });
});
