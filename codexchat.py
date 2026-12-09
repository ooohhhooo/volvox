"""Volvox · Codex 程序模式会话（codex app-server，12-07 试点，先只给「直接聊」用）

以前直接聊里的 Codex 是开一个终端跑它的界面，Volvox 看屏幕上的字猜它在干嘛，要批准时得切回终端按键。
这里改成和 Codex 的程序接口（app-server，一行一个 JSON 的 JSON-RPC）直接对话：
- 发话 = turn/start；它在干活时再发 = turn/steer（插话）；停下 = turn/interrupt
- 在不在干活、要不要批准，都是它发来的明确通知（turn/started、turn/completed、…/requestApproval），不用读屏
- 批准在对话里点按钮，答案直接回给它（accept / acceptForSession / decline）
- 对话照样记在 ~/.codex/sessions 里（会话编号 = thread id），对话视图、任务记录、`codex resume <编号>` 都照旧能用

对终端守护（agentterm.py）来说，它就是一个特殊的「终端」：同样有 id / meta / info() / write() / kill() / revive()，
存盘、列表、归档、改名、忘掉都走原来那一套；只是没有屏幕（不能开终端视图）。
一段对话一个 app-server 进程（和以前一个终端一个 Codex 一样）：环境变量（删除保护认的 AGENTBAR_TERM）、
-c 参数（删除保护钩子、操作电脑、快速档）都只管这一段。闲着 IDLE_STOP 秒就把进程停掉省内存，下次说话时自动接回原对话。
"""
import json
import os
import signal
import subprocess
import threading
import time

IDLE_STOP = float(os.environ.get('VOLVOX_CX_IDLE') or 20 * 60)   # 闲着多久停掉进程（秒）
RPC_TIMEOUT = 60

# 权限档 → app-server 的沙箱 / 审批设置（和终端里 perm_flag 给 Codex 的参数一一对应）
PERM_MAP = {
    'read': {'sandbox': 'read-only', 'approvalPolicy': 'never'},
    'ask': {'sandbox': 'read-only', 'approvalPolicy': 'on-request'},
    'edits': {'sandbox': 'workspace-write', 'approvalPolicy': 'on-request'},
    'auto': {'sandbox': 'workspace-write', 'approvalPolicy': 'on-request', 'approvalsReviewer': 'auto_review'},   # = --approve-for-me
    'full': {'sandbox': 'danger-full-access', 'approvalPolicy': 'never'},
}

# 按钮 → 各类请求的回答
DECISIONS = {'accept': 'accept', 'session': 'acceptForSession', 'decline': 'decline', 'cancel': 'cancel'}


# 「先出方案」：终端里是 /plan 命令；程序模式里 Codex / Gemini / Grok Build 没有这个命令，换成写在话前面的要求
# （Claude 有真的方案模式，见 progchat.ClaudeSession）
PLAN_PREFIX = '（先出方案：这一步只调研和规划，把方案写出来等我确认；确认之前不要改文件、不要跑会改东西的命令、不要派活。）\n\n'


def plan_text(text):
    return PLAN_PREFIX + text[6:].lstrip() if text.startswith('/plan ') else text


class CxError(ValueError):
    """给页面看的错误（agentterm 的路由把 ValueError 当 400 返回）"""


