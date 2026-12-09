#!/usr/bin/env python3
"""Agent 面板 · 终端守护进程

独立于 monitor.py 常驻（launchd KeepAlive），负责：
- 开真终端（PTY）跑 claude / codex / agy / zsh，页面关掉进程照跑；
- 每个终端的输出同时写进磁盘日志，守护进程重启、电脑重启后也能翻到之前的内容；
- 给网页用 WebSocket 接上去看、打字；
- 记住每个终端对应的 Agent 会话 ID，进程结束后一键「接着聊」。

只监听 127.0.0.1；HTTP 要校验 Host，WebSocket 和写操作还要校验 Origin + 令牌。
"""
import base64, errno, fcntl, hashlib, json, os, re, secrets, select, shlex, shutil, signal
import socket, struct, termios, threading, time, uuid, warnings
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

warnings.filterwarnings('ignore', category=DeprecationWarning)  # 多线程里 forkpty 的提示
# 屏幕模拟（pyte，装在旁边的 pylib 里）：认审批提示的选项、当前权限档。没有也能跑，只是认不出选项
import sys as _sys
_sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'pylib'))
try:
    import pyte
except Exception:
    pyte = None
# 各家命令行怎么写（目录表 agents.py，和本文件放在一起；当脚本跑时这个目录本来就在最前面）
if os.path.dirname(os.path.abspath(__file__)) not in _sys.path:
    _sys.path.append(os.path.dirname(os.path.abspath(__file__)))
import agents as _agents
import codexchat   # Codex 程序模式会话（app-server）：在这里当成一种特殊的「终端」管理
import progchat    # Claude / Gemini / Grok Build 的程序模式会话（同一套，见 progchat.py）

HOST, PORT = '127.0.0.1', int(os.environ.get('AGENTTERM_PORT', '8791'))
BASE = os.path.expanduser('~/Library/Application Support/Volvox')
DIR = os.environ.get('AGENTTERM_DIR') or os.path.join(BASE, 'terms')
TOKEN_FILE = os.environ.get('AGENTTERM_TOKEN_FILE') or os.path.join(BASE, 'term-token')
_VP = os.environ.get('VOLVOX_PORT') or '8790'   # 面板的端口（测试时另开一套后台 + 守护，互不干扰）
ORIGINS = {f'http://127.0.0.1:{_VP}', f'http://localhost:{_VP}'}
LOG_MAX = 8 * 1024 * 1024      # 单个终端日志上限，超出后保留后一半
REPLAY = 2 * 1024 * 1024       # 接上时回放的字节数
SHELL = os.environ.get('SHELL') or '/bin/zsh'
os.makedirs(DIR, exist_ok=True)


def load_token():
    try:
        t = open(TOKEN_FILE).read().strip()
        if len(t) >= 32:
            return t
    except OSError:
        pass
    t = secrets.token_urlsafe(32)
    fd = os.open(TOKEN_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.write(fd, t.encode())
    os.close(fd)
    return t


TOKEN = load_token()

# ---------- Agent 命令 ----------
# 能开终端的几家（目录表里有 term 的；Fable 只用来派活）+ 普通命令行
AGENTS = {k: {'new': a['term']['new'], 'resume': a['term']['resume']} for k, a in _agents.AGENTS.items() if a.get('term')}
AGENTS['shell'] = {'new': '', 'resume': ''}
_term = _agents.term
SAFE_SID = re.compile(r'^[A-Za-z0-9._-]{4,80}$')
# 读屏幕末尾判断「是不是停在等你批准」：三家 CLI 的确认提示
ANSI = re.compile(rb'\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>78DEHMc]|[\x00-\x08\x0b-\x1f\x7f]')
ASK = re.compile(r'(Do you want to (?:proceed|make this edit|create|overwrite|run|allow)[^?\n]*\?'
                 r'|Would you like to (?:run|make|apply|allow|proceed)[^?\n]*\?'
                 r'|Allow (?:execution|this|command|tool)[^?\n]*\?|Apply this change\?'
                 r'|Allow [A-Z]\w* to [^?\n]*\?|Run this command\?|Implement this plan\?|Waiting for plan approval|Auto-review blocked this action'
                 r'|Yes, proceed|Yes, and don.t ask again|允许执行|是否允许|Do you trust[^\n]*|Review hooks|enter confirm)', re.I)


def shq(s):
    return "'" + s.replace("'", "'\\''") + "'"


def clean_env(term_id, agent=''):
    """干净环境：不带任何别家终端（cmux/ghostty）的包装脚本、钩子和设置，CLI 跑的就是原版"""
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(('AGENTTERM', 'CMUX', 'GHOSTTY', 'CLAUDE_CODE_', 'CODEX_'))
           and k not in ('TERMINFO', 'XDG_DATA_DIRS', 'MANPATH', '__CFBundleIdentifier')}
    env['PATH'] = ':'.join(p for p in env.get('PATH', '/usr/bin:/bin').split(':')
                           if '.cmuxterm' not in p and 'cmux.app' not in p)
    env.update({'TERM': 'xterm-256color', 'COLORTERM': 'truecolor',
                'LANG': env.get('LANG') or 'zh_CN.UTF-8', 'SHELL': SHELL,
                'AGENTBAR_TERM': term_id, 'AGENTBAR_AGENT': agent or '', 'TERM_PROGRAM': 'Volvox',
                'VOLVOX_DELGUARD': '1'})   # 删除保护钩子只认这个（别处开的 Codex / Grok 不受影响）
    env.pop('CLAUDECODE', None)
    return env


