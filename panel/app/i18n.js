/* Volvox · 中英切换
 * 做法：界面文字都写在代码里（中文）。切到英文时，按 i18n-en.json（中文原文 → 英文）把页面上出现的界面文字换掉，
 * 新出现的节点用 MutationObserver 实时换。带变量的句子用模板（{0} {1}）匹配。
 * 只换界面，不碰内容：终端、代码 / 文档编辑器、文档正文、你写的任务名和对话、输入框里的字都不动。
 */
'use strict';

const I18N = {
  lang: 'zh', exact: new Map(), pats: [], obs: null, busy: false,
  // 这些区域里是内容，不是界面
  SKIP: '.xterm, .monaco-editor, .vditor, .md, .md-body, .prog-text, .ov-snip, .cv-ai, .cv-you > div, .tkc-t, .tp-title, .hl-b b, .ib-b b, .qp-n, .pj-name, .pj-title, .pj-intro, .pj-latest, .pj-status, .sw-n, .sw-d, .sw-log, .qi-name, .qi-dir, .ov-recent-it, .sc-b span, .ws-name, .pp-b b, .ovs-b b, pre, code, textarea, input, select option[data-raw], [contenteditable="true"], .no-i18n',
  async init(lang) {
    this.lang = lang;
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
    if (lang !== 'en') return;
    try {
      const dict = await (await fetch('/app/i18n-en.json')).json();
      for (const [zh, en] of Object.entries(dict)) {
        if (!en) continue;
        if (/\{\d+\}/.test(zh)) {
          const idx = [];
          const re = new RegExp('^' + zh.trim().replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{(\d+)\\?\}/g, (_, i) => { idx.push(+i); return '(.+?)'; }) + '$', 's');
          this.pats.push({ re, en: en.trim(), idx, len: zh.length });
        } else this.exact.set(zh.trim(), en.trim());
      }
      this.pats.sort((a, b) => b.len - a.len);
    } catch (e) { console.warn('i18n 字典没读到', e); return; }
    this.walk(document.body);
    this.obs = new MutationObserver(ms => {
      if (this.busy) return;
      this.busy = true;
      try {
        for (const m of ms) {
          if (m.type === 'characterData') this.text(m.target);
          else if (m.type === 'attributes') this.attr(m.target, m.attributeName);
          else for (const n of m.addedNodes) this.walk(n);
        }
      } finally { this.busy = false; }
    });
    this.obs.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['title', 'placeholder', 'aria-label'] });
  },
  CJK: /[一-鿿]/,
  tr(s) {
    if (!s || !this.CJK.test(s)) return null;
    const lead = s.match(/^\s*/)[0], trail = s.match(/\s*$/)[0], core = s.trim();
    if (this.exact.has(core)) return lead + this.exact.get(core) + trail;
    for (const p of this.pats) {
      const m = core.match(p.re);
      if (m) {
        const vals = {}; p.idx.forEach((i, k) => { vals[i] = m[k + 1]; });
        return lead + p.en.replace(/\{(\d+)\}/g, (_, i) => { const v = vals[i] ?? ''; return this.exact.get(v.trim()) || v; }) + trail;
      }
    }
    // 拼出来的句子：按分隔符拆开逐段翻（「本周 · 周五」「关联：卷知资料」）
    for (const sep of [' · ', ' | ', '：', '，', '　']) {
      if (!core.includes(sep)) continue;
      const parts = core.split(sep);
      let changed = false;
      const out = parts.map(x => { const t = x.trim() ? this.tr(x) : null; if (t != null) { changed = true; return t; } return x; });
      if (changed) return lead + out.join(sep === '：' ? ': ' : sep === '，' ? ', ' : sep) + trail;
    }
    return null;
  },
  skip(el) { return !el || (el.closest && el.closest(this.SKIP)); },
  text(node) {
    const el = node.parentElement;
    if (this.skip(el)) return;
    const t = this.tr(node.nodeValue);
    if (t != null && t !== node.nodeValue) node.nodeValue = t;
  },
  attr(el, name) {
    if (!el.getAttribute || this.skip(el.parentElement) && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') return;
    const v = el.getAttribute(name);
    const t = this.tr(v);
    if (t != null && t !== v) el.setAttribute(name, t);
  },
  walk(root) {
    if (!root) return;
    if (root.nodeType === 3) return this.text(root);
    if (root.nodeType !== 1 || this.skip(root)) {
      // 输入框自己不翻内容，但占位提示要翻
      if (root.nodeType === 1 && /INPUT|TEXTAREA/.test(root.tagName)) this.attr(root, 'placeholder');
      return;
    }
    for (const a of ['title', 'placeholder', 'aria-label']) if (root.hasAttribute?.(a)) this.attr(root, a);
    const w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: n => n.nodeType === 1 && this.skip(n) ? (/INPUT|TEXTAREA/.test(n.tagName) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT) : NodeFilter.FILTER_ACCEPT,
    });
    let n;
    while ((n = w.nextNode())) {
      if (n.nodeType === 3) this.text(n);
      else for (const a of ['title', 'placeholder', 'aria-label']) if (n.hasAttribute(a)) this.attr(n, a);
    }
  },
  // 对外：在中英之间切换（切回中文时刷新页面，最干净）
  async set(lang) {
    S.lang = lang;
    toast(lang === 'en' ? 'Switching to English…' : '正在切换到中文…');
    await saveNow();
    // 测试页（?nosave=1）不写状态：用网址参数带上语言
    if (NOSAVE) { const u = new URL(location.href); u.searchParams.set('lang', lang); location.href = u.toString(); return; }
    location.reload();
  },
  t(zh) { return this.lang === 'en' ? (this.tr(zh) ?? zh) : zh; },   // 代码里需要时直接取英文
};
