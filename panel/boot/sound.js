// 开机音效：全部用 Web Audio 现场合成（不需要音效文件），人声是豆包合成的四位伙伴配音（voice-data.js）
// 用法：Sound.cue(第几毫秒, (ctx, when, out) => {...})；时间轴开始时 Sound.play(0)，等后台时 Sound.holdAt(t)，连上后 Sound.resumeAt(t)
const Sound = {
  ctx: null, out: null, rev: null, noise: null, voice: {}, cues: [], hum: null, on: false,

  async init(data, offline) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC && !offline) return false;
    const c = this.ctx = offline || new AC();
    // 总线：所有声音 → 压缩 → 总音量 → 扬声器；另有一条混响支路
    const comp = c.createDynamicsCompressor();
    comp.threshold.value = -10; comp.knee.value = 10; comp.ratio.value = 3; comp.attack.value = .003; comp.release.value = .2;
    this.master = c.createGain(); this.master.gain.value = .75;
    comp.connect(this.master).connect(c.destination);
    this.out = comp;
    const ir = c.createBuffer(2, c.sampleRate * 2.2, c.sampleRate);
    for (let ch = 0; ch < 2; ch++) { const d = ir.getChannelData(ch); for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / d.length, 3.2); }
    const cv = c.createConvolver(); cv.buffer = ir;
    this.rev = c.createGain(); this.rev.gain.value = .9; this.rev.connect(cv).connect(comp);
    this.noise = c.createBuffer(1, c.sampleRate * 2, c.sampleRate);
    const nd = this.noise.getChannelData(0); for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;
    await Promise.all(Object.entries(data || {}).map(async ([k, b64]) => {
      try { this.voice[k] = await c.decodeAudioData(await (await fetch('data:application/octet-stream;base64,' + b64)).arrayBuffer()); } catch (e) {}
    }));
    if (offline) return true;
    // 没有用户点过页面时浏览器不让出声：等 0.2 秒还没放行，就交给页面显示「点击开始」
    await Promise.race([c.resume().catch(() => {}), new Promise(r => setTimeout(r, 200))]);
    return c.state === 'running';
  },
  // 检查用：不出声，把整段时间轴的声音离线渲染成 WAV（base64）
  async render(data, sec) {
    const oc = new OfflineAudioContext(2, Math.ceil(44100 * sec), 44100);
    await this.init(data, oc); this.play(0);
    const buf = await oc.startRendering(), n = buf.length, L = buf.getChannelData(0), Rr = buf.getChannelData(1);
    const dv = new DataView(new ArrayBuffer(44 + n * 4)), w = (o, s) => [...s].forEach((ch, i) => dv.setUint8(o + i, ch.charCodeAt(0)));
    w(0, 'RIFF'); dv.setUint32(4, 36 + n * 4, true); w(8, 'WAVEfmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 2, true);
    dv.setUint32(24, 44100, true); dv.setUint32(28, 44100 * 4, true); dv.setUint16(32, 4, true); dv.setUint16(34, 16, true); w(36, 'data'); dv.setUint32(40, n * 4, true);
    for (let i = 0; i < n; i++) { dv.setInt16(44 + i * 4, Math.max(-1, Math.min(1, L[i])) * 32767, true); dv.setInt16(46 + i * 4, Math.max(-1, Math.min(1, Rr[i])) * 32767, true); }
    const u8 = new Uint8Array(dv.buffer); let bin = ''; for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(bin);
  },
  unlock() { return this.ctx ? this.ctx.resume() : Promise.resolve(); },

  cue(t, fn) { this.cues.push({ t, fn, g: null }); },
  // 把时间轴第 from 毫秒之后的音效全部排进声卡时钟（声卡时钟比画面准，不会越放越歪）
  play(from = 0) {
    this.on = true;
    const base = this.ctx.currentTime + .02 - from / 1000;
    if (this.bgm) this.startBgm(base, from);
    this.cues.filter(q => q.t >= from).forEach(q => {
      const g = this.ctx.createGain(); g.connect(this.out); q.g = g;
      q.fn(this.ctx, Math.max(this.ctx.currentTime, base + q.t / 1000), g);
    });
  },
  // 等后台：还没响的全部撤掉，起一层低频嗡鸣
  holdAt(t) {
    this.cues.filter(q => q.t >= t && q.g).forEach(q => { q.g.disconnect(); q.g = null; });
    if (this.bgm) this.stopBgm(.6);
    if (this.waitLoop) this.startWait(); else this.humOn();
  },
  resumeAt(t) { this.stopWait(); this.humOff(); this.play(t); },

  // ---------------------------------------------------------------- 配乐（截取整曲里的一段，人声时自动压低）
  // bgm = { key, start: 从曲子第几毫秒开始当时间轴 0, vol, ducks: [[开始毫秒, 时长毫秒]], duck: 压到几倍, endAt: 第几毫秒开始淡出, endFade: 淡出毫秒 }
  bgm: null, bgmSrc: null, bgmGain: null, waitLoop: null, waitSrc: null, waitGain: null,
  startBgm(base, from) {
    const c = this.ctx, m = this.bgm, b = this.voice[m.key]; if (!b) return;
    const g = this.bgmGain = c.createGain(), s = this.bgmSrc = c.createBufferSource(), v = m.vol;
    s.buffer = b; s.connect(g); g.connect(this.out);
    const when = Math.max(c.currentTime, base + from / 1000), off = (m.start + from) / 1000;
    if (off >= b.duration) return;
    const at = t => base + t / 1000;
    g.gain.setValueAtTime(from > 0 ? 0.0001 : v, when);
    if (from > 0) g.gain.linearRampToValueAtTime(v, when + .3);
    // 人声期间压低配乐：相邻台词间隔不到 0.35 秒的合并成一段，免得上一句的「抬回去」盖掉下一句的「压下来」
    const merged = [];
    (m.ducks || []).map(([t, d]) => [t, t + d]).sort((a, b) => a[0] - b[0]).forEach(([a, b]) => {
      const L = merged[merged.length - 1];
      if (L && a - L[1] < 350) L[1] = Math.max(L[1], b); else merged.push([a, b]);
    });
    merged.filter(([a, b]) => b > from).forEach(([a, b]) => {
      g.gain.setTargetAtTime(v * m.duck, Math.max(when + .31, at(a) - .06), .04);
      g.gain.setTargetAtTime(v, Math.max(when + .31, at(b)), .05);
    });
    if (m.endAt) { g.gain.setTargetAtTime(0.0001, Math.max(when, at(m.endAt)), (m.endFade || 600) / 3000); }
    s.start(when, off);
    if (m.endAt) s.stop(at(m.endAt + (m.endFade || 600) * 2));
  },
  stopBgm(fade = .4) {
    const g = this.bgmGain, s = this.bgmSrc; if (!g) return; this.bgmGain = this.bgmSrc = null;
    const n = this.ctx.currentTime; g.gain.cancelScheduledValues(n); g.gain.setValueAtTime(g.gain.value, n); g.gain.linearRampToValueAtTime(0, n + fade);
    try { s.stop(n + fade + .05); } catch (e) {}
  },
  // 等后台：循环播一段等待音乐（waitLoop = { key, start, end, vol }，单位毫秒）
  startWait() {
    const c = this.ctx, w = this.waitLoop, b = this.voice[w.key]; if (!b || this.waitSrc) return;
    const g = this.waitGain = c.createGain(), s = this.waitSrc = c.createBufferSource(), n = c.currentTime;
    s.buffer = b; s.loop = true; s.loopStart = w.start / 1000; s.loopEnd = w.end / 1000;
    g.gain.setValueAtTime(0.0001, n); g.gain.linearRampToValueAtTime(w.vol, n + .8);
    s.connect(g).connect(this.out); s.start(n, w.start / 1000);
  },
  stopWait() {
    const g = this.waitGain, s = this.waitSrc; if (!g) return; this.waitGain = this.waitSrc = null;
    const n = this.ctx.currentTime; g.gain.cancelScheduledValues(n); g.gain.setValueAtTime(g.gain.value, n); g.gain.linearRampToValueAtTime(0, n + .35);
    s.stop(n + .4);
  },
  // 播一段素材（音效 / 配音）
  sample(c, when, out, key, gain = 1, pan = 0, wet = .08, rate = 1) {
    const b = this.voice[key]; if (!b) return;
    const s = c.createBufferSource(), g = c.createGain(), p = c.createStereoPanner ? c.createStereoPanner() : null;
    s.buffer = b; s.playbackRate.value = rate; g.gain.value = gain;
    if (p) { p.pan.value = pan; s.connect(g).connect(p); this.send(p, out, wet); } else { s.connect(g); this.send(g, out, wet); }
    s.start(when);
  },
  stop() {
    if (!this.ctx) return;
    const n = this.ctx.currentTime;
    this.master.gain.cancelScheduledValues(n); this.master.gain.setValueAtTime(this.master.gain.value, n); this.master.gain.linearRampToValueAtTime(0, n + .18);
    setTimeout(() => this.ctx.close(), 400);
  },

  // ---------------------------------------------------------------- 基本音色
  env(g, when, peak, a, d, curve = 'exp') {
    g.gain.setValueAtTime(0.0001, when);
    g.gain.linearRampToValueAtTime(peak, when + a);
    if (curve === 'exp') g.gain.exponentialRampToValueAtTime(0.0001, when + a + d); else g.gain.linearRampToValueAtTime(0, when + a + d);
    return g;
  },
  noiseSrc(when, dur) { const s = this.ctx.createBufferSource(); s.buffer = this.noise; s.loop = true; s.start(when, Math.random()); s.stop(when + dur + .05); return s; },
  osc(type, f, when, dur) { const o = this.ctx.createOscillator(); o.type = type; o.frequency.setValueAtTime(f, when); o.start(when); o.stop(when + dur + .05); return o; },
  send(node, out, wet) { node.connect(out); if (wet) { const w = this.ctx.createGain(); w.gain.value = wet; node.connect(w).connect(this.rev); } },

  // 呼——：带通滤波的噪声，频率从 f0 扫到 f1
  whoosh(c, when, out, dur, f0, f1, peak = .3, q = 1.4, attack = .6) {
    const n = this.noiseSrc(when, dur), bp = c.createBiquadFilter(), g = c.createGain();
    bp.type = 'bandpass'; bp.Q.value = q; bp.frequency.setValueAtTime(f0, when); bp.frequency.exponentialRampToValueAtTime(f1, when + dur);
    g.gain.setValueAtTime(0.0001, when); g.gain.exponentialRampToValueAtTime(peak, when + dur * attack); g.gain.exponentialRampToValueAtTime(0.0001, when + dur);
    n.connect(bp).connect(g); this.send(g, out, .25);
  },
  // 咚：低频正弦往下掉 + 一小下噪声
  boom(c, when, out, big = 1) {
    const o = this.osc('sine', 130, when, 1.4 * big), g = c.createGain();
    o.frequency.exponentialRampToValueAtTime(30, when + .55 * big);
    this.env(g, when, .95, .004, 1.1 * big); o.connect(g); this.send(g, out, .1);
    const n = this.noiseSrc(when, .4), lp = c.createBiquadFilter(), ng = c.createGain();
    lp.type = 'lowpass'; lp.frequency.setValueAtTime(2600, when); lp.frequency.exponentialRampToValueAtTime(200, when + .3);
    this.env(ng, when, .55 * big, .002, .32); n.connect(lp).connect(ng); this.send(ng, out, .3);
  },
  // 叮：几条不整齐的泛音叠出来的金属铃
  bell(c, when, out, f, peak = .12, dur = 1.8, wet = .6) {
    [[1, 1], [2.01, .45], [2.76, .3], [5.4, .12]].forEach(([r, a]) => {
      const o = this.osc('sine', f * r, when, dur), g = c.createGain();
      this.env(g, when, peak * a, .003, dur * (1.1 - r / 8)); o.connect(g); this.send(g, out, wet);
    });
  },
  // 拨弦：锯齿波 + 快速关小的低通
  pluck(c, when, out, f, peak = .14) {
    [0, 7].forEach(cent => {
      const o = this.osc('sawtooth', f, when, .6), lp = c.createBiquadFilter(), g = c.createGain();
      o.detune.value = cent; lp.type = 'lowpass'; lp.Q.value = 4;
      lp.frequency.setValueAtTime(5200, when); lp.frequency.exponentialRampToValueAtTime(420, when + .3);
      this.env(g, when, peak, .003, .5); o.connect(lp).connect(g); this.send(g, out, .35);
    });
  },
  // 和弦铺底（定音用）
  chord(c, when, out, fs, peak = .05, dur = 1.6, bright = 3800) {
    fs.forEach((f, i) => [-8, 8].forEach(dt => {
      const o = this.osc('sawtooth', f, when, dur), lp = c.createBiquadFilter(), g = c.createGain();
      o.detune.value = dt + i; lp.type = 'lowpass';
      lp.frequency.setValueAtTime(600, when); lp.frequency.exponentialRampToValueAtTime(bright, when + .06); lp.frequency.exponentialRampToValueAtTime(700, when + dur);
      this.env(g, when, peak, .01, dur); o.connect(lp).connect(g); this.send(g, out, .5);
    }));
  },
  // 镲片 / 反向镲：高通噪声
  cymbal(c, when, out, dur = 1.2, peak = .14, reverse = false) {
    const n = this.noiseSrc(when, dur), hp = c.createBiquadFilter(), g = c.createGain();
    hp.type = 'highpass'; hp.frequency.value = 5500;
    if (reverse) { g.gain.setValueAtTime(0.0001, when); g.gain.exponentialRampToValueAtTime(peak, when + dur); g.gain.setValueAtTime(0.0001, when + dur + .01); }
    else this.env(g, when, peak, .002, dur);
    n.connect(hp).connect(g); this.send(g, out, .4);
  },
  // 人声：pan 是左右位置（-1 左，1 右）
  say(c, when, out, key, gain = 1, pan = 0) {
    const b = this.voice[key]; if (!b) return;
    const s = c.createBufferSource(), g = c.createGain(), p = c.createStereoPanner ? c.createStereoPanner() : null;
    s.buffer = b; g.gain.value = gain;
    if (p) { p.pan.value = pan; s.connect(g).connect(p); this.send(p, out, .12); } else { s.connect(g); this.send(g, out, .12); }
    s.start(when);
  },

  // ---------------------------------------------------------------- 等后台时的嗡鸣
  humOn() {
    if (!this.on || this.hum) return;
    const c = this.ctx, n = c.currentTime, g = c.createGain(), lfo = c.createOscillator(), lg = c.createGain();
    g.gain.setValueAtTime(0, n); g.gain.linearRampToValueAtTime(.09, n + .5);
    lfo.frequency.value = 1.1; lg.gain.value = .05; lfo.connect(lg).connect(g.gain); lfo.start();
    const os = [55, 110.4, 164.8].map((f, i) => { const o = c.createOscillator(); o.frequency.value = f; const og = c.createGain(); og.gain.value = [1, .5, .18][i]; o.connect(og).connect(g); o.start(); return o; });
    g.connect(this.out);
    const blip = setInterval(() => this.bell(c, c.currentTime + .01, this.out, 1760, .025, .5, .8), 900);
    this.hum = { g, os: [...os, lfo], blip };
  },
  humOff() {
    const h = this.hum; if (!h) return; this.hum = null;
    clearInterval(h.blip);
    const n = this.ctx.currentTime; h.g.gain.cancelScheduledValues(n); h.g.gain.setValueAtTime(h.g.gain.value, n); h.g.gain.linearRampToValueAtTime(0, n + .25);
    h.os.forEach(o => o.stop(n + .3));
  },
};