class Session:
    def __init__(self, meta):
        self.meta = meta
        self.id = meta['id']
        self.fd = None
        self.pid = None
        self.clients = []
        self.lock = threading.Lock()
        self.life = threading.Lock()   # 生命周期锁：接着聊 / 忘掉 同一时间只做一个（以前双击「接着聊」会开出两个 PTY）
        self.log_path = os.path.join(DIR, self.id + '.log')
        self.cols, self.rows = meta.get('cols', 120), meta.get('rows', 34)
        self.tail = b''
        self.screen = self.stream = None

    def screen_lines(self):
        """模拟屏幕上现在显示的每一行（没装 pyte 时返回 None）"""
        sc = self.screen
        if sc is None:
            return None
        try:
            return [''.join(sc.buffer[y][x].data for x in range(sc.columns)).rstrip() for y in range(sc.lines)]
        except Exception:
            return None

    # ----- 生命周期 -----
    def start(self, command):
        self.meta['last_input'] = time.time()   # 刚开 / 刚接着聊：闲置从现在算（不然按很早的创建时间算，一开就提醒你关）
        env = clean_env(self.id, self.meta.get('agent'))
        cwd = self.meta['cwd']
        self.has_agent, self.agent_seen = bool(command), False
        if command:
            # 先跑 Agent；它退出后留一个 shell，不会一结束窗口就没了
            argv = [SHELL, '-lic', command + '; exec ' + SHELL + ' -il']
        else:
            argv = [SHELL, '-il']
        if pyte is not None:
            try:
                self.screen = pyte.Screen(self.cols, self.rows)
                self.stream = pyte.ByteStream(self.screen)
            except Exception:
                self.screen = self.stream = None
        pid, fd = os.forkpty()
        if pid == 0:
            try:
                os.chdir(cwd)
            except OSError:
                os.chdir(os.path.expanduser('~'))
            try:
                os.execve(argv[0], argv, env)
            finally:
                os._exit(127)
        self.pid, self.fd = pid, fd
        self.resize(self.cols, self.rows)
        self.meta.update(pid=pid, alive=True, started=self.meta.get('started') or time.time(),
                         ended=None, exit=None)
        save_meta(self.meta)
        threading.Thread(target=self.pump, daemon=True).start()

    def pump(self):
        logf = open(self.log_path, 'ab')
        last_save = 0
        while True:
            try:
                r, _, _ = select.select([self.fd], [], [], 1.0)
                if not r:
                    continue
                data = os.read(self.fd, 65536)
            except OSError:
                data = b''
            if not data:
                break
            try:
                logf.write(data)
                logf.flush()
            except (OSError, ValueError):
                pass   # 日志写不进（盘满 / 文件被关）：照样把输出送给页面
            self.tail = (self.tail + data)[-12000:]
            if self.stream is not None:
                try:
                    self.stream.feed(data)
                except Exception:
                    pass
            now = time.time()
            self.meta['last_output'] = now
            if now - last_save > 5:
                last_save = now
                try:   # 存盘 / 裁日志出错不能让输出线程退出（退出了终端就冻住）
                    save_meta(self.meta)
                    if logf.tell() > LOG_MAX:
                        logf.close()
                        trim_log(self.log_path)
                        logf = open(self.log_path, 'ab')
                except Exception as e:
                    print(f'pump 存盘出错 {self.id}: {e}', file=_sys.stderr, flush=True)
                    if logf.closed:
                        try:
                            logf = open(self.log_path, 'ab')
                        except OSError:
                            pass
            self.broadcast(data)
        logf.close()
        code = None
        try:
            _, st = os.waitpid(self.pid, 0)
            code = os.waitstatus_to_exitcode(st)
        except ChildProcessError:
            pass
        try:
            os.close(self.fd)
        except OSError:
            pass
        self.fd = None
        # 和「接着聊」/「忘掉」互斥（都拿 self.life）：标记结束、存盘、通知窗口一口气做完，
        # 不会在这中间被接着聊开出新进程、然后把 exit 误发给新进程的窗口
        with self.life:
            self.meta.update(alive=False, ended=time.time(), exit=code)
            save_meta(self.meta)
            self.broadcast(('\r\n\x1b[2m── 进程已结束' + (f'（退出码 {code}）' if code else '') + ' ──\x1b[0m\r\n').encode())
            self.send_ctl({'t': 'exit', 'code': code})

    def fg_state(self):
        """终端前台是谁：'agent'（Agent 在跑）/ 'shell'（Agent 已退出，剩命令行）/ 'starting'（Agent 还没起来）/ 'dead'。"""
        if self.fd is None:
            return 'dead'
        try:
            g = os.tcgetpgrp(self.fd)
        except OSError:
            return 'agent'          # 判断不了：按原来的行为放行
        if g != self.pid:
            self.agent_seen = True
            return 'agent'
        if not getattr(self, 'has_agent', False):
            return 'shell'
        return 'shell' if self.agent_seen else 'starting'

    def write(self, data):
        if self.fd is not None:
            now = time.time()
            if now - (self.meta.get('last_input') or 0) > 5:
                self.meta['last_input'] = now   # 你（或派活）最后一次往里打字：「闲了多久没用」按这个算，提醒你关掉
            try:
                os.write(self.fd, data)
            except OSError:
                pass

    def resize(self, cols, rows):
        cols, rows = max(20, min(int(cols), 500)), max(5, min(int(rows), 200))
        self.cols, self.rows = cols, rows
        self.meta.update(cols=cols, rows=rows)
        if self.screen is not None:
            try:
                self.screen.resize(rows, cols)
            except Exception:
                pass
        if self.fd is not None:
            try:
                fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
            except OSError:
                pass

    def kill(self):
        if self.pid and self.meta.get('alive'):
            for sig in (signal.SIGHUP, signal.SIGTERM):
                try:
                    os.killpg(os.getpgid(self.pid), sig)
                except (ProcessLookupError, PermissionError, OSError):
                    pass
                time.sleep(0.3)
                if not self.meta.get('alive'):
                    break

    # ----- 客户端 -----
    def broadcast(self, data):
        frame = ws_frame(data, 2)
        with self.lock:
            dead = []
            for c in self.clients:
                try:
                    c.sendall(frame)
                except OSError:
                    dead.append(c)
            for c in dead:
                self.clients.remove(c)

    def send_ctl(self, obj):
        frame = ws_frame(json.dumps(obj, ensure_ascii=False).encode(), 1)
        with self.lock:
            for c in list(self.clients):
                try:
                    c.sendall(frame)
                except OSError:
                    pass

    def replay(self):
        try:
            size = os.path.getsize(self.log_path)
            with open(self.log_path, 'rb') as f:
                if size > REPLAY:
                    f.seek(size - REPLAY)
                    data = f.read()
                    # 从一行开头开始，避免半截转义序列
                    cut = data.find(b'\n')
                    data = data[cut + 1:] if cut >= 0 else data
                else:
                    data = f.read()
            return data
        except OSError:
            return b''

    def waiting(self):
        """停在确认提示上（输出安静了 0.8 秒，屏幕最后几行里有确认问句）就返回那句话。"""
        if not self.meta.get('alive'):
            return None
        # 一般要等输出安静 0.8 秒；但 Codex / Grok 等审批时也一直在刷动画，屏幕上看得到一组选项就算在等
        quiet = time.time() - (self.meta.get('last_output') or 0) >= 0.8
        lines = self.screen_lines()
        if not quiet and not lines:
            return None
        if lines:   # 有模拟屏幕就看屏幕上现在显示的（Grok 这类逐格重画的，原始输出流里拼不出整句）
            while lines and not lines[-1].strip():
                lines.pop()
            text = '\n'.join(lines)
        else:
            text = ANSI.sub(b' ', self.tail).decode('utf-8', 'replace')
        tail = text[-2500:]
        found = list(ASK.finditer(tail))
        if not found:
            return None
        asks = [x for x in found if x.group(0).endswith('?')]
        m = asks[-1] if asks else found[-1]
        # 问句之后又出现了明显的新输出（比如已经选完在跑了），就不算
        after = tail[m.end():]
        if re.search(r'(Running|Thinking|Working|esc to interrupt|已允许)', after, re.I) and len(after) > 400:
            return None
        clean = lambda ln: ln.strip(' │┃╭╮╰╯─›❯●>$')
        opt = re.compile(r'^\d\.|^(Yes|No)\b')
        junk = re.compile(r'^[\s╌─━═┄┈·•\-_=~*]+$|^[\d\s]+$|Help improve Grok|Off by default|Read Terms|for training and debugging|Opt-in to allow|\[Opt (in|out)\]|Ctrl\+F|ctrl\+x r|Esc to cancel')
        before = [clean(ln) for ln in tail[:m.start()].splitlines() if clean(ln) and not opt.match(clean(ln)) and not junk.search(clean(ln))]
        later = [clean(ln) for ln in after.splitlines() if clean(ln) and not opt.match(clean(ln)) and not junk.search(clean(ln))]
        hint = (later[0] if later and m.group(0).endswith('?') and 'following' in m.group(0) else before[-1] if before else '')[:80]
        if m.group(0).startswith('Allow '):   # Grok：问句里就是要改的文件
            hint = m.group(0)
        out = {'question': re.sub(r'\s+', ' ', m.group(0))[:80], 'hint': re.sub(r'\s+', ' ', hint)}
        # Grok 的自动判断拦下了一步，转成问你：带上它给的原因和那条命令（问句别用「Yes, proceed」，会被当成启动确认）
        rb = re.search(r'Auto-review blocked this action:\s*([^\n]+(?:\n[ \t┃│]*[^\n┃│(]{8,}\S)?)', tail)
        if rb:
            cm = re.search(r'›\s+[^\n]+\n[ \t┃]*│\s*([^\n]+)', tail)   # 「› 标题」下一行「│ 命令」
            out.update(question='Auto-review blocked this action', blocked=re.sub(r'\s*Ctrl\+F( to expand)?\s*$', '', re.sub(r'[\s┃│]+', ' ', rb.group(1))).strip()[:300],
                       hint=(cm.group(1).strip() if cm else out['hint'])[:200])
        opts = self.prompt_options()
        if opts:
            out.update(opts)
        elif not quiet:
            return None
        return out

    def prompt_options(self):
        """屏幕上正在问的那一组选项：[{label, sel}] + 现在选中的是第几个。
        各家标记不同：Claude ❯ 1.  Codex › 1.  Gemini > 1.  Grok 2 (●)；Grok 的方案确认是一排字母键"""
        lines = self.screen_lines()
        if not lines:
            return None
        txt = '\n'.join(lines)
        if 'a approve' in txt and 'request changes' in txt:
            pre = '\t' if re.search(r'Enter:request changes', txt) else ''   # 光标在意见输入框里：Tab 回到方案
            return {'kind': 'grokplan', 'options': [{'label': 'approve', 'key': pre + 'a'}, {'label': 'build in auto-review', 'key': pre + 'm'},
                                                    {'label': 'request changes', 'key': pre + 's'}]}
        num = re.compile(r'^[\s┃│]*([❯›>]?)\s*(\d)[.)]\s+(.+?)\s*$')
        radio = re.compile(r'^[\s┃│]*(\d?)\s*\(([○●])\)\s+(.+?)\s*$')
        end = len(lines)
        while end and not lines[end - 1].strip():
            end -= 1
        block, pend, i = [], [], end - 1
        # 从屏幕底部往上找最后一组连续的选项；折到下一行的半截先攒着，碰到它上面那个选项再拼回去
        while i >= 0 and len(block) < 12:
            ln = lines[i]
            m1, m2 = num.match(ln), radio.match(ln)
            if m1 or m2:
                lab = m1.group(3) if m1 else m2.group(3)
                sel = bool(m1.group(1)) if m1 else m2.group(2) == '●'
                block.append({'label': ' '.join([lab] + pend), 'sel': sel})
                pend = []
            elif block and ln.strip(' ┃│') and re.match(r'^[\s┃│]{4,}\S', ln) and not re.search(r'[?？]\s*$', ln):
                pend.insert(0, ln.strip(' ┃│'))
            elif not block and ln.strip(' ┃│') and re.match(r'^[\s┃│]{4,}\S', ln) and not re.search(r'[?？]\s*$', ln) and end - i < 4:
                pend.insert(0, ln.strip(' ┃│'))   # 最后一个选项本身就折了行
            elif not ln.strip(' ┃│'):
                if len(block) >= 2:
                    break
                pend = []
            elif block:
                break
            else:
                pend = []
                if end - i > 14:
                    return None
            i -= 1
        if len(block) < 2:
            return None
        block.reverse()
        opts = [{'label': re.sub(r'\s+', ' ', b['label'])[:200], 'sel': b['sel']} for b in block]
        cur = next((k for k, o in enumerate(opts) if o['sel']), 0)
        return {'kind': 'list', 'options': [{'label': o['label']} for o in opts], 'cur': cur}

    def status_line(self):
        """底部状态栏里认得出的东西：当前权限档、方案模式、目标进行中"""
        lines = self.screen_lines()
        if not lines:
            return None
        while lines and not lines[-1].strip():   # 有的 CLI 不占满整屏：从最后一行有字的往上看
            lines.pop()
        tail = '\n'.join(lines[-14:])
        st = _term(self.meta.get('agent')).get('status') or {}   # 各家底部状态栏的写法（目录表）
        mode = None
        if st.get('mode_re'):
            m = re.search(st['mode_re'], tail)
            mode = st['modes'].get(m.group(1), st.get('mode_else')) if m else None
        # 在不在干活：看底部提示（Codex / Grok 闲着也一直刷动画，不能只看有没有输出）；有的家另有自己的写法（busy_re / idle_re）
        if re.search(r'esc to interrupt|Ctrl\+c:cancel|\[stop\]|esc to cancel', tail) or (st.get('busy_re') and re.search(st['busy_re'], tail)):
            busy = True
        elif re.search(r'\? for shortcuts|Shift\+Tab:mode', tail) or (st.get('idle_re') and re.search(st['idle_re'], tail)):
            busy = False
        else:
            busy = None
        goal = None
        if re.search(r'/goal active|Pursuing goal', tail):
            goal = 'active'
        elif re.search(r'Goal paused', tail):
            goal = 'paused'
        return {'mode': mode, 'goal': goal, 'busy': busy}

    def info(self):
        m = dict(self.meta)
        m['waiting'] = self.waiting()
        try:
            m['status'] = self.status_line() if m.get('alive') else None
        except Exception:
            m['status'] = None
        m['clients'] = len(self.clients)
        m['log_bytes'] = os.path.getsize(self.log_path) if os.path.exists(self.log_path) else 0
        return m


