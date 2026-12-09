"""新手陪练和防呆要的后台动作（12-09）：

- 一键安装 / 打开登录：后台代跑各家的安装命令、登录命令，界面上不出现命令行；盯着它直到真的登录好，再自动「接上」。
  做不到全自动的（Codex 要先有 Node.js、Gemini 要装桌面应用）不假装：返回最少的手动步骤。
- 后台小助手（终端守护）：连不上时说原因，给一个重启。
- 练手项目：「试试 Volvox」+ 一个专门放在那儿给你练「批准删除」的草稿文件。
- 删除前预览：它要跑的删除命令到底删哪些文件、在哪、删了能不能找回（照快照的真实情况说）。
"""
import glob
import json
import os
import pty
import re
import shlex
import socket
import subprocess
import threading
import time
import urllib.request
from pathlib import Path

import connect
import workspace
from agents import AGENTS, conn

HOME = Path.home()
RT = connect.RT
TERM_PORT = int(os.environ.get('AGENTTERM_PORT') or 8791)
TERM_LABEL = 'local.volvox.term'
SHELL = os.environ.get('SHELL') or '/bin/zsh'
ANSI = re.compile(r'\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|[\x00-\x08\x0b-\x1f\x7f]')
URL = re.compile(r'https?://[^\s\x1b"\'<>）)]+')
WORKERS = ('claude', 'codex', 'gemini', 'grokbuild')

# 登录用哪条命令（都会自己打开浏览器；跑在一个看不见的终端里，输出由后台读）
LOGIN_CMD = {'claude': 'claude auth login', 'codex': 'codex login', 'grokbuild': 'grok login'}
# 做不到全自动的：最少步骤（界面原样列出来）
MANUAL = {
    'codex-node': {'title': 'Codex 要先有 Node.js（一个运行环境，装一次就行）',
                   'steps': ['点下面的按钮打开 Node.js 官网，下载「macOS 安装包」，双击一路点「继续」装好', '回到这里再点一次「一键安装」'],
                   'url': 'https://nodejs.org/zh-cn/download', 'url_label': '打开 Node.js 下载页'},
    'gemini-install': {'title': 'Gemini 要通过 Google 的桌面应用 Antigravity 安装，Volvox 没法替你装',
                       'steps': ['点下面的按钮打开 Antigravity 官网，下载并安装', '打开 Antigravity，用 Google 账号登录', '在它的设置里找到「安装命令行工具（agy）」点一下', '回到这里点「重新检查」'],
                       'url': 'https://antigravity.google/', 'url_label': '打开 Antigravity 官网'},
    'gemini-login': {'title': 'Gemini 的登录在 Antigravity 应用里完成，Volvox 没法替你点',
                     'steps': ['打开 Antigravity 应用，用 Google 账号登录', '回到这里点「重新检查」（Volvox 会真的问一次 Gemini，问得通才算登录好）']},
}

JOBS = {}            # agent → 最近一次安装 / 登录
_LOCK = threading.Lock()


def _job(agent):
    j = JOBS.get(agent)
    if not j:
        return None
    out = {k: j.get(k) for k in ('kind', 'state', 'msg', 'url', 'ask', 'manual', 't0', 'detail')}
    out['secs'] = int(time.time() - j['t0'])
    return out


def jobs():
    with _LOCK:
        return {a: _job(a) for a in JOBS}


def _login_shell(cmd):
    return [SHELL, '-lic', cmd]


def _tail(text, n=400):
    return ANSI.sub('', text or '').strip()[-n:]


def _finish(agent, state, msg, detail=''):
    with _LOCK:
        j = JOBS.get(agent)
        if j:
            j.update(state=state, msg=msg, detail=detail, done=time.time())


def _installed(agent):
    connect._which_cache.clear()
    exe = connect.which(AGENTS[agent]['bin'])
    return bool(exe) and conn(agent).get('not_bin', '\0') not in exe


