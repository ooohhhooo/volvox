"""把 Codex 画的角色主题装成 themes/cast-<套名>-<角色>/（每套 5 张：四人群像 cast + 四个角色各一张）。
图在 设计评审/主题/角色主题/ 下：暗调 noir 在 out4/，胶片等四套在 out5/，浅色五套在 out6/，文件名 <套名>-<角色>.png。
配色照搬 panel/app/skin.js 里 Skin.analyze 的深色 / 浅色分支，强调色按角色指定。
同一套（family）里每个角色一张：直接聊里壁纸换成正在对话的那位，总调度换成四人版（skin.js Skin.follow）。
用法：uv run --with pillow themes/build-cast.py [套名 ...]   不给就装所有能找到图的套。"""
import json, sys
from pathlib import Path
from PIL import Image

HERE = Path(__file__).parent
SRC = HERE.parent / '设计评审/主题/角色主题'
# 套名: (中文名, 英文名, 图所在文件夹, 排序起点)；面板里按排序先后显示
FAMILIES = {
    'noir':  ('暗调', 'Noir', 'out4', 10),
    'retro': ('胶片', 'Retro', 'out5', 20),
    'ink':   ('水墨', 'Ink', 'out5', 30),
    'holo':  ('全息', 'Holo', 'out5', 40),
    'neon':  ('霓虹', 'Neon', 'out5', 50),
    # 浅色五套（out6/）：界面换成浅色玻璃 + 深色字
    'study': ('手稿', 'Study', 'out6', 60),
    'mecha': ('机甲', 'Mecha', 'out6', 70),
    'sky':   ('晴空', 'Sky', 'out6', 80),
    'prism': ('棱镜', 'Prism', 'out6', 90),
    'bloom': ('花风', 'Bloom', 'out6', 100),
}
LIGHT = {'study', 'mecha', 'sky', 'prism', 'bloom'}
# 角色: (显示名, agent 编号, 强调色)。自动取色在很暗的图上会取到发灰的颜色，所以强调色按角色指定；群像用白金
WHO = {
    'cast':   ('四人', None, (230, 196, 138)),
    'claude': ('Claude', 'claude', (236, 150, 92)),
    'codex':  ('Codex', 'codex', (180, 156, 240)),
    'gemini': ('Gemini', 'gemini', (150, 160, 255)),
    'grok':   ('Grok', 'grokbuild', (226, 181, 94)),
}

