#!/usr/bin/env python3
"""从 panel/app/*.js 抽出界面上会出现的中文：普通字符串原样，模板字符串里的 ${…} 换成 {0} {1}…
输出 i18n/zh-strings.json（去重、按出现次数排序）。只抽含中文的；注释里的不抽。"""
import json, re, sys
from pathlib import Path
ROOT = Path(__file__).resolve().parent.parent
CJK = re.compile(r'[一-鿿]')
out = {}
for f in sorted(x for x in (ROOT / 'panel' / 'app').glob('*.js') if not x.name.startswith('._')):
    src = f.read_text(encoding='utf-8')
    i, n = 0, len(src)
    while i < n:
        c = src[i]
        if c == '/' and i + 1 < n and src[i + 1] == '/':          # 行注释
            j = src.find('\n', i); i = n if j < 0 else j; continue
        if c == '/' and i + 1 < n and src[i + 1] == '*':          # 块注释
            j = src.find('*/', i + 2); i = n if j < 0 else j + 2; continue
        if c in '\'"':
            j, buf = i + 1, []
            while j < n and src[j] != c:
                if src[j] == '\\' and j + 1 < n: buf.append(src[j:j + 2]); j += 2; continue
                if src[j] == '\n': break
                buf.append(src[j]); j += 1
            s = ''.join(buf)
            if CJK.search(s): out[s] = out.get(s, 0) + 1
            i = j + 1; continue
        if c == '`':
            j, buf, k, depth = i + 1, [], 0, 0
            while j < n and src[j] != '`':
                if src[j] == '\\' and j + 1 < n: buf.append(src[j:j + 2]); j += 2; continue
                if src[j:j + 2] == '${':
                    d, j2 = 1, j + 2
                    while j2 < n and d:
                        if src[j2] == '{': d += 1
                        elif src[j2] == '}': d -= 1
                        j2 += 1
                    buf.append('{%d}' % k); k += 1; j = j2; continue
                buf.append(src[j]); j += 1
            s = ''.join(buf)
            if CJK.search(s): out[s] = out.get(s, 0) + 1
            i = j + 1; continue
        i += 1
# app.html 里写死的文字和 title / placeholder
html = (ROOT / 'panel' / 'app.html').read_text(encoding='utf-8')
for m in re.finditer(r'>([^<>{}]*[\u4e00-\u9fff][^<>{}]*)<|(?:title|placeholder|aria-label)="([^"]*[\u4e00-\u9fff][^"]*)"', html):
    t = (m.group(1) or m.group(2) or '').strip()
    if t: out[t] = out.get(t, 0) + 1
# 去掉纯正则 / 纯标点里偶然带中文的（如 /写|稿/ 这类在正则里，不在引号里，本来就抽不到）
items = sorted(out.items(), key=lambda x: (-x[1], x[0]))
(ROOT / 'i18n' / 'zh-strings.json').write_text(json.dumps([s for s, _ in items], ensure_ascii=False, indent=0))
print(len(items), 'strings;', sum(len(s) for s, _ in items), 'chars')
