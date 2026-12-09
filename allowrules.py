"""Volvox · 「以后都不问」的放行规则（12-05）

在审批时点了「允许，以后 … 都不问」，各家会把规则永久写进自己的配置。这里把它们集中列出来、可以撤销：
- Claude：<项目及上级目录>/.claude/settings.local.json、~/.claude/settings.local.json 的 permissions.allow
  （~/.claude/settings.json 是用户自己写的全局规则，不在这里改）
- Codex：~/.codex/rules/*.rules 里 decision="allow" 的 prefix_rule
- Gemini（agy）：~/.gemini/antigravity-cli/settings.json 的 permissions.allow / allowedCommands
- Grok：~/.grok/sessions/<项目路径>/permission_grok-pager.toml 的 allowed_* / disallowed_*（按项目记；「以后都不允许」也列出来）
撤销前把原文件备份到 运行目录/backups/allowrules/。
"""
import json, os, re, shutil, time
from pathlib import Path

from fsutil import atomic_write   # 原子写（临时文件 + os.replace），各模块共用一份

try:
    import tomllib
except ImportError:   # 打包版用的 /usr/bin/python3 是 3.9，没有 tomllib：Grok 规则只能看不能改（同 toolbox.py）
    tomllib = None
NO_TOML = '这台 Mac 的 Python 版本太旧（没有 tomllib），为了不写坏配置，Grok 的规则暂时不能在这里读写；可以直接打开它的规则文件改'

HOME = Path.home()
BACKUP = HOME / 'Library/Application Support/Volvox/backups/allowrules'
STOP = {HOME, HOME.parent, Path('/'), Path('/Volumes')}


def _claude_files(project):
    out, seen = [], set()
    p = Path(project).resolve() if project and os.path.isdir(project) else None
    while p and p not in STOP and len(out) < 6:
        f = p / '.claude' / 'settings.local.json'
        if f.is_file() and f not in seen:
            seen.add(f); out.append((f, '这个项目' if not out else '上级文件夹 ' + p.name))
        p = p.parent
    g = HOME / '.claude' / 'settings.local.json'
    if g.is_file() and g not in seen:
        out.append((g, '所有项目'))
    return out


def _json_list(f, keys):
    try:
        d = json.loads(f.read_text())
    except (OSError, ValueError):
        return []
    rules = []
    for k in keys:
        cur = d
        for part in k.split('.'):
            cur = cur.get(part) if isinstance(cur, dict) else None
        if isinstance(cur, list):
            rules += [str(x) for x in cur if isinstance(x, (str, int, float))]
    return rules


def _codex_rules(f):
    out = []
    try:
        for ln in f.read_text().splitlines():
            if 'prefix_rule(' in ln and re.search(r'decision\s*=\s*"allow"', ln):
                m = re.search(r'pattern\s*=\s*\[(.*?)\]', ln)
                out.append(' '.join(re.findall(r'"((?:[^"\\]|\\.)*)"', m.group(1))) if m else ln.strip())
    except OSError:
        pass
    return out


GROK_ALLOW = ('allowed_bash_commands', 'allowed_bash_globs', 'allowed_web_fetch_domains', 'allowed_mcp_tools', 'allowed_mcp_servers')
GROK_DENY = ('disallowed_bash_commands', 'disallowed_web_fetch_domains', 'disallowed_mcp_tools')
GROK_NAME = {'allowed_bash_commands': '命令', 'allowed_bash_globs': '命令', 'allowed_web_fetch_domains': '网站', 'allowed_mcp_tools': 'MCP 工具',
             'allowed_mcp_servers': 'MCP', 'disallowed_bash_commands': '命令', 'disallowed_web_fetch_domains': '网站', 'disallowed_mcp_tools': 'MCP 工具'}


def _grok_file(project):
    from urllib.parse import quote
    if not project:
        return None
    f = HOME / '.grok' / 'sessions' / quote(os.path.realpath(project), safe='') / 'permission_grok-pager.toml'
    return f if f.is_file() else None


def _grok_rules(f):
    try:
        d = tomllib.loads(f.read_text())
    except Exception:
        return [], []
    allow = [f'{GROK_NAME[k]}：{x}' for k in GROK_ALLOW for x in d.get(k) or [] if isinstance(x, str)]
    deny = [f'{GROK_NAME[k]}：{x}' for k in GROK_DENY for x in d.get(k) or [] if isinstance(x, str)]
    return allow, deny


_KEY = re.compile(r'[ \t]*((?:[A-Za-z0-9_-]+|"[^"\n]*"|\'[^\'\n]*\')(?:[ \t]*\.[ \t]*(?:[A-Za-z0-9_-]+|"[^"\n]*"|\'[^\'\n]*\'))*)[ \t]*=')


