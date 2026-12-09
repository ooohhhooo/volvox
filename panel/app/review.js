/* Volvox · 审图画布（12-06，设计稿：设计评审/审图画布/设计稿/）
 *
 * 1. 图片查看器里就地标：框（M）、钉子（P），自动编号，攒成意见单一起发。
 * 2. ⤢ 审图台（F）：盖住中间和右边的大画布，右边意见单，底下连着正在聊的那家 Agent。
 * 3. 发出去：Agent 收到「干净原图 + 编号标注图 + 文字清单（很小的框附裁图）」；对话里显示成一张审图卡。
 * 4. 新版出来（发送后新写出的图 / 原图被覆盖）：卷帘、并排、叠加、差异对比；上一轮的框留在原处逐条验收，没改到的一键再发。
 * 后端：review.py（审图单存在 <项目>/.volvox/review/，快照和合成图在运行目录/review/）。
 */
'use strict';

// 审图用的几个线条图标（和 app.js 的 ICONS 同一套画法：直角、1.5 描边）；app.js 后加载，第一次用时再并进去
const RV_ICONS = ({
  rvBox: '<path d="M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4"/><path d="M11 4h2M20 11v2M11 20h2M4 11v2"/>',
  rvPin: '<path d="M12 21l-6-8V7l3-4h6l3 4v6z"/><path d="M10.5 8.5h3v3h-3z"/>',
  rvLook: '<path d="M6 3.5l13 7.5-5.5 1.5L10.5 18z"/>',
  rvPrev: '<path d="M14.5 5.5L8 12l6.5 6.5"/>',
  rvNext: '<path d="M9.5 5.5L16 12l-6.5 6.5"/>',
  rvWipe: '<path d="M3 12h18"/><path d="M7 8l-4 4 4 4M17 8l4 4-4 4"/>',
  rvGhost: '<path d="M4 4h16v16H4z" stroke-dasharray="2.5 2.5"/>',
});
const ic = n => { if (!ICONS.rvBox) Object.assign(ICONS, RV_ICONS); return icon(n); };
const rvIc = (n, label, k) => [ic(n), label ? h('span', {}, label) : null, k ? h('kbd', {}, k) : null];

