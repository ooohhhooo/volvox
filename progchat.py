"""Volvox · Claude / Gemini / Grok Build 的程序模式会话（12-07，照 Codex 试点 codexchat.py 做，先只给「直接聊」用）

和 Codex 一样：不开终端读屏，直接走各家的程序接口；对终端守护来说是一种 kind='cx' 的特殊「终端」，
页面上的批准按钮、插话、停下、闲置停进程、接着聊都和 Codex 程序模式同一套（共用 CxSession 的进程管理）。

- Claude：`claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio`
  一行一个 JSON；要批准的工具调用（含 AskUserQuestion 选择题）以 control_request can_use_tool 发来，回 control_response。
  它在干活时再发一句会插进这一轮（= 插话）；停下 = control_request interrupt。删除保护照旧是 --settings 里「删文件先问」。
- Gemini（agy acp）、Grok Build（grok agent stdio）：ACP（Agent Client Protocol，JSON-RPC）。
  发话 = session/prompt（这一轮做完才回）；停下 = session/cancel；批准 = session/request_permission。
  ACP 没有插话：它在干活时说的话先排队，这一轮做完自动发。
  Grok 的删除保护是钩子（和终端一样生效）；agy 在 ACP 下不认「删文件先问」的设置（实测自动档会直接 rm），
  所以 Gemini 的「自动判断 / 全部放行」由这里替它批：删除、推送这类命令一律交给你点。
"""
import json
import os
import re
import threading
import time
import uuid

from codexchat import CxSession, CxError, plan_text
import delguard   # 删除保护钩子的「什么算删除」规则（DEL）、从参数里找命令（commands），Gemini 替批时共用

# Gemini 由我们替它批的时候：这些命令一律交给你（全部放行档只拦删除；自动判断档再加上推送、改权限这些）
# 删除保护钩子的规则之外再宽一点（这里是替你批，宁可多问）：脚本里删文件、find -exec、rimraf、trash……
DELETE_RE = re.compile(r'\b(rm|rmdir|unlink|shred|srm|trash|rimraf)\b|\bgit\b[^;&|]*\b(rm|clean)\b|\bfind\b[^|;&]*-(delete|exec)\b|Remove-Item|\bdel\s'
                       r'|\b(os\.(remove|unlink|rmdir|removedirs)|shutil\.rmtree|rmtree|unlinkSync|rmSync|rmdirSync|fs\.rm|\.unlink\(|\.delete\(|truncate)'
                       r'|\bosascript\b[^;&|]*\bdelete\b', re.I)
DANGER_RE = re.compile(r'\b(sudo|chmod|chown|mv|dd|mkfs|kill|pkill|killall|launchctl|defaults\s+write)\b|\bgit\b[^;&|]*\b(push|reset)\b'
                       r'|(curl|wget)\b[^|]*\|\s*\w*(sh|python|perl|ruby|node)\w*|<\(\s*(curl|wget)|>\s*[~/](?!dev/null)', re.I)


def _short(x, n=300):
    s = x if isinstance(x, str) else json.dumps(x, ensure_ascii=False)
    return s[:n]


