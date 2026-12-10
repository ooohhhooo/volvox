"""把 Volvox 接到各家 Agent 上：检查装了没有、登录了没有、有没有接上；按用户同意把钩子和共享记忆（taskmem）登记进各家配置。

会改的文件（改之前都先备份到 运行目录/backups/<时间>/，已有的内容一字不动，重复登记不会写两遍）：
  Claude  ~/.claude/settings.json（钩子 + 状态栏，状态栏被别的工具占着就不动）；共享记忆用 `claude mcp add --scope user`
  Codex   ~/.codex/hooks.json（钩子）；共享记忆用 `codex mcp add`
  Gemini  ~/.gemini/config/mcp_config.json（共享记忆）
钩子只上报「哪个对话在干活 / 停了 / 等你批准」这类状态，不带对话内容，也从不替你批准任何操作（见 hook.py）。
"""
import json
import os
import re
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import threading
import time

from agents import AGENTS, conn   # 各家装在哪、配置文件在哪、登记哪些钩子（目录表）
from fsutil import atomic_write   # 原子写（临时文件 + os.replace），各模块共用一份

HOME = Path.home()
RT = Path(os.environ['VOLVOX_RUNTIME']) if os.environ.get('VOLVOX_RUNTIME') else HOME / 'Library/Application Support/Volvox'
PY = sys.executable or '/usr/bin/python3'

CLAUDE_EVENTS = conn('claude')['hook_events']   # [(事件, matcher)]
CODEX_EVENTS = conn('codex')['hook_events']
GROKB_EVENTS = conn('grokbuild')['hook_events']


def _f(agent, key):
    """这家的某个配置文件（目录表 connect 里的 hooks_file / mcp_file / auth_file，相对家目录）"""
    return HOME / conn(agent)[key]

_which_cache = {}


def which(cmd):
    """用登录 shell 找命令（工作台开终端也是登录 shell，两边一致；npm / nvm / Homebrew 装的都能找到）"""
    hit = _which_cache.get(cmd)
    if hit and time.time() - hit[1] < 60:
        return hit[0]
    path = ''
    try:
        out = subprocess.run([os.environ.get('SHELL') or '/bin/zsh', '-lic', f'command -v {cmd}'], capture_output=True, text=True, timeout=8,
                             stdin=subprocess.DEVNULL).stdout.strip().splitlines()
        path = next((x for x in reversed(out) if x.startswith('/')), '')
    except (OSError, subprocess.TimeoutExpired):
        pass
    if not path:
        path = shutil.which(cmd, path=f'{HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin') or ''
    _which_cache[cmd] = (path, time.time())
    return path


def _read_json(p, default):
    try:
        return json.loads(Path(p).read_text())
    except (OSError, ValueError):
        return default


def _hook_cmd(app, ev):
    # 文件不在（Volvox 删掉了）就直接放行；任何情况都不返回失败——Claude 把退出码 2 当成「拦下」，不能因为 Volvox 不在了挡住你发消息
    # Python 路径要加引号：打包版用的内置 Python 在「Application Support」里，路径带空格
    f = f"{RT}/hook.py"
    return f"[ ! -f '{f}' ] || {shlex.quote(PY)} '{f}' {app} {ev} || true"


def _mark():
    return f'{RT.name}/hook.py'   # 认自己登记的钩子


def _has_mark(obj):
    return _mark() in json.dumps(obj, ensure_ascii=False)


def python_ok():
    """后台要用的 Python 能不能跑（打包版用包里自带的；源码安装用系统的，要装苹果命令行工具）"""
    try:
        r = subprocess.run([PY, '-c', 'import sys; print(sys.version_info[:2] >= (3, 9))'], capture_output=True, text=True, timeout=8)
        return r.stdout.strip() == 'True'
    except (OSError, subprocess.TimeoutExpired):
        return False


# ---------- Gemini 登没登录：agy 没有「登录状态」命令，也没有固定的登录文件，只能真的问一次（agy -p /usage，不花额度）----------
_GEM = {'ok': None, 't': 0.0, 'busy': False, 'why': '', 'state': None}   # ok：True 登录了 / False 没登录或问不通 / None 还没查过；state：'yes' 已登录 / 'no' 确认没登录 / 'unknown' 查不到（超时、命令跑不起来）/ None 还没查过
_GEM_LOCK = threading.Lock()


def gemini_note(ok, why='', unknown=False):
    """别处（额度轮询）刚问过 agy：把结果记下来，不用再问一遍。unknown=True：问的时候出了岔子（超时、跑不起来），不能说明没登录"""
    with _GEM_LOCK:
        _GEM.update(ok=bool(ok), t=time.time(), state='yes' if ok else 'unknown' if unknown else 'no',
                    why='' if ok else (why or '没登录，或者暂时连不上 Google'))


