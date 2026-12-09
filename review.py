"""Volvox · 审图画布（12-06）

一张图（和它后来的各个版本）= 一份审图单（series）：
  { sid, versions: [{path, sha, snap?, moved?, t}], rounds: [{n, v, sent, t, notes: [...], overall, marked, crops}],
    draft: {notes: [...], overall}, waiting: {t, v, sha} | None, candidates: [path...], final: bool }
  note = {id, kind: 'box'|'pin', rect: [x, y, w, h] | [x, y]（0~1）, text, status: None|'ok'|'no', carry: bool}

存放：
- 审图单：<项目>/.volvox/review/<sid>.json，<项目>/.volvox/review/index.json（图片路径 → sid）。项目外的图：运行目录/review/misc/
- 发送前的原图快照、合成的编号标注图、小框裁图：运行目录/review/<sid>/（临时文件，不进项目）

认新版：发完意见（waiting）之后——
  ① 原图被直接覆盖（内容变了）：发送时存的快照当旧版，原路径当新版；
  ② 发送之后新写出来的图（同文件夹、项目里、Agent 自己的出图文件夹）：只有一张就自动算新版，几张就列成候选让用户挑。
"""
import base64
import hashlib
import json
import os
import re
import shutil
import threading
import time
import uuid
from pathlib import Path

import workspace
from fsutil import atomic_write   # 原子写（临时文件 + os.replace），各模块共用一份

BASE = workspace.BASE
SAFE_SID = re.compile(r'^[a-f0-9]{8,16}$')
SAFE_NAME = re.compile(r'^[\w.-]{1,80}$')
IMG = {'.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif', '.heic', '.svg'}
LOCK = threading.RLock()   # 后台是多线程的：同时来的几次保存别互相踩
SKIP_DIRS = {'.git', 'node_modules', '.volvox', '.agentbar', '__pycache__', '.venv', 'venv', 'dist', 'build', '.next'}


def _sha(path):
    h = hashlib.sha256()
    try:
        with open(path, 'rb') as f:
            for chunk in iter(lambda: f.read(1 << 20), b''):
                h.update(chunk)
    except OSError:
        return None
    return h.hexdigest()[:20]


_SHA_CACHE = {}   # 路径 → (修改时间, 大小, sha)：文件没动过就不再整张重算（页面等新版时每几秒来问一次）
_SHA_LOCK = threading.Lock()


def _sha_cached(path):
    try:
        st = os.stat(path)
    except OSError:
        return None
    key = (st.st_mtime_ns, st.st_size)
    with _SHA_LOCK:
        hit = _SHA_CACHE.get(path)
    if hit and hit[0] == key:
        return hit[1]
    sha = _sha(path)
    if sha:
        with _SHA_LOCK:
            if len(_SHA_CACHE) > 2000:
                _SHA_CACHE.clear()
            _SHA_CACHE[path] = (key, sha)
    return sha


def _stem(path):
    """文件名主干：去掉扩展名和 -v2 / _final / (1) 这类后缀"""
    st = Path(path).stem.lower()
    st = re.sub(r'([-_ ]?(v\d+|final|定稿|改\d*|copy|副本)|\s*\(\d+\))+$', '', st)
    return st or Path(path).stem.lower()


def _proj(path):
    """图片属于哪个项目（项目根下的第一层文件夹）；不在任何项目里返回 None"""
    for r in workspace.roots():
        r = r.rstrip('/')
        if path.startswith(r + '/'):
            first = path[len(r) + 1:].split('/', 1)[0]
            p = r + '/' + first
            if os.path.isdir(p):
                return p
    return None


def _dir_for(path):
    proj = _proj(path)
    d = Path(proj) / '.volvox' / 'review' if proj else BASE / 'review' / 'misc'
    return d


def _tmp(sid):
    d = BASE / 'review' / sid
    d.mkdir(parents=True, exist_ok=True)
    return d


def _index(d):
    try:
        return json.loads((d / 'index.json').read_text())
    except (OSError, ValueError):
        return {}


def _load(d, sid):
    try:
        return json.loads((d / (sid + '.json')).read_text())
    except (OSError, ValueError):
        return None