def trim_log(path):
    try:
        with open(path, 'rb') as f:
            f.seek(-LOG_MAX // 2, os.SEEK_END)
            data = f.read()
        cut = data.find(b'\n')
        with open(path, 'wb') as f:
            f.write(data[cut + 1:] if cut >= 0 else data)
    except OSError:
        pass


SESSIONS = {}
SLOCK = threading.Lock()
META_LOCK = threading.Lock()   # 存 meta 的锁：输出线程、接口线程、退出时会同时存同一个终端


def save_meta(meta):
    """原子地存一份终端信息。临时文件名每次不同 + 加锁（以前共用一个 .tmp，并发时 os.replace 抛错，
    输出线程跟着退出，终端就冻住了）。存不成只记日志、不抛错：不能因为存盘失败让调用方（输出线程）停下。"""
    try:
        p = os.path.join(DIR, meta['id'] + '.json')
        tmp = f'{p}.{os.getpid()}.{threading.get_ident()}.{secrets.token_hex(3)}.tmp'
        with META_LOCK:
            if meta.get('forgotten'):   # 已经「忘掉」、记录删了：晚到的存盘不能把 .json 写回来（变成僵尸终端）
                return True
            # 拿到锁之后再拷一份序列化：锁外拍的快照可能比别的线程刚存的还旧，后存的旧快照会把新改名 / 新状态盖掉
            data = json.dumps(dict(meta), ensure_ascii=False)
            try:
                with open(tmp, 'w') as f:
                    f.write(data)
                os.replace(tmp, p)
            finally:
                if os.path.exists(tmp):
                    try:
                        os.remove(tmp)
                    except OSError:
                        pass
        return True
    except Exception as e:
        print(f'save_meta 失败 {meta.get("id")}: {e}', file=_sys.stderr, flush=True)
        return False


def load_all():
    for name in os.listdir(DIR):
        if not name.endswith('.json'):
            continue
        try:
            meta = json.load(open(os.path.join(DIR, name)))
        except (OSError, ValueError):
            continue
        if meta.get('alive'):  # 守护进程上次退出时它还在跑，现在已经不在了
            meta.update(alive=False, ended=meta.get('last_output') or time.time(), exit=None,
                        orphaned=True)
            save_meta(meta)
        SESSIONS[meta['id']] = cx_session(meta) if meta.get('kind') == 'cx' else Session(meta)


# ---------- 自动归档：早就结束、没人在用的终端不再出现在 /api/terms 的默认列表里 ----------
# 归档只是「默认不列出来」：日志和记录文件都不动；按 ID 还能接上（WebSocket / 接着聊 / ?ids=），一碰就回到列表。
# 「没人在用」= 已结束超过 ARCHIVE_AFTER 秒、没有窗口连着、最近没被碰过、工作台存档（workbench-state.json /
# workspace.json）里也没提到它的 ID（任务、分格、直接聊、定时任务引用的终端都在这两份里）。
ARCHIVE_AFTER = float(os.environ.get('AGENTTERM_ARCHIVE_AFTER') or 86400)
RUNTIME = os.environ.get('VOLVOX_RUNTIME') or BASE
TERM_ID_RE = re.compile(r'\d{4}-\d{6}-[0-9a-f]{4}')
_REFS = {'sig': None, 'ids': frozenset()}


def referenced_ids():
    """工作台存档里提到的终端 ID（按文件修改时间缓存，文件没变不重读）。读不到就当全都在用（宁可不归档）。
    workbench-state.json 里的 seen（看过的时间，永不裁剪）和 removed（删掉的终端，留 200 条）不算「在用」：
    以前整份文本一起扫，看过 / 删过的终端永远归档不了。这份文件不存在或解析不了也算读不到（返回 None）。"""
    state = os.path.join(RUNTIME, 'workbench-state.json')
    files = [state, os.path.join(RUNTIME, 'workspace.json')]
    try:
        sig = tuple((os.stat(f).st_mtime_ns, os.stat(f).st_size) if os.path.exists(f) else None for f in files)
    except OSError:
        return None
    if sig[0] is None:
        return None
    if sig != _REFS['sig']:
        ids = set()
        try:
            for f in files:
                if os.path.exists(f):
                    with open(f, encoding='utf-8', errors='replace') as fh:
                        text = fh.read()
                    if f == state:
                        d = json.loads(text)
                        if isinstance(d, dict):
                            d.pop('seen', None)
                            d.pop('removed', None)
                        text = json.dumps(d, ensure_ascii=False)
                    ids.update(TERM_ID_RE.findall(text))
        except (OSError, ValueError):
            return None
        _REFS.update(sig=sig, ids=frozenset(ids))
    return _REFS['ids']


def is_archived(s, now, refs):
    m = s.meta
    if m.get('alive') or s.clients or refs is None or s.id in refs:
        return False
    ended = m.get('ended') or m.get('last_output') or m.get('created') or now
    return now - max(float(ended), float(m.get('touched') or 0)) > ARCHIVE_AFTER


def touch(s):
    """按 ID 用到了一个已结束的终端：记一下，接下来一段时间它回到默认列表里。"""
    if not s.meta.get('alive') and time.time() - float(s.meta.get('touched') or 0) > 60:
        s.meta['touched'] = time.time()
        save_meta(s.meta)


SAFE_MODEL = re.compile(r'^[A-Za-z0-9._:\-]{1,60}$')


def model_flag(agent, model):
    """派活时选的模型：只对这一个会话生效（不像 /model 那样改掉全局默认）"""
    if not model or not SAFE_MODEL.match(model):
        return ''
    f = _term(agent).get('model')
    return ' ' + f + ' ' + shq(model) if f else ''


PERMS = _agents.PERMS
# 删文件先问的设置（内容在目录表里；名字留着，别处注释里还引用）
CLAUDE_ASK_DELETE, CLAUDE_FULL, GEMINI_ASK_DELETE = _agents.CLAUDE_ASK_DELETE, _agents.CLAUDE_FULL, _agents.GEMINI_ASK_DELETE


# Codex / Grok 的删除保护：PreToolUse 钩子（delguard.py）。目录表里 term.delguard 说用哪种：
# per-session = Codex 只对这次会话生效（-c，不写全局配置）；
# hook-file = Grok 的钩子文件是 Volvox 自己的（term.delguard_file），钩子在 Volvox 以外直接放行
DELGUARD = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'delguard.py')
DELGUARD_CMD = shq(_sys.executable) + ' ' + shq(DELGUARD)


