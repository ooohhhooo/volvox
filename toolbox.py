"""Volvox 工具箱：这台 Mac 上四家 Agent 能用的 MCP、Skill 和用户自己装的命令行工具（只读扫描）。

- MCP：Claude ~/.claude.json（全局 + projects[项目].mcpServers）、项目 .mcp.json；Codex ~/.codex/config.toml、项目 .codex/config.toml；
  Gemini（agy）~/.gemini/config/mcp_config.json、Gemini CLI ~/.gemini/settings.json；Grok ~/.grok/config.toml、项目 .grok/config.toml。
  **密钥不外传**：环境变量 / 请求头只给数量，参数里像密钥的打码。
- Skill：~/.claude/skills（Claude）、Claude 插件、~/.agents/skills（Codex / Gemini 通用）、~/.codex/skills、~/.gemini/config/skills、~/.gemini/skills、~/.grok/skills，
  以及当前项目的 .claude/skills、.agents/skills、.grok/skills。按名字合并，标出哪几家能读到。
- 命令行工具：npm 全局（有 bin 的包）、Homebrew 里主动装的（installed_on_request）、~/.local/bin；四家 Agent 自己的命令行置顶。系统自带的不列。
  Homebrew 装的公共工具（java / python / node / git / ffmpeg / gh / yt-dlp…）算「系统基础程序」：只列出来看，不能在工具箱里卸载（见 cli_shared）。
- 三天内装上的标 NEW（看文件夹的创建时间）。
"""
import glob
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import threading
import time

from fsutil import atomic_write   # 原子写（临时文件 + os.replace），各模块共用一份

try:
    import tomllib
except ImportError:   # pragma: no cover
    tomllib = None

HOME = Path.home()
AGENTS = ('claude', 'codex', 'gemini', 'grokbuild')
NEW_DAYS = 3
_LOCK = threading.Lock()
_CACHE = {}
_PATH = {'v': None}
RAW = {}          # (agent, name) → 原始配置（含密钥，只在后台用）
CHECK = {}        # name → MCP 实测结果 {t, state: checking/ok/fail, tools, error}
_CHECK_LOCK = threading.Lock()

SECRET_VAL = re.compile(r'(sk-[\w-]{8,}|sk-ant-[\w-]+|xai-[\w-]+|gh[pousr]_[\w]{10,}|github_pat_[\w]+|AIza[\w-]{20,}|xox[abp]-[\w-]+|eyJ[\w-]{10,}\.[\w-]+|Bearer\s+\S+|://[^/\s:@]+:[^/\s@]+@|[A-Za-z0-9_\-]{32,})')
DESC = {   # 常见命令行工具的一句话用途（包里没有说明时用）
    'claude': 'Claude Code', 'codex': 'Codex', 'agy': 'Gemini（Antigravity）', 'grok': 'Grok Build', 'gemini': 'Gemini CLI',
    'speech-cli': '豆包语音：合成、识别、音色管理（Volvox 的角色声音和按住说话用它）', 'arkcli': '火山方舟命令行',
    'lark-cli': '飞书官方命令行：消息、文档、表格、日历、任务等（Volvox 的飞书机器人也用它收发消息）',
    'gh': 'GitHub 命令行', 'ffmpeg': '音视频处理', 'whisper-cli': '本机语音转文字（whisper.cpp）', 'uv': 'Python 工具和环境管理',
    'node': 'Node.js', 'yt-dlp': '下载网络视频', 'jq': '处理 JSON', 'rg': '全文搜索（ripgrep）', 'ripgrep': '全文搜索', 'pandoc': '文档格式转换',
    'git': '版本管理', 'python3': 'Python', 'docker': '容器', 'ollama': '本机大模型', 'imagemagick': '图片处理', 'magick': '图片处理',
    'whisper-cpp': '本机语音转文字', 'tmux': '终端分屏', 'fzf': '模糊查找', 'bat': '带高亮的 cat', 'fd': '找文件', 'httpie': 'HTTP 请求',
}
AGENT_CLI = {'claude': 'claude', 'codex': 'codex', 'agy': 'gemini', 'grok': 'grokbuild'}


def _pretty(p):
    p = str(p)
    return '~' + p[len(str(HOME)):] if p.startswith(str(HOME)) else p


def _born(p):
    try:
        st = os.stat(p)
        return getattr(st, 'st_birthtime', st.st_mtime)
    except OSError:
        return 0


