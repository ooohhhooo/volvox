/* Volvox · 主题（壁纸 + 磨砂玻璃 + 按壁纸调的配色）
 * 主题格式沿用 agent-theme 的 theme.json（style 里的 ink/glass/scrim… 旋钮），另加 mode（dark/light）、category、order。
 * 主题文件在 Volvox/themes/<id>/，后台 /api/themes 列出来。选中的主题存在 S.skin。
 */
const Skin = {
  list: [],
  cur: null,
  KEYS: { ink: '--ink', ink2: '--ink-2', ink3: '--ink-3', ink4: '--ink-4', accent: '--sk-accent', accentSoft: '--sk-accent-soft', focus: '--sk-focus',
    surface: '--sk-surface', glass: '--sk-glass', glassSoft: '--sk-glass-soft', glassStrong: '--sk-glass-strong',
    border: '--sk-border', borderSoft: '--sk-border-soft', borderStrong: '--sk-border-strong', blur: '--sk-blur',
    hover: '--sk-hover', selection: '--sk-selection', scrimTop: '--sk-scrim-top', scrimMid: '--sk-scrim-mid', scrimBot: '--sk-scrim-bot', baseColor: '--sk-base' },
  CATS: [['cast', '二次元'], ['anime', '二次元'], ['tech', '科技'], ['other', '其他'], ['custom', '自定义']],

  async load() {
    try { this.list = (await (await fetch('/api/themes')).json()).themes || []; } catch (e) { this.list = []; }
    return this.list;
  },
  async init(id) {
    await this.load();
    if (id) this.apply(id, true);
  },
  name(t) { const n = t.displayName || {}; return (S.lang === 'en' ? n.en : n.zh) || n.zh || n.en || t.id; },

  // exact：主题面板里悬停预览时用，原样显示这一张，不跟着对话角色换
  apply(id, quiet, exact) {
    const t = this.list.find(x => x.id === id);
    if (!t) return this.clear(quiet);
    this.cur = t; S.skin = id;
    this.paint(exact ? t : this.pick(t));
    this.mark();
    if (!quiet) { save(); toast((S.lang === 'en' ? 'Theme: ' : '主题：') + this.name(t) + (t.family && this.who ? (S.lang === 'en' ? ' (follows who you talk to)' : '（壁纸跟着对话角色换）') : '')); }
  },
  /* 跟着对话角色换壁纸：同一套主题（theme.json 里 family 相同）里每个角色各有一张（agent 字段）。
   * 直接聊里换成正在对话的那位，总调度对话页换成群像（四人版），离开后回到你选的那张；你选的主题（S.skin）不变。 */
  who: null,
  pick(t) {
    if (!t?.family || !this.who) return t;
    if (this.who === '*') return this.list.find(x => x.family === t.family && !x.agent) || t;   // 总调度：用这套里的群像（四人版）
    const a = this.who === 'fable' ? 'claude' : this.who;
    return this.list.find(x => x.family === t.family && x.agent === a) || t;
  },
  follow(agent) {
    this.who = agent || null;
    if (!this.cur?.family) return;
    const v = this.pick(this.cur);
    if (v !== this.shown) this.paint(v);
  },
  paint(t) {
    this.shown = t;
    const st = t.style || {};
    const vars = Object.entries(this.KEYS).filter(([k]) => st[k] != null).map(([k, v]) => `${v}:${st[k]}`);
    if (t.backgroundUrl) vars.push(`--sk-bg:url("${t.backgroundUrl}")`);
    vars.push(`--sk-pos:${t.backgroundPosition || 'center'}`, `--sk-fit:${t.backgroundFit || 'cover'}`);
    let el = document.getElementById('skin-vars');
    if (!el) { el = document.createElement('style'); el.id = 'skin-vars'; document.head.appendChild(el); }
    el.textContent = `:root.skin{${vars.join(';')}}`;
    const root = document.documentElement;
    root.classList.add('skin');
    root.dataset.clear = S.skinClear || 'balanced';
    root.dataset.skinMode = t.mode === 'light' ? 'light' : 'dark';
    this.mode(t.mode === 'light' ? 'light' : 'dark');
  },
  clear(quiet) {
    this.cur = null; this.shown = null; S.skin = null;
    document.documentElement.classList.remove('skin');
    delete document.documentElement.dataset.skinMode;
    document.getElementById('skin-vars')?.remove();
    setTheme(S.theme, true);          // 回到用户原来的明暗
    this.mark();
    if (!quiet) save();
  },
  // 主题自带明暗：只改页面外观，不改用户自己的明暗设置（取消主题时还原）
  mode(m) {
    document.documentElement.dataset.theme = m;
    native('theme', { mode: m });
    Viewers.setTheme?.();
    TermView.retheme?.();
    apMark?.(); bigscreenLook?.();
  },
  mark() { $$('.skin-card').forEach(c => c.classList.toggle('on', (c.dataset.id || null) === (S.skin || null))); },

  async open(anchor) {
    document.querySelector('.skin-pop')?.remove();
    await this.load();
    const en = S.lang === 'en';
    const pop = h('div', { class: 'skin-pop no-i18n' });
    let committed = S.skin || null;
    const restore = () => { clearTimeout(this._pv); const want = committed ? this.pick(this.list.find(x => x.id === committed)) : null; if ((S.skin || null) !== committed || (this.shown || null) !== (want || null)) committed ? this.apply(committed, true) : this.clear(true); this.mark(); };
    pop.addEventListener('mouseleave', restore);
    const card = t => {
      // 悬停就把整个工作台换成这个主题预览（不存）；点一下才换上；移开 / 关掉面板就回到原来的
      const c = h('button', { class: 'skin-card', 'data-id': t ? t.id : '',
        onmouseenter: () => { clearTimeout(this._pv); this._pv = setTimeout(() => { if ((this.shown?.id || null) !== (t ? t.id : null)) t ? this.apply(t.id, true, true) : this.clear(true); }, 110); },
        onclick: () => { clearTimeout(this._pv); committed = t ? t.id : null; t ? this.apply(t.id) : this.clear(); } });
      const th = h('div', { class: 'skin-thumb' + (t ? '' : ' none') });
      if (t && (t.previewUrl || t.backgroundUrl)) th.style.backgroundImage = `url("${t.previewUrl || t.backgroundUrl}")`;
      if (t?.style?.accent) th.style.setProperty('--acc', t.style.accent);
      if (t) th.appendChild(h('i', { class: 'skin-dot' }));
      c.append(th, h('div', { class: 'skin-nm' }, h('b', {}, t ? this.name(t) : (en ? 'Original' : '原版')), h('span', {}, t ? (t.mode === 'light' ? (en ? 'Light' : '浅色') : (en ? 'Dark' : '深色')) : (en ? 'No wallpaper' : '无壁纸'))));
      return c;
    };
    // 「专注 / 均衡 / 氛围」= 界面玻璃的通透程度：每个按钮悬停有说明，前面加一个小标题，下面再写一句（光看这三个词猜不出是调什么）
    const clear = h('div', { class: 'skin-clear', style: { marginLeft: '0' }, title: en ? 'How see-through the panels are' : '面板有多透：专注最清楚，氛围最能看到壁纸' },
      ...[['focus', en ? 'Focus' : '专注', en ? 'Least see-through: text is clearest' : '最不透：字最清楚'], ['balanced', en ? 'Balanced' : '均衡', en ? 'In between (default)' : '折中（默认）'], ['ambient', en ? 'Ambient' : '氛围', en ? 'Most see-through: shows the most wallpaper' : '最透：最能看到壁纸']].map(([k, l, tip]) =>
        h('button', { class: (S.skinClear || 'balanced') === k ? 'on' : '', title: tip, onclick: e => { S.skinClear = k; document.documentElement.dataset.clear = k; [...e.currentTarget.parentNode.children].forEach(b => b.classList.toggle('on', b === e.currentTarget)); save(); } }, l)));
    pop.appendChild(h('div', { class: 'skin-head' }, h('b', {}, en ? 'Themes' : '主题'), h('span', {}, en ? 'Wallpaper + frosted glass, colors tuned per image' : '壁纸 + 磨砂玻璃，配色按每张壁纸单独调'),
      h('div', { style: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: '8px', whiteSpace: 'nowrap' } }, h('span', {}, en ? 'Glass clarity' : '玻璃通透度'), clear)));
    pop.appendChild(h('div', { style: { padding: '0 16px 10px', fontSize: '11.5px', lineHeight: '1.6', opacity: '.6' } }, en
      ? 'Focus / Balanced / Ambient set how see-through the interface glass is: Focus is the most solid with the clearest text, Ambient shows the most wallpaper. Only matters with a wallpaper theme.'
      : '「专注 / 均衡 / 氛围」调的是界面玻璃有多透：专注最不透、字最清楚，氛围最透、最能看到壁纸。选了带壁纸的主题才有区别。'));
    const body = h('div', { class: 'skin-body' });
    body.appendChild(h('div', { class: 'skin-grid' }, card(null)));
    for (const [cat, zh] of this.CATS) {
      const ts = this.list.filter(t => (t.category || 'other') === cat);
      if (!ts.length && cat !== 'custom') continue;
      const cards = ts.map(card);
      if (cat === 'custom') {
        cards.forEach((c, i) => c.querySelector('.skin-thumb').appendChild(h('i', { class: 'skin-del', title: en ? 'Delete' : '删除', onclick: e => { e.stopPropagation(); this.remove(ts[i]); } }, '×')));
        cards.push(h('button', { class: 'skin-card skin-add', onclick: () => this.upload() }, h('div', { class: 'skin-thumb none' }, h('span', {}, '+')), h('div', { class: 'skin-nm' }, h('b', {}, en ? 'Use my image' : '用自己的图'), h('span', {}, en ? 'auto colors' : '自动取色'))));
      }
      // 角色主题按套分组：每套一行（群像 + 四个角色），标题用套名（显示名「暗调 · 四人」里点号前面那段）
      const fams = [...new Set(ts.map(t => t.family || ''))];
      if (fams.length > 1 || fams[0]) {
        for (const f of fams) {
          const idx = ts.map((t, i) => (t.family || '') === f ? i : -1).filter(i => i >= 0);
          const label = f ? this.name(ts[idx[0]]).split(' · ')[0] + (en ? '' : ' · 跟着对话角色换') : (en ? cat[0].toUpperCase() + cat.slice(1) : zh);
          if (f) idx.forEach(i => { const b = cards[i].querySelector('.skin-nm b'); b.textContent = b.textContent.split(' · ').pop(); });   // 一行里只写角色名
          body.append(h('div', { class: 'skin-cat' }, label), h('div', { class: 'skin-grid' + (f ? ' fam' : '') }, ...idx.map(i => cards[i])));
        }
        continue;
      }
      body.append(h('div', { class: 'skin-cat' }, en ? cat[0].toUpperCase() + cat.slice(1) : zh), h('div', { class: 'skin-grid' }, ...cards));
    }
    pop.appendChild(body);
    document.body.appendChild(pop);
    const r = (anchor || $('#openSearch'))?.getBoundingClientRect();
    if (r) { pop.style.top = (r.bottom + 8) + 'px'; pop.style.right = Math.max(12, innerWidth - r.right) + 'px'; }
    this.mark();
    // 两个监听一起摘：以前点外面关只摘 mousedown、按 Esc 只摘 keydown，另一个连同整个弹窗（含主题预览图）一直留着。
    // 弹窗已经被别处关掉（再点主题按钮 / 重新打开）：只摘监听，不再 restore（免得旧监听把之后换好的主题改回去）
    const unbind = () => { document.removeEventListener('mousedown', off); document.removeEventListener('keydown', esc); };
    const off = e => { if (!pop.isConnected) return unbind(); if (!pop.contains(e.target) && !e.target.closest('.skin-btn')) { restore(); pop.remove(); unbind(); } };
    const esc = e => { if (!pop.isConnected) return unbind(); if (e.key === 'Escape') { restore(); pop.remove(); unbind(); } };
    setTimeout(() => { if (pop.isConnected) document.addEventListener('mousedown', off); }, 0);
    document.addEventListener('keydown', esc);
  },
  async remove(t) {
    // 原生窗口里网页的 confirm() 弹不出来，用工作台自己的确认框
    if (!await ask((S.lang === 'en' ? 'Delete theme “' : '删除主题「') + this.name(t) + (S.lang === 'en' ? '”?' : '」？'), S.lang === 'en' ? 'The wallpaper file is removed from Volvox; your original image is not touched.' : '只删工作台里的这份主题，你原来的图片不动。', S.lang === 'en' ? 'Delete' : '删除', true)) return;
    await api('/api/ws/theme-custom', { action: 'delete', id: t.id });
    if (S.skin === t.id) this.clear();
    this.open($('.skin-btn'));
  },
  upload() {
    const inp = h('input', { type: 'file', accept: 'image/*' });
    inp.onchange = async () => {
      const f = inp.files[0]; if (!f) return;
      try {
        toast(S.lang === 'en' ? 'Reading colors…' : '正在从图里取色…');
        const img = await new Promise((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = bad; i.src = URL.createObjectURL(f); });
        const enc = (w, q) => { const k = Math.min(1, w / img.naturalWidth), c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k); c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); return c.toDataURL('image/jpeg', q); };
        const pal = this.analyze(img);
        const name = f.name.replace(/\.[^.]+$/, '').slice(0, 24) || '我的主题';
        const r = await api('/api/ws/theme-custom', { action: 'save', name, image: enc(2560, .86), preview: enc(480, .8), mode: pal.mode, style: pal.style, backgroundPosition: 'center' });
        await this.load(); this.apply(r.id); this.open($('.skin-btn'));
      } catch (e) { toast((S.lang === 'en' ? 'Could not use this image: ' : '这张图用不了：') + e.message, 'bad'); }
    };
    inp.click();
  },
  // 取色：看整体亮度定深浅，暗部/亮部平均色做玻璃底，最鲜艳的中间调做强调色；遮罩浓度按亮度和左侧、顶部（压字的地方）的亮度来定
  analyze(img) {
    const W = 160, H = 100, c = document.createElement('canvas'); c.width = W; c.height = H;
    const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0, W, H);
    const d = g.getImageData(0, 0, W, H).data, px = [];
    let sum = 0, zone = 0, zn = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4, r = d[i], gg = d[i + 1], b = d[i + 2];
      const L = (0.2126 * r + 0.7152 * gg + 0.0722 * b) / 255, mx = Math.max(r, gg, b), mn = Math.min(r, gg, b);
      const sat = mx ? (mx - mn) / mx : 0;
      px.push({ r, g: gg, b, L, sat }); sum += L;
      if (x < W * .25 || y < H * .3) { zone += L; zn++; }
    }
    const mean = sum / px.length, zoneL = zone / zn, light = mean > .6 && zoneL > .58;
    const avg = a => { const n = a.length || 1; return [a.reduce((s, p) => s + p.r, 0) / n, a.reduce((s, p) => s + p.g, 0) / n, a.reduce((s, p) => s + p.b, 0) / n]; };
    const sorted = [...px].sort((a, b) => a.L - b.L), cut = Math.floor(px.length * .3);
    const baseRaw = light ? avg(sorted.slice(-cut)) : avg(sorted.slice(0, cut));
    // 强调色：鲜艳、亮度适中的颜色按色相分桶，取「数量 × 鲜艳度」最高的那一桶
    const bins = {};
    for (const p of px) if (p.sat > .35 && p.L > .3 && p.L < .8) { const mx = Math.max(p.r, p.g, p.b), mn = Math.min(p.r, p.g, p.b); let hue = 0;
      if (mx !== mn) hue = mx === p.r ? ((p.g - p.b) / (mx - mn)) % 6 : mx === p.g ? (p.b - p.r) / (mx - mn) + 2 : (p.r - p.g) / (mx - mn) + 4;
      const k = Math.round(((hue * 60) + 360) % 360 / 24); (bins[k] = bins[k] || []).push(p); }
    const best = Object.values(bins).sort((a, b) => b.length * avg(b).reduce((s, v) => s + v, 0) - a.length * avg(a).reduce((s, v) => s + v, 0))[0];
    let acc = best && best.length > px.length * .01 ? avg(best) : [143, 166, 255];
    const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
    const rgba = (c, a) => `rgba(${c.map(Math.round).join(',')},${a})`, hex = c => '#' + c.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    if (light) {
      const base = mix(baseRaw, [255, 255, 255], .55), ink = mix([24, 24, 28], acc, .1);
      acc = mix(acc, [0, 0, 0], .15);
      const s = clamp(.24 + (mean - .6) * .8 + Math.max(0, zoneL - .6) * .4, .26, .48);
      return { mode: 'light', style: { ink: hex(ink), ink2: rgba(ink, .76), ink3: rgba(ink, .58), ink4: rgba(ink, .42), accent: hex(acc), accentSoft: hex(mix(acc, [255, 255, 255], .35)), focus: hex(acc),
        surface: rgba(base, .5), glass: rgba(base, .66), glassSoft: rgba(base, .54), glassStrong: rgba(base, .84), border: rgba(ink, .12), borderSoft: rgba(ink, .06), borderStrong: rgba(acc, .35),
        blur: '10px', hover: rgba(ink, .06), selection: rgba(acc, .18), scrimTop: rgba(base, +(s + .05).toFixed(2)), scrimMid: rgba(base, +(s + .1).toFixed(2)), scrimBot: rgba(base, +(s + .18).toFixed(2)), baseColor: hex(base) } };
    }
    const base = mix(baseRaw, [0, 0, 0], .6), ink = mix([246, 244, 240], acc, .06);
    acc = mix(acc, [255, 255, 255], .1);
    const s = clamp(.16 + mean * .32 + Math.max(0, zoneL - .3) * .3, .2, .55);
    return { mode: 'dark', style: { ink: hex(ink), ink2: rgba(ink, .74), ink3: rgba(ink, .56), ink4: rgba(ink, .4), accent: hex(acc), accentSoft: hex(mix(acc, [255, 255, 255], .3)), focus: hex(mix(acc, [255, 255, 255], .2)),
      surface: rgba(base, .5), glass: rgba(base, .6), glassSoft: rgba(base, .5), glassStrong: rgba(base, .78), border: rgba(ink, .14), borderSoft: rgba(ink, .07), borderStrong: rgba(acc, .3),
      blur: '8px', hover: rgba(ink, .09), selection: rgba(acc, .22), scrimTop: rgba(base, +s.toFixed(2)), scrimMid: rgba(base, +(s + .08).toFixed(2)), scrimBot: rgba(base, +clamp(s + .28, .5, .78).toFixed(2)), baseColor: hex(base) } };
  },
  button() {
    const b = h('button', { class: 'skin-btn no-i18n', title: S.lang === 'en' ? 'Themes (⌥⌘T)' : '主题（⌥⌘T）', onclick: e => document.querySelector('.skin-pop') ? document.querySelector('.skin-pop').remove() : this.open(e.currentTarget) });
    b.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M8 1.8a6.2 6.2 0 1 0 0 12.4c.9 0 1.3-.6 1.1-1.3-.3-.9.2-1.8 1.2-1.8h1.5a2.4 2.4 0 0 0 2.4-2.4C14.2 4.6 11.4 1.8 8 1.8Z"/><circle cx="5" cy="7" r=".9" fill="currentColor"/><circle cx="7.6" cy="4.6" r=".9" fill="currentColor"/><circle cx="10.6" cy="5.6" r=".9" fill="currentColor"/></svg>';
    // 只有一个调色盘图标看不出是什么：带上文字。skin.css 里按钮宽度写死 30px（只够放图标），这里放开
    b.append(h('span', {}, S.lang === 'en' ? 'Themes' : '主题'));
    Object.assign(b.style, { width: 'auto', padding: '0 10px 0 8px', gap: '6px', font: '600 12px var(--sans)', whiteSpace: 'nowrap', flex: 'none' });
    return b;
  },
};