def codex_delguard():
    toml = 'hooks.PreToolUse=[{matcher="*",hooks=[{type="command",command=' + json.dumps(DELGUARD_CMD) + ',timeout=5}]}]'
    return ' -c ' + shq(toml)


def grok_delguard_file(agent='grokbuild'):
    f = os.path.expanduser(_term(agent)['delguard_file'])
    want = json.dumps({'hooks': {'PreToolUse': [{'hooks': [{'type': 'command', 'command': DELGUARD_CMD, 'timeout': 5}]}]}}, ensure_ascii=False, indent=2)
    try:
        if os.path.isdir(os.path.dirname(f)) and (not os.path.exists(f) or open(f).read() != want):
            with open(f + '.tmp', 'w') as fh:
                fh.write(want)
            os.replace(f + '.tmp', f)
    except OSError:
        pass


def perm_flag(agent, perm):
    """这段对话的权限档：只对这个会话生效（启动参数），不改各家的全局设置。
    read 只看不改 / ask 每步问我 / edits 改文件不问 / auto 自动判断 / full 全部放行"""
    if perm not in PERMS:
        return ''
    t = _term(agent)
    if not t.get('perm'):
        return ''
    # 各家每一档的参数、要不要带删文件先问的 --settings，都在目录表（term.perm / term.perm_settings）
    st = (t.get('perm_settings') or {}).get(perm)
    return ((codex_delguard() if t.get('delguard') == 'per-session' else '') + ' ' + t['perm'][perm]
            + (' --settings ' + shq(st) if st else ''))


