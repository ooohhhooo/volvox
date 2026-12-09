"""项目大脑：项目内的共享记忆 + 共享 Skill（只作用于这个项目文件夹，不碰全局设置、不影响别的项目）

为什么这样放（12-03 实测 + 文档核对，见 设计评审/项目大脑-调研.md）：
- Codex、Gemini(agy) 都原生读项目里的 AGENTS.md 和 .agents/skills/<名字>/SKILL.md；
- Claude 读 CLAUDE.md（有 CLAUDE.md 时不再自动读 AGENTS.md，所以给它加一行 @AGENTS.md）和 .claude/skills/（支持软链接）。
所以一个项目只有一份：
  <项目>/.volvox/memory.json        记忆的真实数据（条目、谁写的、什么时候）
  <项目>/AGENTS.md 里的标记区块       由 memory.json 渲染，三家都读到；区块外的内容一个字不动
  <项目>/.agents/skills/<名字>/      共享 Skill 的真实文件夹
  <项目>/.claude/skills/<名字>       指向上面那个文件夹的软链接（给 Claude）
memory.json 和 AGENTS.md 都在项目里，可以跟项目一起进 git。
"""
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import time

from fsutil import atomic_write   # 原子写（临时文件 + os.replace），各模块共用一份

KINDS = {'decision': '已定的事', 'todo': '待办', 'dead_end': '走不通的路', 'artifact': '关键文件', 'note': '备注'}
BEGIN, END = '<!-- volvox:memory:begin -->', '<!-- volvox:memory:end -->'
CLAUDE_MARK = '<!-- volvox: 让 Claude 也读到 AGENTS.md 里的项目共享记忆 -->'
LIMIT = 20000          # AGENTS.md 里这一段的上限（agy 单个规则文件 24KB、Codex 合计 32KB，留余量）
ITEM = 300             # 单条最多字数
NAME_RE = re.compile(r'^[a-z0-9][a-z0-9-]{0,63}$')
HOME = Path.home()
GLOBAL_SKILL_DIRS = [('Claude', HOME / '.claude/skills'), ('Codex', HOME / '.codex/skills'), ('通用', HOME / '.agents/skills'), ('Gemini', HOME / '.gemini/config/skills')]


def project_root(start):
    """从 start 往上找项目根：有 .volvox / AGENTS.md / .git 的最近一层；都没有就用 start 本身"""
    p = Path(start).expanduser().resolve()
    for d in [p, *p.parents]:
        if d == HOME or d == Path('/') or str(d) in ('/Volumes', '/Users'):
            break
        if (d / '.volvox').is_dir() or (d / 'AGENTS.md').exists() or (d / '.git').exists():
            return d
    return p


def _lock(root):
    (root / '.volvox').mkdir(exist_ok=True)
    f = open(root / '.volvox' / '.lock', 'w')
    fcntl.flock(f, fcntl.LOCK_EX)
    return f


def load(root):
    try:
        d = json.loads((Path(root) / '.volvox' / 'memory.json').read_text())
        return d if isinstance(d.get('entries'), list) else {'entries': []}
    except (OSError, ValueError):
        return {'entries': []}


def _write(path, text):
    atomic_write(path, text)


def _save(root, data):
    data['updated'] = time.time()
    _write(root / '.volvox' / 'memory.json', json.dumps(data, ensure_ascii=False, indent=1))
    render(root, data)


def block(data):
    """AGENTS.md 里的那一段"""
    ent = data.get('entries') or []
    out = [BEGIN, '## 项目共享记忆（Volvox 管理 · Claude / Codex / Gemini 共用）', '',
           '> 这一段由 Volvox 自动维护，只在这个项目里生效。开工前先看一眼，别重复做已经定了的事、别再走「走不通的路」。',
           '> 发现值得长期记住的事（定下来的做法、待办、踩过的坑、关键文件在哪），用 taskmem 的 project_memory_write 工具记一条；不要直接改这一段，会被覆盖。', '']
    for k, label in KINDS.items():
        rows = [e for e in ent if e.get('kind') == k and not (k == 'todo' and e.get('done'))]
        if not rows:
            continue
        out.append(f'### {label}')
        for e in rows:
            who = e.get('by') or '?'
            when = time.strftime('%m-%d', time.localtime(e.get('t') or time.time()))
            out.append(f'- {e.get("text", "").strip()}（{who} · {when}）')
        out.append('')
    if len(out) <= 6:
        out.append('（还没有条目）\n')
    out.append(END)
    return '\n'.join(out)


