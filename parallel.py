"""Volvox · 手动开的并行任务自动隔开（12-06）

几家同时做同一个任务（比稿 / 并行）时，各自在自己的地方改，不互相覆盖：
- git 项目：每家一个独立工作区（git worktree，项目的一份副本），做完由用户选「并回项目」或「丢掉」；
- 不是 git 的项目：每家一个输出文件夹（<项目>/.volvox/parallel/<任务>/<Agent>/），只往里写新东西，不改项目原有文件。
记录在 运行目录/parallel/<任务>/<Agent>.json。合并和派活（dispatch.merge）一样：3 方合并，有冲突就不动项目。
"""
import json
import os
import re
import subprocess
from pathlib import Path

from gitmerge import apply_3way   # 补丁 3 方合并回项目（和 dispatch.merge 共用）

ROOT = Path.home() / 'Library/Application Support/Volvox' / 'parallel'
SAFE = re.compile(r'^[\w:.-]{3,80}$')
AGENTS = ('claude', 'codex', 'gemini', 'grokbuild')


def _git(cwd, *args):
    # core.quotePath=false：中文文件名原样输出；按 UTF-8 解码、坏字节替换（非 UTF-8 内容也不抛错）
    return subprocess.run(['git', '-c', 'core.quotePath=false', '-C', str(cwd), *args], capture_output=True,
                          encoding='utf-8', errors='replace', timeout=60)


def is_git(p):
    try:
        return _git(p, 'rev-parse', '--show-toplevel').returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def _rec_path(key, agent):
    if not SAFE.match(key or '') or agent not in AGENTS:
        raise ValueError('参数不对')
    return ROOT / key.replace(':', '_') / (agent + '.json')


def _load(key, agent):
    try:
        return json.loads(_rec_path(key, agent).read_text())
    except (OSError, ValueError):
        return None


def _save(rec):
    f = _rec_path(rec['key'], rec['agent'])
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps(rec, ensure_ascii=False))


def create(key, project, agent):
    """给这一家开它自己的地方，返回 {cwd, mode, note}；mode: worktree / folder"""
    if not os.path.isdir(project):
        raise ValueError('项目文件夹不对')
    old = _load(key, agent)
    if old and os.path.isdir(old.get('cwd', '')):
        return old
    rec = {'key': key, 'agent': agent, 'project': project}
    if is_git(project):
        top = _git(project, 'rev-parse', '--show-toplevel').stdout.strip()
        base = _git(top, 'stash', 'create').stdout.strip() or _git(top, 'rev-parse', 'HEAD').stdout.strip()
        if not base:
            raise ValueError('这个 git 项目还没有任何提交，开不了独立副本')
        wt = _rec_path(key, agent).parent / (agent + '-worktree')
        wt.parent.mkdir(parents=True, exist_ok=True)
        r = _git(top, 'worktree', 'add', '--detach', str(wt), base)
        if r.returncode != 0:
            raise ValueError('开独立副本失败：' + r.stderr[-200:])
        sub = os.path.relpath(project, top)
        rec.update(mode='worktree', top=top, base=base, worktree=str(wt), cwd=str(wt / sub) if sub != '.' else str(wt),
                   note=f'你在这个项目的一份独立副本里做（{wt}），别家同时在各自的副本里做同一件事。改完不用合并，用户会决定要不要并回项目。')
    else:
        out = Path(project) / '.volvox' / 'parallel' / key.replace(':', '_') / agent
        out.mkdir(parents=True, exist_ok=True)
        rec.update(mode='folder', cwd=project, out=str(out),
                   note=f'别家同时在做同一件事。这次新做出来的文件都写到 {out}，不要修改项目里原有的文件。')
    rec['merged'] = rec['discarded'] = False
    _save(rec)
    return rec


def _patch(rec):
    """独立副本里相对开工时的全部改动（含新建文件）"""
    wt = rec['worktree']
    _git(wt, 'add', '-A')
    d = subprocess.run(['git', '-C', wt, 'diff', '--cached', '--binary', rec['base']], capture_output=True, timeout=60)
    _git(wt, 'reset', '-q')
    return d.stdout


def _changed(rec):
    """独立副本里相对开工时改了哪些文件。只读：不 add、不 reset、不碰暂存区（页面每 8 秒来问一次，
    以前每次都 add -A + 出整份二进制补丁 + reset，会和正在干活的 Agent 抢 .git/index.lock，还往外接盘堆对象）。"""
    wt = rec['worktree']
    # --no-optional-locks：连 git 顺手刷新索引缓存的那一下也不做
    tracked = subprocess.run(['git', '--no-optional-locks', '-c', 'core.quotePath=false', '-C', wt, 'diff', '--name-only', '-z', rec['base']],
                             capture_output=True, timeout=60).stdout
    new = subprocess.run(['git', '--no-optional-locks', '-c', 'core.quotePath=false', '-C', wt, 'ls-files', '--others', '--exclude-standard', '-z'],
                         capture_output=True, timeout=60).stdout
    names = [x.decode('utf-8', 'replace') for x in (tracked + b'\0' + new).split(b'\0') if x]
    return list(dict.fromkeys(names))


def status(key):
    out = []
    for agent in AGENTS:
        rec = _load(key, agent)
        if not rec:
            continue
        item = {'agent': agent, 'mode': rec['mode'], 'merged': rec.get('merged'), 'discarded': rec.get('discarded')}
        if rec['mode'] == 'worktree' and os.path.isdir(rec.get('worktree', '')) and not rec.get('merged') and not rec.get('discarded'):
            item['changed'] = _changed(rec)[:200]
        elif rec['mode'] == 'folder':
            o = Path(rec['out'])
            item['out'] = rec['out']
            item['changed'] = [str(f.relative_to(o)) for f in o.rglob('*') if f.is_file()][:200] if o.is_dir() else []
        out.append(item)
    return out


def merge(key, agent):
    rec = _load(key, agent)
    if not rec or rec['mode'] != 'worktree' or rec.get('merged') or rec.get('discarded'):
        raise ValueError('没有可以并回去的改动')
    p = _patch(rec)
    if not p.strip():
        raise ValueError('它没改任何东西')
    rel, _ = apply_3way(rec['top'], p)   # 和派活的合并同一份（gitmerge.py）；撤回暂存失败照旧不管
    rec['merged'] = True
    _save(rec)
    discard(key, agent, keep=True)
    return {'ok': True, 'files': rel}


def discard(key, agent, keep=False):
    rec = _load(key, agent)
    if not rec:
        raise ValueError('没有这一家的独立副本')
    if rec['mode'] == 'worktree' and os.path.isdir(rec.get('worktree', '')):
        rm = _git(rec['top'], 'worktree', 'remove', '--force', rec['worktree'])
        if rm.returncode != 0 and os.path.isdir(rec['worktree']):
            raise ValueError('独立副本没删掉：' + rm.stderr[-200:])
    if not keep:
        rec['discarded'] = True
    _save(rec)
    return {'ok': True}