SAFE_EFFORT = re.compile(r'^(low|medium|high|xhigh|max|ultra)$')


def effort_flag(agent, effort):
    """派活时选的思考强度：只对这个会话生效"""
    if not effort or not SAFE_EFFORT.match(effort):
        return ''
    t = _term(agent)
    if not t.get('effort') or (effort == 'ultra' and not t.get('effort_ultra')):   # ultra 只有 Codex 认
        return ''
    return ' ' + t['effort'].replace('{effort}', effort)


def pc_flag(agent, pc):
    """操作电脑（看屏幕、点鼠标）：None = 跟它自己的设置；False = 这段对话不许；True = 允许（Codex 打开它装好的 computer-use）。
    Claude 的 computer-use 要先在它的 /mcp 里打开一次（全局），这里只能按会话关掉"""
    fix = _agents.codex_pc_fix() if agent == 'codex' and pc is not False else ''   # computer-use 配置是相对路径：补成完整路径
    if pc is None:
        return fix
    t = _term(agent)
    if t.get('pc_on'):      # 能按会话打开的（Codex）：按真假二选一
        f = t['pc_on'] + fix if pc else t.get('pc_off')
    else:                   # 只能关的（Claude）：只认明确的「不许」
        f = t.get('pc_off') if pc is False else None
    return ' ' + f if f else ''


def fast_flag(agent, fast):
    """快速档：只有 Codex 能按会话开（服务档 priority，快约 1.5 倍、额度用得快）。
    Claude 的快速模式要另外买用量额度，不开；Grok 的快是另一个模型（选模型就行）"""
    f = _term(agent).get('fast')
    if fast and f:
        return ' ' + f
    return ''


def pinned(agent, model, effort):
    """没选模型 / 思考强度：用 Volvox 写明的默认，不跟着这家的全局配置走（Codex，见 agents.py pin_defaults）"""
    pin = _agents.AGENTS.get(agent, {})
    if pin.get('pin_defaults'):
        model = model or pin.get('default_model') or None
        effort = effort or pin.get('default_effort') or None
    return model, effort


def create(agent='shell', cwd=None, title=None, resume=None, project=None, cols=120, rows=34,
           task=None, model=None, effort=None, perm=None, fast=None, pc=None, kind=None):
    if agent not in AGENTS:
        raise ValueError('未知的 agent')
    cwd = os.path.realpath(os.path.expanduser(cwd or '~'))
    if not os.path.isdir(cwd):
        raise ValueError('目录不存在')
    model, effort = pinned(agent, model, effort)
    if kind == 'cx':
        return create_cx(agent, cwd, title, resume, project, task, model, effort, perm, fast, pc)
    sid = None
    if resume:
        if not SAFE_SID.match(resume):
            raise ValueError('会话 ID 不合法')
        sid = resume
        command = AGENTS[agent]['resume'].format(sid=shq(sid))
    elif _term(agent).get('with_sid'):
        sid = str(uuid.uuid4())  # 能指定会话 ID 的（Claude、Grok Build）：自己定，以后能准确接回去、对上任务
        command = _term(agent)['with_sid'].format(sid=sid)
    else:
        command = AGENTS[agent]['new']
    perm = perm if perm in PERMS and agent != 'shell' else None
    if _term(agent).get('delguard') == 'hook-file':
        grok_delguard_file(agent)
    fast = bool(fast) and bool(_term(agent).get('fast'))
    pc = pc if pc in (True, False) and bool(_term(agent).get('pc_off')) else None
    command += model_flag(agent, model) + effort_flag(agent, effort) + perm_flag(agent, perm) + fast_flag(agent, fast) + pc_flag(agent, pc)
    tid = time.strftime('%m%d-%H%M%S') + '-' + secrets.token_hex(2)
    meta = {'id': tid, 'agent': agent, 'cwd': cwd, 'title': title or os.path.basename(cwd) or '~',
            'command': command, 'session_id': sid, 'project': project, 'task': task,
            'created': time.time(), 'cols': cols, 'rows': rows, 'model': model if model_flag(agent, model) else None,
            'effort': effort if effort_flag(agent, effort) else None, 'perm': perm, 'fast': fast, 'pc': pc}
    s = Session(meta)
    with SLOCK:
        SESSIONS[tid] = s
    s.start(command)
    return s


_LOGIN_PATH = {'v': None}


def login_path():
    """登录 shell 里的 PATH（第一次问时起一个 shell 打印出来，之后用记住的；问不到就空）"""
    if _LOGIN_PATH['v'] is None:
        out = []
        try:
            import subprocess
            r = subprocess.run([SHELL, '-ilc', 'printf "__VPATH__%s__VPATH__" "$PATH"'], capture_output=True, text=True,
                               timeout=15, stdin=subprocess.DEVNULL)
            m = re.search(r'__VPATH__(.*?)__VPATH__', r.stdout or '', re.S)
            out = [p for p in (m.group(1).split(':') if m else []) if p]
        except Exception:
            pass
        _LOGIN_PATH['v'] = out
    return list(_LOGIN_PATH['v'])