def _write(d, s):
    with LOCK:
        d.mkdir(parents=True, exist_ok=True)
        atomic_write(d / (s['sid'] + '.json'), json.dumps(s, ensure_ascii=False, indent=1))
        idx = _index(d)
        for v in s.get('versions', []):
            idx[v['path']] = s['sid']
        atomic_write(d / 'index.json', json.dumps(idx, ensure_ascii=False, indent=1))


def _check_path(path):
    if not path or not os.path.isabs(path) or not workspace.allowed(path):
        raise ValueError('这个文件不能用')
    return path


def get(path):
    """这张图所在的审图单；还没有就给一份空的（不写盘）"""
    _check_path(path)
    d = _dir_for(path)
    sid = _index(d).get(path)
    s = _load(d, sid) if sid else None
    if s:
        return s
    return {'sid': None, 'versions': [{'path': path, 'sha': None, 't': time.time()}], 'rounds': [],
            'draft': {'notes': [], 'overall': ''}, 'waiting': None, 'candidates': [], 'final': False}


def _clean_note(n):
    kind = 'pin' if n.get('kind') == 'pin' else 'box'
    rect = [max(0.0, min(1.0, float(x))) for x in (n.get('rect') or [])][:4 if kind == 'box' else 2]
    if len(rect) != (4 if kind == 'box' else 2):
        raise ValueError('框的位置不对')
    st = n.get('status') if n.get('status') in ('ok', 'no', 'resent') else None
    return {'id': str(n.get('id') or uuid.uuid4().hex[:8])[:16], 'kind': kind, 'rect': rect, 'text': str(n.get('text') or '')[:2000],
            'status': st, 'carry': bool(n.get('carry')), 'more': str(n.get('more') or '')[:1000]}


def save(path, s):
    """前端改完（加框、写意见、发出、验收）整份存回来。路径都要在允许的地方。"""
    with LOCK:
        return _save(path, s)


def _save(path, s):
    _check_path(path)
    d = _dir_for(path)
    sid = s.get('sid') or uuid.uuid4().hex[:12]
    if not SAFE_SID.match(sid):
        raise ValueError('单号不对')
    old = _load(d, sid) or {}
    vers = []
    for v in s.get('versions') or []:
        p = _check_path(str(v.get('path') or ''))
        snap = v.get('snap')
        if snap and not str(snap).startswith(str(BASE / 'review') + '/'):
            snap = None
        vers.append({'path': p, 'sha': v.get('sha'), 'snap': snap, 'moved': bool(v.get('moved')), 't': float(v.get('t') or time.time())})
    if not vers:
        raise ValueError('没有图')
    rounds = []
    for r in s.get('rounds') or []:
        rounds.append({'n': int(r.get('n') or len(rounds) + 1), 'v': int(r.get('v') or 0), 'sent': bool(r.get('sent')), 't': float(r.get('t') or 0),
                       'notes': [_clean_note(n) for n in (r.get('notes') or [])][:60], 'overall': str(r.get('overall') or '')[:2000],
                       'marked': r.get('marked'), 'crops': r.get('crops') or {}, 'to': str(r.get('to') or '')[:40]})
    dr = s.get('draft') or {}
    w = s.get('waiting')
    out = {'sid': sid, 'project': _proj(path), 'versions': vers, 'rounds': rounds,
           'draft': {'notes': [_clean_note(n) for n in (dr.get('notes') or [])][:60], 'overall': str(dr.get('overall') or '')[:2000]},
           'waiting': {'t': float(w.get('t') or time.time()), 'v': int(w.get('v') or 0), 'sha': w.get('sha'),
                       **({'soft': w['soft']} if isinstance(w.get('soft'), str) else {})} if isinstance(w, dict) else None,
           'candidates': [c for c in (s.get('candidates') or []) if isinstance(c, str) and workspace.allowed(c)][:12],
           'final': bool(s.get('final')), 'created': old.get('created') or time.time(), 'updated': time.time()}
    _write(d, out)
    return out


def snap(path):
    """发意见前给原图拍一份（Agent 要是直接覆盖原文件，这份就是旧版）"""
    _check_path(path)
    sha = _sha(path)
    if not sha:
        raise ValueError('读不到这张图')
    d = BASE / 'review' / 'snaps'
    d.mkdir(parents=True, exist_ok=True)
    out = d / (sha + Path(path).suffix.lower())
    if not out.exists():
        shutil.copy2(path, out)
    return {'sha': sha, 'snap': str(out)}