def render(root, data=None):
    """把记忆写进 AGENTS.md 的标记区块；区块外的内容原样保留。必要时给 CLAUDE.md 加一行 @AGENTS.md"""
    root = Path(root)
    data = data or load(root)
    agents = root / 'AGENTS.md'
    try:
        old = agents.read_text()
    except OSError:
        old = None
    blk = block(data)
    if old is None:
        new = f'# AGENTS.md\n\n这个文件给在本项目里干活的 AI Agent（Claude / Codex / Gemini）看。\n\n{blk}\n'
    elif BEGIN in old and END in old:
        new = old[:old.index(BEGIN)] + blk + old[old.index(END) + len(END):]
    else:
        new = old.rstrip() + '\n\n' + blk + '\n'
    if new != old:
        _write(agents, new)
    claude = root / 'CLAUDE.md'
    if claude.exists():
        txt = claude.read_text()
        if not re.search(r'^@AGENTS\.md\s*$', txt, re.M):
            _write(claude, txt.rstrip() + f'\n\n{CLAUDE_MARK}\n@AGENTS.md\n')
    return len(blk.encode())


def add(root, kind, text, by='你'):
    root = Path(root)
    text = re.sub(r'\s+', ' ', str(text or '')).strip()[:ITEM]
    if not text:
        raise ValueError('内容是空的')
    kind = kind if kind in KINDS else 'note'
    f = _lock(root)
    try:
        data = load(root)
        for e in data['entries']:
            if e.get('text') == text and e.get('kind') == kind:
                return e
        e = {'id': secrets.token_hex(4), 'kind': kind, 'text': text, 'by': by, 't': time.time()}
        data['entries'].append(e)
        if len(block(data).encode()) > LIMIT:
            raise ValueError(f'项目记忆超过 {LIMIT // 1000}KB 了，先删掉一些过时的条目')
        _save(root, data)
        return e
    finally:
        f.close()


def update(root, eid, **kw):
    root = Path(root)
    f = _lock(root)
    try:
        data = load(root)
        for e in data['entries']:
            if e.get('id') == eid:
                if kw.get('text') is not None:
                    e['text'] = re.sub(r'\s+', ' ', kw['text']).strip()[:ITEM]
                if kw.get('kind') in KINDS:
                    e['kind'] = kw['kind']
                if kw.get('done') is not None:
                    e['done'] = bool(kw['done'])
                e['edited'] = time.time()
                _save(root, data)
                return e
        raise ValueError('找不到这条记忆')
    finally:
        f.close()


def remove(root, eid):
    root = Path(root)
    f = _lock(root)
    try:
        data = load(root)
        n = len(data['entries'])
        data['entries'] = [e for e in data['entries'] if e.get('id') != eid]
        if len(data['entries']) == n:
            raise ValueError('找不到这条记忆')
        _save(root, data)
    finally:
        f.close()


# ---------------- Skill ----------------
def _front(md):
    """读 SKILL.md 开头 --- 之间的 name / description（够用的简易解析）"""
    m = re.match(r'---\s*\n(.*?)\n---', md, re.S)
    meta = {}
    if m:
        lines = m.group(1).split('\n')
        for i, ln in enumerate(lines):
            mm = re.match(r'^(name|description)\s*:\s*(.*)$', ln)
            if not mm:
                continue
            v = mm.group(2).strip()
            if v in ('>', '|', '>-', '|-'):
                v = ' '.join(x.strip() for x in lines[i + 1:] if x.startswith(' ')).strip()
            meta[mm.group(1)] = v.strip('"\'')
    return meta


def _skill_info(d, source=''):
    try:
        meta = _front((d / 'SKILL.md').read_text(errors='replace')[:6000])
    except OSError:
        return None
    return {'name': d.name, 'title': meta.get('name') or d.name, 'desc': (meta.get('description') or '')[:240], 'source': source, 'path': str(d)}


def skills(root):
    root = Path(root)
    base = root / '.agents' / 'skills'
    out = []
    for d in sorted(base.iterdir()) if base.is_dir() else []:
        if d.is_dir() and (d / 'SKILL.md').exists():
            s = _skill_info(d)
            link = root / '.claude' / 'skills' / d.name
            s['claude'] = link.is_symlink() and link.resolve() == d.resolve()
            out.append(s)
    return out