class _CxHost:
    """codexchat 要用的几样东西：存盘、日志位置、怎么起 app-server"""
    def save_meta(self, meta):
        save_meta(meta)

    def log_path(self, tid):
        return os.path.join(DIR, tid + '.cx.log')   # 程序模式的运行日志（Codex 的报错输出），不是屏幕：后台扫「卡在设置问题」时跳过它

    def launch(self, meta):
        agent = meta.get('agent')
        env = clean_env(meta['id'], agent)
        # 终端里的 Agent 是登录 shell 起的（-lic，PATH 是你平时的）；这里直接起进程，launchd 给的 PATH 只有系统目录：
        # 用登录 shell 的 PATH（问一次记住）+ 常见安装目录，不然找不到 codex（nvm / npm 装的）、它跑命令时也找不到你的工具
        dirs = [p for p in (login_path() + [os.path.expanduser(d) for d in _agents.BIN_DIRS] + env['PATH'].split(':'))
                if p and '.cmuxterm' not in p and 'cmux.app' not in p]
        env['PATH'] = ':'.join(dict.fromkeys(dirs))
        b = shutil.which(_agents.AGENTS[agent]['bin'], path=env['PATH'])
        if not b:   # 只装了应用、命令没进 PATH（比如 Antigravity 里带的 agy）：按应用里的位置找（不把 cmux 的转接壳当真）
            b = shutil.which(_agents.AGENTS[agent]['bin'], path=':'.join(d for d in _agents.APP_BIN_DIRS if 'cmux.app' not in d))
        if not b:
            raise codexchat.CxError('没找到 ' + _agents.AGENTS[agent]['bin'] + ' 命令')
        chat = _agents.AGENTS[agent].get('chat')
        if chat == 'claude-stream':
            # 和终端里给 Claude 的参数一样（模型、思考强度、权限档 + 删文件先问的 --settings、不许操作电脑），只是换成程序接口
            sid = meta['session_id']
            head = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-prompt-tool', 'stdio']
            head += ['--resume', sid] if has_transcript(agent, sid) else ['--session-id', sid]
            extra = model_flag(agent, meta.get('model')) + effort_flag(agent, meta.get('effort')) + perm_flag(agent, meta.get('perm')) + pc_flag(agent, meta.get('pc'))
            return [b] + head + shlex.split(extra), env
        if chat == 'acp':
            if agent == 'gemini':   # 模型 / 思考强度 / 权限档在会话里设（progchat._configure）
                return [b, 'acp'], env
            grok_delguard_file(agent)   # 删除保护钩子（和终端一样）
            perm = meta.get('perm')
            pf = _term(agent).get('perm', {}).get(perm, '') if perm in PERMS else ''
            return [b] + shlex.split(pf) + ['agent', 'stdio'], env   # 权限档是 grok 的全局参数，放在 agent 前面
        # Codex：删除保护钩子、操作电脑、快速档都是 -c 参数，和终端里给 Codex 的一样，只管这一段对话的进程
        extra = codex_delguard() + pc_flag('codex', meta.get('pc')) + fast_flag('codex', meta.get('fast'))
        return [b, 'app-server'] + shlex.split(extra), env


CX_HOST = _CxHost()
CX_CLASSES = {'codex-app-server': codexchat.CxSession, 'claude-stream': progchat.ClaudeSession, 'acp': progchat.AcpSession}


def cx_session(meta):
    """按目录表里这家的 chat 选会话类（读回存盘的程序模式会话时也用）"""
    cls = CX_CLASSES.get(_agents.AGENTS.get(meta.get('agent'), {}).get('chat')) or codexchat.CxSession
    return cls(meta, CX_HOST)


def create_cx(agent, cwd, title, resume, project, task, model, effort, perm, fast, pc):
    chat = _agents.AGENTS.get(agent, {}).get('chat')
    if chat not in CX_CLASSES:
        raise ValueError('这家还没有程序模式')
    if resume and not SAFE_SID.match(resume):
        raise ValueError('会话 ID 不合法')
    tid = time.strftime('%m%d-%H%M%S') + '-' + secrets.token_hex(2)
    meta = {'id': tid, 'kind': 'cx', 'agent': agent, 'cwd': cwd, 'title': title or os.path.basename(cwd) or '~',
            'command': {'codex-app-server': 'codex app-server', 'claude-stream': 'claude -p --input-format stream-json',
                        'acp': _agents.AGENTS[agent]['bin'] + ' acp'}.get(chat, ''), 'session_id': resume or None, 'project': project, 'task': task,
            'created': time.time(), 'cols': 120, 'rows': 34,
            'model': model if model_flag(agent, model) else None, 'effort': effort if effort_flag(agent, effort) else None,
            'perm': perm if perm in PERMS else None, 'fast': bool(fast) and bool(_term(agent).get('fast')),
            'pc': pc if pc in (True, False) else None, 'cx_prompted': bool(resume)}
    s = cx_session(meta)
    with SLOCK:
        SESSIONS[tid] = s
    try:
        with s.life:
            s.start()
    except Exception:
        with SLOCK:
            SESSIONS.pop(tid, None)
        try:
            os.remove(CX_HOST.log_path(tid))
        except OSError:
            pass
        raise
    return s


def has_transcript(agent, sid):
    """这个会话有没有留下对话记录（没有的话 --resume 会报 No conversation found）"""
    import glob
    home = os.path.expanduser('~')
    t = _term(agent)
    if not t.get('transcript'):      # 不知道记录放哪（Gemini）：当它有
        return True
    files = glob.glob(os.path.join(home, t['transcript'].replace('{sid}', sid)), recursive=True)
    if t.get('transcript_nonempty'):   # Grok 开了就建空文件：要有内容才算
        return any(os.path.getsize(f) > 0 for f in files)
    return bool(files)