def _value_end(text, i):
    """从 = 后面开始，找到这个值结束的位置（含行尾换行）。数组 / 内联表可以跨多行；字符串、注释里的括号不算。"""
    n, depth = len(text), 0
    while i < n:
        if text.startswith('"""', i) or text.startswith("'''", i):
            q = text[i:i + 3]
            i += 3
            while i < n and not text.startswith(q, i):
                i += 2 if (q == '"""' and text[i] == '\\') else 1
            # 结尾可以多出 1~2 个引号（`"""abc""""` 是字符串 abc"）：整串引号都算结尾，不然多出的那个会被当成新字符串的开头
            j = i
            while j < n and text[j] == q[0] and j - i < 5:
                j += 1
            i = max(j, i + 3)
            continue
        c = text[i]
        if c in '"\'':
            i += 1
            while i < n and text[i] != c and text[i] != '\n':
                i += 2 if (c == '"' and text[i] == '\\') else 1
            i += 1
            continue
        if c == '#':
            while i < n and text[i] != '\n':
                i += 1
            continue
        if c in '[{':
            depth += 1
        elif c in ']}':
            depth -= 1
        elif c == '\n' and depth <= 0:
            return i + 1
        i += 1
    return n


def _toml_set(text, vals):
    """把顶层的 key = 值 换成新的数组（原来的数组跨几行都整段换掉，以前按单行正则换会留下后面几行残渣）；
    没有的 key 加在第一个 [表] 之前（加在文件末尾会跑进最后一个表里）。"""
    out, seen, i, n, first_table = [], set(), 0, len(text), None
    while i < n:
        le = text.find('\n', i)
        le = n if le < 0 else le + 1
        line = text[i:le]
        if re.match(r'[ \t]*\[', line):           # [表] / [[表数组]] 的开头
            if first_table is None:
                first_table = len(out)
            out.append(line)
            i = le
            continue
        m = _KEY.match(line)
        if m:
            end = _value_end(text, i + m.end())
            key = m.group(1)
            # 带引号的写法（"allowed_bash_commands" = …）和不带引号是同一个键：认出来，不然会在前面再加一个同名键
            if len(key) >= 2 and key[0] == key[-1] and key[0] in '"\'' and re.fullmatch(r'[A-Za-z0-9_-]+', key[1:-1]):
                key = key[1:-1]
            if first_table is None and key in vals:
                out.append(f'{key} = ' + json.dumps(vals[key], ensure_ascii=False) + '\n')
                seen.add(key)
            else:
                out.append(text[i:end])
            i = end
            continue
        out.append(line)
        i = le
    add = [f'{k} = ' + json.dumps(v, ensure_ascii=False) + '\n' for k, v in vals.items() if k not in seen]
    if first_table is None:
        if out and not out[-1].endswith('\n'):
            out[-1] += '\n'
        out += add
    else:
        out[first_table:first_table] = add
    return ''.join(out)


def _toml_save(f, vals):
    """改 TOML 里的几个顶层数组：内存里改好 → tomllib 解析校验（要改的值对、别的内容一样没动）→ 临时文件原子替换。
    校验不过就报错、原文件一个字不动。"""
    if not tomllib:
        raise ValueError(NO_TOML)
    old = f.read_text()
    new = _toml_set(old, vals)
    try:
        a, b = tomllib.loads(old), tomllib.loads(new)
    except tomllib.TOMLDecodeError as e:
        raise ValueError('改完的规则文件格式不对，没有保存：' + str(e)[:120])
    if any(b.get(k) != v for k, v in vals.items()) or {k: v for k, v in a.items() if k not in vals} != {k: v for k, v in b.items() if k not in vals}:
        raise ValueError('改规则文件时对不上（别的内容会被改到），没有保存')
    atomic_write(f, new, keep_mode=True)   # 保留原文件权限


def list_rules(project=None):
    groups = []
    for f, scope in _claude_files(project):
        rules = _json_list(f, ['permissions.allow'])
        if rules:
            groups.append({'agent': 'claude', 'file': str(f), 'scope': scope, 'rules': rules})
        deny = _json_list(f, ['permissions.deny'])
        if deny:
            groups.append({'agent': 'claude', 'file': str(f), 'scope': scope + ' · 以后都不允许', 'rules': deny, 'deny': True})
    rd = HOME / '.codex' / 'rules'
    for f in sorted(rd.glob('*.rules')) if rd.is_dir() else []:
        rules = _codex_rules(f)
        if rules:
            groups.append({'agent': 'codex', 'file': str(f), 'scope': '所有项目', 'rules': rules})
    g = HOME / '.gemini' / 'antigravity-cli' / 'settings.json'
    if g.is_file():
        rules = _json_list(g, ['permissions.allow', 'allowedCommands'])
        if rules:
            groups.append({'agent': 'gemini', 'file': str(g), 'scope': '所有项目', 'rules': rules})
    gf = _grok_file(project)
    if gf and not tomllib:   # 读不了：列一个空分组，把原因写在标题上（不然规则凭空消失，看着像没有）
        groups.append({'agent': 'grokbuild', 'file': str(gf), 'scope': '这个项目 · ' + NO_TOML, 'rules': []})
    elif gf:
        allow, deny = _grok_rules(gf)
        if allow:
            groups.append({'agent': 'grokbuild', 'file': str(gf), 'scope': '这个项目', 'rules': allow})
        if deny:
            groups.append({'agent': 'grokbuild', 'file': str(gf), 'scope': '这个项目 · 以后都不允许', 'rules': deny, 'deny': True})
    return groups