# ====================================================================== Claude
class ClaudeSession(CxSession):
    NAME = 'Claude'
    in_plan = False   # 正在「先出方案」（切进了 Claude 的方案模式）
    plan_gen = 0      # 第几次进方案模式 / 第几个进程：晚到的「退出方案模式」认不出是自己的就不动

    def start(self):
        """起 claude（会话编号建的时候就定好：新对话 --session-id，接着聊 --resume，见 agentterm 的 launch）"""
        if not self.meta.get('session_id'):
            self.meta['session_id'] = str(uuid.uuid4())
        self.in_plan, self.plan_gen = False, self.plan_gen + 1   # 新进程按启动参数的权限档开，不在方案模式
        self._spawn()
        try:
            self.ctl('initialize', {'hooks': None})
        except Exception:
            self._stop_proc()
            raise
        self._went_alive(self.meta['session_id'])

    # ---------- 收发 ----------
    def ctl(self, subtype, extra=None, timeout=60):
        """我们发给它的控制请求（initialize / interrupt），等它回 control_response"""
        with self.lock:
            self.nid += 1
            rid = 'v' + str(self.nid)
            slot = [threading.Event(), None]
            self.calls[rid] = slot
        try:
            self._send({'type': 'control_request', 'request_id': rid, 'request': dict(extra or {}, subtype=subtype)})
            if not slot[0].wait(timeout):
                raise CxError(f'Claude 没回应（{subtype}）')
        finally:
            with self.lock:
                self.calls.pop(rid, None)
        res = slot[1] or {}
        if res.get('error'):
            raise CxError(_short((res['error'] or {}).get('message') if isinstance(res['error'], dict) else res['error']))
        r = res.get('response') or {}
        if r.get('subtype') == 'error':
            raise CxError(_short(r.get('error') or '出错了'))
        return r.get('response')

    def _on_message(self, m):
        t = m.get('type')
        if t == 'control_response':
            r = m.get('response') or {}
            with self.lock:
                slot = self.calls.pop(r.get('request_id'), None)
                if slot:
                    slot[1] = {'response': r}
                    slot[0].set()
            return
        if t == 'control_request':
            return self._on_ctl(m)
        if t == 'control_cancel_request':   # 它自己撤回了一个请求（比如这一轮被停下）
            with self.lock:
                self.pending = [x for x in self.pending if x['rid'] != m.get('request_id')]
            return
        with self.lock:
            self._touch()
            if t == 'system' and m.get('subtype') == 'init':   # 每一轮开头（包括后台任务做完它自己接着说）
                self.busy, self.error = True, None
            elif t == 'assistant':
                self.busy = True
                msg = m.get('message') if isinstance(m.get('message'), dict) else {}
                for c in msg.get('content') or []:
                    if not isinstance(c, dict):
                        continue
                    if c.get('type') == 'tool_use':
                        self.doing = _claude_doing(c.get('name'), c.get('input') or {})
                    elif c.get('type') == 'text':
                        self.doing = None
            elif t == 'result':
                self.busy, self.doing = False, None
                if m.get('is_error') or str(m.get('subtype') or '').startswith('error'):
                    errs = m.get('errors') or []
                    self.error = _short(m.get('result') or (errs[0] if errs else '') or '这一轮出错了')
                    if self.in_plan:   # 出方案的这一轮出错了：退出方案模式（这里是读消息的线程，不能等回复，另开线程切）
                        threading.Thread(target=self._leave_plan, args=(self.proc, self.plan_gen), daemon=True).start()
                if self.pending:   # 这一轮结束了还挂着的请求：已经作废
                    self.pending = []

    def _on_ctl(self, m):
        req, rid = m.get('request') or {}, m.get('request_id')
        if req.get('subtype') != 'can_use_tool':   # 别的（钩子回调、MCP 转发……）这里接不住：回错误，它按失败处理
            try:
                self._send({'type': 'control_response', 'response': {'subtype': 'error', 'request_id': rid, 'error': 'Volvox 不支持这个请求'}})
            except CxError:
                pass
            return
        name, inp = req.get('tool_name') or '', req.get('input') or {}
        if name == 'AskUserQuestion':
            qs = [q for q in inp.get('questions') or [] if isinstance(q, dict)]
            q = qs[0] if qs else {}
            p = {'kind': 'input', 'question': q.get('question') or 'Claude 在问你', 'hint': q.get('header') or '',
                 'qtext': q.get('question') or '', 'choices': [str(o.get('label', '')) for o in q.get('options') or [] if isinstance(o, dict)][:8]}
        elif name == 'ExitPlanMode':
            p = {'kind': 'plan', 'question': 'Claude 的方案写好了，要按这个做吗？', 'hint': _short(inp.get('plan') or '', 600)}
        elif name == 'Bash':
            p = {'kind': 'cmd', 'question': req.get('description') or inp.get('description') or 'Claude 要跑一条命令，等你批准', 'hint': str(inp.get('command') or '')}
        elif name in ('Write', 'Edit', 'MultiEdit', 'NotebookEdit'):
            p = {'kind': 'file', 'question': 'Claude 要改文件，等你批准', 'hint': str(inp.get('file_path') or inp.get('notebook_path') or '')}
        else:
            p = {'kind': 'tool', 'question': f'Claude 要用工具 {req.get("display_name") or name}，等你批准', 'hint': _short(inp, 300)}
        p.update(rid=rid, tool=name, input=inp, suggest=req.get('permission_suggestions') or [])
        with self.lock:
            self._touch()
            self.pending.append(p)

    # ---------- 页面的操作 ----------
    def _say(self, text):
        if not self.meta.get('alive') or not self.proc:
            raise CxError('这段对话没开着，先点「接着聊」')
        with self.lock:
            if self.pending:
                raise CxError('它在等你批准，先在上面点允许或拒绝')
        if text.startswith('/plan '):   # 先出方案：切进 Claude 的方案模式（确认 / 不做了 / 停下 / 出错时切回你选的权限档）
            try:
                self.ctl('set_permission_mode', {'mode': 'plan'}, timeout=15)
                with self.lock:
                    self.in_plan, self.plan_gen = True, self.plan_gen + 1
            except CxError:
                pass
            text = plan_text(text)   # 要求也写在话前面：记录里认得出这句是「先出方案」（显示成标签），切不进方案模式时也管用
        with self.lock:
            was = self.busy
            self.busy, self.error = True, None   # 它在干活时发 = 插进这一轮（Claude 自己会接住）
            self._touch()
        try:
            self._send({'type': 'user', 'message': {'role': 'user', 'content': text}})
        except CxError:
            with self.lock:
                self.busy = was
            raise

    def interrupt(self):
        with self.lock:
            busy = self.busy or bool(self.pending)
            pend, self.pending = self.pending, []
        for req in pend:   # 挂着的批准先回「拒绝并停下」，不然它一直等着
            try:
                self._send({'type': 'control_response', 'response': {'subtype': 'success', 'request_id': req['rid'],
                            'response': {'behavior': 'deny', 'message': '用户让你停下', 'interrupt': True}}})
            except CxError:
                pass
        if busy and self.proc:
            try:
                self.ctl('interrupt', timeout=8)
            except CxError:
                pass
        self._leave_plan(self.proc, self.plan_gen)   # 方案没确认就停下：不留在方案模式里

    def _leave_plan(self, proc, gen):
        """退出方案模式，切回这段对话的权限档。proc / gen：要退的是哪个进程的哪一次方案（晚到的不会把新的一次踢出来）"""
        with self.lock:
            if not self.in_plan or self.proc is not proc or self.plan_gen != gen:
                return
            self.in_plan = False
        try:
            self.ctl('set_permission_mode', {'mode': CLAUDE_MODES.get(self.meta.get('perm') or '', 'default')}, timeout=15)
        except CxError:
            pass

    def answer(self, rid, choice, text=None):
        if choice == 'say' and not text:
            raise CxError('写点什么再发')
        with self.lock:
            req = next((x for x in self.pending if str(x['rid']) == str(rid)), None)
            if not req:
                raise CxError('这个请求已经过去了')
            self.pending = [x for x in self.pending if x is not req]
        if choice == 'say':   # 你自己写的话：选择题当答案；方案 = 照你的意见改；别的 = 不做这一步、照你说的来
            if req['kind'] == 'input':
                base = req['input'] if isinstance(req['input'], dict) else {}
                r = {'behavior': 'allow', 'updatedInput': {**base, 'answers': {req['qtext']: text}}}
            elif req['kind'] == 'plan':
                r = {'behavior': 'deny', 'interrupt': False,
                     'message': '用户还没批准这个方案，他的意见是：' + text + '\n按他的意见改方案（他要你直接做什么，就把那部分写进方案），改好后再调用 ExitPlanMode 给他确认。'}
            else:
                r = {'behavior': 'deny', 'interrupt': False, 'message': '用户没批准这一步，他说：' + text}
        elif req['kind'] == 'input':
            if choice in ('decline', 'cancel'):
                r = {'behavior': 'deny', 'message': '用户没有回答这个问题', 'interrupt': choice == 'cancel'}
            else:
                try:
                    label = req['choices'][int(choice)]
                except (ValueError, IndexError, TypeError):
                    with self.lock:
                        self.pending.insert(0, req)
                    raise CxError('没有这个选项')
                base = req['input'] if isinstance(req['input'], dict) else {}
                r = {'behavior': 'allow', 'updatedInput': {**base, 'answers': {req['qtext']: label}}}
        elif choice in ('accept', 'session'):
            r = {'behavior': 'allow', 'updatedInput': req['input']}
            if req['kind'] == 'plan':   # 确认方案：同一条回复里切回原权限档（不这样它会先退到「每步都问」，下一步就多问一次）
                r['updatedPermissions'] = [{'type': 'setMode', 'mode': CLAUDE_MODES.get(self.meta.get('perm') or '', 'default'), 'destination': 'session'}]
            elif choice == 'session' and req['suggest']:
                r['updatedPermissions'] = req['suggest']   # 「这段对话里都允许」：用它自己给的建议规则（只管这段对话）
        elif req['kind'] == 'plan' and choice == 'decline':   # 「再改改」：不是否决，是要改（以前这里说「拒绝了」，它就以为方案被否了、停下不动）
            r = {'behavior': 'deny', 'interrupt': False,
                 'message': '用户想改这个方案，但还没说改哪里。不要当成方案被否决：用一两句话问他想怎么改（可以给两三个可选的改法），等他回答后改好再调用 ExitPlanMode。'}
        elif choice in ('decline', 'cancel'):
            r = {'behavior': 'deny', 'message': '用户拒绝了这一步' + ('，并让你停下' if choice == 'cancel' else '，换个办法或者问问用户'),
                 'interrupt': choice == 'cancel'}
        else:
            with self.lock:
                self.pending.insert(0, req)
            raise CxError('不认识的回答')
        try:
            self._send({'type': 'control_response', 'response': {'subtype': 'success', 'request_id': req['rid'], 'response': r}})
        except Exception:
            with self.lock:
                self.pending.insert(0, req)
            raise
        with self.lock:
            self._touch()
            if req['kind'] == 'plan' and choice in ('accept', 'session'):
                self.in_plan = False   # 上面那条回复里已经切回了
        if req['kind'] == 'plan' and choice == 'cancel':   # 不做了：退出方案模式（「再改改」留在方案模式里接着改）
            self._leave_plan(self.proc, self.plan_gen)