def revive(s):
    """已结束的终端：按原来的 Agent 会话接着开，日志接在后面。"""
    # 切回「默认」/ 改动前开的旧对话：模型是空的，补上写明的默认（不然接回来又跟着全局配置跑）
    s.meta['model'], s.meta['effort'] = pinned(s.meta.get('agent'), s.meta.get('model'), s.meta.get('effort'))
    if getattr(s, 'kind', '') == 'cx':
        s.meta['orphaned'] = False
        s.revive()
        return
    agent, sid = s.meta.get('agent'), s.meta.get('session_id')
    if agent in AGENTS and sid and agent != 'shell' and not has_transcript(agent, sid):
        # 开了但一句话都没说过：没有对话记录可接，用同一个会话 ID 重新开一个
        command = _term(agent)['with_sid'].format(sid=shq(sid)) if _term(agent).get('with_sid') else AGENTS[agent]['new']
    elif agent in AGENTS and sid and agent != 'shell':
        command = AGENTS[agent]['resume'].format(sid=shq(sid))
    else:
        command = '' if agent == 'shell' else AGENTS.get(agent, {}).get('new', '')
    if command:
        command += (model_flag(agent, s.meta.get('model')) + effort_flag(agent, s.meta.get('effort')) + perm_flag(agent, s.meta.get('perm'))
                    + fast_flag(agent, s.meta.get('fast')) + pc_flag(agent, s.meta.get('pc')))
    with open(s.log_path, 'ab') as f:
        f.write(('\r\n\x1b[2m── ' + time.strftime('%m-%d %H:%M') + ' 接着上次继续 ──\x1b[0m\r\n').encode())
    s.meta['orphaned'] = False
    s.meta['command'] = command   # 换档 / 换思考强度后记下实际用的启动命令
    s.start(command)


# ---------- WebSocket ----------
def ws_frame(payload, opcode):
    n = len(payload)
    if n < 126:
        head = struct.pack('!BB', 0x80 | opcode, n)
    elif n < 65536:
        head = struct.pack('!BBH', 0x80 | opcode, 126, n)
    else:
        head = struct.pack('!BBQ', 0x80 | opcode, 127, n)
    return head + payload


def recv_exact(sock, n):
    buf = b''
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise ConnectionError
        buf += chunk
    return buf