const Review = {
  cache: {},            // 图片路径 → 审图单
  at: {},               // 图片路径 → 上次读的时间
  NUM: '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳',
  num(i) { return this.NUM[i] || `(${i + 1})`; },

  /* ---------- 数据 ---------- */
  async load(path, check) {
    const s = await api('/api/ws/review' + (check ? '/check' : '') + '?path=' + encodeURIComponent(path));
    this.put(s, path);
    return s;
  },
  put(s, path) {
    for (const v of s.versions || []) { this.cache[v.path] = s; this.at[v.path] = Date.now(); }
    if (path) { this.cache[path] = s; this.at[path] = Date.now(); }
  },
  // 读缓存，过了 ms 毫秒就在后台再读一次（读完调 then）
  peek(path, ms, then, check) {
    const s = this.cache[path];
    if (!s || Date.now() - (this.at[path] || 0) > ms) {
      this.at[path] = Date.now();
      this.load(path, check || !!s?.waiting).then(x => then?.(x)).catch(() => {});
    }
    return s;
  },
  async save(s) {
    const r = await api('/api/ws/review/save', { path: s.versions[0].path, s });
    // 只拿回单号等：页面上的意见对象正被小框引用着，不能整份换掉
    s.sid = r.sid; s.project = r.project; s.created = r.created; s.updated = r.updated;
    this.put(s);
    return s;
  },
  saveSoon(s) { clearTimeout(this._st); this._st = setTimeout(() => this.save(s).catch(e => toast('意见没存上：' + e.message, 'err')), 400); },
  latest(s) { return s.versions.length - 1; },
  src(v) { return raw(v.moved && v.snap ? v.snap : v.path) + '&v=' + encodeURIComponent(v.sha || v.t || ''); },
  // 版本条 / 候选 / 选图格子里的小方块：用后台缩略图（以前直接用原图，几张大 PNG 一起解码很占内存）。
  // thumb() 在 app.js 里（比本文件后加载，这里只在运行时用）；带上 sha，文件被新版覆盖后不会显示浏览器缓存里的旧缩略图
  tsrc(v) { return thumb(v.moved && v.snap ? v.snap : v.path, 240) + '&v=' + encodeURIComponent(v.sha || v.t || ''); },
  // 上一轮（产出这一版的那一轮）：在这一版上验收
  verifyRound(s, idx = this.latest(s)) { return [...(s.rounds || [])].reverse().find(r => r.sent && r.v === idx - 1) || null; },
  lastSent(s) { return [...(s.rounds || [])].reverse().find(r => r.sent) || null; },
  carry(s) { const r = this.verifyRound(s); return r ? r.notes.filter(n => n.status === 'no') : []; },
  pending(s) { return (s.draft?.notes || []).length + this.carry(s).length; },
  newNote(kind, rect) { return { id: Math.random().toString(16).slice(2, 10), kind, rect, text: '', status: null }; },

  // 这次发给谁：正在看的对话（直接聊 / 总调度 / 任务页）
  target() {
    if (S.atDirect && S.atDirect !== 'all') { const term = Direct.term(); return { agent: Direct.agent(), term, where: '直接聊' }; }
    if (S.atHub) { const term = Hub.term(); return { agent: Hub.agent(), term, where: '总调度' }; }
    const t = TM.get(S.cur?.[S.project]);
    if (t) { const term = Chat.liveTerm?.(t) || S.terms.find(x => (t.terms || []).includes(x.id)); return { agent: term?.agent || t.agents?.[0] || 'claude', term, where: t.title || '任务' }; }
    return null;
  },
  targetName() { const g = this.target(); return g ? AGENTS[g.agent]?.name || g.agent : 'Agent'; },
  targetState(g) {
    if (!g) return { cls: 'none', text: '先进一段对话' };
    if (!g.term?.alive) return { cls: 'off', text: '没在运行 · 发送时自动唤醒' };
    const st = termStatus(g.term).cls;
    return st === 'run' ? { cls: 'run', text: '正在干活 · 发了会排队' } : st === 'wait' ? { cls: 'wait', text: '在等你批准一步操作' } : { cls: 'idle', text: '待命' };
  },

  /* ---------- 在图上标：框 / 钉子 / 选中 / 写一句 ---------- */
  // layer：盖在图上的一层（和图一样大）。o = { notes(), ghosts(), tool(), sel, onSel(id), onChange(), onQuick(note), compact }
  marks(layer, o) {
    const pct = v => (v * 100).toFixed(3) + '%';
    const draw = () => {
      const kids = [];
      for (const [i, n] of (o.ghosts?.() || []).entries()) kids.push(this.markEl(n, i, 'ghost ' + (n.status === 'resent' ? 'no' : n.status || ''), () => { o.sel = 'g:' + n.id; o.onSel?.(o.sel); draw(); }, o.sel === 'g:' + n.id, 'g:' + n.id));
      for (const [i, n] of (o.notes?.() || []).entries()) kids.push(this.markEl(n, i + (o.offset?.() || 0), '', () => { o.sel = n.id; o.onSel?.(n.id); draw(); pop(n); }, o.sel === n.id, n.id));
      layer.replaceChildren(...kids);
      layer.classList.toggle('marking', !!o.tool?.());
    };
    let start = null, temp = null;
    layer.addEventListener('pointerdown', e => {
      const tool = o.tool?.();
      if (!tool || e.button !== 0 || e.target.closest('.rv-pop, .rv-mk')) return;
      e.preventDefault(); e.stopPropagation();
      const r = layer.getBoundingClientRect();
      const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
      if (tool === 'pin') { add(this.newNote('pin', [x, y])); return; }
      start = { x, y }; temp = h('div', { class: 'rv-mk drawing' }); layer.append(temp);
      layer.setPointerCapture(e.pointerId);
    });
    layer.addEventListener('pointermove', e => {
      if (!start) return;
      const r = layer.getBoundingClientRect();
      const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
      const rc = [Math.min(x, start.x), Math.min(y, start.y), Math.abs(x - start.x), Math.abs(y - start.y)];
      Object.assign(temp.style, { left: pct(rc[0]), top: pct(rc[1]), width: pct(rc[2]), height: pct(rc[3]) });
      temp._rc = rc;
    });
    layer.addEventListener('pointerup', () => {
      if (!start) return;
      start = null;
      const rc = temp?._rc; temp?.remove(); temp = null;
      if (rc && rc[2] > 0.01 && rc[3] > 0.01) add(this.newNote('box', rc));
    });
    const add = n => { o.notes().push(n); o.sel = n.id; o.onChange?.(); draw(); pop(n, true); };
    // 选中一条：旁边弹出小框写意见
    const pop = (n, fresh) => {
      layer.querySelector('.rv-pop')?.remove();
      const [x, y] = n.rect, bh = n.kind === 'box' ? n.rect[3] : 0;
      const ta = h('textarea', { rows: 2, placeholder: '这里要怎么改？（↵ 记下 · Esc 收起）' });
      ta.value = n.text || '';
      const close = () => { p.remove(); if (fresh && !n.text) { const a = o.notes(); a.splice(a.indexOf(n), 1); o.sel = null; o.onChange?.(); draw(); } };
      const commit = () => { n.text = ta.value.trim(); if (!n.text) { ta.focus(); toast('先写一句这里要怎么改', 'err'); return; } fresh = false; p.remove(); o.sel = null; o.onChange?.(); draw(); };
      const below = y + bh < 0.7;
      const p = h('div', { class: 'rv-pop', style: { left: `min(${(x * 100).toFixed(2)}%, calc(100% - 270px))`, ...(below ? { top: `calc(${((y + bh) * 100).toFixed(2)}% + 10px)` } : { bottom: `calc(${((1 - y) * 100).toFixed(2)}% + 12px)` }) },
        onpointerdown: e => e.stopPropagation(), onclick: e => e.stopPropagation(), onkeydown: e => e.stopPropagation() },
        ta, h('div', { class: 'rv-pop-a' },
          h('button', { class: 'pri', onclick: commit }, '记下 ↵'),
          o.onQuick ? h('button', { title: '不攒了，只把这一条马上发出去', onclick: () => { n.text = ta.value.trim(); if (!n.text) { ta.focus(); toast('先写一句这里要怎么改', 'err'); return; } fresh = false; p.remove(); o.sel = null; o.onQuick(n); } }, '只发这一条') : null,
          h('button', { onclick: () => { const a = o.notes(); a.splice(a.indexOf(n), 1); fresh = false; p.remove(); o.sel = null; o.onChange?.(); draw(); } }, '删掉'),
          h('em', {}, 'Esc')));
      ta.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); commit(); }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (!fresh) { n.text = ta.value.trim() || n.text; o.onChange?.(); } close(); o.sel = null; draw(); }
      });
      layer.append(p);
      setTimeout(() => ta.focus(), 20);
    };
    draw();
    // 悬停右边一条：图上那个框加亮，其余变淡
    const hl = k => { layer.classList.toggle('dim', !!k); layer.querySelectorAll('.rv-mk').forEach(m => m.classList.toggle('hl', !!k && m.dataset.k === k)); };
    return { draw, hl, select: id => { o.sel = id; draw(); }, pop: id => { const n = o.notes().find(x => x.id === id); if (n) { o.sel = id; draw(); pop(n); } } };
  },
  markEl(n, i, cls, onclick, sel, k) {
    const pct = v => (v * 100).toFixed(3) + '%';
    const lab = String(i + 1);   // 验收过的也留着编号（颜色表示改好 / 没改到），方便和右边对上
    const tip = (n.text || '') + (cls.includes('ok') ? '（改好了）' : cls.includes('no') ? '（没改到）' : '');
    if (n.kind === 'pin') return h('div', { class: 'rv-mk pin ' + cls + (sel ? ' sel' : ''), 'data-k': k || n.id, style: { left: pct(n.rect[0]), top: pct(n.rect[1]) }, title: tip, onclick: e => { e.stopPropagation(); onclick(); } }, h('b', {}, h('span', {}, lab)));
    return h('div', { class: 'rv-mk ' + cls + (sel ? ' sel' : ''), 'data-k': k || n.id, style: { left: pct(n.rect[0]), top: pct(n.rect[1]), width: pct(n.rect[2]), height: pct(n.rect[3]) }, title: tip, onclick: e => { e.stopPropagation(); onclick(); } }, h('b', {}, lab));
  },
  // 意见卡上的小裁图（CSS 放大到那一块）
  thumb(src, n) {
    let size, pos;
    if (n.kind === 'pin') { const z = 5; size = z * 100 + '%'; pos = [n.rect[0], n.rect[1]].map(c => Math.max(0, Math.min(100, (c * z - 0.5) / (z - 1) * 100)).toFixed(1) + '%').join(' '); }
    else {
      const [x, y, w, hh] = n.rect, m = Math.max(w, hh) * 1.15 || 1;
      const cx = x + w / 2, cy = y + hh / 2, z = 1 / Math.min(1, m);
      size = (z * 100).toFixed(1) + '%';
      pos = [cx, cy].map(c => (z <= 1 ? 50 : Math.max(0, Math.min(100, (c * z - 0.5) / (z - 1) * 100))).toFixed(1) + '%').join(' ');
    }
    // 第二层是棋盘格：透明的地方看得出是透明，不会像缺了一块
    return h('div', { class: 'rv-th', style: { backgroundImage: `url("${src}"), repeating-conic-gradient(var(--rv-ck1) 0 25%, var(--rv-ck2) 0 50%)`, backgroundSize: `${size}, 10px 10px`, backgroundPosition: `${pos}, 0 0`, backgroundRepeat: 'no-repeat, repeat' } });
  },
  where(n) {
    const P = v => Math.round(v * 100) + '%';
    return n.kind === 'pin' ? `钉子 · 左${P(n.rect[0])} 上${P(n.rect[1])}` : `框 · 左${P(n.rect[0])} 上${P(n.rect[1])} 宽${P(n.rect[2])} 高${P(n.rect[3])}`;
  },

  /* ---------- 发出去：快照、合成编号图、裁小框、拼文字、交给对话 ---------- */
  img(src) { return new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => no(new Error('图片读不出来')); i.src = src; }); },
  // 编号标注图：原图上画亮框 + 编号（颜色挑和画面反差大的）
  renderMarked(img, notes) {
    const W = img.naturalWidth || 1024, H = img.naturalHeight || 1024, sc = Math.min(1, 2048 / Math.max(W, H));
    const c = document.createElement('canvas'); c.width = Math.round(W * sc); c.height = Math.round(H * sc);
    const g = c.getContext('2d'); g.drawImage(img, 0, 0, c.width, c.height);
    // 画面偏红就用青色，否则用亮红
    const s = document.createElement('canvas'); s.width = s.height = 12; const sg = s.getContext('2d'); sg.drawImage(img, 0, 0, 12, 12);
    const d = sg.getImageData(0, 0, 12, 12).data; let r = 0, gr = 0, b = 0; for (let i = 0; i < d.length; i += 4) { r += d[i]; gr += d[i + 1]; b += d[i + 2]; }
    const color = r > gr * 1.25 && r > b * 1.25 ? '#00E5FF' : '#FF2D55';
    const lw = Math.max(3, c.width / 220), rad = Math.max(12, c.width / 42);
    const label = (x, y, t) => {
      x = Math.max(rad, Math.min(c.width - rad, x)); y = Math.max(rad, Math.min(c.height - rad, y));
      g.beginPath(); g.arc(x, y, rad, 0, Math.PI * 2); g.fillStyle = color; g.fill();
      g.lineWidth = Math.max(2, lw * 0.6); g.strokeStyle = '#fff'; g.stroke();
      g.fillStyle = '#fff'; g.font = `800 ${Math.round(rad * 1.15)}px -apple-system, sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(t, x, y + rad * 0.05);
    };
    notes.forEach((n, i) => {
      g.lineWidth = lw; g.strokeStyle = color; g.shadowColor = 'rgba(0,0,0,.45)'; g.shadowBlur = lw * 1.5;
      if (n.kind === 'pin') {
        const x = n.rect[0] * c.width, y = n.rect[1] * c.height;
        g.beginPath(); g.arc(x, y, rad * 0.45, 0, Math.PI * 2); g.fillStyle = color; g.fill(); g.shadowBlur = 0;
        g.beginPath(); g.arc(x, y, rad * 1.1, 0, Math.PI * 2); g.stroke();
        label(x + rad * 1.6, y - rad * 1.6, String(i + 1));
      } else {
        const [x, y, w, hh] = [n.rect[0] * c.width, n.rect[1] * c.height, n.rect[2] * c.width, n.rect[3] * c.height];
        g.strokeRect(x, y, w, hh); g.shadowBlur = 0;
        label(x, y, String(i + 1));
      }
      g.shadowBlur = 0;
    });
    return c.toDataURL('image/png');
  },
  crop(img, n) {
    const W = img.naturalWidth, H = img.naturalHeight;
    const [x, y, w, hh] = [n.rect[0] * W, n.rect[1] * H, n.rect[2] * W, n.rect[3] * H].map(Math.round);
    const pad = Math.round(Math.max(w, hh) * 0.15), X = Math.max(0, x - pad), Y = Math.max(0, y - pad), CW = Math.min(W - X, w + pad * 2), CH = Math.min(H - Y, hh + pad * 2);
    const sc = Math.min(1, 1600 / Math.max(CW, CH));
    const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(CW * sc)); c.height = Math.max(1, Math.round(CH * sc));
    c.getContext('2d').drawImage(img, X, Y, CW, CH, 0, 0, c.width, c.height);
    return c.toDataURL('image/png');
  },
  async send(s, opt = {}) {
    const g = this.target();
    if (!g) { toast('先进一段对话（直接聊、总调度或某个任务），再把意见发给它', 'err'); return false; }
    const L = this.latest(s), v = s.versions[L];
    const carry = this.carry(s).map(n => ({ ...n, text: n.more ? `${n.text}（补充：${n.more}）` : n.text, more: undefined, id: Math.random().toString(16).slice(2, 10), status: null, carry: true }));
    const notes = opt.only ? [opt.only] : [...carry, ...(s.draft.notes || [])];
    if (!notes.length) { toast('还没有意见：先在图上框一处（M）或点一个钉子（P）', 'err'); return false; }
    if (notes.some(n => !n.text)) { toast('有一条还没写要怎么改', 'err'); return false; }
    if (v.moved) { toast('这一版的原文件已经被覆盖了，只能看不能再改', 'err'); return false; }
    try {
      if (!s.sid) await this.save(s);
      const sn = await api('/api/ws/review/snap', { path: v.path });
      v.sha = sn.sha;
      const im = await this.img(raw(v.path) + '&v=' + sn.sha);
      const n = (s.rounds || []).length + 1;
      const marked = (await api('/api/ws/review/file', { sid: s.sid, name: `r${n}-marked.png`, data: this.renderMarked(im, notes) })).path;
      const crops = {};
      for (const [i, x] of notes.entries()) if (x.kind === 'box' && x.rect[2] * x.rect[3] < 0.08) {
        try { crops[x.id] = (await api('/api/ws/review/file', { sid: s.sid, name: `r${n}-crop${i + 1}.png`, data: this.crop(im, x) })).path; } catch (e) {}
      }
      const W = im.naturalWidth, H = im.naturalHeight, P = v => Math.round(v * 100) + '%';
      const items = notes.map((x, i) => {
        const pos = x.kind === 'pin'
          ? `钉 左${P(x.rect[0])} 上${P(x.rect[1])}（像素 x=${Math.round(x.rect[0] * W)} y=${Math.round(x.rect[1] * H)}）`
          : `框 左${P(x.rect[0])} 上${P(x.rect[1])} 宽${P(x.rect[2])} 高${P(x.rect[3])}（像素 x=${Math.round(x.rect[0] * W)} y=${Math.round(x.rect[1] * H)} w=${Math.round(x.rect[2] * W)} h=${Math.round(x.rect[3] * H)}）`;
        return `${this.num(i)} ${pos}：${x.carry ? '（上一轮没改到）' : ''}${x.text.replace(/[；\n]+/g, '，')}${crops[x.id] ? `（局部放大图 ${crops[x.id]}）` : ''}`;
      });
      const overall = opt.only ? '' : (s.draft.overall || '').trim();
      const text = `【Volvox 审图意见 · 第${n}轮 · 单号 ${s.sid}】要改的原图（改这张，别把标注画进成图）：@${v.path}（${W}×${H}）；标注参考图（图上的编号对应下面各条，只用来看位置）：@${marked}；${items.join('；')}；${overall ? '整体：' + overall.replace(/[；\n]+/g, '，') + '；' : ''}只改这几处，其余尽量保持不变；改完存成新文件（文件名加 -v${L + 2} 这类后缀，别覆盖原图），回复里写新文件的路径。`;
      const ok = await this.deliver(text, opt.fill, opt.from);
      if (!ok) return false;
      s.rounds = [...(s.rounds || []), { n, v: L, sent: true, t: Date.now() / 1000, notes, overall, marked, crops, to: AGENTS[g.agent]?.name || g.agent }];
      if (opt.only) s.draft.notes = s.draft.notes.filter(x => x.id !== opt.only.id);
      else { s.draft = { notes: [], overall: '' }; const vr = this.verifyRound(s); if (vr) vr.notes.forEach(x => { if (x.status === 'no') x.status = 'resent'; }); }
      s.waiting = { t: Date.now() / 1000, v: L, sha: sn.sha };
      s.candidates = [];
      await this.save(s);
      this.watch(v.path);
      toast(opt.fill ? '已填进下面的输入框，看一眼再回车' : `已发给 ${AGENTS[g.agent]?.name || 'Agent'}：${notes.length} 条意见（编号标注图一起带上了）。它写出新图后会自动认成下一版`, 'ok');
      return true;
    } catch (e) { toast('没发出去：' + e.message, 'err'); return false; }
  },
  async deliver(text, fill, from) {
    if (S.atHub || S.atDirect) {
      if (S.atDirect === 'all') { toast('先点进一段对话，再把意见发给它', 'err'); return false; }
      if (!fill) { await (S.atHub ? Hub : Direct).send(text); return true; }
      this.close();
      const i = document.querySelector('.hub-input');
      if (!i) return false;
      i.value = (i.value.trim() ? i.value.trimEnd() + ' ' : '') + text + ' ';
      i.focus(); i.dispatchEvent(new Event('input'));
      return true;
    }
    if (!fill && TM.get(S.cur[S.project])) { await Dispatch.send(text); return true; }
    this.close();
    return app.sendToTerminal(text + ' ', null, from);
  },
  // 发完以后在后台看着：新版出来提示一声（最多看 40 分钟）
  watching: new Map(),
  watch(path) {
    this.watching.set(path, Date.now());
    if (this._wt) return;
    // 只有这一个定时器：审图台开着时也由它来看（以前审图台自己另起一个 3 秒的，同一张图被两个定时器重复查）
    this._wt = setInterval(async () => {
      if (this._wbusy) return;   // 上一轮还没查完（外置盘慢）：这轮跳过，不叠着查
      this._wbusy = true;
      try { await this.watchTick(); } finally { this._wbusy = false; }
    }, 4000);
  },
  async watchTick() {
    for (const [p, t0] of this.watching) {
      if (Date.now() - t0 > 40 * 60e3 && !this.ov?.owns?.(this.cache[p])) { this.watching.delete(p); continue; }   // 审图台开着看这张时不过期（以前审图台自己的定时器一直看）
      try {
        const prev = this.cache[p], before = prev?.versions.length || 0, lastP = prev?.versions.at(-1)?.path;
        const s = await this.load(p, true);
        // 审图台正开着这一张：交给审图台更新画面、提示（它的提示说得更具体），这里不再重复提示
        if (this.ov?.owns?.(s)) { this.ov.onCheck(s); if (!s.waiting) this.watching.delete(p); continue; }
        // waiting.soft：先认了一张名字对不上的（多半是中间稿），还在等按原名存的成图，别停
        if (s.versions.length > before) {
          if (!s.waiting) this.watching.delete(p);
          toast(`「${base(p)}」的新版 v${s.versions.length} 出来了：点对话里的审图卡，或图片上的「审图台」对比`, 'ok');
          this.repaintAll();
        } else if (lastP && before && s.versions.at(-1)?.path !== lastP) {
          if (!s.waiting) this.watching.delete(p);
          toast(`「${base(p)}」的 v${s.versions.length} 换成了按原名存的成图 ${base(s.versions.at(-1).path)}`, 'ok');
          this.repaintAll();
        } else if (s.candidates?.length && !this._candTold?.[p]) {
          (this._candTold = this._candTold || {})[p] = true;
          toast(`「${base(p)}」这一轮写出了 ${s.candidates.length} 张图：打开审图台挑一张当新版`, 'ok');
          this.repaintAll();
        } else if (!s.waiting) this.watching.delete(p);
      } catch (e) {}
    }
    if (!this.watching.size) { clearInterval(this._wt); this._wt = null; }
  },
  repaintAll() { this.ov?.render?.(); document.querySelectorAll('.rv-inline, .rv-card-host').forEach(el => { try { el._r?.(); } catch (e) {} }); },

  /* ---------- 缩放 / 平移（侧边预览和审图台共用） ---------- */
  // 放大后按住拖动画面；canPan() 为假（正在拉框、点钉子）时不管
  pan(stage, canPan) {
    stage.addEventListener('pointerdown', e => {
      if (e.button !== 0 || !canPan() || e.target.closest('.rv-mk, .rv-pop, .rv-wipe, .rv-strip, button, textarea, input')) return;
      if (stage.scrollWidth <= stage.clientWidth + 2 && stage.scrollHeight <= stage.clientHeight + 2) return;
      e.preventDefault();
      const x0 = e.clientX, y0 = e.clientY, l0 = stage.scrollLeft, t0 = stage.scrollTop;
      stage.setPointerCapture(e.pointerId); stage.classList.add('panning');
      const mv = ev => { stage.scrollLeft = l0 - (ev.clientX - x0); stage.scrollTop = t0 - (ev.clientY - y0); };
      const up = () => { stage.removeEventListener('pointermove', mv); stage.removeEventListener('pointerup', up); stage.removeEventListener('pointercancel', up); stage.classList.remove('panning'); };
      stage.addEventListener('pointermove', mv); stage.addEventListener('pointerup', up); stage.addEventListener('pointercancel', up);
    });
  },
  // 把「图上某一点」留在鼠标下面：缩放前记下比例，缩放后把滚动条挪过去
  anchor(stage, el, cx, cy) {
    const r = el.getBoundingClientRect(), fx = (cx - r.left) / r.width, fy = (cy - r.top) / r.height;
    return () => { const q = el.isConnected ? el : stage.querySelector('.rv-box, .im-box img'); if (!q) return; const r2 = q.getBoundingClientRect(); stage.scrollLeft += r2.left + fx * r2.width - cx; stage.scrollTop += r2.top + fy * r2.height - cy; };
  },

  /* ---------- 图片查看器里就地标（右侧预览、任务页产出格） ---------- */
  inline(body, pane, ctx, inst) {
    const path = pane.path;
    let s = this.cache[path] || null, tool = null, z = 1, fitW = 0;
    const img = h('img', { src: raw(path), draggable: 'false' });
    const layer = h('div', { class: 'rv-layer' });
    const box = h('div', { class: 'im-box' }, img, layer);
    const stage = h('div', { class: 'im-stage' }, box);
    const banner = h('div', { class: 'rv-banner' });
    const tray = h('div', { class: 'rv-tray' });
    const meta = h('span', { class: 'vd-meta' });
    const verChip = h('span', { class: 'rv-ver' });
    const boxBtn = h('button', { class: 'rv-tb', title: '在图上拉一个框（M）' }, ...rvIc('rvBox', '框', 'M'));
    const pinBtn = h('button', { class: 'rv-tb', title: '在图上点一个钉子（P）' }, ...rvIc('rvPin', '钉', 'P'));
    const bigBtn = h('button', { class: 'rv-tb rv-big', title: '展开成审图台：大图、意见单、新旧版本对比（F）' }, ...rvIc('max', '审图台', 'F'));
    const sendBtn = h('button', { class: 'rv-send' });
    const sendSlot = h('span', { class: 'rv-sendslot' });
    // 缩放：双指捏合 / ⌘ + 滚轮（以鼠标处为中心），双击在「适应」和 100% 之间切；放大后按住拖动看别处
    const zoomBtn = h('button', { class: 'rv-zoom', title: '适应 ↔ 100%（也可以双指捏合、⌘ + 滚轮缩放，放大后按住拖动）', onclick: () => { const r = stage.getBoundingClientRect(); setZoom(z === 1 ? (img.naturalWidth || 1) / (fitW || img.getBoundingClientRect().width || 1) : 1, r.left + r.width / 2, r.top + r.height / 2); } }, '适应');
    const setZoom = (nz, cx, cy) => {
      if (z === 1) fitW = img.getBoundingClientRect().width || fitW;
      if (!fitW) return;
      const maxZ = Math.max(4, (img.naturalWidth || fitW) / fitW * 4);
      nz = Math.min(maxZ, Math.max(1, nz));
      if (Math.abs(nz - z) < 0.001) return;
      const fix = this.anchor(stage, img, cx, cy);
      z = nz < 1.02 ? 1 : nz;
      stage.classList.toggle('zoomed', z > 1);
      img.style.width = z > 1 ? Math.round(fitW * z) + 'px' : '';
      if (z > 1) fix(); else { stage.scrollLeft = 0; stage.scrollTop = 0; }
      zoomBtn.textContent = z === 1 ? '适应' : Math.round(fitW * z / (img.naturalWidth || fitW) * 100) + '%';
    };
    stage.addEventListener('wheel', e => { if (!e.ctrlKey && !e.metaKey) return; e.preventDefault(); setZoom(z * Math.exp(-e.deltaY * (e.ctrlKey ? 0.012 : 0.0025)), e.clientX, e.clientY); }, { passive: false });
    stage.addEventListener('dblclick', e => { if (tool || e.target.closest('.rv-mk, .rv-pop')) return; setZoom(z === 1 ? (img.naturalWidth || 1) / (fitW || img.getBoundingClientRect().width || 1) : 1, e.clientX, e.clientY); });
    this.pan(stage, () => !tool && z > 1);
    const nav = d => app.api('/api/ws/dir?path=' + encodeURIComponent(dirOf(path))).then(r => {
      const list = r.items.filter(f => f.kind === 'image').sort((a, b) => a.name.localeCompare(b.name, 'zh', { numeric: true }));
      const i = list.findIndex(f => f.path === path);
      const n = list[(i + d + list.length) % list.length];
      if (n) app.openFile(n.path, { pane: ctx.id, viewer: 'image' });
    });
    const isLatest = () => s && s.versions[this.latest(s)].path === path && !s.versions[this.latest(s)].moved;
    const editable = () => !s || isLatest();
    const notes = () => s ? s.draft.notes : [];
    const changed = () => { if (s) this.saveSoon(s); paint(); };
    const mk = this.marks(layer, { notes, ghosts: () => [], tool: () => editable() ? tool : null, onChange: changed, onSel: () => {}, offset: () => s ? this.carry(s).length : 0,
      onQuick: async n => { await this.send(s, { only: n, from: sendBtn }); paint(); } });
    const setTool = t => {
      if (t && !editable()) { toast('这张已经有新版了：在最新一版上标，或者打开审图台对比', 'err'); return; }
      tool = tool === t ? null : t; boxBtn.classList.toggle('on', tool === 'box'); pinBtn.classList.toggle('on', tool === 'pin'); mk.draw();
    };
    boxBtn.onclick = () => setTool('box'); pinBtn.onclick = () => setTool('pin');
    bigBtn.onclick = () => this.open(path);
    sendBtn.onclick = async () => {
      if (s && this.pending(s)) { if (await this.send(s, { from: sendBtn })) { tool = null; boxBtn.classList.remove('on'); pinBtn.classList.remove('on'); paint(); } return; }
      // 没标任何地方：和以前一样，把这张图填进输入框，自己补一句
      if (await this.deliver('@' + path, true, sendBtn)) toast('已把这张图填进输入框：补一句要改什么再回车');
    };
    const paint = () => {
      const L = s ? this.latest(s) : 0, k = s ? s.versions.findIndex(v => v.path === path && !v.moved) : 0;
      verChip.textContent = s && s.versions.length > 1 ? `v${(k < 0 ? L : k) + 1} / 共 ${s.versions.length} 版` : '';
      verChip.hidden = !verChip.textContent;
      const n = s ? this.pending(s) : 0;
      // 有意见：主按钮（橙色，和输入框的「发送」一个样子）；没标：普通按钮，只是把图填进输入框
      sendBtn.textContent = n ? `发给 ${this.targetName()} 改 · ${n} 条` : '填进输入框';
      sendBtn.title = n ? '把意见单（原图 + 编号标注图 + 文字清单）发给正在聊的这家' : '没标任何地方：把这张图 @ 进输入框，自己补一句';
      sendBtn.className = n ? 'rv-send hc-go sm' : 'rv-send';
      // 顶上一条：在等新版 / 有新版了 / 有候选
      const bits = [];
      if (s && !isLatest()) bits.push(h('span', {}, `这张已经有新版 v${L + 1}`), h('button', { onclick: () => this.open(path, { mode: 'wipe' }) }, '打开审图台对比'));
      else if (s?.candidates?.length) bits.push(h('span', {}, `它这一轮写出了 ${s.candidates.length} 张图，哪张是新版？`), h('button', { onclick: () => this.open(path) }, '去挑一张'));
      else if (s?.waiting && !s.waiting.soft) bits.push(h('span', { class: 'rv-wait' }, `已发给 Agent，等新版…（它写出新图会自动认成 v${L + 2}）`));
      else if (s && L > 0 && this.verifyRound(s)) { const vr = this.verifyRound(s), done = vr.notes.filter(x => x.status === 'ok').length; bits.push(h('span', {}, `v${L + 1} 是按第 ${vr.n} 轮意见改的：验收了 ${done} / ${vr.notes.length} 条`), h('button', { onclick: () => this.open(path, { mode: 'wipe' }) }, '和上一版对比、逐条验收')); }
      banner.replaceChildren(...bits); banner.hidden = !bits.length;
      const list = notes();
      const carry = s ? this.carry(s) : [];
      tray.hidden = !list.length && !carry.length;
      // 有意见时发送按钮放在意见单这一行（和对话框的「发送」分开，底下一排只放工具，窄了也不折行）
      const th = h('div', { class: 'rv-tray-h' }, h('b', {}, `意见单 · ${list.length + carry.length} 条`), h('em', {}, '还没发'), h('span', {}, '点一条可改字、删掉'));
      if (n) th.append(sendBtn); else sendSlot.append(sendBtn);
      tray.replaceChildren(th,
        ...carry.map(x => h('div', { class: 'rv-tray-i carry', title: '上一轮没改到，这次一起再发' }, h('i', {}, '↻'), h('span', {}, x.text))),
        ...list.map((x, i) => h('div', { class: 'rv-tray-i' + (x.text ? '' : ' empty'), onclick: () => mk.pop(x.id) }, h('i', {}, carry.length + i + 1), h('span', {}, x.text || '还没写要怎么改'))));
      mk.draw();
    };
    body.replaceChildren(banner, stage, tray, h('div', { class: 'vd-ctrl rv-ctrl' },
      h('button', { class: 'rv-ib', title: '上一张（←）', onclick: () => nav(-1) }, ic('rvPrev')), h('button', { class: 'rv-ib', title: '下一张（→）', onclick: () => nav(1) }, ic('rvNext')),
      meta, verChip, zoomBtn, h('span', { class: 'grow' }), boxBtn, pinBtn, bigBtn, dragOut(path), sendSlot));
    body.classList.add('rv-inline');
    body._r = () => { s = this.cache[path] || s; paint(); };
    img.onload = () => { meta.textContent = `${img.naturalWidth}×${img.naturalHeight}`; };
    body.tabIndex = 0;
    body.addEventListener('keydown', e => {
      if (e.target.closest('textarea, input')) return;
      if (e.key === 'ArrowLeft') nav(-1); else if (e.key === 'ArrowRight') nav(1);
      else if (e.key === 'm') setTool('box'); else if (e.key === 'p') setTool('pin');
      else if (e.key === 'f') this.open(path); else if (e.key === 'Enter') sendBtn.onclick();
      else if (e.key === '0') setZoom(1, 0, 0);
      else if (e.key === '=' || e.key === '+' || e.key === '-') { const r = stage.getBoundingClientRect(); setZoom(z * (e.key === '-' ? 0.8 : 1.25), r.left + r.width / 2, r.top + r.height / 2); }
    });
    paint();
    this.load(path).then(x => { s = x; paint(); if (x.waiting) this.watch(path); }).catch(() => {});
    inst.refresh = () => { setZoom(1, 0, 0); img.src = raw(path) + '&v=' + Date.now(); this.load(path).then(x => { s = x; paint(); }).catch(() => {}); };
  },

  /* ---------- 审图台（展开） ---------- */
  async open(path, o = {}) {
    let s;
    try { s = await this.load(path, true); } catch (e) { toast('打不开审图台：' + e.message, 'err'); return; }
    this.close();
    const L = this.latest(s);
    let k = s.versions.findIndex(v => v.path === path && !v.moved); if (k < 0) k = L;
    // z：缩放倍数（1 = 适应画布）；cand：正在预览的候选图（还没定成新版）
    const V = { cur: o.cur ?? L, cmp: null, mode: o.mode || 'single', tool: null, ghosts: true, sel: null, wipe: 0.5, op: 0.5, boost: true, z: 1, fitSc: 1, cand: null };
    if (V.cur === k && k < L && !o.cur) V.cur = L;
    if (V.mode !== 'single' && V.cur > 0) V.cmp = V.cur - 1;
    if (V.mode !== 'single' && V.cmp == null) V.mode = 'single';
    // 这一轮写出了几张图：先拿第一张预览，和当前最新版卷帘对比，看清了再定
    const previewCand = c => { V.cand = c; V.cur = this.latest(s); V.cmp = this.latest(s); if (V.mode === 'single') V.mode = 'wipe'; V.tool = null; };
    if (s.candidates?.length && o.cur == null) previewCand(s.candidates[0]);
    const el = h('div', { class: 'rv-ov' });
    const ov = this.ov = { el, s, V, path };
    const stage = h('div', { class: 'rv-stage' });
    const stripHost = h('div', { class: 'rv-striphost' });
    const list = h('div', { class: 'rv-list' });
    const head = h('div', { class: 'rv-head' });
    const foot = h('div', { class: 'rv-foot' });
    const tools = h('div', { class: 'rv-tools' });
    el.append(head, h('div', { class: 'rv-body' }, tools, h('div', { class: 'rv-stagewrap' }, stage, stripHost), list), foot);
    document.body.append(el);
    document.body.classList.add('rv-open');
    // 对话输入框还拿着焦点的话，按 M / P / 0 会打进输入框里：先让它松开
    if (document.activeElement && !el.contains(document.activeElement)) document.activeElement.blur?.();
    const save = () => this.saveSoon(s);
    let mk = null;
    const draftOk = () => !V.cand && V.cur === this.latest(s) && !s.versions[V.cur].moved;
    // 看候选时：上一轮的框照样画在候选图上，方便看它改到没有
    const ghostRound = () => V.cand ? (this.lastSent(s)?.v === this.latest(s) ? this.lastSent(s) : null) : this.verifyRound(s, V.cur);
    const curV = () => V.cand ? { path: V.cand, t: 'cand', cand: true } : s.versions[V.cur];
    const curLab = () => V.cand ? '候选 ' + ((s.candidates || []).indexOf(V.cand) + 1) : 'v' + (V.cur + 1);
    const setTool = t => { if (t && !draftOk()) { toast('只能在最新一版上提新意见', 'err'); return; } V.tool = V.tool === t ? null : t; render(); };
    const seg = (items, cur, on) => h('span', { class: 'rv-seg' }, ...items.map(([id, name, off]) => h('button', { class: id === cur ? 'on' : '', disabled: !!off, title: off || '', onclick: () => on(id) }, name)));
    // 图片按比例塞进画布
    const fitBox = (w, hh, availW, availH) => { V.fitSc = Math.min(availW / w, availH / hh); const sc = V.fitSc * V.z; return [Math.max(40, Math.round(w * sc)), Math.max(40, Math.round(hh * sc))]; };
    const dims = {};
    const getDims = v => dims[v.path + (v.moved ? '#old' : '')] || null;
    const loadDims = vs => Promise.all(vs.map(v => getDims(v) ? null : this.img(this.src(v)).then(i => { dims[v.path + (v.moved ? '#old' : '')] = [i.naturalWidth, i.naturalHeight]; }).catch(() => { dims[v.path + (v.moved ? '#old' : '')] = [1024, 1024]; })));

    const renderStage = async () => {
      const cur = curV(), cmp = V.cmp != null ? s.versions[V.cmp] : null;
      await loadDims([cur, cmp].filter(Boolean));
      const [w, hh] = getDims(cur) || [1024, 1024];
      const r = stage.getBoundingClientRect();
      const hasStrip = s.versions.length > 1 || s.candidates?.length;
      stage.classList.toggle('hasstrip', !!hasStrip);
      stage.classList.toggle('zoomed', V.z > 1);
      const availW = Math.max(200, r.width - 48), availH = Math.max(200, r.height - (hasStrip ? 128 : 48));
      const mkLayer = () => {
        const layer = h('div', { class: 'rv-layer' });
        mk = this.marks(layer, { notes: () => draftOk() ? s.draft.notes : [], ghosts: () => V.ghosts && ghostRound() ? ghostRound().notes : [], tool: () => V.tool, sel: V.sel,
          offset: () => draftOk() ? this.carry(s).length : 0,
          onSel: id => { V.sel = id; renderList(); }, onChange: () => { save(); renderList(); renderFoot(); } });
        return layer;
      };
      const pic = (v, extra = {}) => h('img', { src: this.src(v), draggable: 'false', ...extra });
      const lab = (t, side) => h('span', { class: 'rv-vlab ' + side }, t);
      let main;
      if (V.mode === 'side' && cmp) {
        const [bw, bh] = fitBox(w, hh, (availW - 16) / 2, availH);
        main = h('div', { class: 'rv-side' },
          h('div', { class: 'rv-box', style: { width: bw + 'px', height: bh + 'px' } }, pic(cmp), lab('v' + (V.cmp + 1), 'l')),
          h('div', { class: 'rv-box', style: { width: bw + 'px', height: bh + 'px' } }, pic(cur), lab(curLab(), 'r'), mkLayer()));
      } else {
        const [bw, bh] = fitBox(w, hh, availW, availH);
        const bx = h('div', { class: 'rv-box', style: { width: bw + 'px', height: bh + 'px' } });
        if (V.mode === 'single' || !cmp) bx.append(pic(cur));
        else if (V.mode === 'wipe') {
          const top = h('div', { class: 'rv-wipe-top', style: { clipPath: `inset(0 0 0 ${V.wipe * 100}%)` } }, pic(cur));
          const bar = h('div', { class: 'rv-wipe', style: { left: V.wipe * 100 + '%' } }, h('i', {}, ic('rvWipe')));
          bar.addEventListener('pointerdown', e => {
            e.preventDefault(); e.stopPropagation(); bar.setPointerCapture(e.pointerId);
            const mv = ev => { const rr = bx.getBoundingClientRect(); V.wipe = Math.min(1, Math.max(0, (ev.clientX - rr.left) / rr.width)); top.style.clipPath = `inset(0 0 0 ${V.wipe * 100}%)`; bar.style.left = V.wipe * 100 + '%'; };
            const up = () => { bar.removeEventListener('pointermove', mv); bar.removeEventListener('pointerup', up); };
            bar.addEventListener('pointermove', mv); bar.addEventListener('pointerup', up);
          });
          bx.append(pic(cmp), top, bar, lab('v' + (V.cmp + 1), 'l'), lab(curLab(), 'r'));
        } else if (V.mode === 'overlay') {
          bx.append(pic(cmp), pic(cur, { class: 'rv-over', style: { opacity: V.op } }), lab(`v${V.cmp + 1} + ${curLab()}（透明度 ${Math.round(V.op * 100)}%）`, 'l'));
        } else if (V.mode === 'diff') {
          bx.append(h('div', { class: 'rv-diffwrap' + (V.boost ? ' boost' : '') }, pic(cmp), pic(cur, { class: 'rv-diff' })), lab(`v${V.cmp + 1} 和 ${curLab()} 的差别：黑 = 没变，亮 = 改过`, 'l'));
        }
        bx.append(mkLayer());
        main = bx;
      }
      // 底下的版本条：点一张看那一版；候选；手动选一张当新版
      const strip = s.versions.length > 1 || s.candidates?.length ? h('div', { class: 'rv-strip' },
        ...s.versions.map((v, i) => h('button', { class: 'rv-sv' + (!V.cand && i === V.cur ? ' on' : '') + (i === V.cmp && V.mode !== 'single' ? ' cmp' : ''), title: (v.moved ? '（原文件已被新版覆盖，这里是发送前存的快照）' : v.path) + '\n点：看这一版；⌥ 点：拿它来对比', style: { backgroundImage: `url("${this.tsrc(v)}")` },
          onclick: e => { if (e.altKey && (V.cand || i !== V.cur)) { V.cmp = i; if (V.mode === 'single') V.mode = 'wipe'; } else { V.cand = null; V.cur = i; if (V.cmp === i || V.cmp == null) V.cmp = i > 0 ? i - 1 : null; if (V.cmp == null) V.mode = 'single'; } render(); } }, h('b', {}, 'v' + (i + 1)))),
        ...(s.candidates || []).map((c, i) => h('button', { class: 'rv-sv cand' + (V.cand === c ? ' on' : ''), title: c + '\n点：预览这张，和最新版对比（还没定成新版）', style: { backgroundImage: `url("${thumb(c, 240)}")` }, onclick: () => { previewCand(c); render(); } }, h('b', {}, '候选 ' + (i + 1)))),
        h('button', { class: 'rv-sv add', title: '认错了，或者它没写回复：从同一文件夹里手动选一张当新版', onclick: e => chooseNew(e.currentTarget) }, ic('plus'), h('span', {}, '选新版'))) : null;
      // 缩放时把鼠标下那一点留在原处（anchorFix 由滚轮 / 双击记下）
      const fix = V.anchorFix; V.anchorFix = null;
      stage.replaceChildren(main);
      stripHost.replaceChildren(...(strip ? [strip] : []));
      if (fix) fix(); else if (V.z === 1) { stage.scrollLeft = 0; stage.scrollTop = 0; }
      renderZoomBtn();
    };
    // 缩放：双指捏合 / ⌘ + 滚轮以鼠标处为中心；双击在「适应」和 100% 之间切；放大后按住拖动
    const zoomBtn = h('button', { class: 'rv-hb rv-zoom', title: '适应 ↔ 100%（也可以双指捏合、⌘ + 滚轮缩放，放大后按住拖动；0 回到适应）' });
    const renderZoomBtn = () => { zoomBtn.textContent = V.z === 1 ? '适应' : Math.round(V.fitSc * V.z * 100) + '%'; };
    const zoomTo = (nz, cx, cy) => {
      nz = Math.min(Math.max(4, 4 / (V.fitSc || 1)), Math.max(1, nz));
      if (nz < 1.02) nz = 1;
      if (Math.abs(nz - V.z) < 0.001) return;
      const box = stage.querySelector('.rv-box');
      if (box && cx != null) V.anchorFix = this.anchor(stage, box, cx, cy);
      V.z = nz;
      clearTimeout(V._zt); renderZoomBtn();
      // 连续缩放：停手 60ms 再按新尺寸重画一次
      V._zt = setTimeout(renderStage, 60);
    };
    zoomBtn.onclick = () => { const r = stage.getBoundingClientRect(); zoomTo(V.z === 1 ? 1 / (V.fitSc || 1) : 1, r.left + r.width / 2, r.top + r.height / 2); };
    stage.addEventListener('wheel', e => { if (!e.ctrlKey && !e.metaKey) return; e.preventDefault(); zoomTo(V.z * Math.exp(-e.deltaY * (e.ctrlKey ? 0.012 : 0.0025)), e.clientX, e.clientY); }, { passive: false });
    stage.addEventListener('dblclick', e => { if (V.tool || e.target.closest('.rv-mk, .rv-pop, .rv-wipe')) return; zoomTo(V.z === 1 ? 1 / (V.fitSc || 1) : 1, e.clientX, e.clientY); });
    this.pan(stage, () => !V.tool && V.z > 1);
    const pickNew = async c => {
      try { const r = await api('/api/ws/review/link', { path: s.versions[0].path, new: c }); Object.assign(s, r); this.put(s); V.cand = null; V.cur = this.latest(s); V.cmp = V.cur - 1; V.mode = 'wipe'; render(); toast(`定为 v${V.cur + 1}，上一轮的框在原位，可以逐条验收`, 'ok'); }
      catch (e) { toast('没接上：' + e.message, 'err'); }
    };
    const chooseNew = async anchor => {
      $('#rv-pick')?.remove();
      const dir = dirOf(s.versions[this.latest(s)].path);
      let items = [];
      try { items = (await app.api('/api/ws/dir?path=' + encodeURIComponent(dir))).items.filter(f => f.kind === 'image' && !s.versions.some(v => v.path === f.path && !v.moved)).sort((a, b) => (b.mtime || 0) - (a.mtime || 0)).slice(0, 30); } catch (e) {}
      const r = anchor.getBoundingClientRect();
      const m = h('div', { id: 'rv-pick', class: 'rv-pick', style: { left: Math.max(8, r.left - 120) + 'px', bottom: (innerHeight - r.top + 8) + 'px' }, onclick: e => e.stopPropagation() },
        h('div', { class: 'rv-pick-h' }, `同一文件夹里的图（新的在前）`),
        items.length ? h('div', { class: 'rv-pick-g' }, ...items.map(f => h('button', { title: f.path, onclick: () => { m.remove(); pickNew(f.path); } }, h('i', { style: { backgroundImage: `url("${thumb(f.path, 240)}")` } }), h('span', {}, f.name)))) : h('div', { class: 'rv-pick-e' }, '这个文件夹里没有别的图'));
      document.body.append(m);
      setTimeout(() => document.addEventListener('click', () => m.remove(), { once: true }), 0);
    };

    const renderHead = () => {
      const cur = curV();
      const one = s.versions.length < 2 && !V.cand && '只有一版，没得对比';   // 单张模式下 cmp 是空的，但有两版就能切
      const modes = [['single', '单张'], ['wipe', '卷帘', one], ['side', '并排', one], ['overlay', '叠加', one], ['diff', '差异', one]];
      head.replaceChildren(
        h('button', { class: 'rv-back', onclick: () => this.close() }, '← 回到对话 ', h('kbd', {}, 'Esc')),
        h('b', { class: 'rv-name', title: cur.path }, base(cur.path)),
        s.versions.length > 1 || V.cand ? h('span', { class: 'rv-vtag' + (V.cand ? ' cand' : '') }, V.cand ? `${curLab()} · 还没定` : `v${V.cur + 1} / 共 ${s.versions.length} 版`) : null,
        h('span', { class: 'rv-path' }, relRoot(dirOf(cur.path))),
        s.final ? h('span', { class: 'rv-final' }, '✓ 已定稿') : null,
        h('span', { class: 'rv-sp' }),
        // 只有一版：版本、对比方式都不显示（改出新版才有得比）
        s.versions.length > 1 || V.cand ? null : h('span', { class: 'rv-one' }, '第 1 版 · 改出新版后可以对比'),
        V.cmp != null && V.mode !== 'single' ? h('select', { class: 'rv-cmpsel', title: '左边放哪一版（右边是正在看的这张）', onchange: e => { V.cmp = +e.target.value; render(); } }, ...s.versions.map((v, i) => !V.cand && i === V.cur ? null : h('option', { value: i, selected: i === V.cmp }, '左边：v' + (i + 1)))) : null,
        s.versions.length > 1 || V.cand ? seg(modes, V.mode, id => { if (id !== 'single' && V.cmp == null) V.cmp = V.cur > 0 ? V.cur - 1 : 1; V.mode = id; render(); }) : null,
        V.mode === 'overlay' ? h('input', { type: 'range', min: 0, max: 100, value: Math.round(V.op * 100), class: 'rv-range', title: '新版的透明度', oninput: e => { V.op = e.target.value / 100; const o2 = $('.rv-over', stage); if (o2) o2.style.opacity = V.op; } }) : null,
        V.mode === 'diff' ? h('button', { class: 'rv-hb' + (V.boost ? ' on' : ''), title: '把很小的差别也放大显示', onclick: () => { V.boost = !V.boost; render(); } }, '放大差别') : null,
        ghostRound() ? h('button', { class: 'rv-hb rv-tog' + (V.ghosts ? ' on' : ''), title: (V.ghosts ? '正在显示' : '已隐藏') + '上一轮的框（虚线留在原位，方便逐条看改到没有）', onclick: () => { V.ghosts = !V.ghosts; render(); } }, ic('eye'), V.ghosts ? '上一轮的框：显示' : '上一轮的框：隐藏') : null,
        zoomBtn);
    };
    const renderTools = () => tools.replaceChildren(
      h('button', { class: !V.tool ? 'on look' : 'look', title: '只看，不标（V）：放大后按住拖动画面', onclick: () => { V.tool = null; render(); } }, ic('rvLook'), h('small', {}, 'V')),
      h('button', { class: V.tool === 'box' ? 'on' : '', title: draftOk() ? '拉框（M）' : '只能在最新一版上标', disabled: !draftOk(), onclick: () => setTool('box') }, ic('rvBox'), h('small', {}, 'M')),
      h('button', { class: V.tool === 'pin' ? 'on' : '', title: draftOk() ? '钉子（P）' : '只能在最新一版上标', disabled: !draftOk(), onclick: () => setTool('pin') }, ic('rvPin'), h('small', {}, 'P')));
    const card = (x, i, o2 = {}) => {
      const src = o2.v === 'cand' ? raw(V.cand) : this.src(s.versions[o2.v ?? V.cur]);
      const ta = o2.edit ? h('textarea', { rows: 2, value: x.text, placeholder: '这里要怎么改？', oninput: e => { x.text = e.target.value; save(); renderFoot(); }, onclick: e => e.stopPropagation(), onkeydown: e => e.stopPropagation() }) : null;
      if (ta) ta.value = x.text || '';
      const kind = x.kind === 'pin' ? '钉子' : '框';
      const key = o2.ghost ? 'g:' + x.id : x.id;
      const more = o2.ghost && x.status === 'no' ? h('input', { class: 'rv-more', placeholder: '补一句哪里还不对（可不写）', title: '会和这一条一起再发', value: x.more || '', onclick: e => e.stopPropagation(), onkeydown: e => e.stopPropagation(), oninput: e => { x.more = e.target.value; save(); } }) : null;
      return h('div', { class: 'rv-nc' + ((V.sel === x.id || V.sel === 'g:' + x.id) ? ' sel' : '') + (x.status ? ' ' + x.status : o2.ghost ? ' pend' : '') + (o2.carry ? ' carry' : ''),
        onmouseenter: () => mk?.hl(key), onmouseleave: () => mk?.hl(null), onclick: () => { V.sel = key; mk?.select(V.sel); renderList(); } },
        h('i', { class: 'rv-n' }, String(i + 1)),
        h('div', { class: 'rv-tx' },
          ta || h('div', { class: 'rv-t' + (x.text ? '' : ' empty') }, x.text || '还没写要怎么改'),
          more,
          h('div', { class: 'rv-meta' },
            h('small', { title: this.where(x) }, o2.carry ? `${kind} · 上一轮没改到，这次一起再发` : kind),
            o2.ghost ? h('span', { class: 'rv-verdict' },
              h('button', { class: x.status === 'ok' ? 'ok on' : 'ok', onclick: e => { e.stopPropagation(); x.status = x.status === 'ok' ? null : 'ok'; save(); render(); } }, ic('check'), '改好了'),
              h('button', { class: x.status === 'no' || x.status === 'resent' ? 'no on' : 'no', onclick: e => { e.stopPropagation(); x.status = x.status === 'no' ? null : 'no'; save(); render(); } }, ic('x'), x.status === 'resent' ? '已再发' : '没改到'))
            : o2.edit ? h('span', { class: 'rv-ops' },
              h('button', { title: '在图上改这一条', onclick: e => { e.stopPropagation(); mk?.pop(x.id); } }, ic('pencil')),
              h('button', { title: '删掉这一条', onclick: e => { e.stopPropagation(); s.draft.notes.splice(s.draft.notes.indexOf(x), 1); save(); render(); } }, ic('trash'))) : null)),
        this.thumb(src, x));
    };
    const renderList = () => {
      const g = ghostRound(), kids = [];
      if (s.candidates?.length) kids.push(h('div', { class: 'rv-cands' },
        h('b', {}, `这一轮写出了 ${s.candidates.length} 张图，哪张是新版？`),
        h('small', {}, V.cand ? `正在看 ${curLab()}（${base(V.cand)}），左边是 v${this.latest(s) + 1}。拖中间的线对比，看清了再定。` : '点下面的「候选」预览，和最新版对比后再定。'),
        h('div', { class: 'rv-cands-g' }, ...s.candidates.map((c, i) => h('button', { class: V.cand === c ? 'on' : '', title: c, onclick: () => { previewCand(c); render(); } }, h('i', { style: { backgroundImage: `url("${thumb(c, 240)}")` } }), h('span', {}, '候选 ' + (i + 1))))),
        h('div', { class: 'rv-cands-a' },
          V.cand ? h('button', { class: 'rv-pickgo', onclick: () => pickNew(V.cand) }, `把${curLab()} 定为新版 v${this.latest(s) + 2}`) : null,
          h('button', { class: 'rv-link', onclick: () => { s.candidates = []; V.cand = null; V.cur = this.latest(s); V.cmp = V.cur > 0 ? V.cur - 1 : null; if (V.cmp == null) V.mode = 'single'; save(); render(); } }, '都不是'))));
      else if (s.waiting && !s.waiting.soft && V.cur === this.latest(s)) kids.push(h('div', { class: 'rv-waiting' }, h('i', { class: 'dot run' }), `已发给 ${this.lastSent(s)?.to || 'Agent'}，等新版…`, h('small', {}, '它写出新图（或覆盖原图）后会自动认成 v' + (this.latest(s) + 2))));
      if (g) {
        const done = g.notes.filter(x => x.status === 'ok').length;
        kids.push(h('div', { class: 'rv-lh' }, h('b', {}, '验收'), h('em', {}, `第 ${g.n} 轮 · 改好 ${done} / ${g.notes.length}`)),
          ...g.notes.map((x, i) => card(x, i, { ghost: true, v: V.cand ? 'cand' : V.cur })));
      }
      if (draftOk()) {
        const carry = this.carry(s);
        // 没改到的只在上面「验收」里出现一次（红色），这里不再列；发的时候自动带上
        kids.push(h('div', { class: 'rv-lh' }, h('b', {}, g ? '新意见' : '意见单'), h('em', {}, `第 ${(s.rounds || []).length + 1} 轮 · ${s.draft.notes.length} 条`)));
        if (!s.draft.notes.length) kids.push(h('div', { class: 'rv-empty' }, carry.length ? `上面没改到的 ${carry.length} 条会一起再发。还有别的地方要改，按 M 拉框、P 点钉子。` : '按 M 在图上拉框、按 P 点一个钉子，写一句要怎么改。攒好了一起发。'));
        kids.push(...s.draft.notes.map((x, i) => card(x, i + carry.length, { edit: true })));
        const ov2 = h('textarea', { class: 'rv-overall', rows: 2, placeholder: '比如「整体风格不要变，只改这几处」', onkeydown: e => e.stopPropagation(), oninput: e => { s.draft.overall = e.target.value; save(); } });
        ov2.value = s.draft.overall || '';
        kids.push(h('label', { class: 'rv-ovl' }, '整体说明（可不写）'), ov2);
      } else if (!g) kids.push(h('div', { class: 'rv-empty' }, `这是 v${V.cur + 1}。新意见只能提在最新一版（v${this.latest(s) + 1}）上。`));
      const past = (s.rounds || []).filter(r => r.sent);
      if (past.length) kids.push(h('details', { class: 'rv-hist' }, h('summary', {}, `发过的 ${past.length} 轮`),
        ...past.map(r => h('div', { class: 'rv-hist-i' }, h('b', {}, `第 ${r.n} 轮 · v${r.v + 1} · ${r.notes.length} 条`), h('em', {}, (r.to ? '发给 ' + r.to + ' · ' : '') + new Date(r.t * 1000).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })),
          ...r.notes.map((x, i) => h('div', {}, `${this.num(i)} ${x.text}${x.status === 'ok' ? ' ✓' : x.status ? ' ✗' : ''}`))))));
      list.replaceChildren(...kids);
    };
    const renderFoot = () => {
      const g = this.target(), st = this.targetState(g), n = this.pending(s);
      const vr = this.verifyRound(s), c = this.carry(s).length, d = (s.draft.notes || []).length;
      const allOk = !!vr && !n && vr.notes.every(x => x.status === 'ok') && !V.cand && V.cur === this.latest(s) && !s.final;
      foot.replaceChildren(
        g ? logoImg(g.agent, 'logo lg') : null,
        h('div', { class: 'rv-who' }, h('b', {}, g ? `${AGENTS[g.agent]?.name || g.agent} · ${g.where}` : '没有对话'), h('em', { class: st.cls }, '● ' + st.text)),
        h('span', { class: 'rv-sp' }),
        // 全部改好了、也没有新意见：「定稿」升成主按钮
        vr && !V.cand && V.cur === this.latest(s) && !s.final ? h('button', { class: allOk ? 'rv-go hc-go' : 'rv-ghost', onclick: () => { s.final = true; save(); toast(`v${this.latest(s) + 1} 定稿了`, 'ok'); render(); } }, ic('check'), ' 这一版定稿') : null,
        allOk ? null : h('button', { class: 'rv-ghost', disabled: !n, title: '不直接发：把意见填回对话的输入框，你再看一眼、补几句再发', onclick: async () => { if (await this.send(s, { fill: true })) render(); } }, '填回对话栏'),
        allOk ? null : h('button', { class: 'rv-go hc-go', disabled: !n || !g || !!V.cand, onclick: async e => { e.currentTarget.disabled = true; if (await this.send(s)) render(); else renderFoot(); } },
          V.cand ? '先定下哪张是新版' : !n ? '先在图上标几处' : c && d ? `把没改到的 ${c} 条 + 新意见 ${d} 条发给 ${this.targetName()} ↵` : c ? `把没改到的 ${c} 条再发给 ${this.targetName()} ↵` : `发给 ${this.targetName()} 改 · ${n} 条 ↵`));
    };
    const render = () => { renderHead(); renderTools(); renderList(); renderFoot(); renderStage(); };
    ov.render = () => { ov.s = s = this.cache[s.versions[0].path] || s; render(); };
    // 键盘：Esc 回去（正在写意见时先收起小框）、M / P / H、← → 换版本
    ov.key = e => {
      if (!this.ov) return;
      const inText = e.target.closest?.('textarea, input') && el.contains(e.target);
      if (e.key === 'Escape') { if (inText || $('.rv-pop', el)) return; e.preventDefault(); e.stopPropagation(); this.close(); return; }
      if (inText || e.metaKey || e.ctrlKey) return;
      if (e.key === 'm') setTool('box'); else if (e.key === 'p') setTool('pin'); else if (e.key === 'v' || e.key === 'h') { V.tool = null; render(); }
      else if (e.key === '0') zoomTo(1);
      else if (e.key === '=' || e.key === '+' || e.key === '-') { const r = stage.getBoundingClientRect(); zoomTo(V.z * (e.key === '-' ? 0.8 : 1.25), r.left + r.width / 2, r.top + r.height / 2); }
      else if (e.key === 'ArrowLeft' && V.cur > 0) { V.cur--; V.cmp = V.cur > 0 ? V.cur - 1 : (s.versions.length > 1 ? 1 : null); render(); }
      else if (e.key === 'ArrowRight' && V.cur < this.latest(s)) { V.cur++; V.cmp = V.cur - 1; render(); }
      else return;
      e.preventDefault(); e.stopPropagation();
    };
    window.addEventListener('keydown', ov.key, true);
    ov.ro = new ResizeObserver(() => { clearTimeout(ov._rt); ov._rt = setTimeout(renderStage, 80); });
    ov.ro.observe(stage);
    // 等新版：不再自己起定时器，交给 Review.watch 那一个（它查到这一张时调 onCheck）
    ov.owns = x => !!x && ((s.sid && x.sid === s.sid) || x.versions?.[0]?.path === s.versions[0].path);
    ov.onCheck = x => {
      if (this.ov !== ov || !s.waiting) return;
      const before = s.versions.length, nc = (s.candidates || []).length, lastP = s.versions.at(-1).path;
      if (x.versions.length > before || x.versions.at(-1).path !== lastP) { Object.assign(s, x); V.cur = this.latest(s); V.cmp = V.cur - 1; V.mode = 'wipe'; render(); toast(`新版 v${V.cur + 1} 出来了：左边旧版、右边新版，上一轮的框在原位`, 'ok'); }
      else if ((x.candidates || []).length !== nc) { Object.assign(s, x); if (s.candidates?.length && !V.cand) previewCand(s.candidates[0]); render(); }
      // 版本、候选都没变，但已经不等了（在别处取消了等待）：也要刷新，不然画面一直停在「等新版…」，而定时器已经不再看这张了
      else if (!x.waiting) { Object.assign(s, x); s.waiting = null; render(); }
    };
    if (s.waiting && ![...this.watching.keys()].some(p => s.versions.some(v => v.path === p))) this.watch(s.versions[0].path);   // 已经在看这一张（发意见时登记的）就不重复登记
    render();
  },
  close() {
    const ov = this.ov;
    if (!ov) return;
    this.ov = null;
    window.removeEventListener('keydown', ov.key, true);
    ov.ro?.disconnect();
    ov.el.remove(); $('#rv-pick')?.remove();
    document.body.classList.remove('rv-open');
    this.repaintAll();
  },

  /* ---------- 对话里的审图卡（发出去的那句话） ---------- */
  isMsg(text) { return /^【Volvox 审图意见/.test(text || ''); },
  card(m, text, o) {
    const round = +(text.match(/第(\d+)轮/) || [])[1] || 1;
    const path = (text.match(/要改的原图[^：]*：@?(\/[^；]+?)（\d+×\d+）/) || [])[1] || '';
    const marked = (text.match(/标注参考图[^：]*：@?(\/[^；]+?\.png)/) || [])[1] || '';
    const items = text.split('；').filter(x => /^[①-⑳(]/.test(x.trim())).map(x => x.trim().replace(/^([①-⑳]|\(\d+\))\s*(框|钉)[^：]*：/, '').replace(/（局部放大图[^）]*）/, ''));
    const el = h('div', { class: 'hub-m me rv-cardwrap', 'data-t': m.t || '' });
    const draw = () => {
      const s = path ? this.peek(path, 6000, () => draw()) : null;
      const r = s?.rounds?.find(x => x.n === round);
      const L = s ? this.latest(s) : 0;
      let st = null;
      if (s && r && L > r.v) st = h('button', { class: 'rv-cbtn new', onclick: e => { e.stopPropagation(); this.open(path, { cur: r.v + 1, mode: 'wipe' }); } }, `新版 v${r.v + 2} 出来了 · 对比`);
      else if (s?.candidates?.length) st = h('button', { class: 'rv-cbtn new', onclick: e => { e.stopPropagation(); this.open(path); } }, `它写出了 ${s.candidates.length} 张图 · 去挑一张`);
      else if (s?.waiting && !s.waiting.soft && r && s.waiting.v === r.v) st = h('span', { class: 'rv-cst' }, '等新版…');
      el.replaceChildren(
        h('div', { class: 'rv-card', onclick: () => path && this.open(path) },
          h('div', { class: 'rv-card-h' }, ic('image'), h('b', {}, `审图意见 · 第 ${round} 轮 · ${items.length} 条`), h('em', { title: path }, base(path))),
          h('div', { class: 'rv-card-b' },
            marked ? h('img', { src: raw(marked), loading: 'lazy' }) : null,
            h('ol', {}, ...items.slice(0, 8).map((x, i) => h('li', {}, h('i', {}, i + 1), h('span', {}, x))))),
          h('div', { class: 'rv-card-f' }, h('span', {}, '点卡片打开审图台'), st)),
        h('div', { class: 'chat-meta' }, m.pending ? h('em', {}, m.queued ? '排队中：它停下后自动发' : '发送中…') : Chat.acts(m, text, o, true), h('em', {}, m.pending ? '' : Chat.hm(m.t))));
    };
    el._r = draw;
    el.classList.add('rv-card-host');
    draw();
    return el;
  },
};