def analyze(img, acc_fixed=None, light=False):
    W, H = 160, 100
    px, s, zone, zn = [], 0.0, 0.0, 0
    for y, row in enumerate(_rows(img.convert('RGB').resize((W, H), Image.BILINEAR), W, H)):
        for x, (r, g, b) in enumerate(row):
            L = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
            mx, mn = max(r, g, b), min(r, g, b)
            px.append((r, g, b, L, (mx - mn) / mx if mx else 0)); s += L
            if x < W * .25 or y < H * .3:
                zone += L; zn += 1
    mean, zoneL = s / len(px), zone / zn
    avg = lambda a: [sum(p[i] for p in a) / (len(a) or 1) for i in range(3)]
    srt = sorted(px, key=lambda p: p[3]); cut = int(len(px) * .3)
    base_raw = avg(srt[-cut:] if light else srt[:cut])
    bins = {}
    for p in px:
        if p[4] > .35 and .3 < p[3] < .8:
            r, g, b = p[:3]; mx, mn = max(r, g, b), min(r, g, b); hue = 0
            if mx != mn:
                hue = ((g - b) / (mx - mn)) % 6 if mx == r else (b - r) / (mx - mn) + 2 if mx == g else (r - g) / (mx - mn) + 4
            bins.setdefault(round(((hue * 60) + 360) % 360 / 24), []).append(p)
    best = max(bins.values(), key=lambda a: len(a) * sum(avg(a)), default=None)
    acc = avg(best) if best and len(best) > len(px) * .01 else [143, 166, 255]
    mix = lambda a, b, t: [round(v + (b[i] - v) * t) for i, v in enumerate(a)]
    rgba = lambda c, a: f"rgba({','.join(str(round(v)) for v in c)},{a})"
    hx = lambda c: '#' + ''.join(f'{round(v):02x}' for v in c)
    clamp = lambda v, a, b: max(a, min(b, v))
    if acc_fixed: acc = list(acc_fixed)
    if light:   # 浅色：亮部平均色混白做玻璃底，深色字带一点强调色；强调色压暗一些，白底上才看得清
        base = mix(base_raw, [255, 255, 255], .55); ink = mix([24, 24, 28], acc, .1); acc = mix(acc, [0, 0, 0], .28)
        # 遮罩比 skin.js 自动取色薄：角色图本身就亮，照原值会把画洗成一片白；字靠玻璃面板托住
        k = clamp(.1 + (mean - .6) * .4 + max(0, zoneL - .6) * .2, .1, .22)
        return {'ink': hx(ink), 'ink2': rgba(ink, .76), 'ink3': rgba(ink, .58), 'ink4': rgba(ink, .42), 'accent': hx(acc),
                'accentSoft': hx(mix(acc, [255, 255, 255], .35)), 'focus': hx(acc),
                'surface': rgba(base, .5), 'glass': rgba(base, .66), 'glassSoft': rgba(base, .54), 'glassStrong': rgba(base, .84),
                'border': rgba(ink, .12), 'borderSoft': rgba(ink, .06), 'borderStrong': rgba(acc, .35), 'blur': '10px',
                'hover': rgba(ink, .06), 'selection': rgba(acc, .18), 'scrimTop': rgba(base, round(k + .05, 2)),
                'scrimMid': rgba(base, round(k + .1, 2)), 'scrimBot': rgba(base, round(k + .18, 2)), 'baseColor': hx(base)}
    base = mix(base_raw, [0, 0, 0], .6); ink = mix([246, 244, 240], acc, .06); acc = acc if acc_fixed else mix(acc, [255, 255, 255], .1)
    k = clamp(.16 + mean * .32 + max(0, zoneL - .3) * .3, .2, .55)
    return {'ink': hx(ink), 'ink2': rgba(ink, .74), 'ink3': rgba(ink, .56), 'ink4': rgba(ink, .4), 'accent': hx(acc),
            'accentSoft': hx(mix(acc, [255, 255, 255], .3)), 'focus': hx(mix(acc, [255, 255, 255], .2)),
            'surface': rgba(base, .5), 'glass': rgba(base, .6), 'glassSoft': rgba(base, .5), 'glassStrong': rgba(base, .78),
            'border': rgba(ink, .14), 'borderSoft': rgba(ink, .07), 'borderStrong': rgba(acc, .3), 'blur': '8px',
            'hover': rgba(ink, .09), 'selection': rgba(acc, .22), 'scrimTop': rgba(base, round(k, 2)),
            'scrimMid': rgba(base, round(k + .08, 2)), 'scrimBot': rgba(base, round(clamp(k + .28, .5, .78), 2)), 'baseColor': hx(base)}


def _rows(im, W, H):
    d = list(im.get_flattened_data()) if hasattr(im, 'get_flattened_data') else list(im.getdata())
    return [d[y * W:(y + 1) * W] for y in range(H)]


def build(fam, who):
    zh, en, folder, order0 = FAMILIES[fam]
    wname, agent, acc = WHO[who]
    src = SRC / folder / f'{fam}-{who}.png'
    if not src.exists():
        print('没有图，跳过', src.name); return
    d = HERE / f'cast-{fam}-{who}'; d.mkdir(exist_ok=True)
    img = Image.open(src).convert('RGB')
    if img.width > 1586:
        img = img.resize((1586, round(img.height * 1586 / img.width)), Image.LANCZOS)
    img.save(d / 'bg.jpg', quality=88)
    img.resize((480, round(img.height * 480 / img.width)), Image.LANCZOS).save(d / 'preview.jpg', quality=80)
    t = {'displayName': {'zh': f'{zh} · {wname}', 'en': f'{en} · {"Cast" if who == "cast" else wname}'}, 'category': 'cast',
         'order': order0 + list(WHO).index(who), 'mode': 'light' if fam in LIGHT else 'dark', 'family': fam, **({'agent': agent} if agent else {}),
         'background': 'bg.jpg', 'preview': 'preview.jpg', 'backgroundFit': 'cover', 'backgroundPosition': 'center',
         'style': analyze(img, acc, fam in LIGHT)}
    (d / 'theme.json').write_text(json.dumps(t, ensure_ascii=False, indent=2))
    print(d.name, t['displayName']['zh'], img.size)


for fam in (sys.argv[1:] or list(FAMILIES)):
    for who in WHO:
        build(fam, who)
