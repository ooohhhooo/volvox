/* Volvox · 查看器插件
 * 每个查看器：{ id, name, icon, match(path) → 分数, mount(body, pane, ctx) }
 * 外部插件：~/Library/Application Support/Volvox/plugins/<名字>/plugin.json + index.html（沙箱 iframe）
 */
'use strict';
// 子元素里的 null / false 一律跳过（不然会显示成文字 "null"）
for (const proto of [Element.prototype, DocumentFragment.prototype]) {
  for (const m of ['replaceChildren', 'append', 'prepend']) {
    const orig = proto[m];
    proto[m] = function (...kids) { return orig.apply(this, kids.flat().filter(k => k != null && k !== false)); };
  }
}

const Viewers = (() => {
  const reg = new Map();
  const live = new Set();       // 正在显示的查看器实例（文件变了要刷新）
  const EXT = {
    video: ['mp4', 'mov', 'webm', 'm4v', 'mkv'],
    image: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'heic', 'avif', 'bmp'],
    audio: ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg'],
    markdown: ['md', 'markdown'],
    table: ['xlsx', 'xls', 'csv', 'tsv'],
    pdf: ['pdf'],
    web: ['html', 'htm'],
    code: ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'json', 'css', 'sh', 'swift', 'toml', 'yaml', 'yml', 'xml', 'sql', 'java', 'kt', 'go', 'rs', 'rb', 'c', 'h', 'cpp', 'm', 'jsonl', 'srt', 'vtt', 'txt', 'log', 'prompt', 'env', 'ini', 'conf'],
  };
  const ICON = { video: 'video', image: 'image', audio: 'audio', markdown: 'doc', table: 'table', pdf: 'pdf', web: 'web', code: 'code', dir: 'folder', other: 'text' };
  const ext = p => (String(p).match(/\.([^./]+)$/) || [, ''])[1].toLowerCase();
  const kindOf = p => {
    const e = ext(p);
    for (const [k, list] of Object.entries(EXT)) if (list.includes(e)) return k === 'markdown' || k === 'pdf' || k === 'table' ? 'doc' : k === 'web' ? 'code' : k;
    return 'other';
  };
  const typeOf = p => { const e = ext(p); for (const [k, list] of Object.entries(EXT)) if (list.includes(e)) return k; return 'other'; };
  const iconFor = p => icon(ICON[typeOf(p)] || 'text');

  function register(v) { reg.set(v.id, v); }
  function pick(path) {
    let best = 'text', score = 0;
    for (const v of reg.values()) {
      const s = v.match ? v.match(path) : 0;
      if (s > score) { score = s; best = v.id; }
    }
    return best;
  }
  function mount(pane, body, ctx) {
    const v = reg.get(pane.viewer) || reg.get('text');
    body.classList.add('v-' + v.id);
    const inst = { pane, body, ctx, v, refresh: null };
    try { v.mount(body, pane, ctx, inst); } catch (e) { body.replaceChildren(h('div', { class: 'v-err' }, '打不开：' + e.message)); }
    live.add(inst);
    const prev = ctx.frame._dispose;
    ctx.frame._dispose = () => { live.delete(inst); inst.dispose?.(); prev?.(); };
  }
  function saveFocused(id) { for (const i of live) if (i.ctx.id === id && i.save) return i.save(); }
  function setTheme() { if (window.monaco) window.monaco.editor.setTheme(themeName()); }
  function setFont(n) { if (window.monaco) for (const e of window.monaco.editor.getEditors()) e.updateOptions({ fontSize: n, lineHeight: Math.round(n * 1.62) }); }
  function fsChanged(dirs) {
    for (const inst of live) {
      const p = inst.pane.path;
      if (!p || !inst.refresh) continue;
      if (dirs.some(d => p === d || p.startsWith(d + '/') || dirOf(p) === d || d.startsWith(p + '/'))) {
        clearTimeout(inst._t); inst._t = setTimeout(() => inst.refresh(), 400);
      }
    }
  }

  /* —— 通用：在画面上拉框 —— */
  function boxSelect(layer, onDone) {
    let start = null, box = null;
    layer.addEventListener('pointerdown', e => {
      if (!layer.classList.contains('marking')) return;
      e.preventDefault(); e.stopPropagation();
      const r = layer.getBoundingClientRect();
      start = { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
      box?.remove(); box = h('div', { class: 'mark-box' }); layer.append(box);
      layer.setPointerCapture(e.pointerId);
    });
    layer.addEventListener('pointermove', e => {
      if (!start) return;
      const r = layer.getBoundingClientRect();
      const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
      const L = Math.min(x, start.x), T = Math.min(y, start.y), W = Math.abs(x - start.x), H = Math.abs(y - start.y);
      Object.assign(box.style, { left: L * 100 + '%', top: T * 100 + '%', width: W * 100 + '%', height: H * 100 + '%' });
      box._rect = [L, T, W, H];
    });
    layer.addEventListener('pointerup', () => {
      if (!start) return;
      start = null;
      if (box?._rect && box._rect[2] > 0.01 && box._rect[3] > 0.01) onDone(box._rect, box); else { box?.remove(); onDone(null); }
    });
    return { clear() { box?.remove(); box = null; } };
  }
  /* 把「文件 + 时间 + 区域」截一张图，填进终端 */
  async function sendFrame(path, t, rect, note, from, direct) {
    let snap = null;
    try { snap = (await app.api('/api/ws/snapshot', { path, t, rect })).path; } catch (e) {}
    const parts = ['@' + path];
    if (t != null) parts.push(tc(t));
    if (rect) parts.push(`[框选 左${Math.round(rect[0] * 100)}% 上${Math.round(rect[1] * 100)}% 宽${Math.round(rect[2] * 100)}% 高${Math.round(rect[3] * 100)}%]`);
    if (snap) parts.push('截图 ' + snap);
    if (note) parts.push(note);
    // 在直接聊 / 总调度对话里打开的（侧边预览）：发回正在聊的这一段，别发到项目里的任务终端
    if (S.atHub || S.atDirect) {
      if (S.atDirect === 'all') { app.toast('先点进一段对话，再把框选发给它', 'err'); return false; }
      if (direct && note) { await (S.atHub ? Hub : Direct).send(parts.join(' ')); return true; }
      const i = document.querySelector('.hub-input');
      if (!i) return false;
      i.value = (i.value.trim() ? i.value.trimEnd() + ' ' : '') + parts.join(' ') + ' ';
      i.focus(); i.setSelectionRange(i.value.length, i.value.length); i.dispatchEvent(new Event('input'));
      return true;
    }
    // 写了意见、点「发给 Agent」：直接发出去（它在忙就排队）；否则填进输入框让你再看一眼
    if (direct && note && TM.get(S.cur[S.project])) { await Dispatch.send(parts.join(' ')); return true; }
    return app.sendToTerminal(parts.join(' ') + ' ', null, from);
  }
  /* 框好之后：框旁边直接写「这里要怎么改」（图片、视频共用）
     o = { go(note, direct) → Promise<bool>, cancel(), more: [[按钮文字, fn(note)]] } */
  function regionNote(layer, rect, o) {
    layer.querySelector('.mark-note')?.remove();
    const [L, T, , H] = rect;
    const inp = h('textarea', { rows: 2, placeholder: '这里要怎么改？（↵ 发给 Agent · Esc 取消）' });
    const close = () => wrap.remove();
    const go = async direct => {
      const note = inp.value.trim();
      if (direct && !note) { inp.focus(); app.toast('先写一句这里要怎么改', 'err'); return; }
      if (await o.go(note || null, direct)) close();
    };
    const below = T + H < 0.72;
    const wrap = h('div', { class: 'mark-note', style: { left: Math.min(L * 100, 62) + '%', ...(below ? { top: `calc(${(T + H) * 100}% + 8px)` } : { bottom: `calc(${(1 - T) * 100}% + 8px)` }) },
      onpointerdown: e => e.stopPropagation(), onclick: e => e.stopPropagation(), onkeydown: e => e.stopPropagation() },
      inp, h('div', { class: 'mark-note-a' },
        h('button', { class: 'pri', onclick: () => go(true) }, '发给 Agent ↵'),
        ...(o.more || []).map(([label, fn]) => h('button', { onclick: () => { fn(inp.value.trim()); close(); } }, label)),
        h('button', { onclick: () => go(false) }, '只填进输入框'),
        h('button', { onclick: () => { o.cancel(); close(); } }, '取消')));
    inp.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); go(true); }
      if (e.key === 'Escape') { e.preventDefault(); o.cancel(); close(); }
    });
    layer.append(wrap);
    setTimeout(() => inp.focus(), 0);
    return wrap;
  }
  const tc = s => { s = Math.max(0, s || 0); const m = Math.floor(s / 60), x = (s % 60).toFixed(2).padStart(5, '0'); return `${String(m).padStart(2, '0')}:${x}`; };

  /* ================= 项目总览 ================= */
  register({
    id: 'overview', name: '项目总览', icon: 'overview', match: () => 0,
    mount(body, pane, ctx, inst) {
      const draw = () => {
        const info = S.pinfo[pane.path] || null;
        if (!info) { body.replaceChildren(h('div', { class: 'v-loading' }, '读取项目…')); return; }
        const pr = info.progress;
        const counts = info.counts || {};
        const kinds = [['video', '视频'], ['image', '图片'], ['audio', '音频'], ['doc', '文档'], ['code', '代码']];
        const media = f => ['video', 'image'].includes(kindOf(f.path));
        const outs = (info.agent_outputs || []).filter(f => f.exists !== false && (f.kind !== 'mention' || media(f)))
          .sort((a, b) => (media(b) - media(a)) || (b.t - a.t)).slice(0, 12);
        body.replaceChildren(h('div', { class: 'ov' },
          h('div', { class: 'ov-head' },
            h('div', {}, h('div', { class: 'ov-name' }, info.name), h('div', { class: 'ov-sub' }, [TYPE_NAME[info.type] ? TYPE_NAME[info.type] + '项目' : '', pr?.title, pr?.status].filter(Boolean).join(' · '))),
            pr && pr.todo + pr.done ? h('div', { class: 'ov-ring', style: { '--p': Math.round(pr.done / (pr.todo + pr.done) * 100) } }, h('b', {}, Math.round(pr.done / (pr.todo + pr.done) * 100) + '%'), h('span', {}, `${pr.done}/${pr.todo + pr.done}`)) : null),
          h('div', { class: 'ov-counts' }, ...kinds.filter(([k]) => counts[k]).map(([k, n]) => h('div', { class: 'ov-c' }, h('b', {}, counts[k].n.toLocaleString()), h('span', {}, n), h('em', {}, fmtSize(counts[k].bytes))))),
          outs.length ? h('div', { class: 'sec' }, 'Agent 最近做出来的') : null,
          h('div', { class: 'ov-outs' }, ...outs.map(f => {
            const k = kindOf(f.path);
            return h('div', { class: 'ov-out', 'data-scrub': k === 'video' ? f.path : null, onclick: () => app.openFile(f.path), title: f.path, draggable: 'true', ondragstart: e => e.dataTransfer.setData('text/x-agent-path', f.path) },
              (k === 'video' || k === 'image') ? h('img', { src: thumb(f.path, 320), loading: 'lazy' }) : h('div', { class: 'ov-ic' }, iconFor(f.path)),
              h('div', { class: 'ov-cap' }, logoImg(f.agent === 'claude-sub' ? 'claude' : f.agent, 'logo sm'), h('span', {}, base(f.path)), h('em', {}, ago(f.t))));
          })),
          (info.tasks || []).length ? h('div', { class: 'sec' }, '这个项目的对话') : null,
          h('div', { class: 'ov-tasks' }, ...(info.tasks || []).slice(0, 8).map(t => h('div', { class: 'ov-task' },
            logoImg(t.agent, 'logo'), h('span', {}, t.title), h('em', {}, (t.children_n ? `派了 ${t.children_n} 个 · ` : '') + ago(t.t1)))))));
      };
      inst.refresh = draw;
      draw();
      if (!S.pinfo[pane.path]) app.api('/api/ws/project?path=' + encodeURIComponent(pane.path)).then(r => { S.pinfo[pane.path] = r; draw(); }).catch(() => {});
    },
  });

  /* ================= 文件树 ================= */
  register({
    id: 'files', name: '文件', icon: 'folder', match: () => 0,
    mount(body, pane, ctx, inst) {
      const open = new Set(pane.open || []);
      const root = pane.path;
      const filter = h('input', { class: 'f-filter', placeholder: '筛选这个项目的文件（回车用 ⌘P 全局搜）', spellcheck: 'false' });
      const tree = h('div', { class: 'ftree' });
      async function dir(path, depth) {
        let items = [];
        try { items = (await app.api('/api/ws/dir?path=' + encodeURIComponent(path))).items; } catch (e) { return [h('div', { class: 'f-err', style: { paddingLeft: depth * 14 + 10 + 'px' } }, '打不开')]; }
        const q = filter.value.trim().toLowerCase();
        const rows = [];
        for (const it of items) {
          if (q && !it.dir && !it.name.toLowerCase().includes(q)) continue;
          const row = h('div', { class: 'frow' + (it.dir ? ' d' : ''), style: { paddingLeft: depth * 14 + 10 + 'px' }, title: it.path, draggable: 'true',
            ondragstart: e => e.dataTransfer.setData('text/x-agent-path', it.path),
            onclick: async () => {
              if (it.dir) { open.has(it.path) ? open.delete(it.path) : open.add(it.path); pane.open = [...open]; await draw(); }
              else app.openFile(it.path);
            } },
            h('span', { class: 'f-car' }, it.dir ? (open.has(it.path) ? '▾' : '▸') : ''),
            h('span', { class: 'f-ic' }, it.dir ? icon('folder') : iconFor(it.name)),
            h('span', { class: 'f-name' }, it.name),
            h('em', {}, it.dir ? '' : fmtSize(it.size)), h('em', { class: 'f-t' }, ago(it.mtime)));
          rows.push(row);
          if (it.dir && open.has(it.path)) rows.push(...await dir(it.path, depth + 1));
        }
        return rows;
      }
      const draw = async () => { const st = tree.scrollTop; tree.replaceChildren(...await dir(root, 0)); tree.scrollTop = st; };
      filter.addEventListener('input', () => { clearTimeout(filter._t); filter._t = setTimeout(draw, 200); });
      filter.addEventListener('keydown', e => { if (e.key === 'Enter') Quick.open(); });
      body.replaceChildren(filter, tree);
      inst.refresh = draw;
      draw();
    },
  });

  /* ================= 图片墙 ================= */
  register({
    id: 'gallery', name: '图片墙', icon: 'gallery', match: () => 0,
    mount(body, pane, ctx, inst) {
      const state = { sort: pane.sort || 'time', size: pane.size || 180, sel: new Set() };
      const bar = h('div', { class: 'g-bar' });
      const wall = h('div', { class: 'g-wall' });
      body.replaceChildren(bar, wall);
      let items = [], subdirs = [];
      const drawBar = () => bar.replaceChildren(
        h('span', { class: 'g-count' }, `${items.length} 个`),
        ...['time', 'name'].map(k => h('button', { class: state.sort === k ? 'on' : '', onclick: () => { state.sort = k; pane.sort = k; drawWall(); drawBar(); } }, k === 'time' ? '最新' : '名字')),
        h('input', { type: 'range', min: 100, max: 360, value: state.size, title: '缩略图大小', oninput: e => { state.size = +e.target.value; pane.size = state.size; wall.style.setProperty('--g', state.size + 'px'); } }),
        state.sel.size ? h('button', { class: 'pri', onclick: e => { app.sendToTerminal([...state.sel].map(p => '@' + p).join(' ') + ' ', null, e.currentTarget); state.sel.clear(); $$('.g-it.sel', wall).forEach(c => c.classList.remove('sel')); drawBar(); } }, `把选中的 ${state.sel.size} 张发给 Agent`)
          : h('span', { class: 'g-tip' }, '⌘点 多选'),
        subdirs.length ? h('select', { onchange: e => { if (e.target.value) app.openFile(e.target.value, { viewer: 'gallery', pane: ctx.id }); } }, h('option', { value: '' }, '子文件夹…'), ...subdirs.map(d => h('option', { value: d.path }, d.name))) : null);
      const drawWall = () => {
        items.sort(state.sort === 'name' ? (a, b) => a.name.localeCompare(b.name, 'zh', { numeric: true }) : (a, b) => b.mtime - a.mtime);
        wall.style.setProperty('--g', state.size + 'px');
        wall.replaceChildren(...items.slice(0, 600).map(f => {
          const isV = f.kind === 'video';
          const card = h('div', { class: 'g-it' + (state.sel.has(f.path) ? ' sel' : ''), title: f.path, draggable: 'true',
            ondragstart: e => e.dataTransfer.setData('text/x-agent-path', f.path),
            onclick: e => { if (e.metaKey || e.shiftKey) { state.sel.has(f.path) ? state.sel.delete(f.path) : state.sel.add(f.path); card.classList.toggle('sel', state.sel.has(f.path)); drawBar(); } else app.openFile(f.path, { viewer: isV ? 'video' : 'image' }); } },
            h('div', { class: 'g-img', 'data-scrub': isV ? f.path : null }, h('img', { src: thumb(f.path, 480), loading: 'lazy', draggable: 'false' }), isV ? h('span', { class: 'g-badge' }, icon('video')) : null),
            h('div', { class: 'g-cap' }, h('span', {}, f.name), h('em', {}, ago(f.mtime))));
          return card;
        }));
      };
      const draw = async () => {
        let list = [];
        try {
          // 文件夹里的图片 + 视频；如果文件夹本身没有，就取项目里最近的
          list = (await app.api('/api/ws/dir?path=' + encodeURIComponent(pane.path))).items;
        } catch (e) {}
        items = list.filter(f => !f.dir && ['image', 'video'].includes(f.kind));
        subdirs = list.filter(f => f.dir).slice(0, 12);
        if (!items.length) {
          const info = S.pinfo[pane.path] || await app.api('/api/ws/project?path=' + encodeURIComponent(pane.path)).catch(() => null);
          items = (info?.recent || []).filter(f => ['image', 'video'].includes(f.kind));
        }
        drawBar(); drawWall();
      };
      inst.refresh = draw;
      draw();
    },
  });

  /* ================= 视频（审片监视器） ================= */
  register({
    id: 'video', name: '视频审片', icon: 'video', match: p => EXT.video.includes(ext(p)) ? 10 : 0,
    mount(body, pane, ctx, inst) {
      let info = { fps: 30 };
      const notes = pane.notes || (pane.notes = []);       // 打点：{ t, rect, text }
      const stage = h('div', { class: 'vd-stage' });
      // preload 只要 metadata：收起来备用的格子（最近 3 个任务）里的视频不会整段预缓冲；点播放、拖进度时照常加载
      const va = h('video', { src: raw(pane.path), preload: 'metadata', playsinline: true });
      const vb = pane.compare ? h('video', { src: raw(pane.compare), preload: 'metadata', muted: true, playsinline: true, class: 'vd-b' }) : null;
      const layer = h('div', { class: 'vd-layer' });
      const wipe = vb ? h('div', { class: 'vd-wipe', style: { left: (pane.wipe ?? 50) + '%' } }, h('span', {}, '⇆')) : null;
      const hudL = h('div', { class: 'vd-hud l' }, h('span', { class: 'vd-ver' }, vb ? 'A · ' + base(pane.path) : base(pane.path)));
      const hudR = h('div', { class: 'vd-hud r' }, h('span', { class: 'dot run' }), h('span', { class: 'vd-hudtxt' }, ''));
      const labB = vb ? h('div', { class: 'vd-hud rb' }, h('span', { class: 'vd-ver' }, 'B · ' + base(pane.compare))) : null;
      const modeSeg = h('div', { class: 'vd-mode' },
        h('button', { class: vb ? '' : 'on', onclick: () => setCompare(null) }, '单看'),
        h('button', { class: vb ? 'on' : '', onclick: () => pickCompare() }, '卷帘对比'));
      const safe = h('div', { class: 'vd-safe-ov' });
      stage.append(va, ...(vb ? [vb] : []), safe, layer, ...(wipe ? [wipe] : []), hudL, hudR, ...(labB ? [labB] : []), modeSeg);
      if (vb) vb.style.clipPath = `inset(0 0 0 ${pane.wipe ?? 50}%)`;
      // 胶片微轨：12 帧缩略 + 播放头 + 打点小旗
      const film = h('div', { class: 'vd-film' }, h('div', { class: 'vd-sprite' }), h('i', { class: 'vd-ab-band' }), h('i', { class: 'vd-played' }), h('i', { class: 'vd-head' }), h('div', { class: 'vd-flags' }), h('span', { class: 'vd-tip' }));
      $('.vd-sprite', film).style.backgroundImage = `url("/fs/sprite?path=${encodeURIComponent(pane.path)}")`;
      const time = h('b', { class: 'vd-tc' }, '00:00.00');
      const dur = h('span', { class: 'vd-dur' }, '');
      const play = h('button', { class: 'vd-play', title: '播放 / 暂停（空格）' }, '▶');
      const rate = h('button', { title: '播放速度', onclick: e => { const r = [1, 1.5, 2, 0.5, 0.25]; const i = (r.indexOf(va.playbackRate) + 1) % r.length; va.playbackRate = r[i]; if (vb) vb.playbackRate = r[i]; e.target.textContent = r[i] + '×'; } }, '1×');
      const markBtn = h('button', { title: '在画面上拉一个框（M）' }, '▭ 框选');
      const pinBtn = h('button', { title: '记下这里的问题，先不发；看完一起发（P）' }, '⚑ 打点');
      const sendBtn = h('button', { class: 'vd-send', title: '把这一帧（和框）截图，带时间码填进当前任务的 Agent 输入框，你看一眼再回车（Enter）' }, '发给 Agent 改 ↵');
      const noteBar = h('div', { class: 'vd-notes' });
      // A-B 区间：I 设起点、O 设终点，区间里循环播放；这时打点记的是一段
      const ab = pane.ab || (pane.ab = {});
      const abBtn = h('button', { class: 'vd-ab', title: 'A-B 区间：按 I 设起点、O 设终点，区间里循环播放；再点一下清除' }, 'A-B');
      // 定稿（标星）
      const starBtn = h('button', { class: 'vd-star', title: '标成定稿（S）：在项目首页、交付包里排在最前' }, '☆ 定稿');
      // 安全区：抖音 / 小红书竖屏的界面遮挡大致范围
      const safeSel = h('select', { class: 'vd-safe', title: '叠一层平台界面会挡住的大致区域（竖屏）' }, ...[['', '安全区：关'], ['douyin', '抖音安全区'], ['xhs', '小红书安全区']].map(([v, n]) => h('option', { value: v, selected: (pane.safe || '') === v }, n)));
      const ctrl = h('div', { class: 'vd-ctrl one' }, play, h('div', { class: 'vd-time' }, time, dur),
        h('button', { title: '上一帧（←）', onclick: () => step(-1) }, '◂'), h('button', { title: '下一帧（→）', onclick: () => step(1) }, '▸'), rate, abBtn, safeSel,
        h('span', { class: 'grow' }), dragOut(pane.path), starBtn, markBtn, pinBtn, sendBtn);
      // 字幕联动：同目录同名的 .srt / .vtt / .ass，画面上叠当前句；右边列出每一句，点句跳过去，划几句交给 Agent 改
      const subBtn = h('button', { class: 'vd-subbtn', title: '字幕联动：读同目录的字幕文件，点句跳帧、选几句让 Agent 改' }, '字幕');
      const subOv = h('div', { class: 'vd-subov' });
      const subPanel = h('aside', { class: 'vd-subs' });
      stage.append(subOv);
      const row = h('div', { class: 'vd-row' }, stage, subPanel);
      ctrl.insertBefore(subBtn, safeSel.nextSibling);
      body.replaceChildren(row, film, noteBar, ctrl);
      body.tabIndex = 0;
      const subs = { path: null, cues: [], sel: new Set(), last: -1, userScroll: 0 };
      const parseTime = x => { const m = String(x).trim().replace(',', '.').match(/(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)/); return m ? (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + (+m[3]) : 0; };
      const parseSubs = (txt, path) => {
        const out = [];
        if (/\.ass$/i.test(path)) {
          for (const ln of txt.split(/\r?\n/)) { const m = ln.match(/^Dialogue:\s*[^,]*,([^,]+),([^,]+),(?:[^,]*,){6}(.*)$/); if (m) out.push({ a: parseTime(m[1]), b: parseTime(m[2]), text: m[3].replace(/\{[^}]*\}/g, '').replace(/\\N/gi, '\n').trim() }); }
        } else {
          for (const blk of txt.replace(/\r/g, '').split(/\n{2,}/)) {
            const lines = blk.split('\n'); const i = lines.findIndex(l => l.includes('-->'));
            if (i < 0) continue;
            const [a, b] = lines[i].split('-->');
            const text = lines.slice(i + 1).join('\n').replace(/<[^>]+>/g, '').trim();
            if (text) out.push({ a: parseTime(a), b: parseTime(b), text });
          }
        }
        return out.sort((x, y) => x.a - y.a);
      };
      const subTc = t => { const m = Math.floor(t / 60), x = t - m * 60; return String(m).padStart(2, '0') + ':' + x.toFixed(1).padStart(4, '0'); };
      const drawSubs = () => {
        const open = pane.subs !== false && !!subs.cues.length;
        row.classList.toggle('subs-on', open && pane.subPanel !== false);
        subBtn.classList.toggle('on', open && pane.subPanel !== false);
        subBtn.style.display = subs.cues.length ? '' : 'none';
        if (!subs.cues.length) return;
        const selN = subs.sel.size, sel = [...subs.sel].sort((a, b) => a - b);
        subPanel.replaceChildren(
          h('div', { class: 'vd-subs-h' }, h('b', {}, '字幕'), h('span', { title: subs.path }, base(subs.path) + ` · ${subs.cues.length} 句`),
            h('label', { class: 'vd-subs-ov', title: '在画面上叠当前这一句' }, h('input', { type: 'checkbox', checked: pane.subOv !== false, onchange: e => { pane.subOv = e.target.checked; tick(true); save(); } }), '叠在画面上'),
            h('button', { class: 'vd-subs-x', title: '收起字幕栏', onclick: () => { pane.subPanel = false; drawSubs(); save(); } }, '⇥')),
          h('div', { class: 'vd-subs-list', onscroll: () => { subs.userScroll = Date.now(); } }, ...subs.cues.map((c, i) => h('button', {
            class: 'vd-cue' + (subs.sel.has(i) ? ' sel' : ''), 'data-i': i, title: 'Shift / ⌘ 点可多选',
            onclick: e => {
              if (e.shiftKey && subs.sel.size) { const xs = [...subs.sel]; const lo = Math.min(...xs, i), hi = Math.max(...xs, i); subs.sel = new Set(Array.from({ length: hi - lo + 1 }, (_, k) => lo + k)); }
              else if (e.metaKey) subs.sel.has(i) ? subs.sel.delete(i) : subs.sel.add(i);
              else { subs.sel = new Set(); va.currentTime = c.a + 0.01; vb && (vb.currentTime = va.currentTime); }
              drawSubs(); tick(true);
            } }, h('time', {}, subTc(c.a)), h('span', {}, c.text)))),
          selN ? h('div', { class: 'vd-subs-act' },
            h('span', {}, `选了 ${selN} 句 · ${subTc(subs.cues[sel[0]].a)}–${subTc(subs.cues[sel[sel.length - 1]].b)}`),
            h('button', { title: '把这几句设成 A-B 区间循环播放', onclick: () => { ab.a = subs.cues[sel[0]].a; ab.b = subs.cues[sel[sel.length - 1]].b; va.currentTime = ab.a; drawAB(); save(); } }, '⟲ 循环这段'),
            h('button', { class: 'vd-send', onclick: async () => {
              const lines = sel.map(i => `「${subs.cues[i].text.replace(/\n/g, ' ')}」`).join('');
              const ok = await app.sendToTerminal(`改字幕 @${subs.path}（视频 @${pane.path}）：第 ${sel[0] + 1}${sel.length > 1 ? '–' + (sel[sel.length - 1] + 1) : ''} 句，${subTc(subs.cues[sel[0]].a)}–${subTc(subs.cues[sel[sel.length - 1]].b)}：${lines}，要改成：`, null, subBtn);
              if (ok) { subs.sel = new Set(); drawSubs(); app.toast('已填进终端，补一句要怎么改再回车'); }
            } }, '让 Agent 改这几句 ↵'),
            h('button', { class: 'vd-subs-clr', title: '取消选择', onclick: () => { subs.sel = new Set(); drawSubs(); } }, '✕')) : null);
        subs.last = -1; tick(true);
      };
      const tick = force => {
        if (!subs.cues.length) return;
        const t = va.currentTime;
        let i = subs.cues.findIndex(c => t >= c.a && t < c.b);
        subOv.style.display = pane.subOv !== false && i >= 0 ? 'block' : 'none';
        if (i >= 0) subOv.textContent = subs.cues[i].text;
        if (i === subs.last && !force) return;
        subs.last = i;
        const list = $('.vd-subs-list', subPanel); if (!list) return;
        $$('.vd-cue.now', list).forEach(x => x.classList.remove('now'));
        const el = i >= 0 ? list.querySelector(`[data-i="${i}"]`) : null;
        if (el) { el.classList.add('now'); if (Date.now() - subs.userScroll > 2500) { const top = el.offsetTop - list.clientHeight / 2 + el.clientHeight / 2; list.scrollTo({ top, behavior: force ? 'auto' : 'smooth' }); } }
      };
      va.addEventListener('timeupdate', () => tick());
      va.addEventListener('seeked', () => tick(true));
      subBtn.onclick = () => { pane.subPanel = pane.subPanel === false; drawSubs(); save(); };
      (async () => {
        let items = [];
        try { items = (await app.api('/api/ws/dir?path=' + encodeURIComponent(dirOf(pane.path)))).items || []; } catch (e) { return; }
        const stem = base(pane.path).replace(/\.[^.]+$/, '').toLowerCase();
        const cand = items.filter(f => /\.(srt|vtt|ass)$/i.test(f.path));
        const pick = cand.find(f => base(f.path).replace(/\.[^.]+$/, '').toLowerCase() === stem)
          || cand.find(f => base(f.path).toLowerCase().startsWith(stem))
          || cand.find(f => stem.startsWith(base(f.path).replace(/\.[^.]+$/, '').replace(/[-_ ]?v\d+$/i, '').toLowerCase()))
          || (cand.length === 1 ? cand[0] : null);
        if (!pick || !body.isConnected) { drawSubs(); return; }
        try { const r = await app.api('/api/ws/text?limit=800000&path=' + encodeURIComponent(pick.path)); subs.path = pick.path; subs.cues = parseSubs(r.text || '', pick.path); } catch (e) {}
        drawSubs();
      })();
      let rect = null;
      const clearNote = () => { layer.querySelector('.mark-note')?.remove(); };
      const sel = boxSelect(layer, (r, boxEl) => {
        rect = r; layer.classList.remove('marking'); markBtn.classList.remove('on');
        if (!r || !boxEl) { clearNote(); return; }
        va.pause(); vb?.pause();
        const t = va.currentTime;
        regionNote(layer, rect, {
          go: async (note, direct) => { if (await sendFrame(pane.path, t, rect, note, boxEl, direct)) { sel.clear(); rect = null; app.toast(direct ? `已发给 Agent：${tc(t)} 这一帧（框里的截图一起带上了）` : '已填进下面的输入框，看一眼再回车'); return true; } return false; },
          cancel: () => { sel.clear(); rect = null; },
          more: [['攒成一条意见', note => {   // 记进打点列表，最后一起发
            notes.push(ab.a != null && ab.b != null ? { t: ab.a, t2: ab.b, rect, text: note || '' } : { t, rect, text: note || '' });
            sel.clear(); rect = null; drawNotes(!note); save(); app.toast(`记下第 ${notes.length} 条意见，攒好了点「把 ${notes.length} 条意见发给 Agent」`);
          }]],
        });
      });
      markBtn.onclick = () => { const on = !layer.classList.contains('marking'); layer.classList.toggle('marking', on); markBtn.classList.toggle('on', on); if (on) { va.pause(); vb?.pause(); } else { sel.clear(); rect = null; clearNote(); } };
      const fps = () => info.fps || 30;
      const frameNo = t => Math.round(t * fps());
      sendBtn.onclick = async () => {
        va.pause(); vb?.pause();
        if (notes.length) return sendNotes();
        const note = layer.querySelector('.mark-note textarea')?.value.trim() || null;
        if (await sendFrame(pane.path, va.currentTime, rect, note, rect ? $('.mark-box', layer) || sendBtn : sendBtn)) { sel.clear(); rect = null; clearNote(); app.toast('已填进下面的输入框：' + tc(va.currentTime) + (note ? '，看一眼再回车' : '，补一句要改什么再回车')); }
      };
      // 打点：记时间 + 框 + 一句话
      pinBtn.onclick = () => {
        va.pause(); vb?.pause();
        const n = ab.a != null && ab.b != null ? { t: ab.a, t2: ab.b, rect, text: '' } : { t: va.currentTime, rect, text: '' };
        notes.push(n); sel.clear(); rect = null;
        drawNotes(true); save();
      };
      const sendNotes = async () => {
        const lines = [];
        for (const [i, n] of notes.entries()) {
          let snap = null;
          try { snap = (await app.api('/api/ws/snapshot', { path: pane.path, t: n.t, rect: n.rect })).path; } catch (e) {}
          lines.push(`${i + 1}. ${n.t2 != null ? tc(n.t) + '–' + tc(n.t2) + '（这一段）' : tc(n.t) + '（帧 ' + frameNo(n.t) + '）'}${n.rect ? ' [框选区域]' : ''}${n.text ? '：' + n.text : ''}${snap ? ' 截图 ' + snap : ''}`);
        }
        const ok = await app.sendToTerminal(`审片 @${pane.path}，${notes.length} 处要改：${lines.join('；')} `, null, sendBtn);
        if (ok) { notes.length = 0; drawNotes(); save(); app.toast('已把意见打包填进下面的输入框，看一眼再回车'); }
      };
      const drawNotes = (focusLast) => {
        sendBtn.textContent = notes.length ? `把 ${notes.length} 条意见发给 Agent ↵` : '发给 Agent 改 ↵';
        sendBtn.classList.toggle('many', !!notes.length);
        pinBtn.textContent = notes.length ? `⚑ 打点 ${notes.length}` : '⚑ 打点';
        noteBar.classList.toggle('on', !!notes.length);
        noteBar.replaceChildren(...notes.map((n, i) => {
          const inp = h('input', { value: n.text, placeholder: '这里要改什么…', oninput: e => { n.text = e.target.value; save(); },
            onkeydown: e => { if (e.metaKey) return; if (e.key === 'Escape') { e.target.blur(); body.focus(); return; } e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); body.focus(); } } });
          return h('div', { class: 'vd-note' }, h('button', { class: 'vd-note-t', onclick: () => { va.currentTime = n.t; if (n.t2 != null) { ab.a = n.t; ab.b = n.t2; drawAB(); } } }, `⚑ ${i + 1} · ${tc(n.t)}${n.t2 != null ? '–' + tc(n.t2) : ''}`), n.rect ? h('span', { class: 'tag' }, '有框') : null, inp,
            h('button', { class: 'vd-note-x', title: '删掉这条', onclick: () => { notes.splice(i, 1); drawNotes(); save(); } }, '✕'));
        }));
        const D = va.duration || 1;
        $('.vd-flags', film).replaceChildren(...notes.map((n, i) => h('i', { style: { left: (n.t / D * 100) + '%' }, title: `${i + 1}. ${tc(n.t)} ${n.text}` }, i + 1)));
        if (focusLast) setTimeout(() => $$('.vd-note input', noteBar).pop()?.focus(), 30);
      };
      const sync = () => { if (vb && Math.abs(vb.currentTime - va.currentTime) > 0.05) vb.currentTime = va.currentTime; };
      play.onclick = () => { if (va.paused) { va.play(); vb?.play(); } else { va.pause(); vb?.pause(); } };
      va.addEventListener('play', () => { play.textContent = '❚❚'; hudR.classList.add('rec'); });
      va.addEventListener('pause', () => { play.textContent = '▶'; hudR.classList.remove('rec'); sync(); });
      va.addEventListener('seeked', sync);
      const hud = () => { $('.vd-hudtxt', hudR).textContent = [info.width && `${info.width}×${info.height}`, `${Math.round(fps() * 100) / 100}fps`, `帧 ${frameNo(va.currentTime).toLocaleString()} / ${frameNo(va.duration || 0).toLocaleString()}`].filter(Boolean).join(' · '); };
      va.addEventListener('timeupdate', () => {
        if (ab.a != null && ab.b != null && !va.paused && va.currentTime >= ab.b) { va.currentTime = ab.a; if (vb) vb.currentTime = ab.a; }
        time.textContent = tc(va.currentTime);
        const p = va.duration ? va.currentTime / va.duration * 100 : 0;
        $('.vd-played', film).style.width = p + '%'; $('.vd-head', film).style.left = p + '%';
        hud();
      });
      va.addEventListener('loadedmetadata', () => { dur.textContent = '/ ' + tc(va.duration); drawNotes(); hud(); drawAB(); drawSafe(); });
      const drawAB = () => {
        const D = va.duration || 1, band = $('.vd-ab-band', film);
        const on = ab.a != null && ab.b != null;
        abBtn.classList.toggle('on', ab.a != null);
        abBtn.textContent = on ? `${tc(ab.a)}–${tc(ab.b)} ⟲` : ab.a != null ? `A ${tc(ab.a)} · 按 O 定终点` : 'A-B';
        band.style.display = ab.a != null ? 'block' : 'none';
        band.style.left = ((ab.a || 0) / D * 100) + '%';
        band.style.width = on ? ((ab.b - ab.a) / D * 100) + '%' : '2px';
        pinBtn.title = on ? '把这一段（' + tc(ab.a) + '–' + tc(ab.b) + '）记成一条意见' : '记下这里的问题，先不发；看完一起发（P）';
      };
      const setA = () => { ab.a = va.currentTime; if (ab.b != null && ab.b <= ab.a) delete ab.b; drawAB(); save(); };
      const setB = () => { if (ab.a == null) ab.a = 0; if (va.currentTime > ab.a) { ab.b = va.currentTime; va.currentTime = ab.a; } drawAB(); save(); };
      abBtn.onclick = () => { if (ab.a != null) { delete ab.a; delete ab.b; drawAB(); save(); } else setA(); };
      // 安全区：按视频实际显示的位置画（object-fit: contain）
      const SAFE = {
        douyin: [['top', 0, 0, 1, .09, '顶部状态栏 / 标签'], ['right', .84, .34, .16, .5, '头像 · 点赞 · 评论 · 分享'], ['bottom', 0, .78, 1, .22, '标题文案 · 音乐 · 底部导航']],
        xhs: [['top', 0, 0, 1, .08, '顶部返回 / 作者'], ['right', .86, .48, .14, .36, '点赞 · 收藏 · 评论'], ['bottom', 0, .8, 1, .2, '标题文案 · 评论框']],
      };
      const drawSafe = () => {
        const kind = pane.safe || '';
        safe.style.display = kind ? 'block' : 'none';
        if (!kind || !va.videoWidth) return;
        const sw = stage.clientWidth, sh = stage.clientHeight, ar = va.videoWidth / va.videoHeight;
        let w = sw, hh = sw / ar; if (hh > sh) { hh = sh; w = sh * ar; }
        Object.assign(safe.style, { left: (sw - w) / 2 + 'px', top: (sh - hh) / 2 + 'px', width: w + 'px', height: hh + 'px' });
        safe.replaceChildren(...SAFE[kind].map(([k, x, y, ww, h2, label]) => h('div', { class: 'vd-safe-z ' + k, style: { left: x * 100 + '%', top: y * 100 + '%', width: ww * 100 + '%', height: h2 * 100 + '%' } }, h('span', {}, label))),
          h('em', { class: 'vd-safe-note' }, (kind === 'douyin' ? '抖音' : '小红书') + '界面大致遮挡范围' + (ar > 1 ? '（这是横屏视频，竖屏才准）' : '')));
      };
      safeSel.onchange = () => { pane.safe = safeSel.value; drawSafe(); save(); };
      new ResizeObserver(drawSafe).observe(stage);
      // 定稿
      const proj = (S.projects || []).find(p => pane.path.startsWith(p.path + '/'))?.path;
      // 定稿 + 版本说明：标成定稿时顺手写一句「这一版改了什么 / 为什么定这版」，首页版本卡和交付包都能看到
      let starNote = '';
      const drawStar = (on, note) => { starNote = note || ''; starBtn.classList.toggle('on', on); starBtn.textContent = on ? '★ 已定稿' : '☆ 定稿'; starBtn.title = on ? (note ? '版本说明：' + note + '\n再点一下取消定稿' : '已定稿，再点一下取消') : '标成定稿（S）：在项目首页、交付包里排在最前'; };
      if (proj) app.api('/api/ws/marks?project=' + encodeURIComponent(proj)).then(r => { const m = r.marks?.[pane.path]; drawStar(!!m, m?.note); }).catch(() => {});
      const saveMark = async (on, note) => {
        const r = await app.api('/api/ws/mark', { path: pane.path, star: on, note: note || '' }).catch(e => ({ ok: false, error: e.message }));
        if (!r.ok) { app.toast('没标上：' + (r.error || ''), 'err'); return false; }
        drawStar(on, note); if (proj && S.pinfo[proj]) S.pinfo[proj].marks = r.marks;
        return true;
      };
      starBtn.onclick = async () => {
        if (starBtn.classList.contains('on')) { if (await saveMark(false)) app.toast('取消定稿'); return; }
        va.pause(); vb?.pause();
        $('.vd-notepop', body)?.remove();
        const inp = h('input', { placeholder: '这一版改了什么、为什么定这版（可以不写）', maxlength: 200 });
        const done = async () => { if (await saveMark(true, inp.value.trim())) { pop.remove(); app.toast('标成定稿了：项目首页和交付包里会排在最前', 'ok'); body.focus(); } };
        inp.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); done(); } if (e.key === 'Escape') { pop.remove(); body.focus(); } });
        const pop = h('div', { class: 'vd-notepop' }, h('b', {}, '★ 定稿这一版'), h('span', { class: 'vd-np-f' }, base(pane.path)), inp,
          h('div', { class: 'vd-np-a' }, h('button', { onclick: () => { pop.remove(); body.focus(); } }, '取消'), h('button', { class: 'vd-send', onclick: done }, '定稿 ↵')));
        body.append(pop); setTimeout(() => inp.focus(), 20);
      };
      const step = n => { va.pause(); vb?.pause(); va.currentTime = Math.max(0, va.currentTime + n / fps()); };
      film.addEventListener('pointerdown', e => {
        const seek = ev => { const r = film.getBoundingClientRect(); va.currentTime = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)) * (va.duration || 0); };
        seek(e); film.setPointerCapture(e.pointerId);
        film.onpointermove = seek; film.onpointerup = () => { film.onpointermove = hover; };
      });
      const hover = e => { const r = film.getBoundingClientRect(); const x = (e.clientX - r.left) / r.width; const tip = $('.vd-tip', film); tip.style.left = x * 100 + '%'; tip.textContent = tc(x * (va.duration || 0)); };
      film.onpointermove = hover;
      if (wipe) wipe.addEventListener('pointerdown', e => {
        e.stopPropagation(); wipe.setPointerCapture(e.pointerId);
        wipe.onpointermove = ev => { const r = stage.getBoundingClientRect(); const x = Math.min(98, Math.max(2, (ev.clientX - r.left) / r.width * 100)); wipe.style.left = x + '%'; vb.style.clipPath = `inset(0 0 0 ${x}%)`; pane.wipe = x; };
        wipe.onpointerup = () => { wipe.onpointermove = null; save(); };
      });
      wipe?.addEventListener('dblclick', () => { wipe.style.left = '50%'; vb.style.clipPath = 'inset(0 0 0 50%)'; pane.wipe = 50; });
      body.addEventListener('keydown', e => {
        if (/INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) return;
        if (e.key === ' ') { play.onclick(); e.preventDefault(); }
        else if (e.key === 'ArrowLeft') { step(e.shiftKey ? -10 : -1); e.preventDefault(); }
        else if (e.key === 'ArrowRight') { step(e.shiftKey ? 10 : 1); e.preventDefault(); }
        else if (e.key === 'm' || e.key === 'M') markBtn.onclick();
        else if (e.key === 'i' || e.key === 'I') setA();
        else if (e.key === 'o' || e.key === 'O') setB();
        else if (e.key === 's' && !e.metaKey) starBtn.onclick();
        else if (e.key === 'p' || e.key === 'P') pinBtn.onclick();
        else if (e.key === 'Enter') sendBtn.onclick();
      });
      stage.addEventListener('click', e => { if (!layer.classList.contains('marking') && !e.target.closest('.vd-wipe, .vd-mode')) { body.focus(); play.onclick(); } });
      drawAB();
      app.api('/api/ws/info?path=' + encodeURIComponent(pane.path)).then(i => { info = i || info; hud(); }).catch(() => {});
      // 卷帘：默认配同目录里最近的另一个视频（多半是上一版）
      const setCompare = path => {
        const np = { ...pane, compare: path || undefined, wipe: 50 };
        if (!path) delete np.compare;
        const w = W();
        if (w?.panes[ctx.id]) { w.panes[ctx.id] = np; render(); save(); return; }
        inst.dispose?.(); Viewers.mount(np, body, ctx);
      };
      const pickCompare = async () => {
        let vids = [];
        try { vids = (await app.api('/api/ws/dir?path=' + encodeURIComponent(dirOf(pane.path)))).items.filter(f => f.kind === 'video' && f.path !== pane.path).sort((a, b) => b.mtime - a.mtime); } catch (e) {}
        if (!vids.length) { app.toast('同一个文件夹里没有别的版本可以对比'); return; }
        if (!vb) return setCompare(vids[0].path);
        // 已经在对比：换一个
        const i = vids.findIndex(f => f.path === pane.compare);
        setCompare(vids[(i + 1) % vids.length].path);
      };
      if (vb) $('button.on', modeSeg).title = '再点换一个版本对比';
      // 文件夹里有变化时：只有这个视频文件本身变了（大小不同）才重新加载。
      // 以前同目录任何文件一变（比如渲染时不停往同一个文件夹写帧）就换地址整段重新缓冲，内存里堆一份份新的媒体缓存
      const headSize = () => fetch(raw(pane.path), { method: 'HEAD', cache: 'no-store' }).then(r => r.ok ? r.headers.get('Content-Length') : null).catch(() => null);
      let lastSize = null;
      headSize().then(s => { if (lastSize === null) lastSize = s; });
      const reload = () => { const t = va.currentTime; va.src = raw(pane.path) + '&v=' + Date.now(); va.addEventListener('loadedmetadata', () => { try { va.currentTime = t; } catch (e) {} }, { once: true }); };
      inst.refresh = async () => {
        const s = await headSize();
        if (s !== null && lastSize !== null && s === lastSize) return;   // 是别的文件变了：这个视频不动
        lastSize = s;
        if (parked) { parked.src = null; return; }   // 收起来了：回到页面时按新文件重新加载
        reload();
      };
      // 格子离开页面（切到别的任务，格子收起来备用）超过 20 秒：记下播放位置，把缓冲还回去；回来时接着原位置
      let parked = null, offTicks = 0;
      const vids = [va, vb].filter(Boolean);
      const park = () => { parked = { t: va.currentTime, src: va.getAttribute('src'), bsrc: vb?.getAttribute('src') }; for (const v of vids) { v.pause(); v.removeAttribute('src'); v.load(); } };
      const unpark = () => {
        const p = parked; parked = null;
        if (vb && p.bsrc) vb.src = p.bsrc;
        if (!p.src) return reload();   // 收起来期间文件变了
        va.src = p.src;
        va.addEventListener('loadedmetadata', () => { try { va.currentTime = p.t; if (vb) vb.currentTime = p.t; } catch (e) {} }, { once: true });
      };
      const parkTimer = setInterval(() => {
        if (body.isConnected) { offTicks = 0; if (parked) unpark(); return; }
        if (!parked && ++offTicks >= 2) park();
      }, 10000);
      // 回到页面的那一刻就恢复（不等下一轮定时器，免得切回来看到几秒空白）
      const parkIO = new IntersectionObserver(es => { if (parked && es.some(e => e.isIntersecting)) { offTicks = 0; unpark(); } });
      parkIO.observe(stage);
      inst.dispose = () => { clearInterval(parkTimer); parkIO.disconnect(); for (const v of vids) { v.pause(); v.removeAttribute('src'); v.load(); } };
    },
  });

  /* ================= 图片（审图画布：多处标注、意见单、审图台 → review.js） ================= */
  register({
    id: 'image', name: '图片', icon: 'image', match: p => EXT.image.includes(ext(p)) ? 10 : 0,
    mount(body, pane, ctx, inst) { Review.inline(body, pane, ctx, inst); },
  });

  /* ================= 编辑器（Monaco = VS Code 的编辑器） ================= */
  let monacoP = null;
  function loadMonaco() {
    return monacoP || (monacoP = new Promise((ok, no) => {
      const s = h('script', { src: '/vendor/monaco/vs/loader.js' });
      s.onerror = no;
      s.onload = () => {
        window.MonacoEnvironment = { getWorkerUrl: () => '/vendor/monaco/vs/base/worker/workerMain.js' };
        window.require.config({ paths: { vs: '/vendor/monaco/vs' } });
        const main = () => window.require(['vs/editor/editor.main'], () => {
          const m = window.monaco;
          m.editor.defineTheme('agent-dark', { base: 'vs-dark', inherit: true, rules: [
            { token: 'comment', foreground: '5B6478', fontStyle: 'italic' }, { token: 'keyword', foreground: 'C4A1FF' },
            { token: 'string', foreground: '86EFAC' }, { token: 'number', foreground: 'FDBA74' }, { token: 'type', foreground: '67E8F9' }],
            colors: { 'editor.background': '#11141B', 'editor.lineHighlightBackground': '#181C2680', 'editorLineNumber.foreground': '#464E5F',
              'editorLineNumber.activeForeground': '#A7B0C2', 'editor.selectionBackground': '#2B3B66', 'editorCursor.foreground': '#F3F5FA',
              'minimap.background': '#0F1218', 'editorWidget.background': '#181C26', 'editorIndentGuide.background1': '#1E2330',
              'diffEditor.insertedTextBackground': '#34D39926', 'diffEditor.removedTextBackground': '#F8717126' } });
          m.editor.defineTheme('agent-light', { base: 'vs', inherit: true, rules: [], colors: { 'editor.background': '#FFFFFF', 'editor.lineHighlightBackground': '#F4F6FA' } });
          ok(m);
        }, no);
        window.require(['vs/nls.messages.zh-cn'], main, main);   // 先装中文界面（右键菜单、查找框等）
      };
      document.head.append(s);
    }));
  }
  const MONACO_LANG = { ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', py: 'python',
    md: 'markdown', markdown: 'markdown', json: 'json', jsonl: 'json', css: 'css', html: 'html', htm: 'html', sh: 'shell', swift: 'swift', yaml: 'yaml',
    yml: 'yaml', xml: 'xml', sql: 'sql', java: 'java', kt: 'kotlin', go: 'go', rs: 'rust', rb: 'ruby', c: 'c', h: 'c', cpp: 'cpp', toml: 'ini', ini: 'ini', srt: 'plaintext' };
  const themeName = () => document.documentElement.dataset.theme === 'light' ? 'agent-light' : 'agent-dark';

  /* Markdown 渲染（预览用） */
  function renderMd(text, doc, toc, wrap, path, onCheck) {
    const dir = dirOf(path);
    text = text.replace(/^---\n[\s\S]*?\n---\n/, '').replace(/!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g, (_, f) => `![](${encodeURI(f)})`);
    // 加上 file: 协议：DOMPurify 默认会把 file:/// 链接的地址删掉，点了没反应
    doc.innerHTML = DOMPurify.sanitize(marked.parse(text, { gfm: true, breaks: false }), { ALLOWED_URI_REGEXP: /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|file):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i });
    // 文件名里有单独的 %（比如「50%.png」）时 decodeURI 会抛错，以前整段预览就白了：解不开就按原样用
    const unesc = s => { try { return decodeURI(s); } catch (e) { return s; } };
    const resolve = src => { if (/^(https?:|data:|\/fs\/)/.test(src)) return null; const p = src.startsWith('/') ? unesc(src) : dir + '/' + unesc(src); return p.replace(/\/\.\//g, '/'); };
    for (const im of $$('img', doc)) { const p = resolve(im.getAttribute('src') || ''); if (p) im.src = raw(p); }
    for (const a of $$('a', doc)) {
      const href = a.getAttribute('href') || '';
      if (/^https?:/.test(href)) a.onclick = e => { e.preventDefault(); native('openURL', { url: href }); };
      else if (href && !href.startsWith('#')) { const p = resolve(href.replace(/^file:\/\//, '')); a.onclick = e => { e.preventDefault(); if (p) app.openFile(p); }; }
    }
    for (const c of $$('pre code', doc)) try { hljs.highlightElement(c); } catch (e) {}
    $$('input[type=checkbox]', doc).forEach((cb, i) => { cb.disabled = !onCheck; if (onCheck) cb.onchange = () => onCheck(i, cb.checked); });
    if (toc) {
      const heads = $$('h1, h2, h3', doc);
      toc.replaceChildren(...heads.map((hd, i) => { hd.id = 'h' + i; return h('a', { class: 'lv' + hd.tagName[1], onclick: () => hd.scrollIntoView({ behavior: 'smooth', block: 'start' }) }, hd.textContent); }));
      wrap?.classList.toggle('no-toc', heads.length < 4);
    }
  }
  const toggleCheck = (text, i, on) => { let n = -1; return text.replace(/^(\s*[-*] \[)([ xX])(\])/gm, (m, a, x, b) => (++n === i ? a + (on ? 'x' : ' ') + b : m)); };

  /* 所见即所得的文档编辑器（Vditor）：不看 Markdown 符号，像写普通文档一样改 */
  let vdP = null;
  const loadVditor = () => vdP || (vdP = new Promise((ok, no) => {
    if (window.Vditor) return ok(window.Vditor);
    document.head.append(h('link', { rel: 'stylesheet', href: '/vendor/vditor/dist/index.css' }));
    const d = window.define; window.define = undefined;   // 别让 Monaco 的加载器把它当模块收走
    const sc = h('script', { src: '/vendor/vditor/dist/index.min.js' });
    sc.onload = () => { window.define = d; ok(window.Vditor); };
    sc.onerror = e => { window.define = d; no(e); };
    document.head.append(sc);
  }));

  /* 通用编辑器：代码、文本、Markdown（Markdown：阅读 / 编辑（所见即所得）/ 源码） */
  function editorMount(body, pane, ctx, inst) {
    const isMd = /\.(md|markdown)$/i.test(pane.path);
    // 文档打开先是「阅读」（排好版、能勾待办），要改再点「编辑」；不沿用上次停在的模式   // preview 阅读 | rich 编辑 | split 源码 | edit（代码）
    let mode = isMd ? 'preview' : 'edit';
    let vd = null, vdReady = false, ignoreInput = false;
    const vdHost = h('div', { class: 'vd-host' });
    const status = h('span', { class: 'ed-status' }, '读取中…');
    const bar = h('div', { class: 'code-bar' });
    const host = h('div', { class: 'ed-host' });
    const doc = h('article', { class: 'md' }), toc = h('nav', { class: 'md-toc' });
    const prev = h('div', { class: 'md-wrap' }, toc, doc);
    const area = h('div', { class: 'ed-area' }, host, vdHost, prev);
    const conflict = h('div', { class: 'ed-conflict hide' });
    body.replaceChildren(bar, conflict, area);
    let file = null, editor = null, diffEd = null, model = null, dirty = false, saving = false, timer = null, autoSave = pane.autoSave !== false, original = null, showDiff = false;

    const setStatus = () => {
      status.textContent = !file ? '读取中…' : file.truncated ? '文件太大，只读' : saving ? '保存中…' : dirty ? '● 没保存' : '已保存';
      status.className = 'ed-status' + (dirty ? ' dirty' : '');
      ctx.frame.classList.toggle('dirty', dirty);
    };
    const current = () => mode === 'rich' && vdReady ? vd.getValue() : model ? model.getValue() : file.text;
    const preview = () => { if (mode === 'preview' || mode === 'split') renderMd(mode === 'split' && model ? model.getValue() : (dirty ? current() : file.text), doc, toc, prev, pane.path, mode === 'preview' && !file.truncated ? checkbox : null); };
    const checkbox = async (i, on) => { if (file.truncated) return app.toast('文件太大，只显示了前一部分，不能在这里勾选', 'err'); const next = toggleCheck(file.text, i, on); await write(next); };
    const write = async (text, force) => {
      saving = true; setStatus();
      let r;
      try { r = await app.api('/api/ws/write', { path: pane.path, text, mtime: force ? null : file.mtime }); } catch (e) { r = { ok: false, error: e.message }; }
      saving = false;
      if (r.ok) { file.text = text; file.mtime = r.mtime; dirty = mode === 'rich' ? inst._typedAfter === true : model ? model.getValue() !== text : false; inst._typedAfter = false; hideConflict(); }
      else if (r.conflict) showConflict(text);
      else app.toast('保存失败：' + r.error, 'err');
      setStatus();
      return r.ok;
    };
    const save = () => {
      clearTimeout(timer);
      if (saving) { timer = setTimeout(save, 600); return; }
      if (!dirty || file.truncated) return;
      if (mode === 'rich' && vdReady) { inst._typedAfter = false; return write(vd.getValue()); }
      if (model) return write(model.getValue());
    };
    const showConflict = mine => {
      conflict.classList.remove('hide');
      conflict.replaceChildren(h('span', {}, '这个文件刚被别人（多半是 Agent）改过了'),
        h('button', { class: 'btn', onclick: async () => { await reload(true); } }, '用文件里的'),
        h('button', { class: 'btn', onclick: async () => { await write(mine ?? current(), true); } }, '用我的覆盖'));
    };
    const hideConflict = () => conflict.classList.add('hide');
    const layout = () => {
      area.className = 'ed-area m-' + mode;
      bar.replaceChildren(status,
        isMd ? h('div', { class: 'seg' }, ...[['preview', '阅读', '排好版的样子，待办可以直接勾'], ['rich', '✎ 编辑', '像写普通文档一样直接改，看不到格式符号'], ['split', '源码', '左边 Markdown 原文、右边效果（给熟悉格式的人）']].map(([k, n, tip]) =>
          h('button', { class: mode === k ? 'on' : '', title: tip, onclick: () => switchMode(k) }, n))) : null,
        original != null ? h('button', { class: showDiff ? 'on' : '', title: '和上次提交（git）左右对比', onclick: () => { showDiff = !showDiff; buildEditor(); layout(); } }, '对比改动') : null,
        h('label', { class: 'ed-auto', title: '停手 1 秒自动保存（⌘S 立刻保存）' }, h('input', { type: 'checkbox', checked: autoSave, onchange: e => { autoSave = e.target.checked; pane.autoSave = autoSave; } }), '自动保存'),
        h('button', { title: '把选中的行（没选就是整个文件）填进当前任务的 Agent 输入框', onclick: e => sendSel(e.currentTarget) }, '发给 Agent'),
        h('button', { onclick: () => native('openExternal', { path: pane.path }) }, '用默认应用打开'));
      requestAnimationFrame(() => (diffEd || editor)?.layout());
    };
    // 切换阅读 / 编辑 / 源码：把正在改的内容带过去
    const switchMode = async k => {
      if (k === mode) return;
      const text = current();
      if (mode === 'rich' && model && vdReady) { ignoreInput = true; model.setValue(text); ignoreInput = false; }
      mode = k; pane.mdMode = k;
      layout();
      if (k === 'rich') await ensureRich(text);
      else { await ensureEditor(); if (model && model.getValue() !== text) model.setValue(text); }
      preview(); editor?.layout();
    };
    const ensureRich = async text => {
      if (vd) { if (vdReady && vd.getValue() !== text) { ignoreInput = true; vd.setValue(text, true); ignoreInput = false; } return; }
      const V = await loadVditor();
      const dark = document.documentElement.dataset.theme !== 'light';
      vd = new V(vdHost, {
        cdn: '/vendor/vditor', mode: 'wysiwyg', lang: 'zh_CN', value: text, theme: dark ? 'dark' : 'classic', icon: 'ant', height: 'auto', minHeight: 300,
        cache: { enable: false }, counter: { enable: false }, placeholder: '直接在这里写…', tab: '  ',
        toolbar: ['headings', 'bold', 'italic', 'strike', '|', 'list', 'ordered-list', 'check', 'quote', 'line', '|', 'table', 'code', 'inline-code', 'link', '|', 'undo', 'redo'],
        toolbarConfig: { pin: true },
        preview: { theme: { current: dark ? 'dark' : 'light', path: '/vendor/vditor/dist/css/content-theme' }, hljs: { style: dark ? 'github-dark' : 'github', lineNumber: false },
          // linkBase 里的目录要编码：路径里有 & # + 空格时不编码会被截断或变样。
          // 结尾的 / 必须留在编码外面：Vditor 的 lute 见 linkBase 不以 / 结尾会自己补一个，保存时只剥掉 linkBase 本身，
          // 多出来的 / 会把 ![](img.png) 悄悄写回成 ![](/img.png)（用 lute.min.js 实测过往返）
          markdown: { linkBase: '/fs/raw?path=' + encodeURIComponent(dirOf(pane.path)) + '/', toc: false, mark: true, autoSpace: false, fixTermTypo: false } },
        input: () => {
          if (ignoreInput || !vdReady) return;
          dirty = true; if (saving) inst._typedAfter = true; setStatus();
          if (autoSave) { clearTimeout(timer); timer = setTimeout(save, 1000); }
        },
        blur: () => { if (autoSave && dirty) save(); },
        after: () => { vdReady = true; },
      });
    };
    const sendSel = from => {
      const sel = editor?.getSelection();
      let ref = '@' + pane.path;
      if (sel && !sel.isEmpty()) ref += sel.startLineNumber === sel.endLineNumber ? ` 第${sel.startLineNumber}行` : ` 第${sel.startLineNumber}-${sel.endLineNumber}行`;
      app.sendToTerminal(ref + ' ', null, from);
    };
    const ensureEditor = async () => { if (mode === 'preview' || mode === 'rich' || editor || diffEd) return; await buildEditor(); };
    const buildEditor = async () => {
      if (mode === 'preview' || mode === 'rich') return;
      const m = await loadMonaco();
      const view = editor?.saveViewState();
      editor?.dispose(); diffEd?.dispose(); editor = diffEd = null;
      host.replaceChildren();
      if (!model) {
        model = m.editor.createModel(file.text, MONACO_LANG[ext(pane.path)] || 'plaintext');
        model.onDidChangeContent(() => {
          if (ignoreInput) return;
          dirty = model.getValue() !== file.text; setStatus();
          if (mode === 'split') { clearTimeout(inst._pv); inst._pv = setTimeout(preview, 250); }
          if (autoSave && dirty) { clearTimeout(timer); timer = setTimeout(save, 1000); }
        });
      }
      const opts = { theme: themeName(), fontFamily: '"SF Mono", Menlo, "PingFang SC", monospace', fontSize: S.font || 13, lineHeight: Math.round((S.font || 13) * 1.62),
        minimap: { enabled: !isMd && host.clientWidth > 880, renderCharacters: false }, scrollBeyondLastLine: false, automaticLayout: true, smoothScrolling: true,
        wordWrap: isMd || /\.(txt|srt|vtt|log)$/i.test(pane.path) ? 'on' : 'off', renderWhitespace: 'selection', readOnly: !!file.truncated,
        padding: { top: 10 }, bracketPairColorization: { enabled: true }, unicodeHighlight: { ambiguousCharacters: false, invisibleCharacters: false },
        stickyScroll: { enabled: true }, cursorSmoothCaretAnimation: 'on', fixedOverflowWidgets: true };
      if (showDiff && original != null) {
        diffEd = m.editor.createDiffEditor(host, { ...opts, renderSideBySide: host.clientWidth > 700, originalEditable: false });
        inst._orig?.dispose();
        inst._orig = m.editor.createModel(original, model.getLanguageId());
        diffEd.setModel({ original: inst._orig, modified: model });
        editor = diffEd.getModifiedEditor();
      } else {
        editor = m.editor.create(host, { ...opts, model });
        if (view) editor.restoreViewState(view);
      }
      editor.onDidLayoutChange(l => { const on = !isMd && l.width > 880; if (editor.getOption(m.editor.EditorOption.minimap).enabled !== on) editor.updateOptions({ minimap: { enabled: on } }); });
      editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyS, save);
      editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.Enter, () => sendSel(host));
      editor.onDidBlurEditorText(() => { if (autoSave && dirty) save(); });
    };
    const reload = async (force) => {
      let r;
      try { r = await app.api('/api/ws/text?path=' + encodeURIComponent(pane.path)); } catch (e) {
        status.textContent = '打不开';
        // 别让整块空着：说清楚为什么打不开，给个在访达里看的办法
        const area = body.querySelector('.ed-area');
        if (area) area.replaceChildren(h('div', { class: 'ed-cant' }, h('b', {}, '这个文件在工作台里打不开'),
          h('span', {}, /^\/Users\/[^/]+\/\.(claude|codex|gemini)\//.test(pane.path) ? '它在 Agent 自己的设置文件夹里，工作台不读这里的文件（防止误改配置）。' : '可能已经被移走或删掉了，或者不在工作台能读的文件夹里。'),
          h('code', {}, pane.path.replace(/^\/Users\/[^/]+/, '~')),
          h('button', { class: 'btn ghost', onclick: () => native('reveal', { path: pane.path }) }, '在访达里显示')));
        return;
      }
      if (file && r.mtime === file.mtime && !force) return;
      if (dirty && !force) { showConflict(); return; }
      file = r; dirty = false; hideConflict();
      if (model && model.getValue() !== r.text) { const v = editor?.saveViewState(); ignoreInput = true; model.setValue(r.text); ignoreInput = false; dirty = false; if (v) editor.restoreViewState(v); }
      if (vdReady && mode === 'rich') { ignoreInput = true; vd.setValue(r.text, true); ignoreInput = false; }
      setStatus(); preview();
    };
    (async () => {
      await reload(true);
      if (!file) return;   // 文件打不开（被删了 / 没权限）：上面已经显示「打不开」
      if (!isMd) { try { original = (await app.api('/api/ws/git-original?path=' + encodeURIComponent(pane.path))).text; } catch (e) {} }
      layout(); await ensureEditor(); if (mode === 'rich') await ensureRich(file.text); preview(); setStatus();
    })();
    inst.refresh = () => reload(false);
    inst.save = save;
    inst.dispose = () => { if (dirty) save(); editor?.dispose(); diffEd?.dispose(); model?.dispose(); inst._orig?.dispose(); try { vd?.destroy(); } catch (e) {} };
  }
  register({ id: 'markdown', name: '文档', icon: 'doc', match: p => EXT.markdown.includes(ext(p)) ? 10 : 0, mount: editorMount });
  register({ id: 'code', name: '代码', icon: 'code', match: p => EXT.code.includes(ext(p)) ? 5 : 0, mount: editorMount });
  register({ id: 'text', name: '文本', icon: 'text', match: () => 1, mount: editorMount });

  /* ================= 网页（本机 HTML / 正在跑的本机服务） ================= */
  register({
    id: 'web', name: '网页', icon: 'web', match: p => EXT.web.includes(ext(p)) ? 10 : 0,
    mount(body, pane, ctx, inst) {
      const url = h('input', { class: 'w-url', spellcheck: 'false', placeholder: '输入网址、端口号（如 3000）或本机 .html 路径，回车', value: pane.url || (pane.path && EXT.web.includes(ext(pane.path)) ? pane.path : '') });
      const frame = h('iframe', { class: 'w-frame', sandbox: 'allow-scripts allow-forms allow-popups' + (pane.url ? ' allow-same-origin' : ''), referrerpolicy: 'no-referrer' });
      const ports = h('div', { class: 'w-ports' });
      const go = () => {
        const v = url.value.trim();
        if (!v) { frame.removeAttribute('src'); frame.classList.add('hide'); ports.classList.remove('hide'); return; }
        frame.classList.remove('hide'); ports.classList.add('hide');
        if (/^\d+$/.test(v)) url.value = 'http://127.0.0.1:' + v;
        if (/^https?:/.test(url.value)) frame.src = url.value;
        else { const lp = url.value; app.api('/api/ws/webbase?path=' + encodeURIComponent(lp)).then(r => r?.url || raw(lp)).catch(() => raw(lp)).then(u => { if (url.value === lp) frame.src = u; }); }   // 先拿到签名地址再一次性加载（相对路径的 css / 图片能用；不多留一条浏览历史）
      };
      url.addEventListener('keydown', e => { if (e.key === 'Enter') { const w = W(); const p = w?.panes[ctx.id] || pane; const v = url.value.trim(); if (/^(https?:|\d+$)/.test(v)) { p.url = /^\d+$/.test(v) ? 'http://127.0.0.1:' + v : v; delete p.path; } else { p.path = v; p.url = ''; } save(); render(); } });
      body.replaceChildren(h('div', { class: 'w-bar' },
        h('button', { title: '刷新', onclick: () => { try { frame.contentWindow.location.reload(); } catch (e) { frame.src = frame.src; } } }, '↻'), url,
        h('button', { title: '在浏览器打开', onclick: () => { const v = url.value; if (/^https?:/.test(v)) native('openURL', { url: v }); else native('openExternal', { path: v }); } }, '↗')), ports, frame);
      // 没指定地址：列出这个项目正在跑的本机服务
      const scan = async () => {
        let list = [];
        const mine = p => !/^\d+\.\d+\.\d+$/.test(p.command || '') && !/^(claude|codex|agy|Python|AgentBar|ChatCut|rapportd|ControlCe|Google|Electron|cmux)/i.test(p.command || '');
        try { list = (await app.api('/api/ws/ports?project=' + encodeURIComponent(S.project))).ports.filter(mine); } catch (e) {}
        let all = [];
        if (!list.length) try { all = (await app.api('/api/ws/ports')).ports.filter(mine); } catch (e) {}
        const htmls = (S.pinfo[S.project]?.recent || []).filter(f => /\.html?$/i.test(f.name)).slice(0, 6);
        ports.replaceChildren(h('div', { class: 'empty-title' }, list.length ? '这个项目正在跑的服务' : '这个项目现在没有在跑的服务'),
          ...list.map(p => h('button', { class: 'resume', onclick: () => { url.value = 'http://127.0.0.1:' + p.port; url.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); } }, h('b', {}, ':' + p.port), h('span', {}, p.command), h('em', {}, base(p.cwd)))),
          htmls.length ? h('div', { class: 'sec' }, '项目里的网页文件') : null,
          ...htmls.map(f => h('button', { class: 'resume', onclick: () => { url.value = f.path; url.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); } }, h('b', {}, icon('web')), h('span', {}, f.name), h('em', {}, ago(f.mtime)))),
          all.length ? h('div', { class: 'sec' }, '本机其他服务') : null,
          ...all.slice(0, 8).map(p => h('button', { class: 'resume', onclick: () => { url.value = 'http://127.0.0.1:' + p.port; url.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); } }, h('b', {}, ':' + p.port), h('span', {}, p.command), h('em', {}, base(p.cwd)))));
      };
      if (!url.value) scan();
      go();
      inst.refresh = () => { if (frame.src && !/^https?:/.test(url.value)) frame.src = raw(url.value) + '&v=' + Date.now(); };
      if (pane.path) inst.pane = { ...pane };
    },
  });

  /* ================= 表格（xlsx / csv） ================= */
  let xlsxLoading = null;
  const loadXlsx = () => xlsxLoading || (xlsxLoading = new Promise((ok, no) => { if (window.XLSX) return ok(); const d = window.define; window.define = undefined; const s = h('script', { src: '/vendor/xlsx.js' }); s.onload = () => { window.define = d; ok(); }; s.onerror = e => { window.define = d; no(e); }; document.head.append(s); }));
  register({
    id: 'table', name: '表格', icon: 'table', match: p => EXT.table.includes(ext(p)) ? 10 : 0,
    mount(body, pane, ctx, inst) {
      const grid = h('div', { class: 'tb-grid' });
      const tabs = h('div', { class: 'tb-tabs' });
      const info = h('div', { class: 'tb-info' });
      body.replaceChildren(info, grid, tabs);
      let wb = null, sheet = pane.sheet;
      const col = i => { let s = ''; i++; while (i) { s = String.fromCharCode(65 + (i - 1) % 26) + s; i = Math.floor((i - 1) / 26); } return s; };
      const drawSheet = () => {
        const name = sheet && wb.SheetNames.includes(sheet) ? sheet : wb.SheetNames[0];
        sheet = name;
        const all = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: false, defval: '' });
        let rows = all.slice(0, pane._rows || 300);
        const ncol = Math.min(60, Math.max(0, ...rows.map(r => r.length)));
        const t = h('table', {});
        t.append(h('tr', {}, h('th', { class: 'rn' }), ...Array.from({ length: ncol }, (_, i) => h('th', {}, col(i)))));
        rows.forEach((r, ri) => t.append(h('tr', {}, h('td', { class: 'rn' }, ri + 1), ...Array.from({ length: ncol }, (_, ci) => {
          const v = r[ci] ?? '';
          const num = v !== '' && !isNaN(String(v).replace(/[,%−-]/g, ''));
          return h('td', { class: (num ? 'num' : '') + (/^[−-]\d/.test(v) ? ' neg' : ''), title: String(v).length > 30 ? v : null,
            onclick: () => { info.textContent = `${name}!${col(ci)}${ri + 1}：${v}`; info.dataset.ref = `${name}!${col(ci)}${ri + 1}`; info.dataset.val = v; } }, v);
        }))));
        grid.replaceChildren(t, all.length > rows.length ? h('button', { class: 'tb-more', onclick: () => { pane._rows = (pane._rows || 300) + 1000; drawSheet(); } }, `还有 ${all.length - rows.length} 行，点这里多显示 1000 行`) : null);
        tabs.replaceChildren(...wb.SheetNames.map(n => h('button', { class: n === name ? 'on' : '', onclick: () => { sheet = n; pane.sheet = n; save(); drawSheet(); } }, n)));
      };
      info.addEventListener('dblclick', () => { if (info.dataset.ref) app.sendToTerminal(`@${pane.path} ${info.dataset.ref}（${info.dataset.val}）`, null, info); });
      info.title = '双击把这个格子发给 Agent';
      const load = async () => {
        info.textContent = '读取中…';
        try {
          await loadXlsx();
          const res = await fetch(raw(pane.path) + '&v=' + Date.now());
          if (!res.ok) throw new Error(res.status === 404 ? '文件不在了，或不在工作台能读的文件夹里' : '读取失败（' + res.status + '）');   // 以前把报错内容当成表格画出来
          const buf = await res.arrayBuffer();
          // csv / tsv 是纯文字：按 UTF-8 解码成字符串再交给表格库（直接给字节它当成 Latin-1，中文全成乱码）。
          // 不是合法 UTF-8 的（Excel 存的 GBK 那种）退回按 GB18030 解
          if (/\.(csv|tsv)$/i.test(pane.path)) {
            let txt;
            try { txt = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch (e) { txt = new TextDecoder('gb18030').decode(buf); }
            wb = XLSX.read(txt.replace(/^\uFEFF/, ''), { type: 'string', dense: true, ...(/\.tsv$/i.test(pane.path) ? { FS: '\t' } : {}) });
          } else wb = XLSX.read(buf, { type: 'array', dense: true });
          info.textContent = `${wb.SheetNames.length} 个工作表 · 点格子看内容，双击这里发给 Agent`;
          drawSheet();
        } catch (e) { info.textContent = '读不了这个表格：' + e.message; }
      };
      inst.refresh = load;
      load();
    },
  });

  /* ================= 音频 / PDF ================= */
  register({
    id: 'audio', name: '音频', icon: 'audio', match: p => EXT.audio.includes(ext(p)) ? 10 : 0,
    mount(body, pane) {
      const a = h('audio', { src: raw(pane.path), controls: true, preload: 'metadata' });
      body.replaceChildren(h('div', { class: 'au' }, h('div', { class: 'au-name' }, base(pane.path)), a,
        h('button', { onclick: () => app.sendToTerminal(`@${pane.path} ${tc(a.currentTime)} `) }, '把当前时间发给 Agent')));
    },
  });
  register({
    id: 'pdf', name: 'PDF', icon: 'pdf', match: p => EXT.pdf.includes(ext(p)) ? 10 : 0,
    mount(body, pane, ctx, inst) {
      const f = h('iframe', { class: 'w-frame', src: raw(pane.path) });
      body.replaceChildren(f);
      inst.refresh = () => { f.src = raw(pane.path) + '&v=' + Date.now(); };
    },
  });

  /* ================= 对话编排：一个对话派出去的子任务（放在终端旁边） ================= */
  register({
    id: 'orch', name: '子任务', icon: 'gallery', match: () => 0,
    mount(body, pane, ctx, inst) {
      const AGM = { 'claude-sub': 'claude', codex: 'codex', gemini: 'gemini', chatcut: 'chatcut', grok: 'grok', 'grok-auto': 'grok' };
      const STX = { running: ['run', '在跑'], completed: ['done', '完成'], failed: ['fail', '出错'], unknown: ['idle', '不明'], interrupted: ['fail', '打断'] };
      const open = new Set();
      const head = h('div', { class: 'or-head' });
      const list = h('div', { class: 'or-list' });
      body.replaceChildren(head, list);
      const hm = t => t ? new Date(t * 1000).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) : '';
      const draw = async () => {
        let d;
        try { d = await app.api('/api/tasks/' + encodeURIComponent(pane.task)); } catch (e) { list.replaceChildren(h('div', { class: 'v-err' }, '读不到这个对话')); return; }
        const kids = (d.children || []).slice().sort((a, b) => (b.t0 || 0) - (a.t0 || 0));
        const run = kids.filter(k => k.status === 'running').length, fail = kids.filter(k => k.status === 'failed').length;
        head.replaceChildren(h('b', {}, `${kids.length} 个子任务`), run ? h('span', { class: 'ph-live run' }, `${run} 在跑`) : null, fail ? h('span', { class: 'ph-live fail' }, `${fail} 出错`) : null,
          h('span', { class: 'or-tok' }, d.tokens ? fmtTok(d.tokens) + ' token' : ''),
          h('button', { class: 'btn ghost', onclick: () => openOrch(pane.task) }, '大屏里看 ⌘2'));
        const st = list.scrollTop;
        const rounds = new Map();
        for (const k of kids) { const r = k.round || 0; if (!rounds.has(r)) rounds.set(r, []); rounds.get(r).push(k); }
        const rText = r => String((d.rounds || [])[r - 1]?.[1] || '').replace(/<\/?pasted_content[^>]*>/g, '').replace(/\[Image[^\]]*\]/g, '[图]').trim();
        list.replaceChildren(...[...rounds.entries()].flatMap(([r, ks]) => [
          h('div', { class: 'or-round' }, r ? `第 ${r} 轮` : '其他', rText(r) ? h('span', {}, '你说：' + rText(r).slice(0, 40)) : null),
          ...ks.map(k => {
            const [c, txt] = STX[k.status] || ['idle', k.status];
            const a = AGM[k.agent] || 'claude';
            const row = h('div', { class: 'or-kid ' + c + (open.has(k.id) ? ' open' : ''), onclick: () => { open.has(k.id) ? open.delete(k.id) : open.add(k.id); draw(); } },
              logoImg(a, 'logo lg'),
              h('div', { class: 'or-b' },
                h('div', { class: 'or-1' }, h('span', { class: 'or-t' }, k.title), h('span', { class: 'ph-live ' + c }, txt)),
                k.outcome ? h('div', { class: 'or-out' }, k.outcome) : null,
                h('div', { class: 'or-meta' }, [AGENTS[a]?.name, hm(k.t0), k.tokens ? fmtTok(k.tokens) + ' token' : '', k.steps_n ? k.steps_n + ' 步' : ''].filter(Boolean).join(' · ')),
                open.has(k.id) ? h('div', { class: 'or-steps' }, ...(k.steps || []).filter(x => x.kind !== 'mark').slice(-15).map(x => h('div', {}, h('em', {}, hm(x.t)), h('span', {}, x.text)))) : null));
            return row;
          })]));
        list.scrollTop = st;
      };
      inst.refresh = draw;
      draw();
      const timer = setInterval(() => { if (body.isConnected && !document.hidden) draw(); }, 6000);
      inst.dispose = () => clearInterval(timer);
    },
  });

  /* ================= 任务页：对话（不看命令行，只看每轮说了什么、结论、派了谁） ================= */
  const hmT = t => t ? new Date(t * 1000).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) : '';
  const cleanTxt = x => String(x || '').replace(/<\/?pasted_content[^>]*>/g, '').replace(/\[Image[^\]]*\]/g, '[图]').trim();
  register({
    id: 'convo', name: '对话', icon: 'doc', match: () => 0,
    mount(body, pane, ctx, inst) { Chat.mount(body, pane, ctx, inst); },   // 和总调度对话页同一套样子（chat.js）
  });

  /* ================= 任务页：产出舞台（还没打开具体文件时） ================= */
  register({
    id: 'taskstage', name: '本任务产出', icon: 'video', match: () => 0,
    mount(body, pane, ctx, inst) {
      const draw = async () => {
        const t = TM.get(pane.task);
        if (t?.tg && !TaskPage.cache[t.tg]) await TaskPage.load(t);
        // 默认打开哪个：这个任务自己写 / 改的 > 只在对话里提到的；本项目里的 > 别处的；同样的按时间最新。不特意先挑视频
        const show = ['video', 'image', 'doc', 'audio', 'pdf', 'table'];
        const score = f => (f.kind === 'mention' ? 0 : 4) + (f.path.startsWith(S.project + '/') ? 2 : 0) + (show.includes(Viewers.kindOf(f.path)) ? 1 : 0);
        const outs = TaskPage.outputs(t).filter(f => show.includes(Viewers.kindOf(f.path)) || Viewers.kindOf(f.path) === 'code');
        const pick = outs.slice().sort((a, b) => score(b) - score(a) || b.t - a.t)[0];
        if (pick && body.isConnected) { openFile(pick.path, { pane: ctx.id, stay: true }); return; }
        body.replaceChildren(h('div', { class: 'cv-empty big' }, icon('video', 'ic xl'), h('b', {}, '还没有产出'), h('span', {}, '它做出视频、图片、文档后会直接显示在这里')));
      };
      inst.refresh = draw;
      draw();
      const timer = setInterval(() => { if (body.isConnected && !document.hidden && W()?.panes[ctx.id]?.viewer === 'taskstage') draw(); }, 10000);
      inst.dispose = () => clearInterval(timer);
    },
  });

  /* ================= 任务页：子任务 / 改动文件 ================= */
  register({
    id: 'taskpanel', name: '子任务 · 改动', icon: 'gallery', match: () => 0,
    mount(body, pane, ctx, inst) {
      const tabs = h('div', { class: 'tpn-tabs' });
      const box = h('div', { class: 'tpn-body' });
      body.replaceChildren(tabs, box);
      const open = new Set();
      const draw = async () => {
        const t = TM.get(pane.task);
        const d = t?.tg ? (await TaskPage.load(t)) || TaskPage.cache[t.tg] : null;
        const kids = (d?.children || []).slice().sort((a, b) => (b.t0 || 0) - (a.t0 || 0));
        const changed = TaskPage.outputs(t).filter(f => f.kind === 'write' || f.kind === 'edit');
        const tab = pane.tab || (kids.length ? 'kids' : 'files');
        tabs.replaceChildren(
          h('button', { class: tab === 'kids' ? 'on' : '', onclick: () => { pane.tab = 'kids'; draw(); save(); } }, '派出去的子任务', h('em', {}, kids.length)),
          h('button', { class: tab === 'files' ? 'on' : '', onclick: () => { pane.tab = 'files'; draw(); save(); } }, '改过的文件', h('em', {}, changed.length)),
          h('span', { class: 'tpn-sum' }, kids.length ? `子任务共 ${fmtTok(kids.reduce((n, k) => n + (k.tokens || 0), 0)) || 0} token` : ''));
        const st = box.scrollTop;
        if (tab === 'kids') {
          if (!kids.length) { box.replaceChildren(h('div', { class: 'cv-empty sm' }, d ? '还没派活给别的 Agent' : '它派给 Codex / Gemini / 子代理的活会列在这里')); return; }
          box.replaceChildren(...kids.map(k => {
            const a = { 'claude-sub': 'claude', codex: 'codex', gemini: 'gemini', chatcut: 'chatcut', grok: 'grok', grokbuild: 'grokbuild' }[k.agent] || 'claude';
            const c = { running: 'run', completed: 'done', failed: 'fail' }[k.status] || 'idle';
            return h('div', { class: 'or-kid ' + c + (open.has(k.id) ? ' open' : ''), onclick: () => { open.has(k.id) ? open.delete(k.id) : open.add(k.id); draw(); } },
              logoImg(a, 'logo lg'),
              h('div', { class: 'or-b' },
                h('div', { class: 'or-1' }, h('span', { class: 'or-t' }, cleanTxt(k.title), kidGuess(k)), h('span', { class: 'ph-live ' + c }, { run: '在跑', done: '完成', fail: '出错', idle: '不明' }[c])),
                k.outcome ? h('div', { class: 'or-out' }, '结论：' + cleanTxt(k.outcome)) : null,
                h('div', { class: 'or-meta' }, [`由 ${AGENTS[t?.agents?.[0]]?.name || 'Claude'} ${k.round ? '第 ' + k.round + ' 轮' : ''}派给 ${AGENTS[a]?.name}`, k.tokens ? fmtTok(k.tokens) + ' token' : '', k.steps_n ? k.steps_n + ' 步' : ''].filter(Boolean).join(' · ')),
                open.has(k.id) ? h('div', { class: 'or-steps' }, ...(k.steps || []).filter(x => x.kind !== 'mark').slice(-15).map(x => h('div', {}, h('em', {}, hmT(x.t)), h('span', {}, x.text)))) : null));
          }));
        } else {
          if (!changed.length) { box.replaceChildren(h('div', { class: 'cv-empty sm' }, '还没改过文件')); return; }
          box.replaceChildren(...changed.map(f => h('div', { class: 'tpn-file', title: f.path, onclick: () => openFile(f.path, { pane: TaskPage.stageId() }) },
            h('span', { class: 'tpn-k ' + f.kind }, f.kind === 'write' ? '新' : '改'), h('span', { class: 'f-ic' }, iconFor(f.path)),
            h('div', { class: 'tpn-fb' }, h('b', {}, base(f.path)), h('span', {}, relRoot(dirOf(f.path).replace(S.project + '/', '')))),
            logoImg({ 'claude-sub': 'claude' }[f.agent] || f.agent || 'claude', 'logo sm'), h('em', {}, ago(f.t)))));
        }
        box.scrollTop = st;
      };
      inst.refresh = draw;
      draw();
      const timer = setInterval(() => { if (body.isConnected && !document.hidden) draw(); }, 8000);
      inst.dispose = () => clearInterval(timer);
    },
  });

  /* ================= 外部插件（plugins 文件夹） ================= */
  let plugins = [];
  const loadPlugins = () => app.api('/api/ws/plugins').then(r => {
    plugins = r.plugins || [];
    for (const p of plugins) register({
      id: 'plugin:' + p.id, name: p.name, icon: 'plugin',
      match: path => (p.ext || []).includes(ext(path)) ? (p.priority || 20) : 0,
      mount(body, pane, ctx, inst) {
        const f = h('iframe', { class: 'w-frame', sandbox: 'allow-scripts', src: `/plugins/${encodeURIComponent(p.id)}/${p.entry || 'index.html'}` });
        const send = () => f.contentWindow?.postMessage({ type: 'open', path: pane.path, url: location.origin + raw(pane.path), name: base(pane.path) }, '*');
        f.onload = send;
        const onMsg = e => {
          if (e.source !== f.contentWindow) return;
          const m = e.data || {};
          // 插件是不可信代码：只许填一行纯文本，去掉所有控制字符（回车、ESC 序列等），不回车，要你自己看过再发
          if (m.type === 'sendToTerminal' && typeof m.text === 'string') {
            const text = m.text.slice(0, 4000).replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim();
            if (text) app.sendToTerminal(text);
          }
          if (m.type === 'openFile' && typeof m.path === 'string') app.openFile(m.path);
        };
        window.addEventListener('message', onMsg);
        inst.dispose = () => window.removeEventListener('message', onMsg);
        inst.refresh = send;
        body.replaceChildren(f);
      },
    });
  }).catch(() => {});

  return { setFont, saveFocused, setTheme, loadMonaco, themeName, loadPlugins, register, pick, mount, get: id => reg.get(id), kindOf, iconFor, fsChanged, list: () => [...reg.values()] };
})();