class CxSession:
    kind = 'cx'
    NAME = 'Codex'      # 报错里用的名字（progchat 里 Claude / Gemini / Grok Build 的会话继承这个类）
    has_agent = False   # 不是 PTY：路由里「前台是不是命令行」那套检查不适用

    def __init__(self, meta, host):
        """host 由 agentterm 提供：save_meta(meta)、launch(meta) -> (argv, env)、log_path(id)"""
        self.meta, self.host, self.id = meta, host, meta['id']
        self.life = threading.Lock()    # 和终端一样：接着聊 / 忘掉 / 结束 同一时间只做一个
        self.lock = threading.RLock()   # 状态（忙不忙、待批准）
        self.wlock = threading.Lock()   # 往进程里写
        self.slock = threading.Lock()   # 发话一句一句来（两句同时到：第二句等第一句的 turn/start 有了回音再决定插话还是新开一轮）
        self.clients = []
        self.proc = None
        self.calls = {}                 # 我们发出去、等回复的请求：id → [Event, 回复]
        self.nid = 0
        self.pending = []               # 它发来、等我们回答的请求（批准 / 提问），先来的在前
        self.busy = False
        self.turn_id = None
        self.doing = None
        self.error = None
        self.activity = time.time()
        self.stopping = False

    # ---------- 页面看到的样子（字段和终端的 info() 一致，多了 kind） ----------
    def info(self):
        m = dict(self.meta)
        m['kind'] = 'cx'
        with self.lock:
            m['waiting'] = self.waiting()
            m['status'] = {'mode': self.meta.get('perm'), 'goal': None, 'busy': self.busy if self.meta.get('alive') else None}
            m['doing'] = self.doing
            m['cx_error'] = self.error
        m['clients'] = 0
        try:
            m['log_bytes'] = os.path.getsize(self.host.log_path(self.id))
        except OSError:
            m['log_bytes'] = 0
        return m

    def waiting(self):
        """第一个等你回答的请求，画成审批条（question / hint 和终端审批同名，页面现成的样式能用）"""
        if not self.pending:
            return None
        p = self.pending[0]
        w = {'question': p['question'], 'hint': p.get('hint') or '', 'cx': str(p['rid']), 'cx_kind': p['kind']}
        if p.get('choices'):
            w['choices'] = p['choices']
        return w

    def fg_state(self):
        return 'agent' if self.meta.get('alive') else 'shell'

    # ---------- 进程 ----------
    def _spawn(self):
        """起进程、开读取线程（各家共用）"""
        argv, env = self.host.launch(self.meta)
        log = open(self.host.log_path(self.id), 'ab')
        try:
            self.proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log,
                                         cwd=self.meta.get('cwd') or os.path.expanduser('~'), env=env, start_new_session=True)
        except OSError as e:
            raise CxError(self.NAME + ' 没起来：' + str(e))
        finally:
            log.close()
        self.stopping = False
        with self.lock:
            self.pending, self.busy, self.turn_id, self.doing, self.error = [], False, None, None, None
        threading.Thread(target=self._reader, args=(self.proc,), daemon=True).start()

    def _went_alive(self, sid):
        """握手完、对话接上了：记下对话编号，开始计闲置"""
        now = time.time()
        self.meta.update(session_id=sid, alive=True, ended=None, exit=None, orphaned=False, last_output=now)
        self.activity = now
        self.host.save_meta(self.meta)
        threading.Thread(target=self._idle_watch, args=(self.proc,), daemon=True).start()

    def start(self):
        """起 app-server、握手、接上（或新开）这段对话。调用方拿着 self.life。"""
        self._spawn()
        try:
            self.rpc('initialize', {'clientInfo': {'name': 'volvox', 'title': 'Volvox', 'version': '1.0'}})
            self._send({'method': 'initialized'})
            self._trust_delguard()
            params = {'cwd': self.meta.get('cwd')}
            params.update(PERM_MAP.get(self.meta.get('perm') or '', {}))
            if self.meta.get('model'):
                params['model'] = self.meta['model']
            if self.meta.get('session_id'):
                r = self.rpc('thread/resume', dict(params, threadId=self.meta['session_id'], excludeTurns=True))
            else:
                r = self.rpc('thread/start', params)
            tid = ((r or {}).get('thread') or {}).get('id')
            if not tid:
                raise CxError('Codex 没给出对话编号')
        except Exception:
            self._stop_proc()
            raise
        self._went_alive(tid)

    def _trust_delguard(self):
        """删除保护钩子（-c 传进来的 PreToolUse）要 Codex「信任」才会跑。
        终端里 Codex 会弹「Review hooks」，Volvox 自动替你确认（写进 ~/.codex/config.toml 的 hooks.state）；
        程序模式没有这个弹窗，不信任的钩子会被悄悄跳过 = 删除保护失效。所以这里用 Codex 自己的接口写同一条信任记录
        （只写这一个钩子的 trusted_hash，按命令内容的哈希绑定，命令一变就要重新信任）。写完还不信任就不开这段对话。"""
        def guard_hooks():
            r = self.rpc('hooks/list', {'cwds': [self.meta.get('cwd') or os.path.expanduser('~')]})
            return [h for c in (r or {}).get('data') or [] for h in c.get('hooks') or []
                    if h.get('eventName') == 'preToolUse' and h.get('source') == 'sessionFlags' and 'delguard' in str(h.get('command'))]
        hs = guard_hooks()
        if not hs:
            raise CxError('删除保护钩子没装上，这段对话先不开')
        if all(h.get('trustStatus') == 'trusted' for h in hs):
            return
        todo = {h['key']: {'trusted_hash': h['currentHash']} for h in hs
                if h.get('trustStatus') != 'trusted' and h.get('key') and h.get('currentHash')}
        if not todo:
            raise CxError('删除保护没能生效（Codex 不信任这个钩子），这段对话先不开')
        self.rpc('config/batchWrite', {'edits': [{'keyPath': 'hooks.state', 'mergeStrategy': 'upsert', 'value': todo}], 'reloadUserConfig': True})
        if any(h.get('trustStatus') != 'trusted' for h in guard_hooks()):
            raise CxError('删除保护没能生效（Codex 不信任这个钩子），这段对话先不开')

    def _stop_proc(self):
        p, self.proc = self.proc, None
        self.stopping = True
        if p and p.poll() is None:
            try:
                with self.wlock:
                    p.stdin.close()
            except (OSError, ValueError, RuntimeError):
                pass
            for sig, wait in ((signal.SIGTERM, 5), (signal.SIGKILL, 2)):   # 整个进程组（它跑的命令一起）
                try:
                    os.killpg(p.pid, sig)
                except OSError:
                    pass
                try:
                    p.wait(timeout=wait)
                    break
                except subprocess.TimeoutExpired:
                    continue
        with self.lock:
            for ev in self.calls.values():
                if ev[1] is None:
                    ev[1] = {'error': {'message': self.NAME + ' 已经停了'}}
                ev[0].set()
            self.calls.clear()
            self.pending, self.busy, self.turn_id, self.doing = [], False, None, None

    def _mark_ended(self, why=None):
        self.meta.update(alive=False, ended=time.time())
        if why:
            self.meta['exit'] = why
        self.host.save_meta(self.meta)

    def _idle_watch(self, proc):
        while self.proc is proc and proc.poll() is None:
            time.sleep(30)
            with self.lock:
                idle = not self.busy and not self.pending and time.time() - self.activity > IDLE_STOP
            if idle and self.proc is proc:
                with self.life:
                    with self.lock:   # 等锁的这会儿可能刚有人说了话 / 来了请求：再确认一次
                        idle = not self.busy and not self.pending and time.time() - self.activity > IDLE_STOP
                    if idle and self.proc is proc:
                        self._stop_proc()
                        self._mark_ended('idle')   # 闲太久先停进程；下次说话自动接回原对话
                return

    # ---------- JSON-RPC ----------
    def _send(self, msg):
        p = self.proc
        if not p or p.poll() is not None:
            raise CxError(self.NAME + ' 没在运行')
        line = (json.dumps(msg, ensure_ascii=False) + '\n').encode()
        with self.wlock:
            try:
                p.stdin.write(line)
                p.stdin.flush()
            except (OSError, ValueError):
                raise CxError(self.NAME + ' 没在运行')

    def rpc(self, method, params, timeout=RPC_TIMEOUT):
        with self.lock:
            self.nid += 1
            rid = self.nid
            slot = [threading.Event(), None]
            self.calls[rid] = slot
        try:
            self._send({'id': rid, 'method': method, 'params': params})
            if not slot[0].wait(timeout):
                raise CxError(f'{self.NAME} 没回应（{method}）')
        finally:
            with self.lock:
                self.calls.pop(rid, None)
        res = slot[1] or {}
        if res.get('error'):
            raise CxError(str((res['error'] or {}).get('message') or res['error'])[:300])
        return res.get('result')

    def _reader(self, proc):
        for raw in proc.stdout:
            try:
                m = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(m, dict):
                continue
            try:
                self._on_message(m)
            except Exception:   # 一条认不出的消息不能把整段对话的读取弄停
                continue
        # 进程没了：先叫醒还在等回复的请求（不然拿着 self.life 在 start() 里等的那个要干等到超时，下面就拿不到锁）
        with self.lock:
            for slot in self.calls.values():
                if slot[1] is None:
                    slot[1] = {'error': {'message': self.NAME + ' 进程退出了'}}
                slot[0].set()
        # 不是我们停的 = 意外退出
        if self.proc is proc and not self.stopping:
            with self.life:
                if self.proc is proc:
                    try:
                        code = proc.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        code = None
                    self._stop_proc()
                    self.error = f'{self.NAME} 程序意外退出（{code}），再说一句会自动接回原对话'
                    self._mark_ended(code)

    def _on_message(self, m):
        """读到的一条消息（JSON-RPC：它发来的请求 / 通知 / 我们请求的回复）"""
        if 'method' in m and m.get('id') is not None:
            self._on_request(m)
        elif 'method' in m:
            self._on_notify(m['method'], m.get('params') or {})
        elif m.get('id') is not None:
            with self.lock:   # 在锁里取走：和 _stop_proc 同时发生时不会把刚到的回复改成「已经停了」
                slot = self.calls.pop(m['id'], None)
                if slot:
                    slot[1] = m
                    slot[0].set()

    def _touch(self):
        now = time.time()
        self.activity = now
        self.meta['last_output'] = now

    def _on_notify(self, method, p):
        with self.lock:
            self._touch()
            if method == 'turn/started':
                self.busy, self.turn_id, self.error = True, (p.get('turn') or {}).get('id'), None
            elif method == 'turn/completed':
                t = p.get('turn') or {}
                self.busy, self.turn_id, self.doing = False, None, None
                if t.get('status') == 'failed':
                    self.error = str((t.get('error') or {}).get('message') or '这一轮出错了')[:300]
            elif method == 'thread/status/changed':
                if (p.get('status') or {}).get('type') == 'idle':
                    self.busy, self.turn_id = False, None
            elif method == 'item/started':
                it = p.get('item') or {}
                if it.get('type') == 'commandExecution':
                    self.doing = '跑命令：' + str(it.get('command') or '')[:120]
                elif it.get('type') == 'fileChange':
                    self.doing = '改文件'
                elif it.get('type') == 'mcpToolCall':
                    self.doing = '用工具：' + str(it.get('tool') or '')[:60]
                elif it.get('type') == 'agentMessage':
                    self.doing = None
            elif method == 'serverRequest/resolved':
                rid = p.get('requestId')
                self.pending = [x for x in self.pending if x['rid'] != rid]
            elif method == 'error':
                self.error = str((p.get('error') or {}).get('message') or p.get('message') or '出错了')[:300]

    def _on_request(self, m):
        method, p, rid = m['method'], m.get('params') or {}, m['id']
        req = None
        if method == 'item/commandExecution/requestApproval':
            req = {'kind': 'cmd', 'question': p.get('reason') or 'Codex 要跑一条命令，等你批准', 'hint': p.get('command') or ''}
        elif method == 'item/fileChange/requestApproval':
            req = {'kind': 'file', 'question': p.get('reason') or 'Codex 要改文件，等你批准', 'hint': p.get('grantRoot') or ''}
        elif method == 'item/permissions/requestApproval':
            req = {'kind': 'perm', 'question': p.get('reason') or 'Codex 要更多权限（读写别的文件夹 / 联网），等你批准',
                   'hint': json.dumps(p.get('permissions') or {}, ensure_ascii=False)[:300], 'want': p.get('permissions') or {}}
        elif method == 'item/tool/requestUserInput':
            qs = [q for q in p.get('questions') or [] if isinstance(q, dict)]
            q = qs[0] if qs else {}
            req = {'kind': 'input', 'question': q.get('question') or 'Codex 在问你', 'hint': q.get('header') or '',
                   'qid': q.get('id'), 'choices': [str(o.get('label', '')) for o in (q.get('options') or []) if isinstance(o, dict)][:8]}
        if req is None:   # 别的请求（MCP 表单、登录刷新…）这里接不住：回「不支持」，它会按拒绝处理，不会一直卡着
            try:
                self._send({'id': rid, 'error': {'code': -32601, 'message': 'Volvox 不支持这个请求'}})
            except CxError:
                pass
            return
        req['rid'] = rid
        with self.lock:
            self._touch()
            self.pending.append(req)

    # ---------- 页面的操作 ----------
    def write(self, data):
        """路由 /input 送来的字节：Esc = 停下；别的 = 说一句（它在干活时 = 插话）"""
        text = data.decode('utf-8', 'replace')
        if text.rstrip('\r\n') in ('\x1b', '\x03'):   # Esc / Ctrl+C（格子顶栏的「停下」发的是 Ctrl+C）
            return self.interrupt()
        text = text.rstrip('\r\n')
        if not text.strip():
            return
        with self.slock:
            self._say(text)

    def compact(self):
        """/compact（浓缩接力）：Codex 用自己的接口压缩这段对话"""
        with self.lock:
            if not self.meta.get('alive') or not self.proc:
                raise CxError('这段对话没开着，先点「接着聊」')
            if self.pending or self.busy:
                raise CxError('它正在干活，等这一步做完再浓缩')
            self.error = None
            self._touch()
        self.rpc('thread/compact/start', {'threadId': self.meta['session_id']})

    def _say(self, text):
        if not self.meta.get('alive') or not self.proc:
            raise CxError('这段对话没开着，先点「接着聊」')
        if text.strip() == '/compact':
            return self.compact()
        text = plan_text(text)
        with self.lock:
            if self.pending:
                raise CxError('它在等你批准，先在上面点允许或拒绝')
            busy, turn = self.busy, self.turn_id
        inp = [{'type': 'text', 'text': text, 'text_elements': []}]
        if busy and turn:
            try:
                self.rpc('turn/steer', {'threadId': self.meta['session_id'], 'expectedTurnId': turn, 'input': inp})
                return
            except CxError:
                with self.lock:
                    if self.busy and self.turn_id:   # 那一轮还在：插话就是没成，别再新开一轮
                        raise
                # 那一轮刚好结束了：当新的一轮发
        params = {'threadId': self.meta['session_id'], 'input': inp}
        params.update({k: v for k, v in PERM_MAP.get(self.meta.get('perm') or '', {}).items() if k != 'sandbox'})
        if self.meta.get('model'):
            params['model'] = self.meta['model']
        if self.meta.get('effort'):
            params['effort'] = self.meta['effort']
        with self.lock:
            self.busy, self.error = True, None   # 先标「在干活」：turn/started 到之前页面别以为它闲着又发一句
            self._touch()
        try:
            r = self.rpc('turn/start', params)
        except CxError:
            with self.lock:
                if not self.turn_id:   # 没开起来（turn/started 也没来）才算不忙
                    self.busy = False
            raise
        with self.lock:
            if self.busy and not self.turn_id:
                self.turn_id = ((r or {}).get('turn') or {}).get('id')

    def interrupt(self):
        with self.lock:
            turn = self.turn_id
        if turn and self.proc:
            try:
                self.rpc('turn/interrupt', {'threadId': self.meta['session_id'], 'turnId': turn}, timeout=15)
            except CxError:
                pass

    def answer(self, rid, choice, text=None):
        """回答一个请求。choice：accept / session / decline / cancel；提问类是选项的序号（数字）；
        say = 你自己写的话（text）：提问类直接当答案，批准类 = 不做这一步、再把你的话说给它"""
        if choice == 'say' and not text:
            raise CxError('写点什么再发')
        with self.lock:   # 先摘下来：连点两下不会给同一个请求回两次
            req = next((x for x in self.pending if str(x['rid']) == str(rid)), None)
            if not req:
                raise CxError('这个请求已经过去了')
            self.pending = [x for x in self.pending if x is not req]
        if req['kind'] == 'input':
            if choice in ('decline', 'cancel'):
                result = {'answers': {}}
            elif choice == 'say':
                result = {'answers': {req.get('qid') or '0': {'answers': [text]}}}
            else:
                try:
                    label = req['choices'][int(choice)]
                except (ValueError, IndexError, TypeError):
                    raise CxError('没有这个选项')
                result = {'answers': {req.get('qid') or '0': {'answers': [label]}}}
        elif req['kind'] == 'perm':
            ok = choice in ('accept', 'session')
            result = {'permissions': req['want'] if ok else {}, 'scope': 'session' if choice == 'session' else 'turn'}
        else:
            if choice not in DECISIONS and choice != 'say':
                with self.lock:
                    self.pending.insert(0, req)
                raise CxError('不认识的回答')
            result = {'decision': DECISIONS['decline' if choice == 'say' else choice]}
        try:
            self._send({'id': req['rid'], 'result': result})
        except CxError:
            with self.lock:
                self.pending.insert(0, req)
            raise
        with self.lock:
            self._touch()
        if choice == 'cancel' and req['kind'] in ('perm', 'input'):   # 「拒绝并停下」：这两类请求没有 cancel 这个回答，自己停
            self.interrupt()
        if choice == 'say' and req['kind'] != 'input':   # 不做这一步，把你的话插进这一轮（它正在接着想别的办法）
            self._say_after(text)

    def _say_after(self, text):
        """「不做，我来说」：同时挂着的别的批准也一起拒掉（不然这句插不进去），再把你的话插进这一轮（这一轮已经结束就新开一轮）"""
        for _ in range(3):
            with self.lock:
                rest = [x['rid'] for x in self.pending]
            for rid in rest:
                try:
                    self.answer(rid, 'decline')
                except CxError:
                    pass
            try:
                with self.slock:
                    self._say('（我没批准刚才那一步）' + text)
                return
            except CxError as e:
                with self.lock:
                    again = bool(self.pending)
                if not again:
                    raise
                err = e
        raise err

    def kill(self):
        with self.life:
            if self.proc and self.proc.poll() is None:   # 先请它停下这一轮（最多等 3 秒；卡住了就直接停进程）
                t = threading.Thread(target=self.interrupt, daemon=True)
                t.start()
                t.join(3)
            self._stop_proc()
            self._mark_ended('killed')

    def revive(self):
        """接着聊：起进程、接回原对话（调用方拿着 self.life）"""
        if self.meta.get('alive') and self.proc and self.proc.poll() is None:
            return
        self.start()