def install(agent):
    """一键安装：后台代跑安装命令。返回马上给界面看的状态；之后界面轮询 jobs()。"""
    if agent not in WORKERS:
        return {'ok': False, 'error': '不认识的帮手'}
    with _LOCK:
        if (JOBS.get(agent) or {}).get('state') == 'running':
            return {'ok': True, 'job': _job(agent)}
    if _installed(agent):
        return {'ok': True, 'already': True}
    if agent == 'gemini':
        return {'ok': False, 'manual': MANUAL['gemini-install']}
    if agent == 'codex' and not connect.which('npm'):
        return {'ok': False, 'manual': MANUAL['codex-node']}
    cmd = conn(agent)['install']
    log = RT / 'onboard'
    log.mkdir(parents=True, exist_ok=True)
    logf = log / f'{agent}-install.log'
    with _LOCK:
        JOBS[agent] = {'kind': 'install', 'state': 'running', 'msg': '正在替你安装，大概一两分钟，不用管它…', 't0': time.time()}

    def run():
        try:
            with open(logf, 'wb') as f:
                r = subprocess.run(_login_shell(cmd), stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.STDOUT, timeout=900, cwd=str(HOME))
            tail = _tail(logf.read_text(errors='replace'))
        except subprocess.TimeoutExpired:
            return _finish(agent, 'fail', '装了 15 分钟还没完，多半是网络不通。检查网络后再点一次。', f'{cmd}（超时）')
        except OSError as e:
            return _finish(agent, 'fail', '安装程序没跑起来。', str(e))
        if _installed(agent):
            return _finish(agent, 'ok', '装好了，下一步点「登录」。')
        why = '没有权限写系统文件夹' if re.search(r'EACCES|permission denied', tail, re.I) else '下载不下来，多半是网络问题' if re.search(r'could not resolve|timed? ?out|network|ECONN|SSL', tail, re.I) else '安装程序报错了'
        _finish(agent, 'fail', f'没装上：{why}。', f'{cmd}\n退出码 {r.returncode}\n{tail}')

    threading.Thread(target=run, daemon=True).start()
    return {'ok': True, 'job': _job(agent)}


def logged_in(agent, fresh=False):
    if agent == 'gemini':
        return connect.gemini_login(force=fresh) is True
    if fresh:
        connect._which_cache.pop(AGENTS[agent]['bin'], None)
    return bool((connect.status()['agents'].get(agent) or {}).get('loggedIn'))