def put_file(sid, name, data_b64):
    """前端用画布合成的编号标注图 / 小框裁图，存进运行目录（不进项目）"""
    if not SAFE_SID.match(sid or '') or not SAFE_NAME.match(name or '') or not name.endswith('.png'):
        raise ValueError('参数不对')
    raw = base64.b64decode(data_b64.split(',', 1)[-1])
    if len(raw) > 40 * 1024 * 1024 or not raw.startswith(b'\x89PNG'):
        raise ValueError('不是 PNG')
    out = _tmp(sid) / name
    out.write_bytes(raw)
    return str(out)


def _scan(dirs, since, skip, limit=4000):
    """这些文件夹里（往下几层）发送之后新写出来的图"""
    found, seen = {}, 0
    for root, depth in dirs:
        if not root or not os.path.isdir(root):
            continue
        stack = [(root, 0)]
        while stack:
            d, lv = stack.pop()
            try:
                it = list(os.scandir(d))
            except OSError:
                continue
            for e in it:
                seen += 1
                if seen > limit:
                    return found
                if e.is_dir(follow_symlinks=False):
                    if lv < depth and e.name not in SKIP_DIRS and not e.name.startswith('.'):
                        stack.append((e.path, lv + 1))
                    continue
                if e.name.startswith('.') or Path(e.name).suffix.lower() not in IMG or e.path in skip:   # 外接盘上的 ._xxx 影子文件不算
                    continue
                try:
                    st = e.stat()
                except OSError:
                    continue
                if st.st_mtime > since and st.st_size > 0:
                    found[e.path] = st.st_mtime
    return found


def _cur(s):
    w, vs = s['waiting'], s['versions']
    return vs[w['v']] if 0 <= int(w.get('v') or 0) < len(vs) else vs[-1]   # 发意见时的那一版（暂定的新版不算）


def _dirs(cur, soft):
    """等新版时要看的文件夹：原图旁边、Agent 的出图文件夹；不是暂定状态时再加整个项目"""
    dirs = [(os.path.dirname(cur['path']), 2)]
    proj = None if soft else _proj(cur['path'])
    if proj:
        dirs.append((proj, 4))
    return dirs + [(str(m), 3) for m in workspace.AGENT_MEDIA]


def _scan_pre(pre, dirs, since, skip):
    """用锁外预先扫好的结果（同一组文件夹、同一个起点时间）；对不上就当场扫"""
    raw = (pre or {}).get((tuple(dirs), since))
    if raw is None:
        return _scan(dirs, since, skip)
    return {p: mt for p, mt in raw.items() if p not in skip}


def check(path):
    """发完意见在等新版：看看原图有没有被覆盖、有没有新写出来的图。
    慢的部分（扫文件夹、算原图 sha，外接盘上可能要好几秒）放在全局锁外面先做，锁里只做判断和保存——
    以前整段持锁，扫盘期间别的审图单保存、别的图的检查都得排队。"""
    s = get(path)
    w = s.get('waiting')
    if not s.get('sid') or not w:
        return s
    cur = _cur(s)
    dirs, since = _dirs(cur, w.get('soft')), w['t'] + 0.5
    pre = {(tuple(dirs), since): _scan(dirs, since, ())}
    if not w.get('soft') and w.get('sha') and os.path.isfile(cur['path']):
        _sha_cached(cur['path'])   # 先算好放进缓存，锁里直接取
    with LOCK:
        return _check(path, pre)


