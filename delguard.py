#!/usr/bin/env python3
"""Volvox · 删除保护钩子（Codex / Grok 的 PreToolUse，12-05）

只在 Volvox 开的终端里生效：环境里要有 AGENTBAR_TERM 和 VOLVOX_DELGUARD=1，否则什么都不做、直接放行
（你在别处用 Codex / Grok 不受影响）。

它要跑删除命令（rm / rmdir / unlink / git rm / git clean / find -delete …）时：
- 这一条命令是你最近 3 分钟在 Volvox 里点过「允许删除」的那条 → 放行（12-07 起按命令指纹比对，别的删除照样拦）；
- 否则拦下（deny），告诉它先问你；同时在 运行目录/delguard/<终端>.json 记一笔，Volvox 界面弹出「它想删除 … 允许删除 / 不删」。
Claude 和 Gemini 用它们自己的「ask」规则，不走这里。
"""
import hashlib
import json
import os
import re
import sys
import time
from pathlib import Path

ROOT = Path(os.environ.get('VOLVOX_RUNTIME') or Path.home() / 'Library/Application Support/Volvox')   # 和后台用同一个运行目录
WINDOW = 180   # 点「允许删除」后多久内放行（秒）
DEL = re.compile(r'(?:^|[;&|(`"\']|\s)(?:sudo\s+)?(?:[\w./~-]*/)?(?:rm|rmdir|unlink|shred|srm)(?=[\s"\']|$)'
                 r'|\bgit\s+(?:rm|clean)\b|\bfind\b[^;&|]*\s-delete\b|\bos\.(?:remove|unlink|rmdir)\(|\bshutil\.rmtree\(|\bfs\.(?:rm|unlink|rmdir)(?:Sync)?\(')
REASON = ('Volvox 的删除保护拦下了这条删除命令（文件还在）。请先停下，在回复里列出要删的文件、说明为什么删，等用户确认。'
          '用户在 Volvox 里点「允许删除」后，再执行同一条命令就会放行。不要改用别的方式绕过删除保护。')


def commands(o, out):
    """从钩子收到的 JSON 里找出要执行的命令（各家字段名不同：command / cmd / input …）"""
    if isinstance(o, dict):
        for k, v in o.items():
            if isinstance(v, str) and k.lower() in ('command', 'cmd', 'script', 'code', 'input'):
                out.append(v)
            elif isinstance(v, list) and k.lower() in ('command', 'argv', 'args') and all(isinstance(x, str) for x in v):
                out.append(' '.join(v))
            else:
                commands(v, out)
    elif isinstance(o, list):
        for v in o:
            commands(v, out)
    return out


def digest(cmd):
    """命令的指纹：空白统一成一个空格后取 sha256（Agent 重跑同一条命令时换行、缩进可能不一样）"""
    return hashlib.sha256(' '.join(cmd.split()).encode()).hexdigest()[:32]


def _read(f):
    try:
        return json.loads(f.read_text())
    except (OSError, ValueError):
        return None


def _write(f, obj):
    tmp = f.with_name(f'{f.name}.{os.getpid()}.tmp')
    tmp.write_text(json.dumps(obj, ensure_ascii=False))
    os.replace(tmp, f)


def approved(g, term):
    """这个终端里 3 分钟内被批准过的删除命令：{指纹: 批准时间}。
    批准只认具体那一条：界面上点「允许删除」时（后台写 <终端>.allow），当时拦下、正在问你的那条（<终端>.pending）才算批准。
    以前只看 .allow 的时间，3 分钟内任何删除都放行。"""
    now = time.time()
    ok = _read(g / (term + '.approved'))
    ok = {k: float(v) for k, v in ok.items() if isinstance(v, (int, float))} if isinstance(ok, dict) else {}
    allow = g / (term + '.allow')
    try:
        at = allow.stat().st_mtime
    except OSError:
        at = 0
    if at and now - at < WINDOW:
        a = _read(allow)
        if isinstance(a, dict) and isinstance(a.get('sha'), str):
            ok[a['sha']] = at   # 后台直接写明了批准的是哪一条
        else:
            p = _read(g / (term + '.pending'))
            if isinstance(p, dict) and isinstance(p.get('sha'), str) and float(p.get('t') or 0) <= at:
                ok[p['sha']] = at   # 点「允许」之前拦下的那条
    return {k: v for k, v in ok.items() if now - v < WINDOW}


def main():
    term = os.environ.get('AGENTBAR_TERM', '')
    if os.environ.get('VOLVOX_DELGUARD') != '1' or not re.fullmatch(r'[\w-]{4,40}', term):
        return
    try:
        data = json.load(sys.stdin)
    except ValueError:
        return
    inp = {k: v for k, v in data.items() if k not in ('transcript_path', 'transcriptPath', 'cwd', 'workspaceRoot', 'session_id', 'sessionId')}
    cmd = next((c for c in commands(inp, []) if DEL.search(c)), None)
    if not cmd:
        return
    g = ROOT / 'delguard'
    sha = digest(cmd)
    ok = approved(g, term)
    if sha in ok:
        return   # 就是你点过「允许删除」的那一条：放行
    try:
        g.mkdir(parents=True, exist_ok=True, mode=0o700)
        _write(g / (term + '.approved'), ok)
        # 先记「拦下的是哪一条」（哈希），再写给界面看的那份：界面上显示的命令总是 .pending 里记的那条
        _write(g / (term + '.pending'), {'sha': sha, 't': time.time()})
        # 给界面看的那份也带上指纹、原子写：点「允许删除」时界面把它看到的这条的指纹交回来，
        # 后台写进 .allow，批准的就是你看到的那条（中间又拦下一条别的也不会错批）
        _write(g / (term + '.json'), {'cmd': cmd[:400], 't': time.time(), 'term': term, 'sha': sha})
    except OSError:
        pass
    print(json.dumps({'hookSpecificOutput': {'hookEventName': 'PreToolUse', 'permissionDecision': 'deny', 'permissionDecisionReason': REASON}}, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        pass