def login(agent):
    """打开登录：在一个看不见的终端里跑它的登录命令（它会自己弹出浏览器），后台盯着直到真的登录好，再自动接上。"""
    if agent not in WORKERS:
        return {'ok': False, 'error': '不认识的帮手'}
    with _LOCK:
        if (JOBS.get(agent) or {}).get('state') == 'running':
            return {'ok': True, 'job': _job(agent)}
    if not _installed(agent):
        return {'ok': False, 'error': f'{AGENTS[agent]["name"]} 还没装，先点「一键安装」'}
    if logged_in(agent, fresh=True):
        r = connect.connect(agent)
        return {'ok': True, 'already': True, 'connect': r}
    if agent == 'gemini':
        return {'ok': False, 'manual': MANUAL['gemini-login']}
    env = {k: v for k, v in os.environ.items() if k not in ('BROWSER',)}
    env.setdefault('TERM', 'xterm-256color')
    try:
        m, s = pty.openpty()
        proc = subprocess.Popen(_login_shell(LOGIN_CMD[agent]), stdin=s, stdout=s, stderr=s, cwd=str(HOME), env=env, start_new_session=True, close_fds=True)
        os.close(s)
    except OSError as e:
        return {'ok': False, 'error': '登录程序没跑起来：' + str(e)}
    job = {'kind': 'login', 'state': 'running', 'msg': '已打开登录网页：在浏览器里登录并点「同意 / Authorize」，这里会自动发现。', 't0': time.time(),
           'fd': m, 'proc': proc, 'out': '', 'url': '', 'ask': False}
    with _LOCK:
        JOBS[agent] = job

    def read():
        while True:
            try:
                b = os.read(m, 4096)
            except OSError:
                break
            if not b:
                break
            with _LOCK:
                job['out'] = (job['out'] + b.decode('utf-8', 'replace'))[-20000:]
                clean = ANSI.sub('', job['out'])
                u = URL.findall(clean)
                if u:
                    job['url'] = max(u, key=len)   # 登录链接带一长串参数，取最长的那个
                # 有的登录方式要把网页上的验证码贴回来
                job['ask'] = bool(re.search(r'(paste|enter|输入|粘贴)[^\n]{0,40}(code|验证码|授权码)[^\n]{0,20}[:：>]?\s*$', clean[-300:], re.I))

    def watch():
        t0 = time.time()
        while time.time() - t0 < 600:
            time.sleep(2)
            if job.get('cancel'):
                break
            if logged_in(agent, fresh=True):
                time.sleep(1.5)
                r = connect.connect(agent)
                notes = '；'.join(r.get('notes') or [])
                _finish(agent, 'ok', '登录好了，已经接上，可以派活了。' + (f'（{notes}）' if notes else ''))
                break
            if proc.poll() is not None and time.time() - t0 > 4 and not logged_in(agent, fresh=True):
                _finish(agent, 'fail', '登录没完成：登录窗口关掉了，或者在网页上点了取消。再点一次「登录」就行。', _tail(job['out']))
                break
        else:
            _finish(agent, 'fail', '等了 10 分钟还没登录好，先停了。再点一次「登录」就行。', _tail(job['out']))
        if job.get('cancel'):
            _finish(agent, 'fail', '已取消登录。')
        try:
            if proc.poll() is None:
                proc.terminate()
        except OSError:
            pass
        try:
            os.close(m)
        except OSError:
            pass

    threading.Thread(target=read, daemon=True).start()
    threading.Thread(target=watch, daemon=True).start()
    return {'ok': True, 'job': _job(agent)}


def login_input(agent, text):
    """把网页上给的验证码贴回登录程序"""
    with _LOCK:
        j = JOBS.get(agent)
        if not j or j.get('state') != 'running' or j.get('kind') != 'login':
            return {'ok': False, 'error': '现在没有在登录'}
        fd = j['fd']
    try:
        os.write(fd, (str(text).strip() + '\n').encode())
    except OSError as e:
        return {'ok': False, 'error': str(e)}
    return {'ok': True}


def cancel(agent):
    with _LOCK:
        j = JOBS.get(agent)
        if j and j.get('state') == 'running' and j.get('kind') == 'login':
            j['cancel'] = True
    return {'ok': True}


# ---------------------------------------------------------------- 后台小助手（终端守护）
def _health(timeout=2.0):
    try:
        with urllib.request.urlopen(f'http://127.0.0.1:{TERM_PORT}/health', timeout=timeout) as r:
            return bool(json.loads(r.read() or b'{}').get('ok'))
    except Exception:
        return False