def _check(path, pre=None):
    s = get(path)
    w = s.get('waiting')
    if not s.get('sid') or not w:
        return s
    vs = s['versions']
    cur = _cur(s)
    changed = False
    soft = w.get('soft')
    # ⓪ 暂定的新版：10 分钟内出现按原名存的（a-v2.png）就换成它；过了 10 分钟就认定暂定那张
    if soft:
        mine = _stem(cur['path'])
        def named0(p):
            n = Path(p).name.lower()
            return n.startswith(mine) and (len(n) == len(mine) or n[len(mine)] in '-_ (.')
        dirs = _dirs(cur, True)
        better = sorted((p for p, mt in _scan_pre(pre, dirs, w['t'] + 0.5, {v['path'] for v in vs}).items() if named0(p) and time.time() - mt > 1.5),
                        key=lambda p: os.path.getmtime(p))
        if better and vs[-1]['path'] == soft:
            vs[-1] = {'path': better[-1], 'sha': _sha(better[-1]), 't': time.time()}
            s['waiting'] = None
            s['candidates'] = []
            changed = True
        elif time.time() - w['t'] > 600 or vs[-1]['path'] != soft:
            s['waiting'] = None
            changed = True
        if changed:
            s = save(path, s)
        return s
    # ① 原图被直接覆盖
    if os.path.isfile(cur['path']) and w.get('sha'):
        now = _sha_cached(cur['path'])   # 文件没动过（修改时间、大小都没变）就用上次算的
        if now and now != w['sha'] and time.time() - os.path.getmtime(cur['path']) > 1.5:
            cur['moved'] = True
            if not cur.get('snap'):
                cand = BASE / 'review' / 'snaps' / (w['sha'] + Path(cur['path']).suffix.lower())
                cur['snap'] = str(cand) if cand.exists() else None
            cur['sha'] = w['sha']
            s['versions'].append({'path': cur['path'], 'sha': now, 't': time.time()})
            s['waiting'] = None
            s['candidates'] = []
            changed = True
    # ② 新写出来的图
    if not changed:
        known = {v['path'] for v in s['versions']}
        dirs = _dirs(cur, False)
        found = _scan_pre(pre, dirs, w['t'] + 0.5, known)
        # 同一个文件夹里别的图的系列（不管还在不在等新版）：文件名明显是那张的（以它的名字开头、不以这张的开头）不算这张的；
        # 已经是别的系列的某一版 / 候选的，也不算（比如 b 挑剩下的候选，不能被 a 捡走）
        mine = _stem(cur['path'])
        def named(p, st):
            n = Path(p).name.lower()
            return n.startswith(st) and (len(n) == len(st) or n[len(st)] in '-_ (.')
        others, taken = set(), set()
        rd = _dir_for(cur['path'])
        for p2, sid2 in _index(rd).items():
            if sid2 == s['sid']:
                continue
            others.add(_stem(p2))
            o = _load(rd, sid2)
            if o:
                taken.update(v.get('path') for v in o.get('versions') or [])
                taken.update(o.get('candidates') or [])
        others.discard(mine)
        found = {p: mt for p, mt in found.items() if p not in taken and (named(p, mine) or not any(named(p, o) for o in others))}
        # 以这张名字开头的新图优先（a.png → a-v2.png）
        same = {p: mt for p, mt in found.items() if named(p, mine)}
        if same:
            found = same
        # 写完一秒以上才算（还在写的不认）
        ready = sorted((p for p, mt in found.items() if time.time() - mt > 1.5), key=lambda p: found[p])
        if ready:
            if len(ready) == 1 and not s.get('candidates'):
                s['versions'].append({'path': ready[0], 'sha': _sha(ready[0]), 't': time.time()})
                # 名字和原图对得上（a → a-v2）就定了；对不上（多半是 Agent 的中间稿）先暂定，接着等按原名存的成图
                s['waiting'] = None if named(ready[0], mine) else {**w, 'soft': ready[0]}
                s['candidates'] = []
            else:
                s['candidates'] = list(dict.fromkeys((s.get('candidates') or []) + ready))[:12]
            changed = True
    if changed:
        s = save(path, s)
    return s


def link(path, new, drop=False):
    """手动：把一张图接成这一串的新版（或从这一串里拿掉）"""
    with LOCK:
        return _link(path, new, drop)


def _link(path, new, drop):
    s = get(path)
    _check_path(new)
    if drop:
        s['versions'] = [v for v in s['versions'] if v['path'] != new or v.get('moved')] or s['versions']
        s['candidates'] = [c for c in s.get('candidates') or [] if c != new]
    else:
        if any(v['path'] == new and not v.get('moved') for v in s['versions']):
            return s
        s['versions'].append({'path': new, 'sha': _sha(new), 't': time.time()})
        s['candidates'] = []   # 挑中一张，其余候选退回普通文件
        s['waiting'] = None
    if not s.get('sid'):
        s['sid'] = uuid.uuid4().hex[:12]
    return save(path, s)