def _gemini_probe():
    exe = which(AGENTS['gemini']['bin'])
    ok, why, state = False, '', 'no'
    if not exe:
        why = '没找到 agy 命令'
    else:
        try:
            r = subprocess.run([exe, '-p', '/usage', '--output-format', 'json'], capture_output=True, text=True, timeout=90, stdin=subprocess.DEVNULL, cwd=str(RT) if RT.is_dir() else None)
            groups = (((json.loads(r.stdout).get('command') or {}).get('data') or {}).get('groups')) or []
            ok = bool(groups)
            why = '' if ok else 'agy 能跑，但没返回额度（多半是没登录）'
        except subprocess.TimeoutExpired:
            why, state = 'agy 一直没回应（网络不通，或者它在等你登录）', 'unknown'
        except (OSError, ValueError):
            why, state = '没登录，或者暂时连不上 Google', 'unknown'
    with _GEM_LOCK:
        _GEM.update(ok=ok, t=time.time(), busy=False, why=why, state='yes' if ok else state)
    return ok


def gemini_login(force=False):
    """True / False / None（还在查）。结果会缓存：登录了的 15 分钟查一次，没登录的 2 分钟查一次；force = 现在就查并等结果。"""
    if force:
        return _gemini_probe()
    with _GEM_LOCK:
        age = time.time() - _GEM['t']
        stale = _GEM['ok'] is None or age > (900 if _GEM['ok'] else 120)
        if stale and not _GEM['busy']:
            _GEM['busy'] = True
            threading.Thread(target=_gemini_probe, daemon=True).start()
        return _GEM['ok']


def status():
    cs = _read_json(_f('claude', 'hooks_file'), {})
    cj = _read_json(_f('claude', 'mcp_file'), {})
    ch = _read_json(_f('codex', 'hooks_file'), {})
    try:
        ctoml = _f('codex', 'mcp_file').read_text()
    except OSError:
        ctoml = ''
    gm = _read_json(_f('gemini', 'mcp_file'), {})
    claude_bin, codex_bin, agy_bin = which(AGENTS['claude']['bin']), which(AGENTS['codex']['bin']), which(AGENTS['gemini']['bin'])
    grok_bin = which(AGENTS['grokbuild']['bin'])
    if conn('grokbuild')['not_bin'] in grok_bin:   # cmux 自带的转接壳，不是真的 Grok Build
        grok_bin = ''
    try:
        gtoml = _f('grokbuild', 'mcp_file').read_text()
    except OSError:
        gtoml = ''
    sl = cs.get('statusLine') or {}
    return {
        'python': python_ok(),
        'agents': {
            'claude': {'installed': bool(claude_bin), 'path': claude_bin, 'loggedIn': bool(cj.get('oauthAccount')) or bool(os.environ.get('ANTHROPIC_API_KEY')),
                       'connected': _has_mark(cs.get('hooks', {})) and 'taskmem' in (cj.get('mcpServers') or {}),
                       'statusLine': 'ours' if _mark() in json.dumps(sl) else ('other' if sl else 'none'),
                       'install': conn('claude')['install'], 'login': conn('claude')['login']},
            'codex': {'installed': bool(codex_bin), 'path': codex_bin, 'loggedIn': _f('codex', 'auth_file').exists(),
                      'connected': _has_mark(ch) and '[mcp_servers.taskmem]' in ctoml,
                      'install': conn('codex')['install'], 'login': conn('codex')['login']},
            # Gemini 登没登录：只有真的问得通才算（见 gemini_login）。以前看 ~/.gemini 目录在不在——agy 一启动就会建这个目录，没登录也显示「已登录」
            'gemini': {'installed': bool(agy_bin), 'path': agy_bin, 'loggedIn': bool(agy_bin) and gemini_login() is True,
                       'checking': bool(agy_bin) and _GEM['ok'] is None, 'loginWhy': _GEM['why'],
                       # 三态：yes 已登录 / no 没登录 / unknown 查不到（只提醒，不拦着派活）
                       'loginState': ('yes' if _GEM['state'] == 'yes' else _GEM['state'] or 'checking') if agy_bin else 'no',
                       'connected': 'taskmem' in (gm.get('mcpServers') or {}),
                       'install': conn('gemini')['install'], 'login': conn('gemini')['login']},
            'grok': {'installed': Path('/Applications/Grok Bot.app').exists(), 'loggedIn': (HOME / 'Library/Application Support/Grok Bot').is_dir(),
                     'connected': (HOME / 'Library/Application Support/Grok Bot').is_dir(), 'install': '从 Grok 官网下载 Grok Bot 桌面应用（可选）'},
            'grokbuild': {'installed': bool(grok_bin), 'path': grok_bin, 'loggedIn': _f('grokbuild', 'auth_file').exists(),
                          'connected': '[mcp_servers.taskmem]' in gtoml and _f('grokbuild', 'hooks_file').exists(),
                          'install': conn('grokbuild')['install'], 'login': conn('grokbuild')['login']},
        },
        'services': {
            'chatcut': (HOME / 'Library/Application Support/ChatCut/chatcut-mcp').exists(),
        },
    }