def _launchd_state():
    """launchd 里这个服务的状态：None = 没登记；否则 {'running': bool, 'pid': …}"""
    try:
        r = subprocess.run(['launchctl', 'print', f'gui/{os.getuid()}/{TERM_LABEL}'], capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if r.returncode != 0:
        return None
    m = re.search(r'^\s*pid = (\d+)', r.stdout, re.M)
    return {'running': bool(m), 'pid': int(m.group(1)) if m else None}


def _proc_alive():
    """后台小助手的进程还在吗：launchd 说在跑，或者它的端口还连得上（卡住了也算在）"""
    st = None if os.environ.get('VOLVOX_TERM_CMD') else _launchd_state()
    if st and st.get('running'):
        return True
    try:
        socket.create_connection(('127.0.0.1', TERM_PORT), 1.0).close()
        return True
    except OSError:
        return False


def term_health():
    """连得上吗；连不上时用人话说原因（给界面），技术细节单列（折叠起来给懂的人看）"""
    if _health():
        return {'ok': True}
    detail = [f'终端守护 127.0.0.1:{TERM_PORT} 连不上']
    spawn = os.environ.get('VOLVOX_TERM_CMD')
    st = None if spawn else _launchd_state()
    if spawn:
        why = '后台小助手没在运行。'
    elif st is None:
        why = '后台小助手没有登记成开机自动运行（可能是刚装好还没启动，或者被清理软件关掉了）。'
        detail.append(f'launchd 里没有 {TERM_LABEL}')
    elif st['running']:
        why = '后台小助手在运行，但没有回应（可能卡住了）。'
        detail.append(f'进程 {st["pid"]} 在，/health 不回')
    else:
        why = '后台小助手没在运行（可能被系统结束了，或者电脑刚睡醒）。'
        detail.append('launchd 里登记着，但进程不在')
    try:
        err = (RT / 'agentterm-error.log').read_text(errors='replace').strip().splitlines()[-3:]
        if err:
            detail.append('最后的报错：' + ' / '.join(x[-160:] for x in err))
    except OSError:
        pass
    return {'ok': False, 'why': why, 'detail': '\n'.join(detail)}


def term_restart(force=False):
    """重启后台小助手。它正常回应时默认不动（重启会结束正在跑的终端），force 才强制。
    先多问几次健康检查（偶尔一次没回应不算挂了）；还是没回应、但进程还在（可能只是忙 / 卡住）：不直接重启，
    返回 needs_confirm，让界面问清楚「会结束所有正在跑的终端」再用 force 重来。"""
    if not force:
        for i in range(5):
            if _health(3.0):
                return {'ok': True, 'already': True}
            time.sleep(1.0)
        if _proc_alive():
            return {'ok': False, 'needs_confirm': True,
                    'why': '后台小助手的进程还在，只是这会儿没回应（可能在忙，也可能卡住了）。重启会结束所有正在跑的终端。'}
    tried = []
    spawn = os.environ.get('VOLVOX_TERM_CMD')   # 开发 / 测试：不走 launchd，直接用这条命令起
    try:
        if spawn:
            if force and _proc_alive():   # 测试 / 开发模式：旧的还占着端口，先请它让开
                r = subprocess.run([next((x for x in ('/usr/sbin/lsof', '/usr/bin/lsof') if os.path.exists(x)), 'lsof'), '-ti', f'tcp:{TERM_PORT}', '-sTCP:LISTEN'], capture_output=True, text=True, timeout=5)
                for sig in (15, 9):   # 先请它退出；卡住（甚至被暂停）的再强杀
                    for pid in r.stdout.split():
                        try:
                            os.kill(int(pid), sig)
                        except (OSError, ValueError):
                            pass
                    time.sleep(1.0)
            subprocess.Popen(spawn, shell=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
            tried.append('直接启动')
        else:
            dom = f'gui/{os.getuid()}'
            plist = HOME / 'Library/LaunchAgents' / (TERM_LABEL + '.plist')
            if _launchd_state() is None and plist.exists():
                subprocess.run(['launchctl', 'bootstrap', dom, str(plist)], capture_output=True, timeout=10)
                tried.append('launchctl bootstrap')
            r = subprocess.run(['launchctl', 'kickstart', '-k', f'{dom}/{TERM_LABEL}'], capture_output=True, text=True, timeout=10)
            tried.append('launchctl kickstart' + ('' if r.returncode == 0 else f'（退出码 {r.returncode}：{(r.stderr or r.stdout).strip()[:120]}）'))
            if r.returncode != 0 and (RT / 'agentterm.py').exists():   # launchd 里没有：直接起一个顶上（下次开机不会自动起，装一遍才会）
                subprocess.Popen([connect.PY, str(RT / 'agentterm.py')], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                 stderr=open(RT / 'agentterm-error.log', 'ab'), start_new_session=True, cwd=str(RT))
                tried.append('直接启动 agentterm.py')
    except (OSError, subprocess.TimeoutExpired) as e:
        tried.append('出错：' + str(e))
    for _ in range(24):
        time.sleep(0.5)
        if _health(1.0):
            return {'ok': True, 'tried': tried}
    h = term_health()
    return {'ok': False, 'why': '重启了，但它还是没起来。' + ('可以把 Volvox 整个退出再打开试一次；还不行就重装一次 Volvox。'), 'detail': '；'.join(tried) + '\n' + (h.get('detail') or '')}


# ---------------------------------------------------------------- 练手项目
PRACTICE_NAME = '试试 Volvox'
DRAFT_NAME = '草稿-可以删.txt'
DRAFT_TEXT = '这是 Volvox 放在这里给你练手的草稿文件。\n新手陪练会让 AI 帮手来删它：你可以点「允许」，也可以点「不允许」，都没关系。\n'


def practice():
    """建好练手项目（已经有就直接用），放一个给你练「批准删除」的草稿文件。"""
    rs = workspace.roots()
    if not rs:
        return {'ok': False, 'error': '还没选放项目的文件夹'}
    path = os.path.join(rs[0], PRACTICE_NAME)
    created = False
    if not os.path.isdir(path):
        r = workspace.new_project(PRACTICE_NAME, 'library', '第一个练手项目：这里的文件随便改、随便删')
        if not r.get('ok'):
            return r
        path, created = r['path'], True
    draft = os.path.join(path, DRAFT_NAME)
    try:
        if not os.path.exists(draft):
            with open(draft, 'w', encoding='utf-8') as f:
                f.write(DRAFT_TEXT)
    except OSError as e:
        return {'ok': False, 'error': '练手文件没放进去：' + str(e)}
    return {'ok': True, 'path': path, 'draft': DRAFT_NAME, 'created': created}


# ---------------------------------------------------------------- 删除前预览
_OPS = {'&&', '||', ';', '|', '&'}
_DEL_BIN = {'rm', 'rmdir', 'unlink', 'shred', 'srm', 'trash'}


def _del_targets(cmd):
    """从一条命令里找出它要删的路径（写在 rm / rmdir / unlink / git rm 后面的那些）。认不全就返回 None。"""
    try:
        lex = shlex.shlex(cmd, posix=True, punctuation_chars=';&|')
        lex.whitespace_split = True
        toks = list(lex)
    except ValueError:
        return None
    out, i, found = [], 0, False
    while i < len(toks):
        t = toks[i]
        name = os.path.basename(t)
        is_del = name in _DEL_BIN or (name == 'git' and i + 1 < len(toks) and toks[i + 1] in ('rm',))
        if not is_del:
            i += 1
            continue
        found = True
        i += 2 if name == 'git' else 1
        while i < len(toks) and toks[i] not in _OPS:
            a = toks[i]
            i += 1
            if a == '--':
                continue
            if a.startswith('-') and not os.path.exists(a):
                continue
            if re.search(r'[$`]', a):
                return None   # 带变量 / 命令替换：猜不准，不猜
            out.append(a)
    return out if found else None


_PKG_RM = re.compile(r'\b(npm|pnpm|yarn|docker|podman|brew|pip3?|gem|conda|kubectl|helm|apt(-get)?|cargo)\s+(\S+\s+)*?(rm|remove|uninstall|delete|prune)\b')
_CTX_BIN = {'cd', 'pushd', 'popd', 'find', 'fd', 'xargs', 'parallel', 'eval', 'bash', 'sh', 'zsh', 'rsync'}


def _unsure_why(cmd):
    """这条命令删什么，光看命令文字判断不准吗？准不了就说原因（界面据此不给「不会删别的」这类保证）"""
    if _PKG_RM.search(cmd):
        return '它是包管理器 / 容器的「删除」命令，删的不是你文件夹里的文件，Volvox 看不出具体会删什么。'
    try:
        lex = shlex.shlex(cmd, posix=True, punctuation_chars=';&|')
        lex.whitespace_split = True
        toks = list(lex)
    except ValueError:
        return '这条命令写法太复杂，Volvox 读不懂。'
    names = {os.path.basename(t) for t in toks}
    hit = sorted(names & _CTX_BIN)
    if hit or re.search(r'(^|\s)-(delete|exec)\b|--delete\b', cmd):
        return '命令里有 ' + ' / '.join(hit or ['find -delete']) + '：它会换目录、批量找文件或把别的输出交给 rm，删的范围光看命令算不准。'
    return ''


def del_preview(project, cwd, cmd, key=''):
    """它要删什么、在哪、删了能不能找回。能找回的依据只有一个：派活前 Volvox 拍的快照里有没有这个文件。"""
    project, cwd = str(project or ''), str(cwd or project or '')
    res = {'ok': True, 'parsed': False, 'rows': [], 'trash': False, 'recoverable': 'none'}
    if re.search(r'\bgit\s+push\b.*(--force|-f\b)', cmd):
        res['extra'] = '这条命令还会强制覆盖远端仓库的历史：别人推上去的改动可能被冲掉，收不回来。'
    if re.search(r'\bgit\s+(clean|reset\s+--hard)\b', cmd):
        res['extra'] = '这条命令会丢掉还没提交的改动 / 没被 git 管的文件，收不回来。'
    if re.search(r'(^|[;&|\s])sudo\s', cmd):
        res['sudo'] = True
    targets = _del_targets(cmd)
    why = _unsure_why(cmd)
    if why:
        res['uncertain'] = why
    if not targets:
        res.setdefault('uncertain', '看不出这条命令要删哪些文件。')
        return res
    try:
        man = json.loads((workspace.SNAP_DIR / (key or '').replace(':', '_') / 'manifest.json').read_text()) if key else {}
    except (OSError, ValueError):
        man = {}
    snap = set((man.get('files') or {}).keys()) if man.get('project') == project else set()
    proj_real = os.path.realpath(project) if project else ''
    rows, n_ok, n_all = [], 0, 0
    for a in targets[:40]:
        p = os.path.expanduser(a)
        if not os.path.isabs(p):
            p = os.path.join(cwd, p)
        hits = glob.glob(p) if re.search(r'[*?\[]', p) else [p]
        if not hits:
            rows.append({'name': a, 'note': '现在没有这个文件（可能已经删了）', 'gone': True})
            continue
        for hp in hits[:20]:
            real = os.path.realpath(hp)
            inside = bool(proj_real) and (real == proj_real or real.startswith(proj_real.rstrip('/') + '/'))
            rel = os.path.relpath(real, proj_real) if inside else hp
            row = {'name': rel if inside else hp, 'path': hp, 'inside': inside}
            if os.path.islink(hp):
                row.update(kind='link', note='一个快捷方式（只删它自己，指向的东西不动）', files=1, saved=0)
            elif os.path.isdir(hp):
                files = saved = 0
                for dp, dns, fns in os.walk(hp):
                    for f in fns:
                        if f.startswith('._'):
                            continue
                        files += 1
                        if inside and os.path.relpath(os.path.join(os.path.realpath(dp), f), proj_real) in snap:
                            saved += 1
                        if files >= 20000:
                            break
                    if files >= 20000:
                        dns[:] = []
                row.update(kind='dir', files=files, saved=saved, note=f'文件夹，里面有 {files} 个文件' + ('（很多，只数到 2 万）' if files >= 20000 else ''))
            elif os.path.exists(hp):
                size = os.path.getsize(hp)
                saved = 1 if inside and rel in snap else 0
                row.update(kind='file', files=1, saved=saved, note='空文件' if size == 0 else _size(size))
            else:
                row.update(note='现在没有这个文件（可能已经删了）', gone=True, files=0, saved=0)
            n_all += row.get('files', 0)
            n_ok += row.get('saved', 0)
            rows.append(row)
    if not why and not any(not r.get('gone') for r in rows):
        res['uncertain'] = '命令里写的文件现在一个都找不到（也许路径写在别的目录里），Volvox 判断不了它会删哪些。'
    res.update(parsed=True, rows=rows[:60], files=n_all, saved=n_ok, where=project or cwd,
               recoverable='all' if n_all and n_ok == n_all else 'some' if n_ok else 'none')
    return res


def _size(n):
    return f'{n} B' if n < 1024 else f'{n / 1024:.0f} KB' if n < 1048576 else f'{n / 1048576:.1f} MB'
