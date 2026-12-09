/* Volvox · 工具箱（⌘4）：这台 Mac 上四位伙伴能用的 MCP、Skill 和命令行工具（只看，不改）
 * 方向 C「双层联动台」：顶部四张伙伴卡（点谁就只看她能用的）+ 左分类 / 中列表 / 右详情。
 * 数据来自后台 /api/ws/toolbox（toolbox.py 扫描；MCP 的密钥不会传过来）；页面开着时 15 秒刷新一次，切回窗口也刷新。
 */
'use strict';

const Toolbox = (() => {
  let root = null, data = null, timer = null, loading = false, lastLoad = 0;
  const st = { agent: '', cat: 'all', scope: 'all', status: '', q: '', sel: null, readme: {}, picked: new Set(), lastPick: null, busy: false };
  const AG = ['claude', 'codex', 'gemini', 'grokbuild'];
  const NAME = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', grokbuild: 'Grok' };
  const proj = () => (S.project && !isHub(S.project) ? S.project : '');
  const full = p => (String(p || '').startsWith('~') && data?.home ? data.home + String(p).slice(1) : String(p || ''));

  let again = false, cur = null;
  async function load(force) {
    if (loading) { if (force) { again = true; await cur; } return; }   // 正在取：改完配置要的「马上刷新」排在这次后面再取一遍，不能丢
    if (!force && Date.now() - lastLoad < 4000) return;
    loading = true;
    cur = (async () => {
      do {
        again = false;
        try { data = await api('/api/ws/toolbox?project=' + encodeURIComponent(proj())); lastLoad = Date.now(); paint(); }
        catch (e) { if (!data) root?.replaceChildren(h('div', { class: 'tbx-empty' }, '读不到工具箱：' + e.message)); }
      } while (again);
    })();
    try { await cur; } finally { loading = false; }
  }

  function items() {
    if (!data) return [];
    const statusTxt = { ok: '就绪', missing: '命令缺失', remote: '远程', off: '已关闭' };
    return [
      ...data.mcp.map(m => { const c = m.check;
        const tag = c?.state === 'checking' ? '检测中…' : c?.state === 'ok' ? `${(c.tools || []).length} 个工具` : c?.state === 'fail' ? '连不上' : (statusTxt[m.status] || m.status);
        return { t: 'mcp', id: 'mcp:' + m.name, name: m.name, sub: m.where || m.kind, scope: m.scope, agents: m.agents, isNew: m.new, bad: m.status === 'missing' || c?.state === 'fail', tag, raw: m }; }),
      // 某一家自己的命令行（claude / codex / agy / grok）只算那一家的，不算「四家都能用」；系统基础程序（后台 toolbox.py 的 cli_shared 说了算）单独打标
      ...data.clis.map(c => ({ t: 'cli', id: 'cli:' + c.name, name: c.name, sub: c.desc || c.path, scope: '全局', agents: c.agent ? [c.agent] : AG, isNew: c.new, kw: c.source || '',
        tag: c.shared ? '系统基础程序' : c.source + (c.version ? ' · ' + c.version : ''), tip: c.shared ? '系统基础程序：这台 Mac 上别的软件也在用，不能在这里删' : '', raw: c })),
      ...data.skills.map(s => ({ t: 'skill', id: 'skill:' + s.name, name: s.name, sub: s.desc || s.paths[0], scope: s.scope, agents: s.agents, isNew: s.new, tag: s.scope.startsWith('插件') ? s.scope : s.agents.length > 1 ? '通用' : s.scope, raw: s })),
    ];
  }
  function filtered() {
    const q = st.q.trim().toLowerCase();
    return items().filter(it => (!st.agent || it.agents.includes(st.agent)) && (st.cat === 'all' || it.t === st.cat)
      && (st.scope === 'all' || (st.scope === 'global' ? !String(it.scope).startsWith('项目') : String(it.scope).startsWith('项目')))
      && (!st.status || (st.status === 'new' ? it.isNew : it.bad))
      && (!q || (it.name + ' ' + it.sub + ' ' + it.tag + ' ' + (it.kw || '')).toLowerCase().includes(q)));
  }

  async function act(body, title, text, okText, danger) {
    if (title && !await ask(title, text || '', okText || '确定', !!danger, danger ? { safe: true } : undefined)) return;   // 删 / 卸 / 禁用：默认焦点在「取消」
    if (body.action === 'cli') toast(body.op === 'update' ? '正在更新，可能要一两分钟…' : '正在卸载…', 'ok');
    try { const r = await api('/api/ws/toolbox', { ...body, project: proj() }); toast(r.msg || '好了', 'ok'); }
    catch (e) { toast(e.message, 'err'); }
    await load(true);
  }
  function poll() {   // MCP 正在检测：隔一会儿再取一次结果
    clearTimeout(poll.t);
    if (S.mode === 'toolbox' && data?.mcp?.some(m => m.check?.state === 'checking')) poll.t = setTimeout(async () => { await load(true); poll(); }, 2500);
  }
  const tyIcon = t => h('span', { class: 'tbx-ty ' + t }, icon(t === 'mcp' ? 'plugin' : t === 'skill' ? 'doc' : 'term'));
  const who = list => h('span', { class: 'tbx-who' }, ...AG.map(a => { const im = logoImg(a, 'logo face'); im.title = NAME[a] + (list.includes(a) ? ' 能用' : ' 用不了'); if (!list.includes(a)) im.classList.add('off'); return im; }));
  const newTag = () => h('span', { class: 'tbx-new' }, 'NEW');

  /* ---------- 批量勾选 / 批量删除 ---------- */
  const ck = (on, fn, title) => h('button', { class: 'tbx-ck' + (on === 1 || on === true ? ' on' : on ? ' some' : ''), title, 'aria-pressed': on ? 'true' : 'false',
    onclick: e => { e.stopPropagation(); fn(e); } }, on === 1 || on === true ? icon('check') : on ? icon('minus') : null);
  // 不能在这里删的（系统基础程序、某家自己的命令行、插件 / 项目里的）没有方框，也进不了「全选」和 ⇧ 连选：原地放一把小锁，鼠标停上去说原因
  const canPick = it => !!plan(it).ok;
  const noCk = (it, size = 16) => { const ic = icon('lock'); ic.style.width = ic.style.height = '11px'; return h('span', { title: '不能在这里删：' + plan(it).why, style: { width: size + 'px', height: size + 'px', flex: 'none', display: 'inline-grid', placeItems: 'center', color: 'var(--ink-4)', opacity: '.7' } }, ic); };
  function pick(id, range, order) {
    if (range && st.lastPick && order) {   // ⇧：从上一次点的那项连到这一项
      const a = order.findIndex(x => x.id === st.lastPick), b = order.findIndex(x => x.id === id);
      if (a >= 0 && b >= 0) { const on = !st.picked.has(id); order.slice(Math.min(a, b), Math.max(a, b) + 1).filter(canPick).forEach(x => on ? st.picked.add(x.id) : st.picked.delete(x.id)); st.lastPick = id; return paint(); }
    }
    st.picked.has(id) ? st.picked.delete(id) : st.picked.add(id);
    st.lastPick = id; paint();
  }
  function pickAll(list) {
    list = list.filter(canPick);
    const all = list.every(x => st.picked.has(x.id));
    list.forEach(x => all ? st.picked.delete(x.id) : st.picked.add(x.id));
    paint();
  }
  // 一项能不能在这里删、删了会怎样
  function plan(it) {
    const r = it.raw;
    if (it.t === 'skill') return r.scopes.includes('全局') ? { ok: true } : { why: r.scopes.some(s => s.startsWith('插件')) ? '插件带的' : '只在项目里' };
    if (it.t === 'mcp') { const ags = AG.filter(a => r.state?.[a] === 'on' || r.state?.[a] === 'off'); return ags.length ? { ok: true, ags } : { why: '只在项目里配的' }; }
    if (r.shared) return { why: '系统基础程序，别的软件也在用' };   // java / python / node / git / ffmpeg 这类：后台也会拒绝卸载
    return r.cmds?.uninstall ? { ok: true, warn: r.used_by?.length ? `${r.used_by.join('、')} 要用它` : '' } : { why: r.agent ? 'Volvox 自己在用' : '不知道它是怎么装的' };
  }
  function batchBar(list, all) {
    const picked = all.filter(x => st.picked.has(x.id) && canPick(x));
    const locked = list.length - list.filter(canPick).length;
    list = list.filter(canPick);
    const allOn = list.length && list.every(x => st.picked.has(x.id));
    const shown = new Set(list.map(x => x.id)), hidden = picked.filter(x => !shown.has(x.id)).length;
    return h('div', { class: 'tbx-batch' + (picked.length ? ' on' : '') },
      list.length ? ck(allOn ? 1 : list.some(x => st.picked.has(x.id)) ? 0.5 : 0, () => pickAll(list), allOn ? '全部取消' : '把列表里能删的这 ' + list.length + ' 项都勾上') : h('span', { style: { width: '16px', flex: 'none' } }),
      picked.length ? h('span', { class: 'tbx-bn' }, '已选 ', h('b', {}, picked.length), ' 项', hidden ? h('em', {}, `（${hidden} 项不在当前筛选里）`) : null)
        : h('span', { class: 'tbx-bn mute' }, list.length ? '全选 · 或点每行前面的方框勾选（⇧ 连选）' : '这里列的都不能在这里删', locked && list.length ? h('em', {}, `· 带小锁的 ${locked} 项不能在这里删，不会被选上`) : null),
      h('span', { class: 'sp' }),
      picked.length ? h('button', { class: 'tbx-fclear', onclick: () => { st.picked.clear(); paint(); } }, '取消选择') : null,
      picked.length ? h('button', { class: 'tbx-btn danger', disabled: st.busy, onclick: () => batchDelete(picked) }, icon('trash'), st.busy ? '正在删除…' : `删除所选（${picked.length}）`) : null);
  }
  async function batchDelete(picked) {
    const go = [], skip = [];
    for (const it of picked) { const p = plan(it); (p.ok ? go : skip).push({ it, p }); }
    const names = arr => arr.map(x => '  · ' + x.it.name + (x.p.warn ? `（注意：${x.p.warn}，卸了以后它会用不了）` : '')).join('\n');
    const by = t => go.filter(x => x.it.t === t);
    const parts = [
      by('skill').length && `Skill ${by('skill').length} 个 → 移到废纸篓（四家都用不了，废纸篓里能找回）：\n` + names(by('skill')),
      by('mcp').length && `MCP ${by('mcp').length} 个 → 从接了它的每一家配置里删掉（改之前备份配置文件）：\n` + names(by('mcp')),
      by('cli').length && `命令行工具 ${by('cli').length} 个 → 用它原来的装法卸载（npm / Homebrew / uv，可能要几分钟）：\n` + names(by('cli')),
      skip.length && `这 ${skip.length} 个在这里删不了，会跳过：\n` + skip.map(x => `  · ${x.it.name}（${x.p.why}）`).join('\n'),
    ].filter(Boolean);
    if (!go.length) return ask('选中的都删不了', parts.join('\n\n'), '知道了');
    if (!await ask(`删除 ${go.length} 项？`, parts.join('\n\n'), `删除 ${go.length} 项`, true, { safe: true, cancelText: '先不删' })) return;
    st.busy = true; paint();
    toast(`正在删除 ${go.length} 项…`, 'ok');
    try {
      const r = await api('/api/ws/toolbox', { action: 'batch_delete', items: go.map(x => ({ t: x.it.t, name: x.it.name })), project: proj() });
      const bad = r.results.filter(x => !x.ok);
      st.picked = new Set(bad.map(x => x.t + ':' + x.name));   // 删完：只留没删成的还勾着
      if (bad.length) ask(`删掉了 ${r.done} 项，${bad.length} 项没删成`, bad.map(x => `· ${x.name}：${x.msg}`).join('\n'), '知道了');
      else toast(`删掉了 ${r.done} 项` + (skip.length ? `，跳过 ${skip.length} 项` : ''), 'ok');
    } catch (e) { toast('没删成：' + e.message, 'err'); }
    st.busy = false;
    await load(true);
  }

  // 搜索框只建一次、每次重画都复用同一个：以前每按一个键就换一个新框，拼音输入打到一半被打断。
  // 正在拼（输入法还没上屏）时不重画（连 15 秒的后台刷新也先等着），上屏后再按新词筛
  let searchEl = null, composing = false;
  function searchBox() {
    if (!searchEl) searchEl = h('input', { class: 'tbx-search', type: 'search', placeholder: '搜名字、用途…',
      oncompositionstart: () => { composing = true; },
      oncompositionend: e => { composing = false; st.q = e.target.value; paint(); },
      oninput: e => { st.q = e.target.value; if (e.isComposing || composing) return; paint(); },
      onblur: () => { composing = false; },   // 拼到一半切走（⌘1 / ⌘2）时 WKWebView 不一定发 compositionend：离开就当拼完了，免得以后永远不重画
      onkeydown: e => { if (e.key === 'Escape' && !e.isComposing) { st.q = ''; paint(); } } });
    if (searchEl.value !== st.q) searchEl.value = st.q;
    return searchEl;
  }

  function paint() {
    if (!root || !data) return;
    if (composing) return;   // 上屏（compositionend）时会再画
    const all = items(), list = filtered();
    if (!st.sel || !list.some(x => x.id === st.sel)) st.sel = (list.find(x => x.isNew) || list[0])?.id || null;   // 选中的被筛掉了：换成列表里第一项
    const sel = all.find(x => x.id === st.sel);
    const listBox = root.querySelector('.tbx-rows'), keepScroll = listBox?.scrollTop || 0;
    // 搜索框有焦点时记下光标位置：重画会把它从页面上摘下再放回去，焦点要接上
    const typing = searchEl && document.activeElement === searchEl, selA = typing ? searchEl.selectionStart : 0, selB = typing ? searchEl.selectionEnd : 0;
    const search = searchBox();
    const groups = [['刚装的 · NEW', list.filter(x => x.isNew)], ['MCP', list.filter(x => x.t === 'mcp' && !x.isNew)], ['命令行工具', list.filter(x => x.t === 'cli' && !x.isNew)], ['SKILL', list.filter(x => x.t === 'skill' && !x.isNew)]];
    const order = groups.flatMap(g => g[1]);   // 列表上从上到下的顺序：按住 ⇧ 连选用
    const row = it => { const can = canPick(it); return h('div', { class: 'tbx-row' + (it.id === st.sel ? ' sel' : '') + (can && st.picked.has(it.id) ? ' picked' : ''), onclick: e => { if (can && (e.metaKey || e.shiftKey)) return pick(it.id, e.shiftKey, order); st.sel = it.id; paint(); } },
      can ? ck(st.picked.has(it.id), e => pick(it.id, e.shiftKey, order), '勾选（按住 ⇧ 连着选一段）') : noCk(it), tyIcon(it.t),
      h('div', { class: 'tbx-n' }, h('b', {}, it.name, it.isNew ? newTag() : null), h('span', {}, it.sub)),
      h('span', { class: 'tbx-tag' + (it.bad ? ' bad' : ''), title: it.tip || it.tag }, it.tag), who(it.agents)); };
    const gck = g => { const c = g.filter(canPick); return c.length ? ck(c.every(x => st.picked.has(x.id)) ? 1 : c.some(x => st.picked.has(x.id)) ? 0.5 : 0, () => pickAll(c), '勾选 / 取消这一组里能删的') : h('span', { style: { width: '14px', flex: 'none', margin: '0 4px 0 2px' } }); };
    const reset = () => { st.cat = 'all'; st.scope = 'all'; st.status = ''; st.agent = ''; st.q = ''; };
    const navBtn = (k, v, ic, n, c) => h('button', { class: (k === 'cat' && v === 'all' ? st.cat === 'all' && st.scope === 'all' && !st.status && !st.agent && !st.q : st[k] === v) ? 'on' : '',
      onclick: () => { if (k === 'cat' && v === 'all') reset(); else st[k] = st[k] === v && k === 'status' ? '' : v; paint(); } }, icon(ic), n, h('em', {}, c));
    // 当前在用的筛选：显示在列表顶上，一眼能看出为什么只剩这几项
    const active = [st.agent && ['只看 ' + NAME[st.agent], () => { st.agent = ''; }], st.cat !== 'all' && [{ mcp: 'MCP', skill: 'Skill', cli: '命令行工具' }[st.cat], () => { st.cat = 'all'; }],
      st.scope !== 'all' && [st.scope === 'global' ? '只看全局' : '本项目', () => { st.scope = 'all'; }], st.status && [st.status === 'new' ? '刚装的' : '有问题', () => { st.status = ''; }],
      st.q && ['搜「' + st.q + '」', () => { st.q = ''; }]].filter(Boolean);
    const filterBar = active.length ? h('div', { class: 'tbx-filters' }, h('span', {}, '筛选中：'),
      ...active.map(([n, off]) => h('button', { class: 'tbx-fchip', title: '去掉这个筛选', onclick: () => { off(); paint(); } }, n, h('b', {}, '×'))),
      h('button', { class: 'tbx-fclear', onclick: () => { reset(); paint(); } }, '清除筛选，看全部')) : null;
    const cnt = f => all.filter(f).length;
    const page = h('div', { class: 'tbx' },
      h('div', { class: 'tbx-hd' }, h('b', {}, '工具箱'), h('em', {}, '这台 Mac 上四位伙伴能用的 MCP、Skill 和命令行工具 · 新装的会自动出现'), h('span', { class: 'sp' }),
        h('div', { class: 'tbx-stat' }, ...[['MCP', data.mcp.length], ['SKILL', data.skills.length], ['CLI', data.clis.length]].map(([n, c]) => h('div', {}, h('i', {}, c), h('span', {}, n)))),
        h('button', { class: 'tbx-btn', title: '马上重新扫一遍', onclick: () => { toast('重新扫描…', 'ok'); load(true); } }, '重新扫描')),
      h('div', { class: 'tbx-squad' }, ...AG.map(a => h('button', { class: 'tbx-panel tbx-sq' + (st.agent === a ? ' on' : ''), style: { '--a': AGENTS[a]?.color || 'var(--cy)' },
        title: st.agent === a ? '再点一下：看全部' : `只看 ${NAME[a]} 能用的`, onclick: () => { st.agent = st.agent === a ? '' : a; paint(); } },
        logoImg(a, 'logo face'), h('div', {}, h('b', {}, NAME[a]), h('span', {}, `MCP ${data.agents[a]?.mcp || 0} · SKILL ${data.agents[a]?.skill || 0} · CLI ${data.clis.filter(c => !c.agent || c.agent === a).length}`))))),
      h('div', { class: 'tbx-body' },
        h('div', { class: 'tbx-panel tbx-nav' }, h('div', { class: 'tbx-h' }, h('b', {}, '分类'), h('i', {}, 'FILTER')),
          navBtn('cat', 'all', 'overview', '全部', all.length), navBtn('cat', 'mcp', 'plugin', 'MCP', data.mcp.length), navBtn('cat', 'skill', 'doc', 'Skill', data.skills.length), navBtn('cat', 'cli', 'term', '命令行工具', data.clis.length),
          h('div', { class: 'sec' }, 'SCOPE'),
          navBtn('scope', 'all', 'overview', '全局 + 项目', all.length), navBtn('scope', 'global', 'web', '只看全局', cnt(x => !String(x.scope).startsWith('项目'))),
          navBtn('scope', 'project', 'folder', proj() ? '本项目：' + base(proj()) : '本项目（未选）', cnt(x => String(x.scope).startsWith('项目'))),
          h('div', { class: 'sec' }, 'STATUS'),
          navBtn('status', 'new', 'plus', '刚装的', cnt(x => x.isNew)), navBtn('status', 'bad', 'x', '有问题', cnt(x => x.bad))),
        h('div', { class: 'tbx-panel tbx-list' },
          h('div', { class: 'tbx-h' }, h('b', {}, st.agent ? NAME[st.agent] + ' 能用的' : '全部'), h('i', {}, 'ITEMS'), h('em', {}, list.length + ' 项')),
          search, filterBar, batchBar(list, all),
          h('div', { class: 'tbx-rows' + (st.picked.size ? ' picking' : '') }, ...(list.length ? groups.filter(g => g[1].length).flatMap(([n, g]) => [h('div', { class: 'tbx-g' }, gck(g), n, h('em', {}, g.length)), ...g.map(row)])
            : [h('div', { class: 'tbx-none' }, '没有符合条件的。', active.length ? h('button', { class: 'tbx-fclear', onclick: () => { reset(); paint(); } }, '清除筛选，看全部') : null)]))),
        detail(sel)));
    root.replaceChildren(page);
    const rb = root.querySelector('.tbx-rows'); if (rb) rb.scrollTop = keepScroll;
    if (typing) { search.focus(); try { search.setSelectionRange(selA, selB); } catch (e) {} }
  }

  /* ---------- MCP 里每个工具：总是允许 / 每次问 / 禁用（按家分开设） ---------- */
  const PST = [['allow', '总是允许'], ['ask', '每次问'], ['off', '禁用']];
  const PLB = { allow: '总是允许', ask: '每次问', off: '禁用' };
  const PFX = {   // 设成这样以后会怎样（给确认框用）
    allow: n => `以后 ${n} 用它不再问你，直接用。`,
    ask: n => `以后 ${n} 每次用它之前都先问你。`,
    off: n => `${n} 就看不到它了，用不了。`,
  };
  const PFILE = { claude: '~/.claude/settings.json', codex: '~/.codex/config.toml', gemini: '~/.gemini/antigravity-cli/settings.json', grokbuild: '~/.grok/config.toml' };
  function toolPerms(r) {
    const P = r.perms, ags = AG.filter(a => P?.agents?.[a]);
    if (!ags.length) return null;
    const tools = P.tools || [], c = r.check;
    const wrap = h('div', { class: 'tbx-pm' }, h('div', { class: 'tbx-sub' }, '每个工具怎么用（总是允许 / 每次问 / 禁用）'));
    if (!tools.length) {
      wrap.append(h('div', { class: 'tbx-note' }, c?.state === 'checking' ? '正在检测它有哪些工具…' : c?.state === 'fail' ? '检测没成功，不知道它有哪些工具，暂时不能一个个设。可以点下面「重新检测」。' : '先检测一下，知道它有哪些工具，才能一个个设。'));
      return wrap;
    }
    st.permAg = st.permAg || {};
    let ag = st.permAg[r.name];
    if (!ags.includes(ag)) ag = ags.find(a => P.agents[a].ok) || ags[0];
    const E = P.agents[ag];
    wrap.append(h('div', { class: 'tbx-pm-tabs' }, ...ags.map(a => h('button', { class: 'tbx-pm-tab' + (a === ag ? ' on' : '') + (P.agents[a].ok ? '' : ' na'), title: P.agents[a].ok ? `设 ${NAME[a]} 怎么用这些工具` : P.agents[a].why,
      onclick: () => { st.permAg[r.name] = a; paint(); } }, logoImg(a, 'logo face'), h('span', {}, NAME[a])))));
    if (!E.ok) { wrap.append(h('div', { class: 'tbx-note' }, `${NAME[ag]} 这里不能一个个设：${E.why}`)); return wrap; }
    const set = async (list, state) => {
      const one = list.length === 1, what = one ? `「${list[0]}」` : `这 ${list.length} 个工具`;
      const files = ag === 'gemini' ? (state === 'off' || list.some(t => E.tools[t] === 'off') ? PFILE.gemini + ' 和 ~/.gemini/config/mcp_config.json' : PFILE.gemini) : PFILE[ag];
      const grokNote = ag === 'claude' && P.agents.grokbuild && (state === 'off' || state === 'ask') ? `\n\n注意：Grok 也会读这个文件，所以 Grok 用${what}时也会按「${PLB[state]}」来。` : '';
      const text = (state ? PFX[state](NAME[ag]) : `去掉单独的设置，按 ${NAME[ag]} 自己的规矩来（${E.dflt.replace(/^没单独设的：/, '')}）。`)
        + `\n\n会改 ${files}，只动${what}这几条，别的设置不碰；改之前先备份到 运行目录 / backups / toolbox。新开的对话生效。` + grokNote;
      await act({ action: 'mcp', op: 'tool_perm', name: r.name, agent: ag, src: { tools: list, state: state || 'default' } },
        state ? `把 ${NAME[ag]} 的${what}设成「${PLB[state]}」？` : `${NAME[ag]} 的${what}恢复成没单独设？`, text, state ? '改成' + PLB[state] : '恢复', state === 'off');
    };
    const q = (st.permQ || '').trim().toLowerCase();
    const shown = tools.filter(t => !q || t.toLowerCase().includes(q));
    const cnt = k => tools.filter(t => (E.tools[t] || null) === k).length;
    wrap.append(h('div', { class: 'tbx-pm-hint' }, E.dflt + ` · 现在：总是允许 ${cnt('allow')}、每次问 ${cnt('ask')}、禁用 ${cnt('off')}`));
    if (E.wide?.length) wrap.append(h('div', { class: 'tbx-note' }, `${NAME[ag]} 的配置里还有管整个「${r.name}」的规则（${E.wide.join('、')}），它也会起作用；这里不改它，要改请打开 ${PFILE[ag]}。`));
    if (tools.length > 10) wrap.append(h('input', { class: 'tbx-search tbx-pm-q', type: 'search', placeholder: `在 ${tools.length} 个工具里找…`, value: st.permQ || '',
      oncompositionstart: () => { composing = true; },   // 和上面的搜索框一样：拼音没上屏时不重画
      onblur: () => { composing = false; },
      oncompositionend: e => { composing = false; st.permQ = e.target.value; paint(); const i = root.querySelector('.tbx-pm-q'); if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); } },
      oninput: e => { st.permQ = e.target.value; if (e.isComposing || composing) return; paint(); const i = root.querySelector('.tbx-pm-q'); if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); } } }));
    const seg = (cur, fn) => h('div', { class: 'tbx-seg' }, ...PST.map(([k, n]) => h('button', { class: k + (cur === k ? ' on' : ''), 'aria-pressed': cur === k ? 'true' : 'false',
      title: cur === k ? `现在是「${n}」，再点一下恢复成没单独设` : `设成「${n}」`, onclick: () => fn(cur === k ? null : k) }, n)));
    wrap.append(h('div', { class: 'tbx-pm-all' }, h('span', {}, shown.length === tools.length ? `全部 ${tools.length} 个：` : `找到的 ${shown.length} 个：`),
      ...PST.map(([k, n]) => h('button', { class: 'tbx-mini', disabled: !shown.length, onclick: () => set(shown, k) }, n)),
      h('button', { class: 'tbx-mini', disabled: !shown.some(t => E.tools[t]), title: '去掉这些工具的单独设置', onclick: () => set(shown.filter(t => E.tools[t]), null) }, '恢复')));
    wrap.append(h('div', { class: 'tbx-pm-rows' }, ...shown.map(t => h('div', { class: 'tbx-pm-row' },
      h('b', { title: t }, t), seg(E.tools[t] || null, s => set([t], s)),
      E.notes?.[t] ? h('em', {}, E.notes[t]) : null)),
      !shown.length ? h('div', { class: 'tbx-none' }, '没有叫这个名字的工具。') : null));
    return wrap;
  }

  function detail(it) {
    const box = h('div', { class: 'tbx-panel tbx-det' }, h('div', { class: 'tbx-h' }, h('b', {}, '详情'), h('i', {}, 'INSPECT')));
    if (!it) { box.append(h('div', { class: 'tbx-none' }, '在左边点一项看详情。')); return box; }
    const r = it.raw, kv = (...pairs) => h('div', { class: 'tbx-kv' }, ...pairs.filter(Boolean).flatMap(([k, v]) => [h('span', {}, k), h('b', {}, v)]));
    const chips = (title, arr) => arr && arr.length ? h('div', {}, h('div', { class: 'tbx-sub' }, title), h('div', { class: 'tbx-chips' }, ...arr.map(x => h('span', {}, x)))) : null;
    const actions = path => h('div', { class: 'tbx-acts' },
      h('button', { class: 'tbx-btn', onclick: () => native('reveal', { path: full(path) }) }, icon('reveal'), '在访达里显示'),
      h('button', { class: 'tbx-btn', onclick: () => { navigator.clipboard?.writeText(full(path)); toast('路径复制好了', 'ok'); } }, '复制路径'));
    const bd = h('div', { class: 'bd' }, h('h3', {}, tyIcon(it.t), h('span', {}, it.name), it.isNew ? newTag() : null));
    if (it.t === 'mcp') {
      const c = r.check;
      const chk = !c ? (r.scope === '全局' ? '还没检测' : '还没检测（项目自带的 MCP 不自动启动，确认来源可信再点「检测」）') : c.state === 'checking' ? '检测中…（正在启动它，问有哪些工具）' : c.state === 'ok' ? `◆ 能用 · ${(c.tools || []).length} 个工具` + (c.server ? `（${c.server}）` : '') + (c.note ? '\n' + c.note : '') : '◆ 连不上：' + (c.error || '');
      const src = AG.find(x => r.state?.[x] === 'on');
      const agentRow = a => {
        const s0 = r.state?.[a];
        return h('div', { class: 'tbx-ag' }, logoImg(a, 'logo face'), h('b', {}, NAME[a]), h('em', { class: 'tbx-agst ' + (s0 || 'none') }, { on: '已接上', off: '停用了', proj: '项目里接的' }[s0] || '没接'), h('span', { class: 'sp' }),
          s0 === 'on' ? h('button', { class: 'tbx-mini', onclick: () => act({ action: 'mcp', op: 'disable', name: r.name, agent: a }, `停用 ${NAME[a]} 的「${r.name}」？`,
            a === 'codex' ? 'Codex 的配置里会把它标成关闭，配置本身留着，随时能启用。改之前会备份配置文件。' : `会从 ${NAME[a]} 的配置文件里拿掉，原样暂存在 Volvox，随时一键启用。改之前会备份配置文件。`, '停用') }, '停用') : null,
          s0 === 'off' ? h('button', { class: 'tbx-mini', onclick: () => act({ action: 'mcp', op: 'enable', name: r.name, agent: a }) }, '启用') : null,
          s0 === 'on' || s0 === 'off' ? h('button', { class: 'tbx-mini danger', onclick: () => act({ action: 'mcp', op: 'remove', name: r.name, agent: a }, `从 ${NAME[a]} 删掉「${r.name}」？`, '改之前会把配置文件备份一份（运行目录 / backups / toolbox）。', '删除', true) }, '删除') : null,
          !s0 && src ? h('button', { class: 'tbx-mini', onclick: () => act({ action: 'mcp', op: 'copy', name: r.name, agent: a, src }, `把「${r.name}」也加给 ${NAME[a]}？`, `照 ${NAME[src]} 的配置原样加上（连同环境变量 / 密钥，在后台直接复制，不经过页面）。改之前会备份 ${NAME[a]} 的配置文件。`, '加上') }, '加上') : null);
      };
      bd.append(h('div', { class: 'tbx-desc' }, r.kind === 'http' ? '远程 MCP：通过网址连接。' : '本机 MCP：用的时候由 Agent 启动一个进程。'),
        kv(['实测', h('span', { class: 'tbx-st ' + (c?.state || 'none') }, chk)], ['启动', r.where || '—'], r.files.length ? ['配在', r.files.join('\n')] : null,
          r.secrets ? ['密钥', `带 ${r.secrets} 个环境变量 / 请求头（内容已隐藏，不会显示）`] : null),
        c?.tools?.length && !AG.some(a => r.perms?.agents?.[a]) ? chips(`它提供的工具（${c.tools.length}）`, c.tools.slice(0, 40).concat(c.tools.length > 40 ? [`还有 ${c.tools.length - 40} 个`] : [])) : null,
        h('div', { class: 'tbx-sub' }, '各家接没接'), h('div', { class: 'tbx-ags' }, ...AG.map(agentRow)),
        toolPerms(r),
        h('div', { class: 'tbx-acts' }, h('button', { class: 'tbx-btn', onclick: async () => { if (!c && r.scope !== '全局' && !await ask(`检测「${r.name}」？`, '检测会在这台 Mac 上启动它配置的程序（或连它配置的网址），问它有哪些工具。它是项目文件夹里自带的，确认来源可信再检测。', '启动检测')) return; await api('/api/ws/toolbox', { action: 'check', name: r.name, force: true, project: proj() }); await load(true); poll(); } }, c ? '重新检测' : '检测'),
          r.files[0] ? h('button', { class: 'tbx-btn', onclick: () => native('reveal', { path: full(r.files[0]) }) }, icon('reveal'), '在访达里显示配置') : null));
    } else if (it.t === 'cli') {
      bd.append(h('div', { class: 'tbx-desc' }, r.desc || '（没有说明）'),
        kv(['版本', r.version || '—'], ['装在', r.path || '—'], ['来源', r.source || '—'], ['谁能用', h('span', {}, who(it.agents), h('em', { class: 'tbx-mute' }, r.agent ? `  ${NAME[r.agent]} 自己的程序：它就是 ${NAME[r.agent]} 本体，不是四家共用的工具` : r.shared ? '  全局：四家都能用，这台 Mac 上别的软件也在用' : '  全局：四家都能用'))]),
        chips('被这些 MCP 用到', r.used_by), chips('同一个包里还有', r.extra), actions(r.path),
        r.shared ? h('div', { class: 'tbx-note' }, '这是系统基础程序：这台 Mac 上别的软件也可能在用它，卸了会连带弄坏别的东西。所以 Volvox 不在这里卸载它，它也不会出现在「全选」里。真的不要了，请用当初装它的办法自己卸。') : null,
        r.cmds ? h('div', { class: 'tbx-acts' },
          r.cmds.update ? h('button', { class: 'tbx-btn', onclick: () => act({ action: 'cli', op: 'update', name: r.name }, `更新 ${r.name}？`, '会在后台运行：\n' + r.cmds.update, '更新') }, '更新到最新版') : null,
          r.cmds.uninstall ? h('button', { class: 'tbx-btn danger', onclick: () => act({ action: 'cli', op: 'uninstall', name: r.name }, `卸载 ${r.name}？`, '会在后台运行：\n' + r.cmds.uninstall + (r.used_by?.length ? `\n\n注意：${r.used_by.join('、')} 要用它，卸了以后它们会用不了。` : ''), '卸载', true) }, '卸载') : null)
          : r.shared ? null : h('div', { class: 'tbx-note' }, r.agent ? 'Volvox 自己在用它，不在这里卸载或更新（它会自己更新）。' : '这个工具不是用 npm / Homebrew / uv 装的，Volvox 不知道怎么卸载和更新，可以看它的官网说明。'));
    } else {
      const readme = st.readme[r.file];
      bd.append(h('div', { class: 'tbx-desc' }, r.desc || '（没有简介）'),
        kv(['放在', r.paths.join('\n')], ['范围', r.scopes.join('、')]),
        h('div', { class: 'tbx-sub' }, r.scopes.includes('全局') ? '谁能用（点一下开 / 关）' : '谁能用（插件或项目里的，在这里不能开关）'),
        h('div', { class: 'tbx-tgs' }, ...AG.map(a => { const on = r.agents.includes(a); return h('button', { class: 'tbx-tg' + (on ? ' on' : ''), disabled: !r.scopes.includes('全局'),
          title: on ? `关掉：${NAME[a]} 就用不了它` : `打开：让 ${NAME[a]} 也能用（放一个链接，不复制）`,
          onclick: () => act({ action: 'skill_set', name: r.name, agent: a, on: !on }, on ? `关掉 ${NAME[a]} 的「${r.name}」？` : null,
            '只是 ' + NAME[a] + ' 不再读它，别家照常能用；以后随时再打开。（如果它和别家共用一个文件夹，Volvox 会把它挪进自己的 Skill 库再分别给别家放链接）', '关掉') },
          logoImg(a, 'logo face'), h('span', {}, NAME[a]), h('i', {}, on ? '开' : '关')); })),
        h('div', { class: 'tbx-acts' }, h('button', { class: 'tbx-btn', onclick: async () => {
          if (readme != null) { delete st.readme[r.file]; return paint(); }
          try { st.readme[r.file] = (await api('/api/ws/toolbox/readme?' + new URLSearchParams({ name: r.name, project: proj() }))).text || ''; } catch (e) { st.readme[r.file] = '读不到：' + e.message; }
          paint();
        } }, icon('doc'), readme != null ? '收起说明' : '看说明'),
          h('button', { class: 'tbx-btn', onclick: () => native('reveal', { path: full(r.paths[0]) }) }, icon('reveal'), '在访达里显示'),
          h('button', { class: 'tbx-btn', onclick: () => { navigator.clipboard?.writeText(full(r.paths[0])); toast('路径复制好了', 'ok'); } }, '复制路径'),
          r.scopes.includes('全局') ? h('button', { class: 'tbx-btn danger', onclick: () => act({ action: 'skill_delete', name: r.name }, `把「${r.name}」移到废纸篓？`, '四家都会用不了它。在废纸篓里能找回。', '移到废纸篓', true) }, '删除') : null),
        readme != null ? h('pre', { class: 'tbx-readme' }, readme.replace(/^---[\s\S]*?---\s*/, '')) : null,
        null);
    }
    box.append(bd);
    return box;
  }

  function mount(el) {
    root = el;
    composing = false;   // 上次拼音没上屏就切走了：残留的「正在拼」会让 paint() 一直跳过
    Object.assign(st, { cat: 'all', scope: 'all', status: '', agent: '', q: '', picked: new Set(), lastPick: null });   // 每次打开都从「全部」开始，上次的筛选不留着
    if (!data) el.replaceChildren(h('div', { class: 'tbx-empty' }, '正在扫描这台 Mac 上的工具…'));
    else paint();
    load(true).then(() => api('/api/ws/toolbox', { action: 'check', project: proj() }).then(() => load(true)).then(poll).catch(() => {}));
    clearInterval(timer);
    timer = setInterval(() => { if (S.mode === 'toolbox' && !document.hidden) load(); else if (S.mode !== 'toolbox') clearInterval(timer); }, 15000);
  }
  window.addEventListener('focus', () => { if (S.mode === 'toolbox') load(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && S.mode === 'toolbox' && st.picked.size && !$('#overlay.on') && !e.target.closest?.('input, textarea')) { st.picked.clear(); paint(); } });
  return { mount, load };
})();
window.Toolbox = Toolbox;