# 权限档 → Claude 的权限模式名（程序接口里切模式用；和终端启动参数一一对应）
CLAUDE_MODES = {'read': 'dontAsk', 'ask': 'default', 'edits': 'acceptEdits', 'auto': 'auto', 'full': 'bypassPermissions'}


def _claude_doing(name, inp):
    if name == 'Bash':
        return '跑命令：' + str(inp.get('command') or '')[:120]
    if name in ('Write', 'Edit', 'MultiEdit', 'NotebookEdit'):
        return '改文件：' + str(inp.get('file_path') or inp.get('notebook_path') or '').rsplit('/', 1)[-1]
    if name in ('Read', 'Grep', 'Glob'):
        return '看文件'
    if name in ('WebSearch', 'WebFetch'):
        return '查网页'
    if name in ('Task', 'Agent'):
        return '派子任务'
    return '用工具：' + str(name)[:60]


# ====================================================================== ACP（Gemini / Grok Build）
class AcpSession(CxSession):
    NAME = 'Agent'

    def __init__(self, meta, host):
        super().__init__(meta, host)
        self.NAME = {'gemini': 'Gemini', 'grokbuild': 'Grok Build'}.get(meta.get('agent'), 'Agent')
        self.queue = []          # 它在干活时你说的话：这一轮做完按顺序发（ACP 没有插话）
        self.cancelled = False   # 这一轮是你点停下的

    def _send(self, msg):
        super()._send(dict(msg, jsonrpc='2.0'))

    def _stop_proc(self):
        with self.lock:
            self.queue = []   # 排着没发的话跟着这个进程一起作废（接着聊时不会冒出来）
        super()._stop_proc()

    def _spawn(self):
        with self.lock:
            self.queue = []
        super()._spawn()

    def start(self):
        self._spawn()
        try:
            self.rpc('initialize', {'protocolVersion': 1, 'clientInfo': {'name': 'volvox', 'version': '1.0'},
                                    'clientCapabilities': {'fs': {'readTextFile': False, 'writeTextFile': False}, 'terminal': False}})
            cwd = self.meta.get('cwd')
            if self.meta.get('session_id') and self.meta.get('cx_prompted'):   # 没说过话的新对话没存下来，load 不到：重开一段
                self.rpc('session/load', {'sessionId': self.meta['session_id'], 'cwd': cwd, 'mcpServers': []}, timeout=120)
                sid = self.meta['session_id']
            else:
                sid = (self.rpc('session/new', {'cwd': cwd, 'mcpServers': []}) or {}).get('sessionId')
            if not sid:
                raise CxError(self.NAME + ' 没给出对话编号')
            self._configure(sid)
        except Exception:
            self._stop_proc()
            raise
        with self.lock:   # 接回旧对话时它会把历史重放一遍（session/update）：那不是在干活
            self.busy, self.doing = False, None
        self._went_alive(sid)

    def _configure(self, sid):
        """模型、思考强度、权限档：只对这一段对话（ACP 的 session 设置，不改各家的全局默认）"""
        agent = self.meta.get('agent')
        opts = []
        if self.meta.get('model'):
            opts.append(('model', self.meta['model']))
        if self.meta.get('effort'):
            opts.append(('thought_level' if agent == 'gemini' else 'reasoning_effort', self.meta['effort']))
        for cid, val in opts:
            try:
                self.rpc('session/set_config_option', {'sessionId': sid, 'configId': cid, 'value': val}, timeout=20)
            except CxError:
                self._alive_or_raise()
                if cid == 'model':   # 有的版本模型要用 set_model（带思考强度后缀的那种编号）
                    try:
                        self.rpc('session/set_model', {'sessionId': sid, 'modelId': val}, timeout=20)
                    except CxError:
                        self._alive_or_raise()
        if agent == 'gemini':
            # 只看不改 / 每步问我 = default（改文件、跑命令都问）；改文件不问 = accept-edits；
            # 自动判断 / 全部放行 也用 accept-edits，命令由这里替它批（见 _auto_ok），删除一定交给你
            mode = {'edits': 'accept-edits', 'auto': 'accept-edits', 'full': 'accept-edits'}.get(self.meta.get('perm') or '', 'default')
            try:
                self.rpc('session/set_mode', {'sessionId': sid, 'modeId': mode}, timeout=20)
            except CxError:
                self._alive_or_raise()   # 设不上档位：它会每步都问（安全的那一边），不算失败

    def _alive_or_raise(self):
        """设置没设上：进程还在就算了（用它的默认），进程没了就是启动失败"""
        if not self.proc or self.proc.poll() is not None:
            raise CxError(self.NAME + ' 启动时退出了')

    # ---------- 它发来的 ----------
    def _on_notify(self, method, p):
        if method != 'session/update':
            return
        u = p.get('update') or {}
        k = u.get('sessionUpdate')
        with self.lock:
            self._touch()
            if k == 'tool_call':
                self.doing = _short(u.get('title') or u.get('name') or '用工具', 120)
            elif k == 'agent_message_chunk':
                self.doing = None

    def _on_request(self, m):
        method, p, rid = m['method'], m.get('params') or {}, m['id']
        if method != 'session/request_permission':
            try:
                self._send({'id': rid, 'error': {'code': -32601, 'message': 'Volvox 不支持这个请求'}})
            except CxError:
                pass
            return
        tc = p.get('toolCall') if isinstance(p.get('toolCall'), dict) else {}
        opts = [o for o in p.get('options') or [] if isinstance(o, dict)]
        raw = tc.get('rawInput') if isinstance(tc.get('rawInput'), dict) else (tc.get('args') if isinstance(tc.get('args'), dict) else {})
        cmd = str(raw.get('command') or raw.get('CommandLine') or raw.get('cmd') or '')
        found = []
        delguard.commands(raw, found)
        full = '\n'.join([str(tc.get('title') or ''), cmd] + found + [json.dumps(tc, ensure_ascii=False, default=str)])   # 判断用整个请求（不截断）
        kinds = {o.get('kind') for o in opts}
        if not kinds & {'allow_once', 'allow_always', 'reject_once', 'reject_always'}:   # 不是批准，是让你在几个选项里挑
            req = {'kind': 'input', 'question': _short(tc.get('title') or f'{self.NAME} 在问你', 200), 'hint': '',
                   'choices': [str(o.get('name') or o.get('optionId')) for o in opts][:8]}
        elif tc.get('kind') == 'execute' or cmd:
            req = {'kind': 'cmd', 'question': f'{self.NAME} 要跑一条命令，等你批准', 'hint': cmd or _short(tc.get('title') or '')}
        elif tc.get('kind') in ('edit', 'delete', 'move'):
            path = raw.get('path') or raw.get('file_path') or raw.get('TargetFile') or ''
            req = {'kind': 'file', 'question': f'{self.NAME} 要{"删" if tc.get("kind") == "delete" else "改"}文件，等你批准', 'hint': str(path or tc.get('title') or '')}
        else:
            req = {'kind': 'tool', 'question': f'{self.NAME} 要用工具：{_short(tc.get("title") or tc.get("name") or "", 80)}，等你批准', 'hint': _short(raw, 300) if raw else ''}
        if self.cancelled:   # 你刚点了停下：这一轮还没收尾时又来的批准，直接回取消
            try:
                self._send({'id': rid, 'result': {'outcome': {'outcome': 'cancelled'}}})
            except CxError:
                pass
            return
        req.update(rid=rid, options=opts, tkind=tc.get('kind'), path=str(raw.get('path') or raw.get('file_path') or raw.get('TargetFile') or ''))
        if req['kind'] != 'input' and self._auto_ok(req, full):
            try:
                self._reply_option(rid, opts, 'allow_once')   # 只批这一次：「以后都允许」会让它之后不再问（删文件也不问）
                return
            except CxError:
                pass   # 没有「允许」这个选项 / 没发出去：交给你点
        with self.lock:
            self._touch()
            self.pending.append(req)

    def _auto_ok(self, req, text):
        """Gemini 的「自动判断 / 全部放行」：ACP 下它不认删文件先问，由这里替它批。
        删除一律交给你；自动判断档只替它批「跑普通命令」和「改这个文件夹里的文件」，推送、改权限、文件夹外的改动、别的工具都交给你"""
        perm = self.meta.get('perm')
        if self.meta.get('agent') != 'gemini' or perm not in ('auto', 'full'):
            return False
        if req.get('tkind') == 'delete' or DELETE_RE.search(text) or delguard.DEL.search(text):
            return False
        if perm == 'full':
            return True
        if req['kind'] == 'cmd':
            return not DANGER_RE.search(text)
        if req['kind'] == 'file' and req.get('tkind') == 'edit':
            cwd = os.path.realpath(self.meta.get('cwd') or '/nonexistent') + os.sep
            path = req.get('path') or ''
            return bool(path) and os.path.realpath(os.path.join(cwd, os.path.expanduser(path))).startswith(cwd)
        return False

    def _reply_option(self, rid, opts, want, fallback=None):
        o = next((x for x in opts if x.get('kind') == want), None)
        if o is None and fallback:
            o = next((x for x in opts if x.get('kind') == fallback), None)
        if o is None:
            raise CxError('它没给这个选项')
        self._send({'id': rid, 'result': {'outcome': {'outcome': 'selected', 'optionId': o.get('optionId')}}})

    # ---------- 页面的操作 ----------
    def _say(self, text):
        with self.lock:
            if not self.meta.get('alive') or not self.proc:
                raise CxError('这段对话没开着，先点「接着聊」')
            if self.pending:
                raise CxError('它在等你批准，先在上面点允许或拒绝')
            text = plan_text(text)
            if self.busy:   # ACP 没有插话：先排着，这一轮做完自动发
                self.queue.append(text)
                return
            self.busy, self.error = True, None
            self._touch()
            proc = self.proc
        if not self.meta.get('cx_prompted'):   # 说过话了：以后接着聊用 session/load（没说过的新对话 load 不到，要重开）；马上存盘，守护重启后也认
            self.meta['cx_prompted'] = True
            self.host.save_meta(self.meta)
        threading.Thread(target=self._prompt, args=(text, proc), daemon=True).start()

    def _prompt(self, text, proc):
        """一轮：session/prompt 这一轮做完才回；做完把排着的下一句发出去。
        proc：发这一轮时的进程；等回来时进程已经换了（结束后又接着聊），这里的结果就不算数了"""
        while text is not None:
            err = None
            try:
                r = self.rpc('session/prompt', {'sessionId': self.meta['session_id'], 'prompt': [{'type': 'text', 'text': text}]},
                             timeout=12 * 3600)
                why = (r or {}).get('stopReason')
                err = None if why in (None, 'end_turn', 'cancelled') or self.cancelled else {'max_tokens': '回复太长被截断了', 'max_turn_requests': '这一轮步数到上限了',
                                                                            'refusal': '它拒绝了这个请求'}.get(why, '这一轮停在：' + str(why))
            except CxError as e:
                err = None if self.stopping or self.cancelled else str(e)   # 是我们停的（结束 / 闲置 / 你点了停下）：不算出错
            except Exception as e:   # 意外：别让「在干活」一直卡着
                err = '出错了：' + str(e)[:200]
            with self.lock:
                if self.proc is not proc:   # 进程已经换了：别动新进程的状态
                    return
                self._touch()
                self.pending, self.doing, self.cancelled = [], None, False
                if err:
                    self.error = err
                    self.queue = []   # 这一轮出错：排着的话不再自动发（免得过后冒出来）
                text = self.queue.pop(0) if self.queue and self.proc else None
                if text is None:
                    self.busy = False

    def interrupt(self):
        with self.lock:
            self.queue = []
            pend, self.pending = self.pending, []
            busy = self.busy
            self.cancelled = busy   # 这一轮因为停下而报错，不算出错（立刻插话时接着发排着的那句）
        for req in pend:   # ACP 规定：停下时还挂着的批准要回「取消」
            try:
                self._send({'id': req['rid'], 'result': {'outcome': {'outcome': 'cancelled'}}})
            except CxError:
                pass
        if busy and self.proc:
            try:
                self._send({'method': 'session/cancel', 'params': {'sessionId': self.meta['session_id']}})
            except CxError:
                pass

    def answer(self, rid, choice, text=None):
        if choice == 'say' and not text:
            raise CxError('写点什么再发')
        with self.lock:
            req = next((x for x in self.pending if str(x['rid']) == str(rid)), None)
            if not req:
                raise CxError('这个请求已经过去了')
            self.pending = [x for x in self.pending if x is not req]
        if choice == 'say':   # ACP 选项是固定的（提问也没有自由回答）、也不能插话：放回去让 interrupt 一起回「取消」，停下这一轮，你的话作为下一句发
            with self.slock:  # （放在下面的 try 外面：interrupt 已经回过它了，出错也不能再把它挂回去）
                with self.lock:
                    self.pending.insert(0, req)
                self.interrupt()
                self._say(text)
            return
        try:
            if req['kind'] == 'input':
                if choice in ('decline', 'cancel'):
                    self._send({'id': req['rid'], 'result': {'outcome': {'outcome': 'cancelled'}}})
                else:
                    try:
                        o = req['options'][int(choice)]
                    except (ValueError, IndexError, TypeError):
                        raise CxError('没有这个选项')
                    self._send({'id': req['rid'], 'result': {'outcome': {'outcome': 'selected', 'optionId': o.get('optionId')}}})
            elif choice == 'accept':
                self._reply_option(req['rid'], req['options'], 'allow_once', 'allow_always')
            elif choice == 'session':
                self._reply_option(req['rid'], req['options'], 'allow_always', 'allow_once')
            elif choice in ('decline', 'cancel'):
                try:
                    self._reply_option(req['rid'], req['options'], 'reject_once', 'reject_always')
                except CxError:   # 没给「拒绝」选项：按取消回
                    if self.proc is None:
                        raise
                    self._send({'id': req['rid'], 'result': {'outcome': {'outcome': 'cancelled'}}})
            else:
                raise CxError('不认识的回答')
        except Exception:
            with self.lock:
                self.pending.insert(0, req)
            raise
        with self.lock:
            self._touch()
        if choice == 'cancel':
            self.interrupt()