def sync_links(root):
    """给 Claude 建软链接 .claude/skills/<名字> → ../../.agents/skills/<名字>；清掉指向已删除 Skill 的旧链接"""
    root = Path(root)
    base, cl = root / '.agents' / 'skills', root / '.claude' / 'skills'
    names = [d.name for d in base.iterdir() if d.is_dir() and (d / 'SKILL.md').exists()] if base.is_dir() else []
    if names:
        cl.mkdir(parents=True, exist_ok=True)
    for n in names:
        link = cl / n
        if link.is_symlink() or link.exists():
            continue     # 已有同名的（可能是用户自己的 Claude 专属 Skill），不覆盖
        os.symlink(f'../../.agents/skills/{n}', link)
    if cl.is_dir():
        for link in cl.iterdir():
            if link.is_symlink() and os.readlink(link).startswith('../../.agents/skills/') and not link.exists():
                link.unlink()


def _check_name(name):
    if not NAME_RE.match(name or ''):
        raise ValueError('Skill 名字只能用小写字母、数字和 -，例如 video-review')
    return name


def skill_new(root, name, desc, body=''):
    root = Path(root)
    name = _check_name(name)
    d = root / '.agents' / 'skills' / name
    if d.exists():
        raise ValueError('这个项目里已经有同名 Skill')
    desc = re.sub(r'\s+', ' ', desc or '').strip()
    if not desc:
        raise ValueError('要写一句什么时候用这个 Skill')
    d.mkdir(parents=True)
    body = body.strip() or '（在这里写具体怎么做：步骤、注意事项、要用到的文件。）'
    (d / 'SKILL.md').write_text(f'---\nname: {name}\ndescription: {json.dumps(desc, ensure_ascii=False)}\n---\n\n# {name}\n\n{body}\n')
    sync_links(root)
    return _skill_info(d)


def global_skills():
    out, seen = [], set()
    for src, base in GLOBAL_SKILL_DIRS:
        for d in sorted(base.iterdir()) if base.is_dir() else []:
            if d.name.startswith('.') or not (d / 'SKILL.md').exists():
                continue
            key = (d.name, src)
            if key in seen:
                continue
            seen.add(key)
            s = _skill_info(d, src)
            if s:
                out.append(s)
    return out


def skill_copy(root, src):
    """把一个全局 Skill 复制进项目（只认全局 Skill 目录里的）"""
    root = Path(root)
    s = Path(src).expanduser()
    if not any(s.parent.resolve() == b.resolve() for _, b in GLOBAL_SKILL_DIRS if b.exists()) or not (s / 'SKILL.md').exists():   # 本身可以是软链接（~/.claude/skills 里常见）
        raise ValueError('只能复制全局 Skill 目录里的 Skill')
    name = _check_name(re.sub(r'[^a-z0-9-]', '-', s.name.lower()).strip('-'))
    d = root / '.agents' / 'skills' / name
    if d.exists():
        raise ValueError('这个项目里已经有同名 Skill')
    d.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(s.resolve(), d, symlinks=False, ignore=shutil.ignore_patterns('._*', '.DS_Store'))
    # 三家都能识别：保证 frontmatter 里有 name 和 description
    md = (d / 'SKILL.md').read_text(errors='replace')
    meta = _front(md)
    if not meta.get('name') or not meta.get('description'):
        rest = re.sub(r'^---\s*\n.*?\n---\s*\n', '', md, flags=re.S)
        (d / 'SKILL.md').write_text(f'---\nname: {name}\ndescription: {json.dumps(meta.get("description") or name, ensure_ascii=False)}\n---\n\n{rest}')
    sync_links(root)
    return _skill_info(d)


def skill_delete(root, name):
    root = Path(root)
    name = _check_name(name)
    d = root / '.agents' / 'skills' / name
    if not (d / 'SKILL.md').exists():
        raise ValueError('找不到这个 Skill')
    # 不直接删：挪进项目里的 .volvox/已删除的Skill/，删错了还能拿回来
    keep = root / '.volvox' / '已删除的Skill' / f"{name}-{time.strftime('%m%d-%H%M%S')}"
    keep.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(d), str(keep))
    sync_links(root)


def summary(root):
    root = Path(root)
    data = load(root)
    return {'root': str(root), 'kinds': KINDS, 'entries': data['entries'], 'bytes': len(block(data).encode()), 'limit': LIMIT,
            'skills': skills(root), 'agentsMd': (root / 'AGENTS.md').exists(), 'claudeMd': (root / 'CLAUDE.md').exists()}