def remove_rule(project, agent, file, rule):
    ok = {os.path.realpath(g['file']) for g in list_rules(project) if g['agent'] == agent}
    if os.path.realpath(file) not in ok:
        raise ValueError('不是能改的规则文件')
    f = Path(os.path.realpath(file))
    if agent == 'grokbuild' and not tomllib:
        raise ValueError(NO_TOML)
    BACKUP.mkdir(parents=True, exist_ok=True)
    shutil.copy2(f, BACKUP / (time.strftime('%Y%m%d-%H%M%S-') + agent + '-' + f.name))
    if agent == 'grokbuild':
        d = tomllib.loads(f.read_text())
        kind, _, val = rule.partition('：')
        hit = None
        for k in GROK_ALLOW + GROK_DENY:
            if GROK_NAME[k] == kind and val in (d.get(k) or []):
                hit = k
                break
        if not hit:
            raise ValueError('没找到这条规则')
        lst = [x for x in d[hit] if x != val]
        _toml_save(f, {hit: lst})
        return True
    if agent == 'codex':
        lines = f.read_text().splitlines(keepends=True)
        keep = [ln for ln in lines if not ('prefix_rule(' in ln and re.search(r'decision\s*=\s*"allow"', ln) and _codex_rules_line(ln) == rule)]
        if len(keep) == len(lines):
            raise ValueError('没找到这条规则')
        atomic_write(f, ''.join(keep), keep_mode=True)   # 原子写、保留原权限（以前直接 write_text，写一半出错规则文件就坏了）
        return True
    d = json.loads(f.read_text())
    hit = False
    for path in (['permissions', 'allow'], ['permissions', 'deny'], ['allowedCommands']):
        cur = d
        for part in path[:-1]:
            cur = cur.get(part) if isinstance(cur, dict) else None
        lst = cur.get(path[-1]) if isinstance(cur, dict) else None
        if isinstance(lst, list) and rule in [str(x) for x in lst]:
            cur[path[-1]] = [x for x in lst if str(x) != rule]
            hit = True
    if not hit:
        raise ValueError('没找到这条规则')
    atomic_write(f, json.dumps(d, ensure_ascii=False, indent=2) + '\n')
    return True


def _codex_rules_line(ln):
    m = re.search(r'pattern\s*=\s*\[(.*?)\]', ln)
    return ' '.join(re.findall(r'"((?:[^"\\]|\\.)*)"', m.group(1))) if m else ln.strip()


SITE = re.compile(r'^(?=.{3,120}$)(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$')


def add_site(project, agent, domain, allow):
    """网站权限：这个项目里 Claude / Grok 访问某个网站「以后都不问」或「不许」（12-06）。
    Claude 写 <项目>/.claude/settings.local.json（WebFetch(domain:x)）；Grok 写它的项目权限文件。改之前备份。"""
    domain = (domain or '').strip().lower().removeprefix('https://').removeprefix('http://').split('/')[0]
    if not SITE.match(domain):
        raise ValueError('网址不对：填域名，比如 github.com')
    if not project or not os.path.isdir(project):
        raise ValueError('先进一个项目')
    BACKUP.mkdir(parents=True, exist_ok=True)
    if agent == 'claude':
        f = Path(project) / '.claude' / 'settings.local.json'
        d = {}
        if f.exists():
            shutil.copy2(f, BACKUP / (time.strftime('%Y%m%d-%H%M%S-') + 'claude-settings.local.json'))
            d = json.loads(f.read_text())
        perms = d.setdefault('permissions', {})
        rule = f'WebFetch(domain:{domain})'
        for k in ('allow', 'deny'):
            perms[k] = [x for x in perms.get(k, []) if x != rule]
        perms.setdefault('allow' if allow else 'deny', []).append(rule)
        f.parent.mkdir(parents=True, exist_ok=True)
        atomic_write(f, json.dumps(d, ensure_ascii=False, indent=2) + '\n')
        return True
    if agent == 'grokbuild':
        if not tomllib:
            raise ValueError(NO_TOML)
        f = _grok_file(project)
        if not f:
            raise ValueError('Grok 还没在这个项目里开过对话（它的项目设置文件还没有），先和它说一句再来')
        shutil.copy2(f, BACKUP / (time.strftime('%Y%m%d-%H%M%S-') + 'grok-permission.toml'))
        d = tomllib.loads(f.read_text())
        want, other = ('allowed_web_fetch_domains', 'disallowed_web_fetch_domains') if allow else ('disallowed_web_fetch_domains', 'allowed_web_fetch_domains')
        vals = {want: [x for x in d.get(want) or [] if x != domain] + [domain]}
        if other in d:
            vals[other] = [x for x in d.get(other) or [] if x != domain]
        _toml_save(f, vals)   # 先在内存里改好、校验通过才写（以前先写后校验，写坏了文件已经坏了）
        return True
    raise ValueError('这一家不能按网站设置')