def _backup(paths):
    """改之前先备份；返回给人看的一句话（原来没有这个文件就不用备份）"""
    d = RT / 'backups' / ('connect-' + time.strftime('%Y%m%d-%H%M%S'))
    n = 0
    for p in paths:
        p = Path(p)
        if p.exists():
            d.mkdir(parents=True, exist_ok=True)
            shutil.copy2(p, d / (p.parent.name + '__' + p.name))
            n += 1
    return f'（原文件备份在 {d}）' if n else '（新建的文件）'


def _write_json(p, data):
    p = Path(p)
    p.parent.mkdir(parents=True, exist_ok=True)
    atomic_write(p, json.dumps(data, ensure_ascii=False, indent=2) + '\n')


def _run(argv):
    r = subprocess.run(argv, capture_output=True, text=True, timeout=30, stdin=subprocess.DEVNULL)
    return r.returncode == 0, (r.stdout + r.stderr).strip()[-300:]


def _taskmem_ours(agent):
    """登记的 taskmem 是不是 Volvox 自己的（指向 taskmem_mcp.py）；别人同名的登记不碰。"""
    try:
        f = _f(agent, 'mcp_file')
        if f.suffix == '.json':
            cfg = (_read_json(f, {}).get('mcpServers') or {}).get('taskmem')
        else:
            try:
                import tomllib
            except ImportError:   # Python 3.9（打包版用的系统 Python）没有 tomllib：按段落找 [mcp_servers.taskmem]
                text, sec, cfg = f.read_text(), None, ''
                for line in text.splitlines():
                    m = re.match(r'\s*\[([^\]]+)\]', line)
                    if m:
                        sec = m.group(1).strip()
                    elif sec in ('mcp_servers.taskmem', 'mcp_servers."taskmem"'):
                        cfg += line + '\n'
                return 'taskmem_mcp.py' in cfg
            with open(f, 'rb') as fh:
                cfg = (tomllib.load(fh).get('mcp_servers') or {}).get('taskmem')
    except (OSError, ValueError):
        return False
    return bool(cfg) and 'taskmem_mcp.py' in json.dumps(cfg, ensure_ascii=False)


def disconnect(agent):
    """撤掉 Volvox 登记的钩子和共享记忆（只删自己加的那几条，别的不动；改之前备份）"""
    done = []
    def strip(groups):
        out = []
        for g in groups:
            hs = [x for x in g.get('hooks', []) if _mark() not in json.dumps(x)]
            if hs:
                out.append({**g, 'hooks': hs})
        return out
    if agent in ('claude', 'codex'):
        f = _f(agent, 'hooks_file')
        d = _read_json(f, {})
        if _has_mark(d):
            b = _backup([f])
            hooks = d.get('hooks', {})
            for ev in list(hooks):
                hooks[ev] = strip(hooks[ev])
                if not hooks[ev]:
                    del hooks[ev]
            if agent == 'claude' and _mark() in json.dumps(d.get('statusLine', {})):
                del d['statusLine']
            _write_json(f, d)
            done.append(AGENTS[agent]['name'] + ' 钩子已撤掉' + b)
        exe = which(AGENTS[agent]['bin'])
        if exe and _taskmem_ours(agent):
            argv = [exe, 'mcp', 'remove', 'taskmem'] + (['--scope', 'user'] if agent == 'claude' else [])
            ok, _ = _run(argv)
            if ok:
                done.append(AGENTS[agent]['name'] + ' 共享记忆已撤掉')
    elif agent == 'grokbuild':
        hf = _f('grokbuild', 'hooks_file')
        if hf.exists():
            b = _backup([hf])
            hf.unlink()
            done.append('Grok Build 钩子已撤掉' + b)
        exe = which(AGENTS['grokbuild']['bin'])
        if exe and conn('grokbuild')['not_bin'] not in exe and _taskmem_ours('grokbuild'):
            _backup([_f('grokbuild', 'mcp_file')])
            ok, _ = _run([exe, 'mcp', 'remove', 'taskmem'])
            if ok:
                done.append('Grok Build 共享记忆已撤掉')
    elif agent == 'gemini':
        f = _f('gemini', 'mcp_file')
        gm = _read_json(f, {})
        if 'taskmem' in (gm.get('mcpServers') or {}) and _taskmem_ours('gemini'):
            b = _backup([f])
            del gm['mcpServers']['taskmem']
            _write_json(f, gm)
            done.append('Gemini 共享记忆已撤掉' + b)
    return {'ok': True, 'done': done, 'status': status()['agents'].get(agent)}


