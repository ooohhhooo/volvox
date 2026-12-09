"""Volvox · 热榜：把选题台的热榜、监测账号、设置接进 Volvox（⌘5）。

抓取服务（原「选题台」）单独部署（开源版不附带它的代码），这里只做两件事：
1. 转发：工作台页面 POST /api/ws/xt {method, path, body} → 选题台服务的 /api/...
   连哪台：~/Library/Application Support/选题台/remote.json（{url, token}，「查看端」模式，服务在另一台电脑上）；
   没有这个文件就连本机 http://127.0.0.1:4319。只放行热榜 / 平台 / 监测账号 / 设置要用的接口，
   选题池、排期、复盘、风格、出图那些不转发（Volvox 里不要这些功能）。
2. AI 代跑：查看端模式下，「精选、合并事件、翻译标题」要用这台电脑上登录的 Claude，
   由 xuanti/ai-worker.js 代跑（install.sh 装到运行目录的 xuanti/）。Volvox 后台盯着，没在跑就起一个（同时只留一个）。
"""
import json
import os
import re
import subprocess
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import quote, urlsplit

HOME = Path.home()
CONF = HOME / 'Library/Application Support/选题台/remote.json'
PROJECT = Path(os.environ.get('XT_PROJECT') or Path(__file__).resolve().parent / 'xuanti')   # 运行目录里的 xuanti/（install.sh 装的）
LOG = HOME / 'Library/Logs/选题台.log'

# 放行的接口：(方法, 路径正则)。账号 id 是 12 位十六进制
_ID = r'[\w-]{1,64}'
ALLOW = [
    ('GET', r'/api/meta'), ('GET', r'/api/status'), ('GET', r'/api/board'), ('GET', r'/api/items'),
    ('POST', r'/api/refresh'), ('POST', r'/api/login'), ('POST', r'/api/verify'),
    ('GET', r'/api/accounts'), ('POST', r'/api/accounts'), ('POST', r'/api/accounts/batch'),
    ('PATCH', rf'/api/accounts/{_ID}'), ('DELETE', rf'/api/accounts/{_ID}'),
    ('GET', rf'/api/accounts/{_ID}/works'), ('POST', rf'/api/accounts/{_ID}/works/fetch'),
    ('GET', r'/api/settings'), ('POST', r'/api/settings'),
]


class XtError(Exception):
    def __init__(self, code, msg):
        super().__init__(msg)
        self.code = code


def conf():
    """连哪台：{base, token, remote}"""
    try:
        j = json.loads(CONF.read_text())
        url = str(j.get('url') or '').rstrip('/')
        if url.startswith('http'):
            return {'base': url, 'token': str(j.get('token') or ''), 'remote': True}
    except (OSError, ValueError):
        pass
    return {'base': 'http://127.0.0.1:4319', 'token': '', 'remote': False}


def _host(base):
    return urlsplit(base).hostname or base


def call(method, path, body=None):
    """转发一个请求，返回 (状态码, JSON)。连不上抛 XtError(502)"""
    method = str(method or 'GET').upper()
    p = urlsplit(str(path or ''))
    if not any(method == m and re.fullmatch(rx, p.path) for m, rx in ALLOW):
        raise XtError(403, '这个接口不在热榜里用')
    c = conf()
    url = c['base'] + quote(p.path, safe='/') + ('?' + p.query if p.query else '')
    data = json.dumps(body).encode() if body is not None and method != 'GET' else None
    req = urllib.request.Request(url, data=data, method=method)
    if data is not None:
        req.add_header('Content-Type', 'application/json')
    if c['token']:
        req.add_header('Cookie', 'xt_key=' + quote(c['token']))
    try:
        with urllib.request.urlopen(req, timeout=40) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        try:
            j = json.loads(e.read() or b'{}')
        except ValueError:
            j = {}
        if e.code == 401:
            j = {'error': '抓取服务要访问口令：remote.json 里的 token 不对或过期了'}
        return e.code, j if isinstance(j, dict) else {'error': str(e.code)}
    except (urllib.error.URLError, OSError, TimeoutError) as e:
        where = '抓取机（' + _host(c['base']) + '）上的抓取服务' if c['remote'] else '本机的抓取服务'
        raise XtError(502, f'连不上{where}：{getattr(e, "reason", e)}')


def info():
    c = conf()
    return {'remote': c['remote'], 'host': _host(c['base']), 'worker': worker_running(), 'project': PROJECT.is_dir(), 'workerError': LAST['error']}


# ---------- AI 代跑（查看端） ----------
# 整条命令行就是「[路径/]node ai-worker.js」才算（只搜子串的话，命令行里提到这几个字的 shell 也会被当成在跑）
WORKER_RX = r'^([^ ]*/)?node ai-worker[.]js$'


def worker_running():
    try:
        return subprocess.run(['pgrep', '-f', WORKER_RX], capture_output=True, timeout=5).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def _node():
    for p in ('/opt/homebrew/bin/node', '/usr/local/bin/node'):
        if os.access(p, os.X_OK):
            return p
    return None


def ensure_worker():
    if not conf()['remote'] or not (PROJECT / 'ai-worker.js').is_file() or worker_running():
        return
    node = _node()
    if not node:
        return
    LOG.parent.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    env['PATH'] = os.path.dirname(node) + ':' + HOME.as_posix() + '/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:' + env.get('PATH', '')
    with open(LOG, 'ab') as log:
        # 命令行是「…/node ai-worker.js」，和选题台.app 起的一样含 'node ai-worker.js'，pgrep 认得出是同一个
        subprocess.Popen([node, 'ai-worker.js'], cwd=str(PROJECT), stdout=log, stderr=log, stdin=subprocess.DEVNULL,
                         env=env, start_new_session=True)
    LAST['started'] = time.time()


LAST = {'error': None, 'started': None}


def worker_loop():
    time.sleep(30)   # 等外置盘挂好
    while True:
        try:
            ensure_worker()
            LAST['error'] = None
        except Exception as e:  # noqa: BLE001  盯着的线程不能死；出错记下来，设置页「连接」卡能看到
            LAST['error'] = f'{type(e).__name__}: {e}'
            try:
                with open(LOG, 'a') as f:
                    f.write(f'[volvox] 起 ai-worker 失败：{LAST["error"]}\n')
            except OSError:
                pass
        time.sleep(60)


def start():
    threading.Thread(target=worker_loop, name='xt-worker', daemon=True).start()