# ---------- 「放行这一次」（12-09）----------
# Claude Code 的自动判断档只认设置里的放行规则，不看对话：以前按钮只是发一句「我确认，请再试一次」，重试照样被拦。
# 现在：你点按钮 → 按被拦命令的原文，往 <项目>/.claude/settings.local.json 的 permissions.allow 加只匹配这一条命令的规则
# （整条一条；含 && ; | 的复合命令再按段各加一条，因为 Claude Code 会把复合命令拆开逐段比对）→ 让它重试 → 10 分钟后自动撤掉。
# 只认后台从对话记录里找到的那条被拦命令（接口不收前端给的命令原文），改之前备份。
ONCE = HOME / 'Library/Application Support/Volvox/allow-once.json'


def _split_cmd(cmd):
    """按 && || ; | 和换行把复合命令拆成段（引号里的不拆）。只用来多加几条精确规则，拆得不准也只是少匹配。"""
    out, cur, q, i = [], '', '', 0
    while i < len(cmd):
        c = cmd[i]
        if q:
            cur += c
            if c == '\\' and q == '"' and i + 1 < len(cmd):
                cur += cmd[i + 1]; i += 1
            elif c == q:
                q = ''
        elif c in '\'"':
            q = c; cur += c
        elif cmd.startswith(('&&', '||'), i):
            out.append(cur); cur = ''; i += 1
        elif c in ';|\n':
            out.append(cur); cur = ''
        else:
            cur += c
        i += 1
    out.append(cur)
    return [x.strip() for x in out if x.strip()]


def _once_load():
    try:
        return json.loads(ONCE.read_text())
    except (OSError, ValueError):
        return []


def expire_once(force=False):
    """到期的「放行这一次」规则从设置里撤掉（只撤自己加的那几条）。"""
    keep, now = [], time.time()
    for e in _once_load():
        if not force and e.get('until', 0) > now:
            keep.append(e); continue
        f = Path(e.get('file', ''))
        try:
            d = json.loads(f.read_text())
            perms = d.get('permissions') or {}
            gone = set(e.get('rules') or [])
            perms['allow'] = [x for x in perms.get('allow', []) if x not in gone]
            atomic_write(f, json.dumps(d, ensure_ascii=False, indent=2) + '\n')
        except (OSError, ValueError):
            pass
    ONCE.parent.mkdir(parents=True, exist_ok=True)
    atomic_write(ONCE, json.dumps(keep, ensure_ascii=False))
    return keep


def allow_once(project, cmd, minutes=10):
    if not project or not os.path.isdir(project):
        raise ValueError('先进一个项目')
    cmd = (cmd or '').strip()
    if not cmd:
        raise ValueError('找不到被拦的那条命令（只有终端命令能放行一次）')
    expire_once()
    rules = []
    for x in [cmd] + (_split_cmd(cmd) if any(k in cmd for k in ('&&', '||', ';', '|', '\n')) else []):
        r = f'Bash({x})'
        if r not in rules:
            rules.append(r)
    f = Path(project) / '.claude' / 'settings.local.json'
    BACKUP.mkdir(parents=True, exist_ok=True)
    d = {}
    if f.exists():
        shutil.copy2(f, BACKUP / (time.strftime('%Y%m%d-%H%M%S-') + 'claude-settings.local.json'))
        d = json.loads(f.read_text())
    perms = d.setdefault('permissions', {})
    have = perms.setdefault('allow', [])
    added = [r for r in rules if r not in have]   # 本来就有的规则（你以前「以后都不问」加的）不算这次的，到期也不撤
    have.extend(added)
    f.parent.mkdir(parents=True, exist_ok=True)
    atomic_write(f, json.dumps(d, ensure_ascii=False, indent=2) + '\n')
    lst = _once_load()
    lst.append({'file': str(f), 'rules': added, 'until': time.time() + minutes * 60, 'cmd': cmd[:200]})
    atomic_write(ONCE, json.dumps(lst, ensure_ascii=False))
    return {'rules': len(added), 'minutes': minutes}
