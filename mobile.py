"""Volvox · 手机页：同一个 Wi-Fi 里用手机看进度、批准操作（默认关）。

安全做法：
- 只在设置里打开时才监听（端口 8792），每次后台重启都回到「关」；
- 只绑这台 Mac 的局域网地址（10/8、172.16/12、192.168/16，en 开头的网卡），从不绑 0.0.0.0、不绑公网地址；
- 每个请求都要带长令牌（地址里 /m/<令牌>/…，32 字节随机），用 hmac.compare_digest 比较；
  同一来源输错 8 次封 10 分钟，所有来源一分钟错 200 次全部暂停 5 分钟；
- 校验 Host（防 DNS 重绑定）；写操作要 JSON + 同源；不发 CORS 头；页面不许被嵌、不带 Referer（令牌在地址里）；
- 只有这几个接口：页面、状态、某个终端对应对话的最近几条、批准（先核对屏幕上还是同一个问题和选项）、
  发一句话（只在它闲着、没在等批准时）。没有看文件、没有任意按键。
"""
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hmac
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import threading
import time
from urllib.parse import parse_qs, urlsplit

PORT = int(os.environ.get('VOLVOX_MOBILE_PORT') or 8792)
AGENTS = {'claude': 'Claude', 'codex': 'Codex', 'gemini': 'Gemini', 'grokbuild': 'Grok Build'}
PRIVATE = [ipaddress.ip_network(n) for n in ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16')]
# 第一次在某个文件夹启动时的设置问题：电脑上的面板也不替你选，手机上同样不选（和 app.js SETUP_RE 一致）
SETUP_RE = re.compile(r'Do you trust|trust (the|this) (files|folder|contents|directory)|Review hooks|hooks? needs? review|Sign in with|'
                      r'Log ?in (with|to)|Please (log|sign) in|Select (a )?(login|theme)|Choose (the )?text style|Press Enter to continue', re.I)

_lock = threading.RLock()
_servers = {}            # 局域网地址 → 正在监听的服务
_on = False
_error = ''
_mon = None
_root = None
_panel = None
_fails = {}              # 来源地址 → 最近输错的时间
_blocked = {}            # 来源地址 → 封到什么时候
_all_fails = deque()
_lockdown = [0.0]


# ---------------------------------------------------------------- 令牌 / 地址
def _token_file():
    return Path(_root) / 'mobile-token'


def token():
    try:
        t = _token_file().read_text().strip()
        if len(t) >= 43:
            return t
    except OSError:
        pass
    return rotate_token()


def rotate_token():
    t = secrets.token_urlsafe(32)
    fd = os.open(_token_file(), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.write(fd, t.encode())
    os.close(fd)
    return t


def lan_ips():
    """这台 Mac 现在的局域网地址（只看 en 开头的网卡：Wi-Fi / 有线；不含 VPN、虚拟机网桥、代理隧道）"""
    try:
        out = subprocess.run(['/sbin/ifconfig'], capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    ips, iface = [], ''
    for ln in out.splitlines():
        m = re.match(r'^(\w[\w.]*):', ln)
        if m:
            iface = m.group(1)
            continue
        m = re.match(r'^\s+inet (\d+\.\d+\.\d+\.\d+)\s', ln)
        if m and iface.startswith('en'):
            ip = ipaddress.ip_address(m.group(1))
            if any(ip in n for n in PRIVATE) and m.group(1) not in ips:
                ips.append(m.group(1))
    return ips


# ---------------------------------------------------------------- 开 / 关
def _reconcile():
    global _error
    with _lock:
        want = lan_ips() if _on else []
        for ip in [x for x in _servers if x not in want]:
            srv = _servers.pop(ip)
            threading.Thread(target=lambda s=srv: (s.shutdown(), s.server_close()), daemon=True).start()
        for ip in want:
            if ip in _servers:
                continue
            try:
                srv = _Server((ip, PORT), Handler)
            except OSError as e:
                _error = f'{ip}:{PORT} 打不开（{e.strerror or e}）'
                continue
            _servers[ip] = srv
            threading.Thread(target=srv.serve_forever, kwargs={'poll_interval': 0.5}, daemon=True, name='mobile-' + ip).start()
        if _on and not want:
            _error = '没找到这台 Mac 的局域网地址（连上 Wi-Fi 了吗？）'
        elif _servers:
            _error = ''


def _loop():
    while True:
        time.sleep(15)
        try:
            if _on or _servers:
                _reconcile()   # Wi-Fi 换了 / 地址变了：跟着换
        except Exception:
            pass


def boot(mon, root, panel):
    global _mon, _root, _panel
    _mon, _root, _panel = mon, str(root), str(panel)
    threading.Thread(target=_loop, daemon=True, name='mobile-loop').start()


def status():
    with _lock:
        tok = token()
        return {'on': _on, 'port': PORT, 'error': _error,
                'urls': [f'http://{ip}:{PORT}/m/{tok}/' for ip in _servers]}


def control(data):
    """设置页调：action = status / on / off / rotate"""
    global _on
    act = (data or {}).get('action') or 'status'
    if act == 'on':
        _on = True
        _reconcile()
    elif act == 'off':
        _on = False
        _reconcile()
    elif act == 'rotate':
        rotate_token()
    return status()


# ---------------------------------------------------------------- 输错限流
def _is_blocked(ip):
    now = time.time()
    if now < _lockdown[0]:
        return True
    return now < _blocked.get(ip, 0)


def _fail(ip):
    now = time.time()
    with _lock:
        q = _fails.setdefault(ip, deque())
        q.append(now)
        while q and now - q[0] > 600:
            q.popleft()
        if len(q) >= 8:
            _blocked[ip] = now + 600
            q.clear()
        _all_fails.append(now)
        while _all_fails and now - _all_fails[0] > 60:
            _all_fails.popleft()
        if len(_all_fails) >= 200:
            _lockdown[0] = now + 300
            _all_fails.clear()
        if len(_fails) > 5000:
            _fails.clear()
        if len(_blocked) > 5000:
            _blocked.clear()


# ---------------------------------------------------------------- 数据
def _terms():
    return _mon.term_call('/api/terms').get('terms', [])


def _state(t, now):
    if not t.get('alive'):
        return 'done'
    if t.get('waiting'):
        return 'wait'
    busy = (t.get('status') or {}).get('busy')
    if busy is True:
        return 'run'
    if busy is False and (t.get('agent') == 'grokbuild' or now - (t.get('last_output') or 0) > 3):
        return 'idle'
    return 'run' if now - (t.get('last_output') or 0) < 4 else 'idle'


def _cx_options(w):
    """Codex 程序模式（kind='cx'）的审批没有屏幕选项：按请求类型给固定的几个按钮，choice 是交给 /answer 的回答"""
    if w.get('cx_kind') == 'plan':   # Claude 的方案确认
        return [{'label': '按这个做', 'kind': 'yes', 'choice': 'accept'}, {'label': '不行，再改改', 'kind': 'no', 'choice': 'decline'}]
    if w.get('cx_kind') == 'input':
        return [{'label': c, 'kind': 'yes', 'choice': str(i)} for i, c in enumerate(w.get('choices') or [])] + [{'label': '不回答', 'kind': 'no', 'choice': 'decline'}]
    # kind 直接给手机页（它认选项靠英文的 Yes / No；有风险的操作它会去掉 session 那一项）
    return [{'label': '允许', 'kind': 'yes', 'choice': 'accept'}, {'label': '这段对话里都允许', 'kind': 'session', 'choice': 'session'},
            {'label': '拒绝', 'kind': 'no', 'choice': 'decline'}]


def _cx_public(w):
    return [{'label': o['label'], 'kind': o['kind']} for o in _cx_options(w)]


def _is_setup(w):
    return bool(w) and bool(SETUP_RE.search((w.get('question') or '') + ' ' + (w.get('hint') or '')))


def state():
    now = time.time()
    chats = os.path.join(_root, 'chats')
    out = []
    for t in _terms():
        if t.get('agent') not in AGENTS:
            continue
        if not t.get('alive'):
            continue   # 只列开着的
        proj = t.get('project') or t.get('cwd') or ''
        st = _state(t, now)
        item = {'id': t['id'], 'agent': t['agent'], 'name': AGENTS[t['agent']], 'title': (t.get('title') or '')[:80],
                'project': '日常聊天' if proj.startswith(chats) else os.path.basename(proj.rstrip('/')),
                'state': st, 'last': t.get('last_output') or t.get('created') or 0}
        if st == 'wait':
            w = t['waiting']
            item['waiting'] = {k: w.get(k) for k in ('question', 'hint', 'blocked', 'kind', 'cur', 'options')}
            if t.get('kind') == 'cx':
                item['waiting']['options'] = _cx_public(w)
            item['waiting']['setup'] = _is_setup(w) and t.get('kind') != 'cx'   # 程序模式没有「第一次启动的设置问题」
        out.append(item)
    order = {'wait': 0, 'run': 1, 'idle': 2, 'done': 3}
    out.sort(key=lambda x: (order[x['state']], -float(x['last'])))
    return {'terms': out, 'now': now}


def _find(tid):
    return next((x for x in _terms() if x.get('id') == tid), None)


def _tid_of(t):
    if t.get('session_id'):
        return {'codex': 'codex:', 'gemini': 'gemini:', 'grokbuild': 'grokbuild:'}.get(t['agent'], 'claude:') + t['session_id']
    if t.get('agent') in ('codex', 'gemini'):
        return _mon.term_session(t['id'])
    return None


def messages(term_id):
    t = _find(term_id)
    if not t or t.get('agent') not in AGENTS:
        return 404, {'error': '找不到这个对话'}
    tid = _tid_of(t)
    if not tid:
        return 200, {'messages': [], 'note': '还没对上这段对话的记录'}
    with _mon.msg_lock:
        msgs = list(_mon.graph.messages(tid))
    out = []
    for m in msgs:
        txt = (m.get('text') or '').strip()
        if m.get('role') in ('user', 'assistant') and txt:
            out.append({'role': m['role'], 't': m.get('t'), 'text': txt[:1200] + ('…' if len(txt) > 1200 else '')})
    return 200, {'messages': out[-6:]}


def _input(tid, text, enter):
    _mon.term_call(f'/api/terms/{tid}/input', {'text': text, 'enter': enter})


# 手机上打的字只当文字：去掉控制字符（\x03 = Ctrl+C、\x1b = Esc / 方向键序列……），不能借「发一句话」按任意键
CTRL = re.compile(r'[\x00-\x1f\x7f-\x9f]')
_term_locks = {}


def _clean(s):
    return re.sub(r' {2,}', ' ', CTRL.sub(' ', str(s or ''))).strip()


def _one_at_a_time(fn):
    """同一个终端同一时间只处理一个批准 / 发送（双击批准以前会交错发两组方向键）；后到的直接告诉它稍等。"""
    def wrap(body):
        tid = str(body.get('term') or '')
        with _lock:
            if len(_term_locks) > 500:
                for k in [k for k, v in _term_locks.items() if not v.locked()]:
                    _term_locks.pop(k, None)
            lk = _term_locks.setdefault(tid, threading.Lock())
            # 在 _lock 里就占住：放到外面的话，拿到锁对象和占住之间可能被上面的清理删掉、别人又建一把新的，两个请求就同时进去了
            got = lk.acquire(blocking=False)
        if not got:
            return 409, {'error': '上一个操作还在进行，稍等一下'}
        try:
            return fn(body)
        finally:
            lk.release()
    return wrap


@_one_at_a_time
def approve(body):
    tid, idx = str(body.get('term') or ''), body.get('index')
    t = _find(tid)
    w = (t or {}).get('waiting') if (t or {}).get('alive') else None
    if w and (t or {}).get('kind') == 'cx':   # 程序模式：直接回答它的请求，不按键
        opts = _cx_options(w)
        if w.get('question') != body.get('question') or json.dumps(_cx_public(w), sort_keys=True) != json.dumps(body.get('options'), sort_keys=True):
            return 409, {'error': '问题已经变了，刷新后再看一眼'}
        if not isinstance(idx, int) or not 0 <= idx < len(opts):
            return 400, {'error': '没有这个选项'}
        _mon.term_call(f'/api/terms/{tid}/answer', {'rid': w.get('cx'), 'choice': opts[idx]['choice']})
        text = _clean(body.get('text'))[:2000]
        if text:   # 「不行，我说下怎么改」：答完再把话发过去（它还在这一轮里 = 插话）
            time.sleep(1)
            _input(tid, text, True)
        time.sleep(0.8)
        return 200, {'ok': True}
    # 和电脑上的 PERM.choose 一样：屏幕上必须还是你看到的那个问题和那组选项，否则不按
    if not w or w.get('question') != body.get('question') or json.dumps(w.get('options'), sort_keys=True) != json.dumps(body.get('options'), sort_keys=True):
        return 409, {'error': '问题已经变了，刷新后再看一眼'}
    if _is_setup(w):
        return 409, {'error': '这是第一次启动的设置问题，请在电脑上选'}
    opts = w.get('options') or []
    if not isinstance(idx, int) or not 0 <= idx < len(opts):
        return 400, {'error': '没有这个选项'}
    text = _clean(body.get('text'))[:2000]
    key = opts[idx].get('key') or ('s' if w.get('kind') == 'grokplan' and re.match(r'request changes', opts[idx].get('label') or '', re.I) else '')
    if key:   # Grok 方案确认：单个字母键（前面带 Tab 的分开按）
        for k in key:
            _input(tid, k, False)
            time.sleep(0.35)
    else:
        d = idx - int(w.get('cur') or 0)
        keys = '\x1b[B' * d if d > 0 else '\x1b[A' * -d
        if keys:
            _input(tid, keys, False)
        time.sleep(0.25)
        _input(tid, '', True)
    if text:   # 「不行，我说下怎么改」：选完再把话打进去
        time.sleep(1.5)
        _input(tid, text, False)
        time.sleep(0.3)
        _input(tid, '', True)
    time.sleep(0.8)   # 多占一会儿：连点的第二下会被挡住，等屏幕换了再来就会因为「问题已经变了」被拒
    return 200, {'ok': True}


@_one_at_a_time
def send(body):
    tid = str(body.get('term') or '')
    text = _clean(body.get('text'))
    if not text:
        return 400, {'error': '没写内容'}
    if len(text) > 2000:
        return 400, {'error': '太长了（最多 2000 字）'}
    t = _find(tid)
    if not t or t.get('agent') not in AGENTS:
        return 404, {'error': '找不到这个对话'}
    st = _state(t, time.time())
    if st != 'idle':
        return 409, {'error': {'done': '这个对话已经结束了，在电脑上接着聊', 'wait': '它在等你批准，先答完再发',
                               'run': '它正在干活，等它停下再发'}[st]}
    _input(tid, text, False)
    time.sleep(0.3)
    _input(tid, '', True)
    return 200, {'ok': True}


# ---------------------------------------------------------------- HTTP
class _Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 16

    def handle_error(self, request, client_address):
        pass


CSP = ("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
       "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")


class Handler(BaseHTTPRequestHandler):
    timeout = 15
    server_version = 'Volvox'
    sys_version = ''

    def log_message(self, *a):
        pass

    def reply(self, code, data, ctype='application/json; charset=utf-8'):
        if not isinstance(data, bytes):
            data = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('X-Frame-Options', 'DENY')
        if ctype.startswith('text/html'):
            self.send_header('Content-Security-Policy', CSP)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.route('GET')

    def do_POST(self):
        self.route('POST')

    def route(self, method):
        ip = self.client_address[0]
        if not _on:
            return self.reply(403, {'error': '手机访问已关闭'})
        if _is_blocked(ip):
            return self.reply(429, {'error': '输错太多次，稍后再试'})
        host = self.server.server_address[0]
        if (self.headers.get('Host') or '') != f'{host}:{PORT}':
            return self.reply(403, {'error': '地址不对'})
        u = urlsplit(self.path)
        if u.path == '/favicon.ico':
            return self.reply(404, {'error': '未找到'})
        m = re.fullmatch(r'/m/([A-Za-z0-9_-]{1,200})(/.*)?', u.path)
        if not m or not hmac.compare_digest(m.group(1).encode(), token().encode()):
            _fail(ip)
            return self.reply(401 if not m else 403, {'error': '需要正确的链接（在电脑上 Volvox 设置里扫码）'})
        sub = m.group(2) or ''
        try:
            if method == 'GET':
                if sub == '':
                    self.send_response(302)
                    self.send_header('Location', f'/m/{m.group(1)}/')
                    self.send_header('Referrer-Policy', 'no-referrer')
                    self.send_header('Content-Length', '0')
                    self.end_headers()
                    return
                if sub == '/':
                    return self.file(Path(_panel) / 'mobile.html', 'text/html; charset=utf-8')
                if sub == '/mobile.js':
                    return self.file(Path(_panel) / 'mobile.js', 'text/javascript; charset=utf-8')
                if sub == '/perm.js':   # 审批选项的中文翻译：和电脑上用同一份
                    return self.file(Path(_panel) / 'app' / 'perm.js', 'text/javascript; charset=utf-8')
                if sub == '/api/state':
                    return self.reply(200, state())
                if sub == '/api/messages':
                    return self.reply(*messages((parse_qs(u.query).get('term') or [''])[0]))
                return self.reply(404, {'error': '未找到'})
            # 写操作：只收同源页面发来的 JSON（跨站表单 / 简单请求发不过来）
            if not (self.headers.get('Content-Type') or '').startswith('application/json'):
                return self.reply(415, {'error': '只收 JSON'})
            origin = self.headers.get('Origin')
            if origin is not None and origin != f'http://{host}:{PORT}':
                return self.reply(403, {'error': '只接受手机页提交'})
            if self.headers.get('Sec-Fetch-Site') not in (None, 'same-origin', 'none'):
                return self.reply(403, {'error': '只接受手机页提交'})
            try:
                n = int(self.headers.get('Content-Length') or 0)
            except ValueError:
                return self.reply(400, {'error': '无效内容'})
            if n < 0:   # -1 会让 rfile.read(-1) 一直读到连接关闭，占着线程
                return self.reply(400, {'error': '无效内容'})
            if n > 8192:
                return self.reply(413, {'error': '内容过长'})
            try:
                body = json.loads(self.rfile.read(n) or b'{}')
            except ValueError:
                return self.reply(400, {'error': '无效内容'})
            if not isinstance(body, dict):
                return self.reply(400, {'error': '无效内容'})
            if sub == '/api/approve':
                return self.reply(*approve(body))
            if sub == '/api/send':
                return self.reply(*send(body))
            return self.reply(404, {'error': '未找到'})
        except (OSError, ValueError) as e:
            if isinstance(e, (BrokenPipeError, ConnectionResetError)):
                return
            try:   # 终端守护进程自己回了错误（比如 Agent 已经退出）：照它的话说
                msg = json.loads(e.read()).get('error')
            except Exception:
                msg = None
            return self.reply(502, {'error': msg or ('终端服务没响应：' + str(e)[:80])})

    def file(self, p, ctype):
        try:
            data = p.read_bytes()
        except OSError:
            return self.reply(404, {'error': '页面缺失'})
        return self.reply(200, data, ctype)