def connect(agent):
    """登记一家；返回做了什么。已经登记过的部分跳过。"""
    done, notes = [], []
    mcp_argv = [PY, str(RT / 'taskmem_mcp.py')]
    if agent == 'claude':
        f = _f('claude', 'hooks_file')
        cs = _read_json(f, {})
        hooks = cs.setdefault('hooks', {})
        changed = False
        for ev, matcher in CLAUDE_EVENTS:
            groups = hooks.setdefault(ev, [])
            if _has_mark(groups):
                continue
            g = {'hooks': [{'type': 'command', 'command': _hook_cmd('claude', ev)}]}
            if matcher:
                g['matcher'] = matcher
            groups.append(g)
            changed = True
        if not cs.get('statusLine'):
            cs['statusLine'] = {'type': 'command', 'command': _hook_cmd('claude', 'StatusLine')}
            changed = True
        elif _mark() not in json.dumps(cs['statusLine']):
            notes.append('Claude 的状态栏已经被别的工具占用，没动它；Claude 额度改从官方用量接口读')
        if changed:
            b = _backup([f])
            _write_json(f, cs)
            done.append('Claude 钩子已登记' + b)
        if 'taskmem' not in (_read_json(_f('claude', 'mcp_file'), {}).get('mcpServers') or {}):
            exe = which(AGENTS['claude']['bin'])
            ok, out = _run([exe, 'mcp', 'add', '--scope', 'user', 'taskmem', '--', *mcp_argv]) if exe else (False, '没找到 claude 命令')
            (done if ok else notes).append('Claude 共享记忆已登记' if ok else 'Claude 共享记忆没登记上：' + out)
    elif agent == 'codex':
        f = _f('codex', 'hooks_file')
        ch = _read_json(f, {})
        hooks = ch.setdefault('hooks', {})
        changed = False
        for ev in CODEX_EVENTS:
            groups = hooks.setdefault(ev, [])
            if _has_mark(groups):
                continue
            groups.append({'hooks': [{'type': 'command', 'command': _hook_cmd('codex', ev), 'timeout': conn('codex')['hook_timeout']}]})
            changed = True
        if changed:
            b = _backup([f])
            _write_json(f, ch)
            done.append('Codex 钩子已登记' + b)
        try:
            ctoml = _f('codex', 'mcp_file').read_text()
        except OSError:
            ctoml = ''
        if '[mcp_servers.taskmem]' not in ctoml:
            exe = which(AGENTS['codex']['bin'])
            _backup([_f('codex', 'mcp_file')])
            ok, out = _run([exe, 'mcp', 'add', 'taskmem', '--', *mcp_argv]) if exe else (False, '没找到 codex 命令')
            (done if ok else notes).append('Codex 共享记忆已登记' if ok else 'Codex 共享记忆没登记上：' + out)
    elif agent == 'gemini':
        f = _f('gemini', 'mcp_file')
        gm = _read_json(f, {})
        servers = gm.setdefault('mcpServers', {})
        if 'taskmem' not in servers:
            b = _backup([f])
            servers['taskmem'] = {'command': PY, 'args': [str(RT / 'taskmem_mcp.py')], 'disabled': False}
            _write_json(f, gm)
            done.append('Gemini 共享记忆已登记' + b)
    elif agent == 'grokbuild':
        exe = which(AGENTS['grokbuild']['bin'])
        if not exe or conn('grokbuild')['not_bin'] in exe:
            return {'ok': False, 'error': '没找到 Grok Build（命令行版）：先运行 curl -fsSL https://x.ai/cli/install.sh | bash'}
        try:
            gtoml = _f('grokbuild', 'mcp_file').read_text()
        except OSError:
            gtoml = ''
        if '[mcp_servers.taskmem]' not in gtoml:
            b = _backup([_f('grokbuild', 'mcp_file')])
            ok, out = _run([exe, 'mcp', 'add', 'taskmem', '--', *mcp_argv])
            (done if ok else notes).append('Grok Build 共享记忆已登记' + b if ok else 'Grok Build 共享记忆没登记上：' + out)
        hf = _f('grokbuild', 'hooks_file')
        if not hf.exists():
            hooks = {ev: [{'hooks': [{'type': 'command', 'command': _hook_cmd('grokbuild', ev), 'timeout': conn('grokbuild')['hook_timeout']}]}] for ev in GROKB_EVENTS}
            _write_json(hf, {'hooks': hooks})
            done.append('Grok Build 钩子已登记（~/.grok/hooks/volvox.json，只上报状态）')
    else:
        return {'ok': False, 'error': '不认识的 Agent'}
    return {'ok': True, 'done': done, 'notes': notes, 'status': status()['agents'].get(agent)}