def ws_read(sock):
    b1, b2 = recv_exact(sock, 2)
    opcode, masked, n = b1 & 0x0F, b2 & 0x80, b2 & 0x7F
    if n == 126:
        n = struct.unpack('!H', recv_exact(sock, 2))[0]
    elif n == 127:
        n = struct.unpack('!Q', recv_exact(sock, 8))[0]
    if n > 4 * 1024 * 1024 or not masked:
        raise ConnectionError
    mask = recv_exact(sock, 4)
    data = bytearray(recv_exact(sock, n))
    for i in range(n):
        data[i] ^= mask[i % 4]
    return opcode, bytes(data)


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *a):
        pass

    def reply(self, code, data):
        body = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        origin = self.headers.get('Origin')
        if origin in ORIGINS:
            self.send_header('Access-Control-Allow-Origin', origin)
            self.send_header('Vary', 'Origin')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def local(self):
        host = (self.headers.get('Host') or '').rsplit(':', 1)[0]
        return self.client_address[0] == '127.0.0.1' and host in ('127.0.0.1', 'localhost')

    def trusted(self, q=None):
        """写操作 / WebSocket：Origin 必须是面板（或没有 Origin 的本机脚本），且带令牌。"""
        origin = self.headers.get('Origin')
        if origin is not None and origin not in ORIGINS:
            return False
        tok = self.headers.get('X-Term-Token') or ((q or {}).get('token') or [''])[0]
        return secrets.compare_digest(tok, TOKEN)

    def do_OPTIONS(self):
        origin = self.headers.get('Origin')
        if not self.local() or origin not in ORIGINS:
            self.send_response(403); self.send_header('Content-Length', '0'); self.end_headers(); return
        self.send_response(204)
        self.send_header('Access-Control-Allow-Origin', origin)
        self.send_header('Access-Control-Allow-Methods', 'GET, POST')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type, X-Term-Token')
        self.send_header('Access-Control-Max-Age', '600')
        self.send_header('Content-Length', '0')
        self.end_headers()

    def do_GET(self):
        if not self.local():
            return self.reply(403, {'error': 'forbidden'})
        u = urlparse(self.path)
        q = parse_qs(u.query)
        if u.path == '/health':
            return self.reply(200, {'ok': True, 'sessions': len(SESSIONS), 'features': ['model', 'model-gemini', 'effort', 'grokbuild', 'archive', 'cx'] + ['cx-' + a for a, x in _agents.AGENTS.items() if x.get('chat') in CX_CLASSES]})
        if not self.trusted(q):
            return self.reply(403, {'error': 'token'})
        if u.path == '/api/terms':
            with SLOCK:   # 先在锁里拍一份快照（别的线程会同时新建 / 忘掉终端），再在锁外算各自的状态
                sess = list(SESSIONS.values())
            # 默认只列没归档的；?all=1 列全部；?ids=a,b 只要这几个（归档了的也给，并让它回到默认列表）
            ids = {x for x in (q.get('ids') or [''])[0].split(',') if x}
            if ids:
                sess = [s for s in sess if s.id in ids]
                for s in sess:
                    touch(s)
                hidden = 0
            elif (q.get('all') or [''])[0] == '1':
                hidden = 0
            else:
                now, refs = time.time(), referenced_ids()
                keep = [s for s in sess if not is_archived(s, now, refs)]
                hidden, sess = len(sess) - len(keep), keep
            items = sorted((s.info() for s in sess),
                           key=lambda m: -(m.get('last_output') or m.get('created') or 0))
            return self.reply(200, {'terms': items, 'archived': hidden})
        m = re.fullmatch(r'/ws/([\w-]+)', u.path)
        if m and self.headers.get('Upgrade', '').lower() == 'websocket':
            s = SESSIONS.get(m.group(1))
            if not s or getattr(s, 'kind', '') == 'cx':   # 程序模式没有屏幕
                return self.reply(404, {'error': 'no such term'})
            touch(s)   # 页面接上了一个归档的终端：让它回到列表（「接着聊」按钮要用列表里的信息）
            return self.websocket(s)
        self.reply(404, {'error': 'not found'})

    def do_POST(self):
        if not self.local():
            return self.reply(403, {'error': 'forbidden'})
        if not self.trusted():
            return self.reply(403, {'error': 'token'})
        try:
            n = int(self.headers.get('Content-Length') or 0)
            body = json.loads(self.rfile.read(min(n, 65536)) or b'{}')
        except ValueError:
            return self.reply(400, {'error': 'bad json'})
        path = urlparse(self.path).path
        try:
            if path == '/api/terms':
                s = create(agent=body.get('agent', 'shell'), cwd=body.get('cwd'),
                           title=body.get('title'), resume=body.get('resume'),
                           project=body.get('project'), task=body.get('task'), model=body.get('model'), effort=body.get('effort'), perm=body.get('perm'), fast=body.get('fast'), pc=body.get('pc'),
                           cols=int(body.get('cols') or 120), rows=int(body.get('rows') or 34), kind=body.get('kind'))
                return self.reply(200, s.info())
            m = re.fullmatch(r'/api/terms/([\w-]+)/(kill|revive|rename|forget|input|answer)', path)
            if m:
                s = SESSIONS.get(m.group(1))
                if not s:
                    return self.reply(404, {'error': 'no such term'})
                act = m.group(2)
                if act == 'kill':
                    s.kill()
                elif act == 'revive':
                    with s.life:   # 两次「接着聊」同时到：第二次等第一次开好，再看到「还在运行」
                        if s.meta.get('alive') or SESSIONS.get(s.id) is not s:
                            return self.reply(409, {'error': '还在运行'})
                        if body.get('perm') in PERMS:   # 换权限档：带着新参数接回原对话
                            s.meta['perm'] = body.get('perm')
                        if 'model' in body:             # 换模型（空 = 回到默认）：带着新模型接回原对话
                            mo = body.get('model') or None
                            s.meta['model'] = mo if (mo is None or SAFE_MODEL.match(mo)) else s.meta.get('model')
                        if 'effort' in body:            # 换思考强度（空 = 回到默认）
                            e = body.get('effort') or None
                            s.meta['effort'] = e if (e is None or effort_flag(s.meta.get('agent'), e)) else s.meta.get('effort')
                        if 'pc' in body:                # 操作电脑：允许 / 不许 / 跟它自己的设置
                            s.meta['pc'] = body.get('pc') if body.get('pc') in (True, False) and bool(_term(s.meta.get('agent')).get('pc_off')) else None
                        if 'fast' in body:              # 快速档开 / 关
                            s.meta['fast'] = bool(body.get('fast')) and bool(_term(s.meta.get('agent')).get('fast'))
                        revive(s)
                elif act == 'answer':   # 程序模式：回答它的批准 / 提问请求
                    if getattr(s, 'kind', '') != 'cx':
                        return self.reply(400, {'error': '只有程序模式能这样回答'})
                    s.answer(body.get('rid'), body.get('choice'), str(body.get('text') or '').strip()[:4000] or None)
                elif act == 'rename':
                    s.meta['title'] = str(body.get('title') or s.meta['title'])[:80]
                    if not s.meta.get('alive'):
                        s.meta['touched'] = time.time()   # 改名 = 在用：回到默认列表
                    save_meta(s.meta)
                elif act == 'input':  # 从总调度往某个终端里发一句话
                    text = str(body.get('text') or '')
                    enter = body.get('enter', True)
                    # 自动发的文字只能进 Agent：Agent 退出 / 还没起来时前台是命令行，打进去会被当成命令执行
                    if getattr(s, 'has_agent', False) and not body.get('shell') and (enter or any(ord(c) >= 32 for c in text)):
                        st = s.fg_state()
                        if st in ('shell', 'starting'):
                            return self.reply(409, {'error': 'Agent 已经退出，终端里现在是命令行，这句没发出去' if st == 'shell'
                                                    else 'Agent 还没启动好，这句没发出去', 'agent_gone': st == 'shell'})
                    s.write(text.encode() + (b'\r' if enter else b''))
                elif act == 'forget':
                    with s.life:   # 和「接着聊」互斥：不会一边重开一边删记录
                        if s.meta.get('alive'):
                            return self.reply(409, {'error': '先结束进程'})
                        with SLOCK:
                            SESSIONS.pop(s.id, None)
                    with META_LOCK:   # 和存盘互斥；标记 forgotten 后，晚到的 save_meta（改名 / 碰一下）不会再把 .json 写回来
                        s.meta['forgotten'] = True
                        for ext in ('.json', '.log', '.cx.log'):
                            try:
                                os.remove(os.path.join(DIR, s.id + ext))
                            except OSError:
                                pass
                    return self.reply(200, {'ok': True})
                return self.reply(200, s.info())
        except ValueError as e:
            return self.reply(400, {'error': str(e)})
        self.reply(404, {'error': 'not found'})

    def websocket(self, s):
        key = self.headers.get('Sec-WebSocket-Key', '')
        accept = base64.b64encode(hashlib.sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode()
        self.send_response(101)
        self.send_header('Upgrade', 'websocket')
        self.send_header('Connection', 'Upgrade')
        self.send_header('Sec-WebSocket-Accept', accept)
        self.end_headers()
        self.wfile.flush()
        sock = self.connection
        sock.settimeout(None)
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        # 发送最多等 3 秒：某个窗口卡住不收，就把它断开（它会自己重连），不拖住其他窗口和终端输出
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDTIMEO, struct.pack('ll', 3, 0))
        try:
            sock.sendall(ws_frame(json.dumps({'t': 'meta', 'meta': s.info()}, ensure_ascii=False).encode(), 1))
            sock.sendall(ws_frame(b'\x1bc', 2))  # 先清屏再回放
            data = s.replay()
            for i in range(0, len(data), 262144):
                sock.sendall(ws_frame(data[i:i + 262144], 2))
            with s.lock:
                s.clients.append(sock)
            while True:
                op, data = ws_read(sock)
                if op == 8:
                    break
                if op == 9:
                    sock.sendall(ws_frame(data, 10))
                elif op == 2:
                    s.write(data)
                elif op == 1:
                    try:
                        msg = json.loads(data)
                    except ValueError:
                        continue
                    if msg.get('t') == 'i':
                        s.write(str(msg.get('d', '')).encode())
                    elif msg.get('t') == 'r':
                        s.resize(msg.get('c', 120), msg.get('r', 34))
        except (ConnectionError, OSError):
            pass
        finally:
            with s.lock:
                if sock in s.clients:
                    s.clients.remove(sock)
            self.close_connection = True


def main():
    load_all()
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    srv.daemon_threads = True
    def stop(*_):
        # 在别的线程里关，主线程正卡在 serve_forever 里，直接调会死锁
        for s in list(SESSIONS.values()):
            if s.meta.get('alive'):
                s.meta['orphaned'] = True
                save_meta(s.meta)
        def bye():
            # 程序模式的 Codex 进程一起停（对话在 Codex 那边存着，接着聊会接回去）；放在线程里，别卡住信号处理
            for s in [x for x in list(SESSIONS.values()) if getattr(x, 'kind', '') == 'cx']:
                try:
                    s._stop_proc()
                except Exception:
                    pass
            srv.shutdown()
        threading.Thread(target=bye, daemon=True).start()
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    print(f'agentterm on {HOST}:{PORT}, {len(SESSIONS)} sessions', flush=True)
    srv.serve_forever()


if __name__ == '__main__':
    main()