def login_path():
    """用户登录 shell 的 PATH（后台由 launchd 启动，PATH 很短）"""
    if _PATH['v'] is None:
        v = ''
        try:
            v = subprocess.run(['/bin/zsh', '-lc', 'echo $PATH'], capture_output=True, text=True, timeout=6).stdout.strip()
        except (OSError, subprocess.SubprocessError):
            pass
        extra = [str(HOME / '.npm-global/bin'), str(HOME / '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']
        _PATH['v'] = os.pathsep.join([x for x in v.split(':') if x] + extra)
    return _PATH['v']


def which(cmd):
    if not cmd:
        return None
    if os.path.isabs(cmd):
        return cmd if os.access(cmd, os.X_OK) else None
    return shutil.which(cmd, path=login_path())


def _mask(s):
    return SECRET_VAL.sub(lambda m: m.group(0)[:3] + '••••', str(s))


# ---------------- MCP ----------------
def _read_json(p):
    try:
        return json.loads(Path(p).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None


def _read_toml(p):
    if not tomllib:
        return None
    try:
        with open(p, 'rb') as f:
            return tomllib.load(f)
    except (OSError, ValueError):
        return None


def _mcp_entry(name, cfg):
    cfg = cfg if isinstance(cfg, dict) else {}
    url = cfg.get('url') or cfg.get('serverUrl') or cfg.get('httpUrl') or ''
    cmd = cfg.get('command') or ''
    args = cfg.get('args') or []
    env = cfg.get('env') or {}
    headers = cfg.get('headers') or cfg.get('http_headers') or {}
    if url:
        m = re.match(r'^(\w+://)(?:[^@/?#]*@)?([^/?#]+)', str(url))   # 去掉网址里的「用户名:密码@」
        status = 'remote'
        where = m.group(1) + m.group(2) if m else _mask(url)[:60]
    else:
        status = 'ok' if which(cmd) else 'missing'
        where = ' '.join([os.path.basename(str(cmd))] + [_mask(a) for a in args])[:140]
    enabled = cfg.get('enabled', True) is not False and not cfg.get('disabled')
    return {'name': name, 'kind': 'http' if url else 'stdio', 'command': os.path.basename(str(cmd)) if cmd else '', 'where': where,
            'status': status if enabled else 'off', 'secrets': len(env) + len(headers)}


def scan_mcp(project=None):
    out = {}

    def add(agent, scope, file, servers):
        for name, cfg in (servers or {}).items():
            RAW[(agent, name)] = {'cfg': cfg if isinstance(cfg, dict) else {}, 'file': str(file), 'scope': scope}
            e = out.get(name)
            if agent == 'codex' and name == 'computer-use' and scope == '全局' and isinstance(cfg, dict):
                import agents as _ag
                fix = _ag.codex_mcp_abs(cfg)
                if fix:   # 相对路径：Volvox 开的 Codex 会补上完整路径（见 agents.codex_pc_fix），按完整路径判断在不在
                    cfg = dict(cfg, command=fix[0])
            if not e:
                e = out[name] = dict(_mcp_entry(name, cfg), who={}, files=[])
            e['who'][agent] = scope
            if _pretty(file) not in e['files']:
                e['files'].append(_pretty(file))
            if e['status'] != 'ok':   # 任何一家能连上就算能用
                s2 = _mcp_entry(name, cfg)['status']
                if s2 == 'ok':
                    e['status'] = 'ok'

    cj = HOME / '.claude.json'
    d = _read_json(cj) or {}
    add('claude', '全局', cj, d.get('mcpServers'))
    t = _read_toml(HOME / '.codex/config.toml') or {}
    add('codex', '全局', HOME / '.codex/config.toml', t.get('mcp_servers'))
    for p in (HOME / '.gemini/config/mcp_config.json', HOME / '.gemini/settings.json'):
        add('gemini', '全局', p, (_read_json(p) or {}).get('mcpServers'))
    g = _read_toml(HOME / '.grok/config.toml') or {}
    add('grokbuild', '全局', HOME / '.grok/config.toml', g.get('mcp_servers'))
    if project:
        pn = '项目：' + os.path.basename(project.rstrip('/'))
        add('claude', pn, cj, ((d.get('projects') or {}).get(project) or {}).get('mcpServers'))
        add('claude', pn, Path(project) / '.mcp.json', (_read_json(Path(project) / '.mcp.json') or {}).get('mcpServers'))
        add('codex', pn, Path(project) / '.codex/config.toml', (_read_toml(Path(project) / '.codex/config.toml') or {}).get('mcp_servers'))
        add('gemini', pn, Path(project) / '.gemini/settings.json', (_read_json(Path(project) / '.gemini/settings.json') or {}).get('mcpServers'))
        add('grokbuild', pn, Path(project) / '.grok/config.toml', (_read_toml(Path(project) / '.grok/config.toml') or {}).get('mcp_servers'))
    res = []
    for e in out.values():
        e['agents'] = sorted(e['who'], key=AGENTS.index)
        e['scope'] = '全局' if any(v == '全局' for v in e['who'].values()) else next(iter(e['who'].values()))
        res.append(e)
    return sorted(res, key=lambda x: (x['scope'] != '全局', x['name'].lower()))


# ---------------- Skill ----------------
def _skill_meta(d):
    f = Path(d) / 'SKILL.md'
    try:
        txt = f.read_text(encoding='utf-8', errors='ignore')[:6000]
    except OSError:
        return None
    m = re.search(r'^description:[ \t]*(.*)$', txt, re.M)
    n = re.search(r'^name:\s*(.+)$', txt, re.M)
    desc = (m.group(1).strip().strip('"\'') if m else '')
    if m and desc in ('', '|', '>', '|-', '>-', '|+', '>+'):   # 多行写法：取下面缩进的几行
        lines = []
        for ln in txt[m.end():].splitlines()[1:]:
            if ln.strip() and not ln.startswith((' ', '\t')):
                break
            lines.append(ln.strip())
        desc = ' '.join(x for x in lines if x)
    if not desc:   # 没写简介：取正文第一段
        body = re.sub(r'^---[\s\S]*?---', '', txt).strip()
        desc = next((ln.strip('# ').strip() for ln in body.splitlines() if ln.strip() and not ln.startswith('```')), '')
    return {'name': (n.group(1).strip().strip('"\'') if n else os.path.basename(str(d))), 'desc': desc[:240], 'file': str(f)}


def _claude_plugin_dirs():
    d = _read_json(HOME / '.claude/plugins/installed_plugins.json')
    paths = []

    def walk(o, plugin=None):
        if isinstance(o, dict):
            if o.get('installPath'):
                paths.append((o['installPath'], plugin))
            for k, v in o.items():
                walk(v, k if isinstance(v, (list, dict)) and '@' in str(k) else plugin)
        elif isinstance(o, list):
            for v in o:
                walk(v, plugin)
    walk(d or {})
    return paths


def scan_skills(project=None):
    sources = [(HOME / '.claude/skills', ('claude',), '全局'), (HOME / '.agents/skills', ('codex', 'gemini'), '全局'),
               (HOME / '.codex/skills', ('codex',), '全局'), (HOME / '.gemini/config/skills', ('gemini',), '全局'),
               (HOME / '.gemini/skills', ('gemini',), '全局'), (HOME / '.grok/skills', ('grokbuild',), '全局')]
    if LIB:
        sources.append((Path(LIB), (), '全局'))   # 四家都关掉的 Skill 也列出来（开关全灭），能再打开
    for ip, plugin in _claude_plugin_dirs():
        sources.append((Path(ip) / 'skills', ('claude',), '插件：' + str(plugin or os.path.basename(ip)).split('@')[0]))
    if project:
        pn = '项目：' + os.path.basename(project.rstrip('/'))
        sources += [(Path(project) / '.claude/skills', ('claude',), pn), (Path(project) / '.agents/skills', ('codex', 'gemini'), pn),
                    (Path(project) / '.grok/skills', ('grokbuild',), pn)]
    out = {}
    for base, who, scope in sources:
        if not base.is_dir():
            continue
        for d in sorted(base.iterdir()):
            if not d.is_dir() or not (d / 'SKILL.md').exists():
                continue
            meta = _skill_meta(d)
            if not meta:
                continue
            key = meta['name'].lower()
            e = out.get(key)
            if not e:
                e = out[key] = {'name': meta['name'], 'desc': meta['desc'], 'file': meta['file'], 'agents': set(), 'scopes': [], 'paths': [], 'born': 0}
            e['agents'] |= set(who)
            if scope not in e['scopes']:
                e['scopes'].append(scope)
            if _pretty(d) not in e['paths']:
                e['paths'].append(_pretty(d))
            if not e['desc'] and meta['desc']:
                e['desc'] = meta['desc']
            e['born'] = max(e['born'], _born(d))
    res = []
    for e in out.values():
        e['agents'] = sorted(e['agents'], key=AGENTS.index)
        sc = e['scopes']
        e['scope'] = next((s for s in sc if s.startswith('项目')), None) or ('全局' if '全局' in sc else sc[0])
        res.append(e)
    return sorted(res, key=lambda x: (-len(x['agents']), x['name'].lower()))


# ---------------- 命令行工具 ----------------
def _npm_roots():
    roots = [HOME / '.npm-global/lib/node_modules', Path('/opt/homebrew/lib/node_modules'), Path('/usr/local/lib/node_modules')]
    return [r for r in roots if r.is_dir()]


def scan_clis():
    out = {}

    def add(cmd, **kw):
        if cmd in out:
            return
        out[cmd] = dict({'name': cmd, 'desc': DESC.get(cmd, ''), 'version': '', 'source': '', 'path': '', 'born': 0, 'agent': AGENT_CLI.get(cmd)}, **kw)

    for root in _npm_roots():
        pkgs = []
        for d in root.iterdir():
            if d.name.startswith('@') and d.is_dir():
                pkgs += [x for x in d.iterdir() if x.is_dir()]
            elif d.is_dir() and not d.name.startswith('.'):
                pkgs.append(d)
        for d in pkgs:
            pj = _read_json(d / 'package.json') or {}
            b = pj.get('bin')
            if not b or pj.get('name') in ('npm', 'corepack', 'pnpm', 'yarn'):
                continue
            cmds = [pj['name'].split('/')[-1]] if isinstance(b, str) else list(b)
            for c in cmds[:3]:
                add(c, desc=DESC.get(c) or (pj.get('description') or '')[:120], version=pj.get('version', ''), source='npm', path=_pretty(which(c) or d), born=_born(d), pkg=pj.get('name'), mgr='npm')
    cellar = Path('/opt/homebrew/Cellar') if Path('/opt/homebrew/Cellar').is_dir() else Path('/usr/local/Cellar')
    if cellar.is_dir():
        for pkg in cellar.iterdir():
            vers = sorted([v for v in pkg.iterdir() if v.is_dir()], key=lambda v: _born(v)) if pkg.is_dir() else []
            if not vers:
                continue
            v = vers[-1]
            rc = _read_json(v / 'INSTALL_RECEIPT.json') or {}
            if not rc.get('installed_on_request'):
                continue
            bins = sorted(p.name for p in (v / 'bin').iterdir()) if (v / 'bin').is_dir() else []
            if not bins:
                continue
            base = pkg.name.split('@')[0]
            alias = {'ripgrep': 'rg', 'whisper-cpp': 'whisper-cli', 'imagemagick': 'magick', 'openjdk': 'java', 'python': 'python3', 'fd': 'fd', 'httpie': 'http'}
            main = next((x for x in bins if x == base), None) or next((x for x in bins if x == alias.get(base)), None)
            if not main:   # 命令和包名对不上（比如库附带的小工具）：不算你装的命令行工具
                continue
            add(main, desc=DESC.get(main) or DESC.get(pkg.name, ''), version=v.name, source='Homebrew', path=_pretty(which(main) or v / 'bin' / main), born=_born(v), pkg=pkg.name, mgr='brew',
                extra=[b for b in bins if b != main][:6])
    lb = HOME / '.local/bin'
    if lb.is_dir():
        for f in lb.iterdir():
            if f.name.startswith('.') or not os.access(f, os.X_OK) or f.is_dir():
                continue
            real = os.path.realpath(f)
            src = 'uv' if '/uv/tools/' in real else 'pipx' if '/pipx/' in real else '官方安装'
            m = re.search(r'/uv/tools/([^/]+)/', real)
            add(f.name, source=src, path=_pretty(f), born=_born(real), pkg=m.group(1) if m else None, mgr='uv' if m else None)
    for c in ('claude', 'codex', 'agy', 'grok'):   # 四家 Agent 自己的命令行：不管怎么装的都列上
        p = which(c)
        if p and c not in out:
            add(c, source='官方安装', path=_pretty(p), born=_born(os.path.realpath(p)))
    res = list(out.values())
    return sorted(res, key=lambda x: (x['agent'] is None, x['name'].lower()))


def _mark_new(groups, seen_file, now):
    """NEW = Volvox 第一次见到它（三天内）。第一次扫描时：三天内从 npm / Homebrew 装的算新的，其他都当老的（自动更新不算新装）。"""
    try:
        seen = json.loads(Path(seen_file).read_text()) if seen_file else {}
    except (OSError, ValueError):
        seen = {}
    first = not seen.get('_init')
    changed = first
    for items, kind in groups:
        for it in items:
            k = kind + ':' + it['name']
            if k not in seen:
                fresh = it.get('born') and now - it['born'] < NEW_DAYS * 86400 and it.get('source') in ('npm', 'Homebrew') and not it.get('agent')
                seen[k] = (it['born'] if fresh else 0) if first else now
                changed = True
            it['new'] = bool(seen[k]) and now - seen[k] < NEW_DAYS * 86400
    if seen_file and changed:
        seen['_init'] = 1
        try:
            Path(seen_file).write_text(json.dumps(seen, ensure_ascii=False))
        except OSError:
            pass


_REFRESHING = set()


def scan(project=None, seen_file=None, fresh=False):
    """1 分钟内的结果直接用；更旧的先把上次的给页面（打开不卡），后台重扫一遍，页面下一次取就是新的。
    改配置的操作会清缓存（_invalidate），所以改完马上能看到。"""
    key = project or ''
    with _LOCK:
        c = _CACHE.get(key)
        stale = c and time.time() - c['t'] >= 60
        if c and not fresh and (not stale or key in _REFRESHING):
            pass
        elif c and not fresh:
            _REFRESHING.add(key)
            threading.Thread(target=_rescan, args=(project, seen_file, key), daemon=True).start()
        else:
            c = None
        if c:
            for m in c['data']['mcp']:
                m['check'] = CHECK.get(m['name'])
            _attach_perms(c['data']['mcp'])
            return c['data']
    return _scan_now(project, seen_file)


def _attach_perms(mcp):
    """每个 MCP 的工具权限（每次都现读配置：用户在别处改了也能马上看到；几个小文件，很快）"""
    try:
        ctx = _perm_ctx()
        for m in mcp:
            m['perms'] = tool_perms(m['name'], (CHECK.get(m['name']) or {}).get('tools') or [], ctx) if m.get('agents') else None
    except Exception:   # noqa: BLE001  读权限出错不影响工具箱别的部分
        for m in mcp:
            m.setdefault('perms', None)


def _rescan(project, seen_file, key):
    try:
        _scan_now(project, seen_file)
    except Exception:   # noqa: BLE001  后台刷新失败：下次再试，页面照用旧的
        pass
    finally:
        with _LOCK:
            _REFRESHING.discard(key)


def _scan_now(project=None, seen_file=None):
    key = project or ''
    now = time.time()
    mcp, skills, clis = scan_mcp(project), scan_skills(project), scan_clis()
    by_cli = {}
    for m in mcp:   # MCP 依赖哪个命令行工具
        if m['command']:
            by_cli.setdefault(m['command'], []).append(m['name'])
    for c in clis:
        c['used_by'] = by_cli.get(c['name'], [])
    _mark_new([(clis, 'cli'), (skills, 'skill'), (mcp, 'mcp')], seen_file, now)
    stashed = mcp_stashed()
    for m in mcp:
        m['check'] = CHECK.get(m['name'])
        m['state'] = {}
        for ag in AGENTS:
            r = RAW.get((ag, m['name']))
            if r:
                m['state'][ag] = 'off' if (r['cfg'].get('enabled') is False or r['cfg'].get('disabled')) else ('on' if r['scope'] == '全局' else 'proj')
            elif ag in stashed.get(m['name'], []):
                m['state'][ag] = 'off'
    for n, ags in stashed.items():   # 所有家都停用了的：也列出来，能一键启用
        if not any(m['name'] == n for m in mcp):
            mcp.append({'name': n, 'kind': 'stdio', 'command': '', 'where': '（已停用）', 'status': 'off', 'secrets': 0, 'who': {}, 'files': [],
                        'agents': [], 'scope': '全局', 'new': False, 'check': None, 'state': {a: 'off' for a in ags}})
    for c in clis:
        cc = cli_commands(c)
        c['shared'] = cli_shared(c)   # 系统基础程序：页面上不给方框、不给「卸载」（cli_run 里也会拒绝）
        if cc and c['shared']:
            cc = {k: v for k, v in cc.items() if k != 'uninstall'}
        c['cmds'] = {k: ' '.join(v) for k, v in cc.items()} if cc else None
    _attach_perms(mcp)
    agents = {a: {'mcp': sum(a in m['agents'] for m in mcp), 'skill': sum(a in s['agents'] for s in skills)} for a in AGENTS}
    data = {'mcp': mcp, 'skills': skills, 'clis': clis, 'agents': agents, 'cli_total': len(clis), 'scanned': now, 'project': project or '', 'home': str(HOME)}
    with _LOCK:
        _CACHE[key] = {'t': time.time(), 'data': data}
    return data


def readme(name, project=None, seen_file=None):
    """Skill 的说明全文：只读扫描结果里登记过的 SKILL.md（不是任意文件）"""
    sk = next((x for x in scan(project, seen_file)['skills'] if x['name'] == name), None)
    if not sk:
        return None
    try:
        return Path(sk['file']).read_text(encoding='utf-8', errors='ignore')[:20000]
    except OSError:
        return None


# ---------------- MCP 实测：真的启动它，问有哪些工具，马上关掉 ----------------
PROTO = '2025-06-18'


def _rpc(id_, method, params=None):
    m = {'jsonrpc': '2.0', 'method': method}
    if id_ is not None:
        m['id'] = id_
    if params is not None:
        m['params'] = params
    return m


def _check_stdio(cfg, timeout=12):
    cmd = which(cfg.get('command') or '')
    if not cmd:
        return {'state': 'fail', 'error': '找不到启动命令：' + str(cfg.get('command') or '')}
    env = dict(os.environ, PATH=login_path())
    env.update({str(k): str(v) for k, v in (cfg.get('env') or {}).items()})
    try:
        p = subprocess.Popen([cmd] + [str(a) for a in (cfg.get('args') or [])], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, env=env, cwd=str(cfg.get('cwd') if cfg.get('cwd') and os.path.isabs(str(cfg['cwd'])) else HOME),
                             start_new_session=True)
    except OSError as e:
        return {'state': 'fail', 'error': '启动不了：' + str(e)[:120]}
    import select
    buf, end = b'', time.time() + timeout

    def send(m):
        p.stdin.write((json.dumps(m) + '\n').encode()); p.stdin.flush()

    def wait_id(i):
        nonlocal buf
        while time.time() < end:
            while b'\n' in buf:
                line, buf = buf.split(b'\n', 1)
                try:
                    m = json.loads(line)
                except ValueError:
                    continue
                if m.get('id') == i:
                    return m
            r, _, _ = select.select([p.stdout], [], [], 0.3)
            if r:
                chunk = os.read(p.stdout.fileno(), 65536)
                if not chunk:
                    return None
                buf += chunk
            elif p.poll() is not None:
                return None
        return None
    try:
        send(_rpc(1, 'initialize', {'protocolVersion': PROTO, 'capabilities': {}, 'clientInfo': {'name': 'volvox-toolbox', 'version': '1'}}))
        init = wait_id(1)
        if not init or 'result' not in init:
            err = ''
            try:
                if p.poll() is not None:
                    err = (p.stderr.read() or b'').decode(errors='ignore').strip().splitlines()[-1:]
                    err = err[0] if err else ''
            except Exception:
                pass
            return {'state': 'fail', 'error': ('没有回应（' + str(timeout) + ' 秒）' if p.poll() is None else '启动后退出了') + ('：' + _mask(err)[:140] if err else '')}
        send(_rpc(None, 'notifications/initialized'))
        send(_rpc(2, 'tools/list', {}))
        tl = wait_id(2) or {}
        if 'result' not in tl:
            return {'state': 'fail', 'error': '启动了，但问不到它有哪些工具' + ('：' + _mask(str(tl.get('error')))[:120] if tl.get('error') else '（超时）')}
        tools = [t.get('name') for t in ((tl.get('result') or {}).get('tools') or []) if isinstance(t, dict)]
        info = (init.get('result') or {}).get('serverInfo') or {}
        return {'state': 'ok', 'tools': tools, 'server': (info.get('name') or '') + (' ' + info.get('version') if info.get('version') else '')}
    except (OSError, ValueError) as e:
        return {'state': 'fail', 'error': str(e)[:140]}
    finally:
        try:
            os.killpg(p.pid, 15)
        except OSError:
            pass
        try:
            p.wait(timeout=3)
        except subprocess.SubprocessError:
            try:
                os.killpg(p.pid, 9)
            except OSError:
                pass


def _check_http(cfg, timeout=10):
    import urllib.request
    url = cfg.get('url') or cfg.get('serverUrl') or cfg.get('httpUrl')
    hdr = {'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream'}
    hdr.update({str(k): str(v) for k, v in (cfg.get('headers') or cfg.get('http_headers') or {}).items()})
    tok_env = cfg.get('bearer_token_env_var')
    if tok_env and os.environ.get(tok_env):
        hdr['Authorization'] = 'Bearer ' + os.environ[tok_env]

    def post(m, sid=None):
        h = dict(hdr)
        if sid:
            h['Mcp-Session-Id'] = sid
        req = urllib.request.Request(url, data=json.dumps(m).encode(), headers=h, method='POST')
        with urllib.request.urlopen(req, timeout=timeout) as r:
            body = r.read().decode(errors='ignore')
            sid = r.headers.get('Mcp-Session-Id') or sid
        if body.lstrip().startswith('{'):
            return json.loads(body), sid
        for ln in body.splitlines():   # SSE：取 data: 那一行
            if ln.startswith('data:'):
                try:
                    return json.loads(ln[5:].strip()), sid
                except ValueError:
                    pass
        return {}, sid
    try:
        init, sid = post(_rpc(1, 'initialize', {'protocolVersion': PROTO, 'capabilities': {}, 'clientInfo': {'name': 'volvox-toolbox', 'version': '1'}}))
        if 'result' not in init:
            return {'state': 'fail', 'error': '连上了但没有正常回应'}
        tl, _ = post(_rpc(2, 'tools/list', {}), sid)
        if 'result' not in (tl or {}):
            return {'state': 'fail', 'error': '连上了，但问不到它有哪些工具'}
        tools = [t.get('name') for t in ((tl.get('result') or {}).get('tools') or []) if isinstance(t, dict)]
        return {'state': 'ok', 'tools': tools}
    except Exception as e:   # noqa: BLE001
        code = getattr(e, 'code', None)
        if code in (401, 403):
            return {'state': 'fail', 'error': '服务在线，但需要重新登录 / 授权（' + str(code) + '）'}
        return {'state': 'fail', 'error': _mask(str(e))[:140]}


def check_mcp(names=None, force=False, max_age=1800, auto=False):
    """在后台逐个实测（停用的不查）；结果缓存 30 分钟。
    auto（打开工具箱时自动查）：只查全局的；项目文件夹里自带的 MCP 可能来自别人的项目，要用户点「检测」才启动。"""
    todo = []
    with _CHECK_LOCK:
        for (agent, name), r in list(RAW.items()):
            if names and name not in names:
                continue
            if auto and r.get('scope') != '全局':
                continue
            cfg = r['cfg']
            if cfg.get('enabled', True) is False or cfg.get('disabled'):
                continue
            if agent == 'codex' and r.get('scope') == '全局' and name == 'computer-use':
                import agents as _ag
                fix = _ag.codex_mcp_abs(cfg)
                if fix:   # 相对路径（Codex 桌面版装的 computer-use）：按 Volvox 实际起它的方式测
                    cfg = dict(cfg, command=fix[0], cwd=fix[1], _note='配置里写的是相对路径：直接在终端打 codex 时用不了；Volvox 开的 Codex 会自动补上完整路径，能用')
            c = CHECK.get(name)
            if c and (c.get('state') == 'checking' or (not force and time.time() - c.get('t', 0) < max_age)):
                continue
            if any(n == name for n, _ in todo):
                continue
            CHECK[name] = dict(c or {}, state='checking', t=time.time())
            todo.append((name, cfg))

    def run():
        for name, cfg in todo:
            try:
                res = _check_http(cfg) if (cfg.get('url') or cfg.get('serverUrl') or cfg.get('httpUrl')) else _check_stdio(cfg)
                if cfg.get('_note'):
                    res['note'] = cfg['_note']
            except Exception as e:   # noqa: BLE001
                res = {'state': 'fail', 'error': '检测时出错：' + _mask(str(e))[:120]}
            res['t'] = time.time()
            with _CHECK_LOCK:
                CHECK[name] = res
    if todo:
        threading.Thread(target=run, daemon=True).start()
    return len(todo)


# ================= 管理（每一步页面上都先让用户确认；改配置前先备份；删除 = 移到废纸篓） =================
LIB = None        # Skill 库（运行目录 / skill-library）：「谁都不直接读」的原件放这里，各家用链接
STASH = None      # 停用的 MCP 配置暂存（含密钥，权限 600）
BACKUP = None     # 改配置前的备份目录
SKILL_DIR = {'claude': HOME / '.claude/skills', 'codex': HOME / '.codex/skills', 'gemini': HOME / '.gemini/config/skills', 'grokbuild': HOME / '.grok/skills'}
SHARED_SKILLS = HOME / '.agents/skills'
GLOBAL_SKILL_SOURCES = [(HOME / '.claude/skills', {'claude'}), (SHARED_SKILLS, {'codex', 'gemini'}), (HOME / '.codex/skills', {'codex'}),
                        (HOME / '.gemini/config/skills', {'gemini'}), (HOME / '.gemini/skills', {'gemini'}), (HOME / '.grok/skills', {'grokbuild'})]
MCP_FILE = {'claude': HOME / '.claude.json', 'codex': HOME / '.codex/config.toml', 'gemini': HOME / '.gemini/config/mcp_config.json', 'grokbuild': HOME / '.grok/config.toml'}


class ToolboxError(Exception):
    pass


def _invalidate():
    with _LOCK:
        _CACHE.clear()


def _backup(path, tag=''):
    path = Path(path)
    if not path.exists() or not BACKUP:
        return None
    d = Path(BACKUP) / time.strftime('%Y%m%d')
    d.mkdir(parents=True, exist_ok=True)
    for x in (Path(BACKUP), d):
        os.chmod(x, 0o700)          # 备份里有各家配置（含密钥）：只有自己能看
    dst = d / ((tag + '-' if tag else '') + path.name.lstrip('.') + '.' + time.strftime('%H%M%S') + '-' + str(time.time_ns() % 1000000))
    fd = os.open(dst, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'wb') as out, open(path, 'rb') as src:
        shutil.copyfileobj(src, out)
    return dst


def _trash(path):
    t = HOME / '.Trash'
    t.mkdir(exist_ok=True)
    dest = t / (Path(path).name + ' ' + time.strftime('%H.%M.%S'))
    shutil.move(str(path), str(dest))
    return dest


# ---------------- Skill：一份原件，按开关分给各家 ----------------
def _skill_entries(name):
    out = []
    # Skill 库也要找：四家都关掉之后原件只在库里，重新打开时从这里链回去
    for base, readers in GLOBAL_SKILL_SOURCES + ([(Path(LIB), set())] if LIB else []):
        if not base.is_dir():
            continue
        for d in base.iterdir():
            if (d / 'SKILL.md').exists():
                meta = _skill_meta(d)
                if meta and meta['name'].lower() == name.lower():
                    out.append({'path': d, 'real': os.path.realpath(d), 'readers': set(readers), 'link': d.is_symlink()})
    return out


def _repoint(old_real, new_real):
    for base, _ in GLOBAL_SKILL_SOURCES:
        if not base.is_dir():
            continue
        for x in base.iterdir():
            if x.is_symlink() and os.path.realpath(x) == old_real:
                x.unlink()
                if new_real:
                    os.symlink(new_real, x)


_EDIT_LOCK = threading.RLock()   # 改配置 / Skill 的操作一次只做一个，免得两个请求同时读改写同一个文件


def _serial(fn):
    def run(*a, **k):
        with _EDIT_LOCK:
            return fn(*a, **k)
    run.__name__ = fn.__name__
    run.__doc__ = fn.__doc__
    return run


@_serial
def skill_set(name, agent, on):
    if agent not in SKILL_DIR:
        raise ToolboxError('不认识这个 Agent')
    ents = _skill_entries(name)
    if not ents:
        raise ToolboxError('这个 Skill 是插件带的或只在项目里，这里不能开关')
    reading = [e for e in ents if agent in e['readers']]
    if on:
        if reading:
            return '它本来就能用'
        target = SKILL_DIR[agent] / ents[0]['path'].name
        if os.path.lexists(target):
            raise ToolboxError(f'{_pretty(target)} 已经有同名的东西了')
        target.parent.mkdir(parents=True, exist_ok=True)
        os.symlink(ents[0]['real'], target)
        _invalidate()
        return '打开了'
    for e in reading:
        if e['link']:
            e['path'].unlink()
            continue
        # 真文件夹：挪进 Skill 库，原来指向它的链接改指向新位置；同一个文件夹里其他还在用的家，给它们各放一个链接
        Path(LIB).mkdir(parents=True, exist_ok=True)
        dest = Path(LIB) / e['path'].name
        i = 2
        while dest.exists():
            dest = Path(LIB) / f"{e['path'].name}-{i}"
            i += 1
        shutil.move(str(e['path']), str(dest))
        _repoint(e['real'], str(dest))
        for o in e['readers'] - {agent}:
            t = SKILL_DIR[o] / e['path'].name
            if not os.path.lexists(t):
                t.parent.mkdir(parents=True, exist_ok=True)
                os.symlink(str(dest), t)
    _invalidate()
    return '关掉了'


@_serial
def skill_delete(name):
    ents = _skill_entries(name)
    if not ents:
        raise ToolboxError('这个 Skill 是插件带的或只在项目里，这里删不了')
    reals = {e['real'] for e in ents}
    for e in ents:
        if e['link'] and os.path.lexists(e['path']):
            e['path'].unlink()
    moved, kept = [], []
    managed = [os.path.realpath(str(x)) for x in list(SKILL_DIR.values()) + [SHARED_SKILLS] + ([LIB] if LIB else [])]
    for r in reals:
        rr = os.path.realpath(str(r))
        # 只删放在各家 Skill 目录 / Skill 库里的原件；链接指向别处（自己的源码库、别的项目）的，只拆链接，原件不动
        if os.path.isdir(rr) and any(rr.startswith(m.rstrip('/') + '/') for m in managed):
            moved.append(_pretty(_trash(r)))
            _repoint(r, None)
        elif os.path.isdir(rr):
            kept.append(_pretty(rr))
    _invalidate()
    return ('移到废纸篓了：' + '、'.join(moved) if moved else '已从各家拆掉') + ('；原件在 ' + '、'.join(kept) + '，不是 Volvox 管的，没动' if kept else '')


# ---------------- MCP：停用 / 启用 / 删除 / 复制给别家 ----------------
def _toml_key(k):
    return k if re.fullmatch(r'[A-Za-z0-9_-]+', k) else json.dumps(k)


def _toml_val(v):
    if isinstance(v, bool):
        return 'true' if v else 'false'
    if isinstance(v, (int, float)):
        return str(v)
    if isinstance(v, list):
        return '[' + ', '.join(_toml_val(x) for x in v) + ']'
    if isinstance(v, dict):
        return '{ ' + ', '.join(f'{_toml_key(str(k))} = {_toml_val(x)}' for k, x in v.items()) + ' }'
    return json.dumps(str(v), ensure_ascii=False)


def _toml_section_re(name):
    k = re.escape(name)
    return re.compile(r'^\[mcp_servers\.(?:' + k + r'|"' + k + r'")(\.[^\]]+)?\]\s*$')


def _toml_edit(path, fn):
    path = Path(path)
    txt = path.read_text(encoding='utf-8') if path.exists() else ''
    new = fn(txt)
    if not tomllib:
        raise ToolboxError('这台 Mac 的 Python 版本太旧（没有 tomllib），为了不写坏配置，暂时不能在这里改')
    if new == txt:
        raise ToolboxError('配置里没找到这一项（可能是写法特殊），没有改动；可以直接打开配置文件改')
    try:
        a, b = tomllib.loads(txt), tomllib.loads(new)
    except ValueError as e:
        raise ToolboxError('改完的配置格式不对，没有保存：' + str(e)[:80])
    # 保险：除了 mcp_servers 里的「一项」，其他内容必须一字不差（防止文本编辑误伤别的设置）
    ma, mb = a.pop('mcp_servers', {}) or {}, b.pop('mcp_servers', {}) or {}
    diff = [k for k in set(ma) | set(mb) if ma.get(k) != mb.get(k)]
    if a != b or len(diff) > 1:
        raise ToolboxError('改动会影响到别的设置，为了安全没有保存；可以直接打开配置文件改')
    _backup(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write(path, new, keep_mode=True, encoding='utf-8')   # 保留原文件权限（新文件 0600）


def _toml_remove(txt, name):
    lines, out, skip = txt.splitlines(keepends=True), [], False
    rx = _toml_section_re(name)
    for ln in lines:
        if ln.lstrip().startswith('['):
            skip = bool(rx.match(ln.strip()))
        if not skip:
            out.append(ln)
    return ''.join(out)


def _toml_set_enabled(txt, name, on):
    lines, out, inside, done = txt.splitlines(keepends=True), [], False, False
    rx = _toml_section_re(name)
    for ln in lines:
        st = ln.strip()
        if st.startswith('['):
            m = rx.match(st)
            if inside and not done:
                out.append(f'enabled = {"true" if on else "false"}\n')
                done = True
            inside = bool(m) and not m.group(1)
            out.append(ln)
            continue
        if inside and re.match(r'^enabled\s*=', st):
            out.append(f'enabled = {"true" if on else "false"}\n')
            done = True
            continue
        out.append(ln)
    if inside and not done:
        out.append(f'enabled = {"true" if on else "false"}\n')
    return ''.join(out)


def _toml_add(txt, agent, name, cfg):
    key = _toml_key(name)
    sec = [f'\n[mcp_servers.{key}]']
    url = cfg.get('url') or cfg.get('serverUrl') or cfg.get('httpUrl')
    if url:
        sec.append(f'url = {_toml_val(url)}')
        hd = cfg.get('headers') or cfg.get('http_headers') or {}
        if hd:
            sec.append(f'{"http_headers" if agent == "codex" else "headers"} = {_toml_val(hd)}')
    else:
        sec.append(f'command = {_toml_val(cfg.get("command") or "")}')
        if cfg.get('args'):
            sec.append(f'args = {_toml_val(list(cfg["args"]))}')
        if cfg.get('env'):
            sec.append(f'\n[mcp_servers.{key}.env]')
            sec += [f'{_toml_key(str(k))} = {_toml_val(v)}' for k, v in cfg['env'].items()]
    return txt.rstrip('\n') + '\n' + '\n'.join(sec) + '\n'


def _json_edit(path, fn):
    path = Path(path)
    d = _read_json(path) if path.exists() else {}
    if d is None:
        raise ToolboxError(_pretty(path) + ' 读不了')
    fn(d)
    _backup(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write(path, json.dumps(d, ensure_ascii=False, indent=2), encoding='utf-8')


def _claude_cli(args):
    exe = which('claude')
    if not exe:
        raise ToolboxError('找不到 claude 命令')
    p = subprocess.run([exe, 'mcp'] + args, capture_output=True, text=True, timeout=60, env=dict(os.environ, PATH=login_path()), cwd=str(HOME))
    if p.returncode != 0:
        raise ToolboxError('Claude 没改成：' + _mask((p.stderr or p.stdout).strip())[:160])


def _plain_cfg(cfg):
    url = cfg.get('url') or cfg.get('serverUrl') or cfg.get('httpUrl')
    if url:
        return {'url': url, 'headers': dict(cfg.get('headers') or cfg.get('http_headers') or {})}
    return {'command': cfg.get('command') or '', 'args': list(cfg.get('args') or []), 'env': dict(cfg.get('env') or {})}


def _raw_global(agent, name):
    r = RAW.get((agent, name))
    if not r or r['scope'] != '全局':
        raise ToolboxError('只能管全局的 MCP（项目里的请在项目里改）')
    return r


def _mcp_add(agent, name, cfg):
    cfg = _plain_cfg(cfg)
    if agent == 'claude':
        j = {'type': 'http', 'url': cfg['url'], 'headers': cfg['headers']} if 'url' in cfg else {'type': 'stdio', **cfg}
        _claude_cli(['add-json', name, json.dumps(j), '-s', 'user'])
    elif agent in ('codex', 'grokbuild'):
        _toml_edit(MCP_FILE[agent], lambda t: _toml_add(_toml_remove(t, name), agent, name, cfg))
    elif agent == 'gemini':
        j = {'url': cfg['url'], 'headers': cfg['headers']} if 'url' in cfg else cfg
        _json_edit(MCP_FILE['gemini'], lambda d: d.setdefault('mcpServers', {}).__setitem__(name, j))
    else:
        raise ToolboxError('不认识这个 Agent')


def _mcp_drop(agent, name):
    r = _raw_global(agent, name)
    if agent == 'claude':
        _claude_cli(['remove', name, '-s', 'user'])
    elif agent in ('codex', 'grokbuild'):
        _toml_edit(r['file'], lambda t: _toml_remove(t, name))
    else:
        _json_edit(r['file'], lambda d: (d.get('mcpServers') or {}).pop(name, None))


def _stash_load():
    try:
        return json.loads(Path(STASH).read_text()) if STASH else {}
    except (OSError, ValueError):
        return {}


def _stash_save(d):
    if not STASH:
        return
    atomic_write(STASH, json.dumps(d, ensure_ascii=False), mode=0o600)


@_serial
def mcp_action(op, name, agent, src=None):
    if op == 'disable':
        r = _raw_global(agent, name)
        if agent == 'codex':   # Codex 有官方的 enabled 开关：配置留着，只关掉
            _toml_edit(r['file'], lambda t: _toml_set_enabled(t, name, False))
        else:                  # 其他家：从配置里拿掉，原配置暂存在 Volvox（之后能一键启用）
            st = _stash_load()
            st[f'{agent}:{name}'] = r['cfg']
            _stash_save(st)
            _mcp_drop(agent, name)
        msg = '停用了'
    elif op == 'enable':
        r = RAW.get((agent, name))
        if r and agent == 'codex' and r['cfg'].get('enabled') is False:
            _toml_edit(r['file'], lambda t: _toml_set_enabled(t, name, True))
        else:
            st = _stash_load()
            cfg = st.get(f'{agent}:{name}')
            if not cfg:
                raise ToolboxError('找不到停用前的配置')
            _mcp_add(agent, name, cfg)
            st.pop(f'{agent}:{name}', None)
            _stash_save(st)
        msg = '启用了'
    elif op == 'remove':
        st = _stash_load()
        if f'{agent}:{name}' in st and not RAW.get((agent, name)):
            st.pop(f'{agent}:{name}')
            _stash_save(st)
        else:
            _mcp_drop(agent, name)
        msg = '删掉了（配置文件改之前备份过）'
    elif op == 'copy':
        r = _raw_global(src, name)
        _mcp_add(agent, name, r['cfg'])
        msg = '加上了'
    elif op == 'tool_perm':   # 每个工具：总是允许 / 每次问 / 禁用（src = {tools: [...], state}）
        src = src if isinstance(src, dict) else {}
        # 工具权限每次取工具箱时都现读，不用清缓存、也不用重扫（改完页面马上取，秒回）
        return tool_perm_set(name, agent, src.get('tools') if isinstance(src.get('tools'), list) else [], src.get('state'))
    else:
        raise ToolboxError('不认识的操作')
    RAW.clear()
    _invalidate()
    return msg


def _mcp_remove_all(name):
    """从所有接了它（全局）或停用暂存着它的家删掉；项目里配的不动"""
    RAW.clear()
    scan_mcp(None)
    ags = [a for a in AGENTS if (RAW.get((a, name)) or {}).get('scope') == '全局']
    ags += [a for a in mcp_stashed().get(name, []) if a not in ags]
    if not ags:
        raise ToolboxError('只在项目里配的，这里删不了')
    for a in ags:
        RAW.clear()
        scan_mcp(None)   # 每删一家，配置文件都变了：重读一遍再删下一家
        mcp_action('remove', name, a)
    return '从 ' + '、'.join({'claude': 'Claude', 'codex': 'Codex', 'gemini': 'Gemini', 'grokbuild': 'Grok'}[a] for a in ags) + ' 删掉了'


@_serial
def batch_delete(items):
    """批量删除（页面上已经让用户确认过清单）：每项 {t: skill|mcp|cli, name}。
    一项失败不影响别的，逐项给结果。Skill 移到废纸篓；MCP 改配置前都备份；命令行工具用原来的装法卸载。"""
    out = []
    for it in list(items or [])[:300]:
        t, name = str((it or {}).get('t')), str((it or {}).get('name') or '')
        try:
            if not name:
                raise ToolboxError('没有名字')
            if t == 'skill':
                msg = skill_delete(name)
            elif t == 'mcp':
                msg = _mcp_remove_all(name)
            elif t == 'cli':
                msg = cli_run(name, 'uninstall')[0]
            else:
                raise ToolboxError('不认识的类型')
            out.append({'t': t, 'name': name, 'ok': True, 'msg': msg})
        except (ToolboxError, OSError, subprocess.SubprocessError, ValueError) as e:
            out.append({'t': t, 'name': name, 'ok': False, 'msg': str(e)[:200]})
    RAW.clear()
    _invalidate()
    return out


def mcp_stashed():
    out = {}
    for k in _stash_load():
        a, _, n = k.partition(':')
        out.setdefault(n, []).append(a)
    return out


# ---------------- MCP 里每个工具：总是允许 / 每次问 / 禁用（12-06，四家都在本机实测过写法） ----------------
# - Claude：~/.claude/settings.json 的 permissions.allow / ask / deny 里写 mcp__<MCP>__<工具>（deny = 禁用：工具直接从它的列表里消失）
# - Codex：~/.codex/config.toml [mcp_servers.<MCP>] disabled_tools = [...]（禁用）；
#          [mcp_servers.<MCP>.tools.<工具>] approval_mode = "approve"（总是允许）/ "prompt"（每次问）；不写 = "auto"（它自己判断）
# - Gemini（agy）：~/.gemini/antigravity-cli/settings.json 的 permissions.allow / ask 里写 mcp(<MCP>/<工具>)；
#          禁用 = ~/.gemini/config/mcp_config.json 里这个 MCP 的 disabledTools（工具直接隐藏）
# - Grok：~/.grok/config.toml [permission] allow / ask 里写 MCPTool(<MCP>__<工具>)；禁用 = [disabled_mcp_tools] <MCP> = [...]
#          Grok 也读 ~/.claude/settings.json 的规则（几处规则取最严的），所以 Claude 设了禁用 / 每次问，Grok 也跟着
# 每次改：先备份到 backups/toolbox，改完再解析一遍、核对只动了这几个工具，不对就恢复原样。
PERM_FILE = {'claude': HOME / '.claude/settings.json', 'codex': HOME / '.codex/config.toml',
             'gemini': HOME / '.gemini/antigravity-cli/settings.json', 'grokbuild': HOME / '.grok/config.toml'}
PERM_LEVEL = {None: 0, 'allow': 1, 'ask': 2, 'off': 3}
PERM_LABEL = {None: '没单独设', 'allow': '总是允许', 'ask': '每次问', 'off': '禁用'}
PERM_DEFAULT = {'claude': '没单独设的：按这段对话的权限档来（一般会先问你）', 'codex': '没单独设的：Codex 自己判断要不要问',
                'gemini': '没单独设的：每次都会先问你', 'grokbuild': '没单独设的：按这段对话的权限档来'}
AG_NAME = {'claude': 'Claude', 'codex': 'Codex', 'gemini': 'Gemini', 'grokbuild': 'Grok'}


def _cn(x):   # Claude 规则里的名字：不是字母数字 _ - 的字符都换成 _
    return re.sub(r'[^A-Za-z0-9_-]', '_', str(x))


def _jlists(d):
    p = d.get('permissions') if isinstance(d, dict) else None
    p = p if isinstance(p, dict) else {}
    return {k: [x for x in p[k] if isinstance(x, str)] if isinstance(p.get(k), list) else [] for k in ('allow', 'ask', 'deny')}


def _lstate(lists, rules):
    for k, st in (('deny', 'off'), ('ask', 'ask'), ('allow', 'allow')):
        if any(r in lists.get(k, []) for r in rules):
            return st
    return None


def _rules(agent, s, t):
    if agent == 'claude':
        return [f'mcp__{_cn(s)}__{_cn(t)}']
    if agent == 'gemini':
        return [f'mcp({s}/{t})']
    if agent == 'grokbuild':
        return [f'MCPTool({s}__{t})', f'mcp__{s}__{t}']
    return []


def _wide_rules(agent, s):   # 管整个 MCP 的规则（这里只提示，不改）
    return {'claude': [f'mcp__{_cn(s)}', f'mcp__{_cn(s)}__*'], 'gemini': [f'mcp({s}/*)', f'mcp({s})'],
            'grokbuild': [f'MCPTool({s}__*)', f'mcp__{s}', f'mcp__{s}__*']}.get(agent, [])


def _claude_state(d, s, t):
    return _lstate(_jlists(d), _rules('claude', s, t))


def _codex_state(data, s, t):
    srv = ((data or {}).get('mcp_servers') or {}).get(s) or {}
    dis, en = srv.get('disabled_tools') or [], srv.get('enabled_tools')
    if t in dis or (isinstance(en, list) and t not in en):
        return 'off'
    mode = (((srv.get('tools') or {}).get(t)) or {}).get('approval_mode') if isinstance((srv.get('tools') or {}).get(t), dict) else None
    return {'approve': 'allow', 'prompt': 'ask'}.get(mode)


def _gemini_state(sd, md, s, t):
    srv = ((md or {}).get('mcpServers') or {}).get(s) or {}
    en = srv.get('enabledTools')
    if t in (srv.get('disabledTools') or []) or (isinstance(en, list) and t not in en):
        return 'off'
    return _lstate(_jlists(sd), _rules('gemini', s, t))


def _grok_lists(data):
    p = (data or {}).get('permission')
    p = p if isinstance(p, dict) else {}
    out = {k: [x for x in p[k] if isinstance(x, str)] if isinstance(p.get(k), list) else [] for k in ('allow', 'ask', 'deny')}
    for r in p.get('rules') or []:   # 结构化写法 { action, tool = "mcp", pattern }
        if isinstance(r, dict) and r.get('tool') == 'mcp' and r.get('action') in out and r.get('pattern'):
            out[r['action']].append('MCPTool(' + str(r['pattern']) + ')')
    return out


def _grok_state(data, s, t):
    if t in (((data or {}).get('disabled_mcp_tools') or {}).get(s) or []):
        return 'off'
    return _lstate(_grok_lists(data), _rules('grokbuild', s, t))


def _perm_ctx():
    """一次把五个文件都读进来（读不了的记成 False）"""
    def j(p):
        return _read_json(p) if Path(p).exists() else {}

    def tl(p):
        return _read_toml(p) if Path(p).exists() else {}
    c = {'claude': j(PERM_FILE['claude']), 'codex': tl(PERM_FILE['codex']), 'gemini': j(PERM_FILE['gemini']),
         'gemini_mcp': j(MCP_FILE['gemini']), 'grokbuild': tl(PERM_FILE['grokbuild'])}
    return {k: (False if v is None else v) for k, v in c.items()}


def _agent_state(ctx, agent, s, t):
    if agent == 'claude':
        return _claude_state(ctx['claude'], s, t)
    if agent == 'codex':
        return _codex_state(ctx['codex'], s, t)
    if agent == 'gemini':
        return _gemini_state(ctx['gemini'], ctx['gemini_mcp'], s, t)
    return _grok_state(ctx['grokbuild'], s, t)


def _ruled_tools(ctx, s):
    """配置里已经单独设过的工具（还没检测、不知道工具清单时，也能看到并改回去）"""
    out = set()
    pre = f'mcp__{_cn(s)}__'
    for lst in _jlists(ctx['claude'] or {}).values():
        out |= {x[len(pre):] for x in lst if x.startswith(pre) and x[len(pre):] not in ('', '*')}
    srv = ((ctx['codex'] or {}).get('mcp_servers') or {}).get(s) or {}
    out |= {x for x in srv.get('disabled_tools') or [] if isinstance(x, str)}
    out |= {k for k, v in (srv.get('tools') or {}).items() if isinstance(v, dict) and v.get('approval_mode') in ('approve', 'prompt')}
    for lst in _jlists(ctx['gemini'] or {}).values():
        out |= {m.group(1) for m in (re.match(r'^mcp\(' + re.escape(s) + r'/(.+)\)$', x) for x in lst) if m and m.group(1) != '*'}
    out |= {x for x in ((((ctx['gemini_mcp'] or {}).get('mcpServers') or {}).get(s) or {}).get('disabledTools') or []) if isinstance(x, str)}
    for lst in _grok_lists(ctx['grokbuild'] or {}).values():
        for x in lst:
            m = re.match(r'^(?:MCPTool\(' + re.escape(s) + r'__(.+)\)|mcp__' + re.escape(s) + r'__(.+))$', x)
            if m and (m.group(1) or m.group(2)) != '*':
                out.add(m.group(1) or m.group(2))
    out |= {x for x in ((((ctx['grokbuild'] or {}).get('disabled_mcp_tools') or {}).get(s)) or []) if isinstance(x, str)}
    return out


def tool_perms(name, tools=None, ctx=None):
    """这个 MCP 在接了它的每一家：每个工具现在是 总是允许 / 每次问 / 禁用 / 没单独设。
    {tools: [...], agents: {agent: {ok, why, file, dflt, tools: {工具: 状态}, notes: {工具: 说明}, wide: [...]}}}"""
    ctx = ctx or _perm_ctx()
    tools = list(dict.fromkeys(list(tools or []) + sorted(_ruled_tools(ctx, name) - set(tools or []))))
    out = {}
    for ag in AGENTS:
        r = RAW.get((ag, name))
        if not r:
            continue
        e = {'ok': False, 'why': '', 'file': _pretty(PERM_FILE[ag]), 'dflt': PERM_DEFAULT[ag], 'tools': {}, 'notes': {}, 'wide': []}
        out[ag] = e
        cfg = r['cfg']
        if cfg.get('enabled', True) is False or cfg.get('disabled'):
            e['why'] = '这个 MCP 在它那里停用了，先启用才能一个个设'
            continue
        if r['scope'] != '全局':
            e['why'] = '这是项目里接的 MCP，这里只管全局接的'
            continue
        if ag == 'gemini' and os.path.realpath(r['file']) != os.path.realpath(MCP_FILE['gemini']):
            e['why'] = '这是 Gemini CLI 的配置，Volvox 用的 agy 不读它'
            continue
        bad = [k for k in ((ag,) if ag != 'gemini' else ('gemini', 'gemini_mcp')) if ctx[k] is False]
        if bad:
            e['why'] = '配置文件读不了（格式可能有问题），为了不写坏先不改'
            continue
        e['ok'] = True
        lists = _grok_lists(ctx['grokbuild']) if ag == 'grokbuild' else _jlists(ctx[ag]) if ag in ('claude', 'gemini') else {}
        e['wide'] = [x for x in _wide_rules(ag, name) for v in lists.values() if x in v]
        for t in tools:
            st = _agent_state(ctx, ag, name, t)
            e['tools'][t] = st
            if ag == 'codex':
                srv = (ctx['codex'].get('mcp_servers') or {}).get(name) or {}
                tc = (srv.get('tools') or {}).get(t)
                if isinstance(tc, dict) and tc.get('approval_mode') == 'writes':
                    e['notes'][t] = '现在设的是「只在它要改东西时问」'
            if ag == 'grokbuild':
                cs = _claude_state(ctx['claude'] or {}, name, t)
                if PERM_LEVEL[cs] > PERM_LEVEL[st]:
                    e['notes'][t] = f'Claude 那边设了「{PERM_LABEL[cs]}」，Grok 也读 Claude 的设置，实际按「{PERM_LABEL[cs]}」来'
    return {'tools': tools, 'agents': out}


# ---- TOML 文本小改：只动一行（或一小节），其余原样保留 ----
def _toml_line_info(lines):
    """每一行开头时：方括号嵌套深度、是不是在多行字符串里（用来认出真正的 [小节] 和跨行数组）"""
    info, depth, ml = [], 0, None
    for ln in lines:
        info.append((depth, ml))
        i, n, s = 0, len(ln), None
        while i < n:
            c = ln[i]
            if ml:
                if ln.startswith(ml, i):
                    i, ml = i + 3, None
                    continue
                i += 2 if (ml == '"""' and c == '\\') else 1
                continue
            if s:
                if s == '"' and c == '\\':
                    i += 2
                    continue
                if c == s:
                    s = None
                i += 1
                continue
            if ln.startswith('"""', i) or ln.startswith("'''", i):
                ml = ln[i:i + 3]
                i += 3
                continue
            if c in '"\'':
                s = c
            elif c == '#':
                break
            elif c == '[':
                depth += 1
            elif c == ']':
                depth -= 1
            i += 1
        depth = max(depth, 0)
    info.append((depth, ml))
    return info


def _toml_secs(lines):
    info = _toml_line_info(lines)
    secs, cur = [], (None, -1)
    for i, ln in enumerate(lines):
        if info[i] == (0, None) and ln.lstrip().startswith('['):
            secs.append((cur[0], cur[1], i))
            cur = (re.sub(r'\s*#[^\]"\']*$', '', ln.strip()), i)
    secs.append((cur[0], cur[1], len(lines)))
    return secs, info


def _toml_put(txt, hdr_rx, hdr_text, key, val, create=True, insert_at=None):
    """在 hdr_rx 那一节里把 key 设成 val（TOML 文本）；val=None = 删掉这一行，删完这一节空了就连标题一起拿掉。
    这一节不存在：create=True 时新建（insert_at(lines) 给位置，默认放文件末尾）。"""
    lines = txt.splitlines(keepends=True)
    if lines and not lines[-1].endswith('\n'):
        lines[-1] += '\n'
    secs, info = _toml_secs(lines)
    sec = next((x for x in secs if x[0] and hdr_rx.match(x[0])), None)
    line = None if val is None else f'{key} = {val}\n'
    if not sec:
        if line is None:
            return ''.join(lines)
        if not create:
            raise ToolboxError('配置里这一项的写法特殊（不是单独一节），为了不写坏没有改；可以打开配置文件手动改')
        at = insert_at(lines, secs) if insert_at else len(lines)
        lines[at:at] = ['\n', hdr_text + '\n', line]
        return ''.join(lines)
    _, start, end = sec
    krx = re.compile(r'^\s*(?:' + re.escape(key) + r'|"' + re.escape(key.strip('"')) + r'"|\'' + re.escape(key.strip('"')) + r'\')\s*=')
    for i in range(start + 1, end):
        if info[i] == (0, None) and krx.match(lines[i]):
            j = i
            while j + 1 < end and info[j + 1] != (0, None):
                j += 1
            lines[i:j + 1] = [line] if line else []
            if not line:
                end -= j + 1 - i
                body = [x for x in lines[start + 1:end] if x.strip() and not x.strip().startswith('#')]
                if not body:   # 这一节空了：拿掉标题（和前面那一空行），剩下的空行留着
                    del lines[start]
                    if start > 0 and not lines[start - 1].strip():
                        del lines[start - 1]
            return ''.join(lines)
    if line is None:
        return ''.join(lines)
    k = end
    while k - 1 > start and not lines[k - 1].strip():
        k -= 1
    lines.insert(k, line)
    return ''.join(lines)


def _toml_arr(lst):
    return '[' + ', '.join(json.dumps(str(x), ensure_ascii=False) for x in lst) + ']'


def _json_text(d, orig):
    asc = bool(orig) and json.dumps(json.loads(orig), indent=2, ensure_ascii=True) == orig.rstrip('\n')
    return json.dumps(d, indent=2, ensure_ascii=asc) + ('\n' if (orig.endswith('\n') or not orig) else '')


def _atomic_write(path, text):
    # 软链接写到它指向的真实文件；保留原权限（新文件 0600）
    atomic_write(path, text, keep_mode=True, encoding='utf-8', follow_symlinks=True)


def _commit(changes):
    """changes: [(路径, 新内容, 解析函数, 备份名前缀)]。全部先备份，再一个个原子写入；写完重新解析，有一个不对就全部恢复原样。"""
    if not BACKUP:
        raise ToolboxError('没有备份目录，为了安全不改')
    done = []
    try:
        for path, text, parse, tag in changes:
            existed = Path(path).exists()
            bk = _backup(path, tag) if existed else None
            if existed and not bk:
                raise ToolboxError('备份没做成，没有改')
            done.append((path, bk))
            _atomic_write(path, text)
            parse(Path(os.path.realpath(str(path))).read_text(encoding='utf-8'))
    except Exception as e:   # noqa: BLE001
        for path, bk in done:
            try:
                if bk:
                    _atomic_write(path, Path(bk).read_text(encoding='utf-8'))
            except OSError:
                pass
        raise ToolboxError('改完检查没通过，已经恢复原样：' + str(e)[:120]) if not isinstance(e, ToolboxError) else e


def _json_rules_edit(d, rules_by_tool, state):
    """在 permissions.allow / ask / deny 里：先把这些工具的规则都拿掉，再按 state 加一条。
    原本没有、或因为这次删空了的列表顺手拿掉；原来就是空列表的保留。"""
    target = {'allow': 'allow', 'ask': 'ask', 'off': 'deny'}.get(state)
    had = 'permissions' in d
    p = d.setdefault('permissions', {})
    if not isinstance(p, dict):
        raise ToolboxError('permissions 不是正常的格式，为了不写坏没有改')
    before = {k: (list(p[k]) if isinstance(p.get(k), list) else None) for k in ('allow', 'ask', 'deny')}
    n0 = len(p) if had else 0
    for k in ('allow', 'ask', 'deny'):
        if k in p and not isinstance(p[k], list):
            raise ToolboxError(f'permissions.{k} 不是列表，为了不写坏没有改')
    for rules in rules_by_tool:
        for k in ('allow', 'ask', 'deny'):
            if isinstance(p.get(k), list):
                p[k] = [x for x in p[k] if x not in rules]
        if target:
            lst = p.setdefault(target, [])
            if rules[0] not in lst:
                lst.append(rules[0])
    for k in ('allow', 'ask', 'deny'):
        if k in p and not p[k] and before[k] != []:
            del p[k]
    if not p and (not had or n0):   # permissions 是这次新建的、或者这次删空的：整个拿掉
        del d['permissions']


def _same_except(a, b, path_keys):
    """a、b 两份解析结果：除了 path_keys 指的地方，其他必须一样（拿掉后变空的上一层也一起拿掉，新建 / 删空的小节不算改动）"""
    import copy

    def strip(x):
        x = copy.deepcopy(x)
        for keys in path_keys:
            chain, cur = [], x
            for k in keys[:-1]:
                if not isinstance(cur, dict) or not isinstance(cur.get(k), dict):
                    cur = None
                    break
                chain.append((cur, k))
                cur = cur[k]
            if isinstance(cur, dict):
                cur.pop(keys[-1], None)
                for parent, k in reversed(chain):
                    if parent.get(k) == {}:
                        parent.pop(k)
                    else:
                        break
        return x
    return strip(a) == strip(b)


def _perm_write(agent, s, tools, state):
    if agent in ('claude', 'gemini'):
        path = PERM_FILE[agent]
        orig = path.read_text(encoding='utf-8') if path.exists() else ''
        d0 = json.loads(orig) if orig.strip() else {}
        if not isinstance(d0, dict):
            raise ToolboxError(_pretty(path) + ' 格式不对，没有改')
        d = json.loads(json.dumps(d0))
        _json_rules_edit(d, [_rules(agent, s, t) for t in tools], state if (agent == 'claude' or state != 'off') else None)
        changes = []
        if d != d0:
            if not _same_except(d0, d, [('permissions', 'allow'), ('permissions', 'ask'), ('permissions', 'deny')]):
                raise ToolboxError('改动会影响到别的设置，为了安全没有保存')
            changes.append((path, _json_text(d, orig), json.loads, agent))
        md0 = md = None
        if agent == 'gemini':
            mp = MCP_FILE['gemini']
            morig = mp.read_text(encoding='utf-8')
            md0 = json.loads(morig)
            md = json.loads(morig)
            srv = ((md.get('mcpServers') or {}).get(s))
            if not isinstance(srv, dict):
                raise ToolboxError('agy 的 MCP 配置里没找到它')
            dis_had = 'disabledTools' in srv
            dis = list(srv.get('disabledTools') or [])
            en = srv.get('enabledTools')
            for t in tools:
                if state == 'off' and t not in dis:
                    dis.append(t)
                if state != 'off':
                    dis = [x for x in dis if x != t]
                    if isinstance(en, list) and t not in en:
                        en.append(t)
            if dis or (dis_had and not srv.get('disabledTools')):
                srv['disabledTools'] = dis
            else:
                srv.pop('disabledTools', None)
            if md != md0:
                if not _same_except(md0, md, [('mcpServers', s, 'disabledTools'), ('mcpServers', s, 'enabledTools')]):
                    raise ToolboxError('改动会影响到别的设置，为了安全没有保存')
                changes.append((mp, _json_text(md, morig), json.loads, 'gemini-mcp'))
        for t in tools:
            got = _claude_state(d, s, t) if agent == 'claude' else _gemini_state(d, md if md is not None else md0, s, t)
            if got != state:
                raise ToolboxError(f'「{t}」改完核对不上（{PERM_LABEL[got]}），没有保存；可能有管整个 MCP 的规则')
        return changes
    path = PERM_FILE[agent]
    orig = path.read_text(encoding='utf-8') if path.exists() else ''
    if not tomllib:
        raise ToolboxError('这台 Mac 的 Python 版本太旧（没有 tomllib），为了不写坏配置，暂时不能在这里改')
    a = tomllib.loads(orig)
    new = orig
    if agent == 'codex':
        srv = (a.get('mcp_servers') or {}).get(s)
        if not isinstance(srv, dict):
            raise ToolboxError('Codex 配置里没找到它')
        main_rx = _toml_section_re(s)
        mrx = re.compile(r'^\[mcp_servers\.(?:' + re.escape(s) + r'|"' + re.escape(s) + r'")\]$')
        dis0 = [x for x in srv.get('disabled_tools') or []]
        dis = list(dis0)
        en0 = srv.get('enabled_tools')
        en = list(en0) if isinstance(en0, list) else None
        for t in tools:
            if state == 'off':
                if t not in dis:
                    dis.append(t)
            else:
                dis = [x for x in dis if x != t]
                if en is not None and t not in en:
                    en.append(t)
        if dis != dis0:
            new = _toml_put(new, mrx, None, 'disabled_tools', _toml_arr(dis) if dis else None, create=False)
        if en is not None and en != en0:
            new = _toml_put(new, mrx, None, 'enabled_tools', _toml_arr(en), create=False)

        def after_server(lines, secs):
            last = None
            for h, st, en_ in secs:
                if h and main_rx.match(h):
                    last = (st, en_)
                elif last:
                    break
            if not last:
                return len(lines)
            k = last[1]
            while k - 1 > last[0] and not lines[k - 1].strip():
                k -= 1
            return k
        mode = {'allow': 'approve', 'ask': 'prompt'}.get(state)
        for t in tools:
            trx = re.compile(r'^\[mcp_servers\.(?:' + re.escape(s) + r'|"' + re.escape(s) + r'")\.tools\.(?:' + re.escape(t) + r'|"' + re.escape(t) + r'")\]$')
            cur = (srv.get('tools') or {}).get(t)
            if not mode and not (isinstance(cur, dict) and 'approval_mode' in cur):
                continue
            new = _toml_put(new, trx, f'[mcp_servers.{_toml_key(s)}.tools.{_toml_key(t)}]', 'approval_mode', json.dumps(mode) if mode else None, insert_at=after_server)
        keep = [('mcp_servers', s, 'disabled_tools'), ('mcp_servers', s, 'enabled_tools')] + [('mcp_servers', s, 'tools', t) for t in tools]
        check = _codex_state
    else:
        p = a.get('permission') or {}
        if any(isinstance(r, dict) and r.get('tool') == 'mcp' and str(r.get('pattern')) in [f'{s}__{t}' for t in tools] for r in p.get('rules') or []):
            raise ToolboxError('Grok 配置里用 rules = [...] 写过这个工具的规则，这里不改；可以打开 ~/.grok/config.toml 手动改')
        prx = re.compile(r'^\[\s*permission\s*\]$')
        target = {'allow': 'allow', 'ask': 'ask'}.get(state)
        for k in ('allow', 'ask', 'deny'):
            lst0 = p.get(k)
            if lst0 is not None and not isinstance(lst0, list):
                raise ToolboxError(f'Grok 配置里 permission.{k} 不是列表，没有改')
            lst = list(lst0 or [])
            for t in tools:
                lst = [x for x in lst if x not in _rules('grokbuild', s, t)]
                if k == target:
                    lst.append(_rules('grokbuild', s, t)[0])
            if lst != list(lst0 or []):
                new = _toml_put(new, prx, '[permission]', k, _toml_arr(lst) if lst else None)
        dm = a.get('disabled_mcp_tools') or {}
        d0 = list(dm.get(s) or [])
        d1 = [x for x in d0 if x not in tools] + ([t for t in tools] if state == 'off' else [])
        if d1 != d0:
            new = _toml_put(new, re.compile(r'^\[\s*disabled_mcp_tools\s*\]$'), '[disabled_mcp_tools]', _toml_key(s), _toml_arr(d1) if d1 else None)
        keep = [('permission', 'allow'), ('permission', 'ask'), ('permission', 'deny'), ('disabled_mcp_tools', s)]
        check = _grok_state
    if new == orig:
        return []
    try:
        b = tomllib.loads(new)
    except ValueError as e:
        raise ToolboxError('改完的配置格式不对，没有保存：' + str(e)[:80])
    if not _same_except(a, b, keep):
        raise ToolboxError('改动会影响到别的设置，为了安全没有保存；可以打开配置文件手动改')
    for t in tools:
        got = check(b, s, t)
        if got != state:
            raise ToolboxError(f'「{t}」改完核对不上（{PERM_LABEL[got]}），没有保存')
    return [(path, new, tomllib.loads, agent)]


@_serial
def tool_perm_set(name, agent, tools, state):
    """页面上已经让用户确认过：把 name 这个 MCP 在 agent 那里的 tools 设成 state（allow / ask / off；None = 恢复成没单独设）"""
    state = None if state in (None, '', 'default') else str(state)
    if state not in PERM_LEVEL:
        raise ToolboxError('不认识的状态')
    if agent not in PERM_FILE:
        raise ToolboxError('不认识这个 Agent')
    tools = list(dict.fromkeys(str(t) for t in (tools or []) if str(t)))[:500]
    if not tools:
        raise ToolboxError('没选工具')
    if any(re.search(r'[\x00-\x1f\x7f]', t) for t in tools + [name]):
        raise ToolboxError('名字里有看不见的字符，没有改')
    scan_mcp(None)   # 现读一遍各家接了哪些 MCP（别的操作会清空 RAW；也免得用到旧的）
    ctx = _perm_ctx()
    known = set((CHECK.get(name) or {}).get('tools') or []) | _ruled_tools(ctx, name)
    bad = [t for t in tools if t not in known]
    if bad:
        raise ToolboxError('不认识这些工具：' + '、'.join(bad[:5]) + '（先点「重新检测」）')
    info = tool_perms(name, list(known), ctx)['agents'].get(agent)
    if not info:
        raise ToolboxError(f'{AG_NAME[agent]} 没接这个 MCP')
    if not info['ok']:
        raise ToolboxError(info['why'])
    todo = [t for t in tools if info['tools'].get(t) != state]
    if todo:
        _commit(_perm_write(agent, name, todo, state))
    n = len(tools)
    return f'{AG_NAME[agent]}：{tools[0] if n == 1 else str(n) + " 个工具"} → {PERM_LABEL[state] if state else "恢复成没单独设"}（新开的对话生效）'


# ---------------- 命令行工具：卸载 / 更新（用它原来的装法） ----------------
def cli_commands(c):
    pkg, mgr = c.get('pkg'), c.get('mgr')
    if c.get('agent') or not pkg:
        return None
    return {'npm': {'uninstall': ['npm', 'uninstall', '-g', pkg], 'update': ['npm', 'install', '-g', pkg + '@latest']},
            'brew': {'uninstall': ['brew', 'uninstall', pkg], 'update': ['brew', 'upgrade', pkg]},
            'uv': {'uninstall': ['uv', 'tool', 'uninstall', pkg], 'update': ['uv', 'tool', 'upgrade', pkg]}}.get(mgr)


# 能不能在工具箱里卸载，后台这两张表说了算（页面只是照着不显示方框和「卸载」按钮；单个卸载、批量删除都走 cli_run，都会被拦）。
# Homebrew 装的默认都算「系统基础程序」：java / python / node / git / ffmpeg / gh / yt-dlp / pkgconf 这类别的软件也在用，
# 小白在这里「全选 + 删除所选」会把整台电脑的公共依赖卸掉。只有下面这些专门给 AI 帮手用的 Homebrew 包才放行。
BREW_AI_ONLY = {'gemini-cli', 'codex', 'aider', 'ollama', 'llm', 'opencode', 'block-goose-cli', 'qwen-code', 'whisper-cpp'}
# 不管是怎么装的（npm / uv 也一样），叫这些名字的一律不让在这里卸
BASE_CLI = {'node', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'deno', 'python', 'python3', 'pip', 'pip3', 'pipx', 'uv', 'uvx', 'git', 'git-lfs', 'brew',
            'java', 'openjdk', 'ruby', 'perl', 'go', 'rustc', 'cargo', 'rustup', 'bash', 'zsh', 'fish', 'curl', 'wget', 'ssh', 'openssl',
            'make', 'cmake', 'gcc', 'clang', 'pkgconf', 'pkg-config', 'ffmpeg', 'ffprobe', 'gh', 'yt-dlp', 'jq', 'rg', 'ripgrep',
            'sqlite', 'sqlite3', 'docker', 'pandoc', 'imagemagick', 'magick', 'tmux'}


def cli_shared(c):
    """是不是系统基础程序（这台 Mac 上别的软件也在用）：是的话工具箱里只看、能更新，不能卸载。"""
    if c.get('agent'):
        return False   # 四家 Agent 自己的命令行另算（本来就不能在这里卸）
    pkg = str(c.get('pkg') or '')
    base = pkg.split('@')[0] if c.get('mgr') == 'brew' else pkg   # Homebrew 的 openjdk@17 → openjdk；npm 的 @scope/name 原样
    if c.get('name') in BASE_CLI or base in BASE_CLI:
        return True
    return c.get('mgr') == 'brew' and base not in BREW_AI_ONLY


def cli_run(name, op):
    c = next((x for x in scan_clis() if x['name'] == name), None)
    if not c:
        raise ToolboxError('找不到这个命令行工具')
    if op == 'uninstall' and cli_shared(c):
        raise ToolboxError(f'{name} 是系统基础程序，这台 Mac 上别的软件也可能在用，Volvox 不在这里卸载它')
    cmds = cli_commands(c)
    if not cmds or op not in cmds:
        raise ToolboxError('这个工具 Volvox 不知道怎么' + ('卸载' if op == 'uninstall' else '更新'))
    argv = cmds[op]
    exe = which(argv[0])
    if not exe:
        raise ToolboxError('找不到 ' + argv[0])
    p = subprocess.run([exe] + argv[1:], capture_output=True, text=True, timeout=600, env=dict(os.environ, PATH=login_path()), cwd=str(HOME))
    _invalidate()
    tail = _mask((p.stdout + '\n' + p.stderr).strip())[-600:]
    if p.returncode != 0:
        raise ToolboxError(('卸载' if op == 'uninstall' else '更新') + '没成功：' + tail[-200:])
    return ('卸载好了' if op == 'uninstall' else '更新好了'), tail
