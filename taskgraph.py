"""任务面板：把各家 Agent 的会话拼成「大任务 → 子任务 → 每一步」。

大任务 = 一个顶层会话（Claude Code 对话；没人调用、单独开的 Codex / agy 会话也各算一个）。
子任务 = 大任务里派出去的活：
  - Claude 子代理：主会话 Agent 调用的返回里带 agentId ↔ subagents/agent-<agentId>.jsonl（确定）
  - Codex：主会话 Bash 里的 `codex exec` ↔ 同一时间、同一文件夹出现的 codex_exec 会话
  - Gemini：主会话 Bash 里的 `agy -p` ↔ 同一时间、同一工作文件夹出现的 agy 对话
  - ChatCut：主会话里的 ChatCut 生成 / 导出调用
每一步 = 各家日志里的用户消息、Agent 回复、工具调用（含结果摘要）。
只读本机文件，增量解析并缓存，不改任何东西（唯一例外：grokb_prune_probe 删 Volvox 自己读额度时留下的空 Grok 会话）。
"""
from contextlib import closing
from datetime import datetime
import functools
import json
import glob
import os
from pathlib import Path
import re
import shlex
import shutil
import sqlite3
import stat as stat_mod
import threading
import time
import zlib
import urllib.parse

HOME = Path.home()
CLAUDE_PROJECTS = HOME / '.claude/projects'
CODEX_SESSIONS = HOME / '.codex/sessions'
CODEX_STATE = HOME / '.codex/state_5.sqlite'
AGY_DIR = HOME / '.gemini/antigravity-cli'
RECENT_DAYS = 14   # 工作类任务常隔一两周才回来接着做，3 天会看不到
MAX_STEPS = 600
COLD_AFTER = 1800   # 半小时没动静、也没人点开看的对话：每一步的长内容（详情、命令结果）压缩收起来，点开时再解开


def new_lines(log):
    """从上次读到的地方往后一行一行读（以前是整块读进来再切：几百 MB 的大对话头一回读，后台内存一下冲到快 2GB）。
    log 要有 path / offset / partial；最后半行还没写完的留在 partial，下次接着拼。"""
    with log.path.open('rb') as f:
        f.seek(log.offset)
        for raw in iter(f.readline, b''):
            log.offset += len(raw)
            if not raw.endswith(b'\n'):
                log.partial += raw
                break
            line = log.partial + raw[:-1] if log.partial else raw[:-1]
            log.partial = b''
            yield line


_COLD_LOCK = threading.Lock()


def log_freeze(log):
    """把一段不活跃对话每一步的「详情 / 结果」压缩起来（占任务数据的四成多），步骤本身和一句话摘要都留着。
    任务整理每轮都要读的几步不收：子代理交回的报告、派出去的活那一步的结果、最后一句回复。"""
    with _COLD_LOCK:
        steps = log.steps
        if log.__dict__.get('_cold') or not steps:
            return False
        keep = {i for i, st in enumerate(steps) if st.get('spawn') is not None or str(st.get('tool') or '').endswith('SubagentHandback')}
        keep.add(next((i for i in range(len(steps) - 1, -1, -1) if steps[i].get('kind') == 'say'), -1))
        rows = [(i, st.get('detail'), st.get('result')) for i, st in enumerate(steps)
                if i not in keep and (st.get('detail') is not None or st.get('result') is not None)]
        if not rows:
            return False
        blob = zlib.compress(json.dumps(rows, ensure_ascii=False).encode(), 6)
        for i, _, _ in rows:
            steps[i].pop('detail', None)
            steps[i].pop('result', None)
        log._cold = (blob, steps)
        return True


def log_thaw(log):
    """解开（点开看详情、或者对话又有新内容了）"""
    with _COLD_LOCK:
        c = log.__dict__.pop('_cold', None)
        log._warm_t = time.time()
        if not c or c[1] is not log.steps:
            return
        steps = c[1]
        for i, d, r in json.loads(zlib.decompress(c[0])):
            if i < len(steps):
                if d is not None:
                    steps[i]['detail'] = d
                if r is not None:
                    steps[i]['result'] = r
DETAIL = 800

AGENT_NAME = {'claude': 'Claude Code', 'claude-sub': 'Claude 子代理', 'codex': 'Codex',
              'gemini': 'Gemini (agy)', 'chatcut': 'ChatCut', 'grok': 'Grok Bot', 'grokbuild': 'Grok Build', 'grok-auto': 'Grok 定时任务'}
GROK_DIR = HOME / 'Library/Application Support/Grok Bot'


# ---------------------------------------------------------------- 小工具
def ts(v):
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return v / 1000 if v > 1e11 else float(v)
    try:
        return datetime.fromisoformat(str(v).replace('Z', '+00:00')).timestamp()
    except ValueError:
        return None


def short(s, n=120):
    s = re.sub(r'\s+', ' ', str(s or '')).strip()
    return s if len(s) <= n else s[:n - 1] + '…'


def clip(s, n=DETAIL):
    s = str(s or '')
    return s if len(s) <= n else s[:n] + f'\n…（还有 {len(s) - n} 字）'


def result_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return '\n'.join(c.get('text', '') for c in content if isinstance(c, dict) and c.get('type') == 'text')
    return ''


def is_noise(text):
    t = str(text or '').lstrip()
    return (not t or t.startswith(('<system-reminder', '<command-', '<local-command', 'Caveat:', '<task-notification', '<memory', '<assets',
                                   '<environment_context', '# AGENTS.md', '<user_instructions', '<permissions',
                                   'This session is being continued from a previous conversation')))   # 对话太长被压缩后自动加的摘要，不是你说的话


def strip_reminders(text):
    """去掉夹在用户消息里的系统提示块，只留你真正打的字。"""
    return re.sub(r'<system-reminder>.*?</system-reminder>', '', str(text or ''), flags=re.S).strip()


PLAN_RE = re.compile(r'^\s*（先出方案：[^）]*）\s*')   # 程序模式「先出方案」在你的话前面加的那段说明（codexchat.PLAN_PREFIX）


def user_words(text):
    """任务标题 / 每轮开头 / 步骤摘要只显示你自己打的字（对话页另有一套，会把它显示成「先出方案」标记）"""
    return PLAN_RE.sub('', str(text or ''), count=1)


def title_words(text):
    """任务标题：再去掉总调度开头那一大段说明（「（你是 Volvox 的「总调度」…）」），只留你说的那句。
    只用在标题上：提示词原文留着（别处靠它认出总调度 / 派活的对话）"""
    t = user_words(text).lstrip()
    if t.startswith(('（你是 Volvox 的「总调度」', '(You are the Volvox "dispatcher"')):
        m = HUB_INTRO_RE.match(t)
        return user_words(t[m.end():]).strip() if m else ''   # 截断了、找不到结尾：当没有标题（用后面的备选）
    return t


# 和 chat.js clean() 同一个认法：说明以「）+ 空行」结尾（发进终端时空行会变成几个空格）
HUB_INTRO_RE = re.compile(r'(（你是 Volvox 的「总调度」[\s\S]*?）|\(You are the Volvox "dispatcher"[\s\S]*?\))(?:\n\s*\n|[ \t]{2,})')


# 测试开的真对话不进任务列表、首页「谁在干什么」：回归测试（测试/e2e/cx.py）的临时文件夹 volvox-cx-*，
# 和 Claude Code 自己的临时草稿目录（/tmp/claude-<编号>/…，测试用、会被系统清掉）
TEST_DIR_RE = re.compile(r'/volvox-(cx|e2e)-[^/]*(/|$)|^/(private/)?tmp/claude-\d+(/|$)')


DIR_RES = [re.compile(r'(?:^|[;&|]\s*)cd\s+"([^"]+)"'), re.compile(r"(?:^|[;&|]\s*)cd\s+'([^']+)'"),
           re.compile(r'(?:^|[;&|]\s*)cd\s+([^\s;&|]+)'), re.compile(r'\s-C\s+"([^"]+)"'),
           re.compile(r'\s-C\s+([^\s;&|]+)')]


HEREDOC_RE = re.compile(r"<<-?\s*['\"]?(\w+)['\"]?.*?\n\1\b", re.S)
STR_RE = re.compile(r'"(?:[^"\\]|\\.)*"|\'[^\']*\'')
ASSIGN_RE = re.compile(r'(?:^|[;&|\s])([A-Za-z_][A-Za-z0-9_]*)=("(?:[^"\\]|\\.)*"|\'[^\']*\'|[^\s;&|]+)')


def bare_command(cmd):
    """去掉 heredoc 正文和引号里的内容，只留真正要执行的命令骨架（用来判断是不是在派活）。"""
    return STR_RE.sub('""', HEREDOC_RE.sub('', str(cmd or '')))


def expand_vars(cmd):
    """把 W="/x/y" && cd "$W" 这类简单变量展开，好认出它在哪个文件夹跑。"""
    env = {'HOME': str(HOME)}
    for name, val in ASSIGN_RE.findall(str(cmd or '')):
        v = val[1:-1] if val[:1] in '"\'' else val
        for k, x in env.items():
            v = v.replace('${' + k + '}', x).replace('$' + k, x)
        env[name] = v.replace('~', str(HOME), 1) if v.startswith('~') else v
    out = str(cmd or '')
    for k in sorted(env, key=len, reverse=True):
        out = out.replace('${' + k + '}', env[k]).replace('$' + k, env[k])
    return out


def command_dir(cmd, cwd):
    """从命令里找它在哪个文件夹跑（cd / -C），找不到就用会话目录。"""
    for r in DIR_RES:
        m = r.search(cmd)
        if m and '$' not in m.group(1):
            return os.path.normpath(os.path.expanduser(m.group(1)))
    return cwd


# ---------------------------------------------------------------- Claude Code
def claude_desc(name, inp):
    inp = inp if isinstance(inp, dict) else {}
    base = lambda p: Path(str(p)).name
    if name == 'Bash':
        return short(inp.get('description') or ('跑命令 ' + str(inp.get('command', ''))), 80)
    if name in ('Edit', 'MultiEdit', 'NotebookEdit'):
        return '改 ' + base(inp.get('file_path') or inp.get('notebook_path', ''))
    if name == 'Write':
        return '写 ' + base(inp.get('file_path', ''))
    if name == 'Read':
        return '读 ' + base(inp.get('file_path', ''))
    if name in ('Grep', 'Glob'):
        return short('搜索 ' + str(inp.get('pattern', '')), 80)
    if name in ('Agent', 'Task'):
        return short('派子代理：' + str(inp.get('description', '')), 80)
    if name == 'WebSearch':
        return short('搜网页：' + str(inp.get('query', '')), 80)
    if name == 'WebFetch':
        return short('读网页 ' + str(inp.get('url', '')), 80)
    if name == 'AskUserQuestion':
        qs = inp.get('questions') or [{}]
        return short('问你：' + str(qs[0].get('question', '')), 80)
    if name == 'Skill':
        return '用技能 ' + str(inp.get('skill') or inp.get('command') or inp.get('name') or '')
    if name.startswith('mcp__'):
        parts = name.split('__')
        return f'调用 {parts[1]} · {parts[-1]}'
    return '调用 ' + name


def claude_detail(name, inp):
    inp = inp if isinstance(inp, dict) else {}
    if name == 'Bash':
        return clip(inp.get('command', ''))
    if name in ('Edit', 'MultiEdit'):
        return clip(f"{inp.get('file_path', '')}\n- {short(inp.get('old_string'), 300)}\n+ {short(inp.get('new_string'), 300)}")
    if name == 'Write':
        return clip(f"{inp.get('file_path', '')}\n\n{str(inp.get('content', ''))[:600]}")
    if name in ('Agent', 'Task'):
        return clip(inp.get('prompt', ''))
    return clip(json.dumps(inp, ensure_ascii=False, indent=1))


MEM_ID_RE = re.compile(r'共享任务(?:编号)?[：:]\s*([\w\u4e00-\u9fff\-]{3,60})')
PATH_RE = re.compile(r'(/(?:Volumes|Users)/[^\s"\'`;|&<>()]+)')
OUTPUT_EXT = {'.mp4', '.mov', '.webm', '.m4v', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.mp3',
              '.wav', '.m4a', '.aac', '.pdf', '.md', '.html', '.srt', '.vtt', '.json', '.csv', '.txt',
              '.tsx', '.ts', '.jsx', '.js', '.py', '.css', '.docx', '.pptx', '.xlsx', '.zip'}
_ROOTS_CACHE = [0.0, [], []]   # [workspace.json 修改时间, 项目总文件夹, 「添加已有文件夹」加进来的项目]


def project_roots():
    """项目总文件夹：跟着工作台设置（workspace.json 的 roots）走，设置改了自动生效"""
    env = os.environ.get('AGENTBAR_PROJECT_ROOTS')
    if env:
        return [r for r in env.split(':') if r]
    cfg = (Path(os.environ['VOLVOX_RUNTIME']) if os.environ.get('VOLVOX_RUNTIME') else Path.home() / 'Library/Application Support/Volvox') / 'workspace.json'
    try:
        mt = cfg.stat().st_mtime
        if mt != _ROOTS_CACHE[0]:
            c = json.loads(cfg.read_text())
            _ROOTS_CACHE[:] = [mt, [r for r in c.get('roots', []) if r],
                               sorted({os.path.realpath(x).rstrip('/') for x in c.get('extra_projects', []) if x}, key=len, reverse=True)]
    except (OSError, ValueError):
        pass
    return _ROOTS_CACHE[1]


def extra_projects():
    """「添加已有文件夹」加进来的项目（不在项目总文件夹里），长的在前（更具体的先认）"""
    if os.environ.get('AGENTBAR_PROJECT_ROOTS'):
        return []
    project_roots()
    return _ROOTS_CACHE[2] if len(_ROOTS_CACHE) > 2 else []


@functools.lru_cache(maxsize=8192)
def _real_dir(d):
    return os.path.realpath(d)


def _real(path):
    """解析软链接后的路径（只解析所在文件夹，按文件夹缓存：一次整理要查几万个文件）"""
    d, b = os.path.split(path.rstrip('/'))
    if not d:
        return path
    j = os.path.join(_real_dir(d), b)
    return _real_dir(j) if os.path.islink(j) else j   # 最后一段自己是软链接（工作目录就是 ~/obsidian 这种）


def project_of(path):
    """<项目总文件夹>/某项目/xx/yy.mp4 → <项目总文件夹>/某项目；在「添加已有文件夹」加进来的项目里 → 那个文件夹（更具体，先认）"""
    path = str(path or '')
    if not path:
        return None
    exs = extra_projects()
    if exs:
        real = _real(path)   # 加进来时存的是真实路径；记录里常是软链接路径（~/obsidian → 外置盘）
        for ex in exs:
            if path == ex or path.startswith(ex + '/') or real == ex or real.startswith(ex + '/'):
                return ex
    for root in project_roots():
        if path.startswith(root.rstrip('/') + '/'):
            name = path[len(root.rstrip('/')) + 1:].split('/', 1)[0]
            if name and not name.startswith('.') and os.path.splitext(name)[1] == '':
                return root.rstrip('/') + '/' + name
    return None


def note_file(files, path, kind, t):
    path = os.path.normpath(str(path).rstrip('/.,;:)】」'))
    if os.path.splitext(path)[1].lower() not in OUTPUT_EXT or '/node_modules/' in path or '/.git/' in path:
        return
    old = files.get(path)
    rank = {'write': 3, 'edit': 2, 'mention': 1}
    if not old or rank[kind] > rank[old[0]] or (rank[kind] == rank[old[0]] and t > old[1]):
        files[path] = [kind if not old or rank[kind] >= rank[old[0]] else old[0], max(t, old[1] if old else 0)]

SKIP_TYPES = (b'"type":"api-request-blob"', b'"type":"api-request-shape"', b'"type":"data-flow-records"',
              b'"type":"file-history-snapshot"', b'"type":"attachment"')
B64_RE = re.compile(rb'"[A-Za-z0-9+/=]{4000,}"')

CODEX_RE = re.compile(r'(^|[\s;&|/])codex(\s+[-\w=]+)*\s+exec\b')
AGY_RE = re.compile(r'(^|[\s;&|/])agy\b[^|;&\n]*\s(-p|--print|--prompt)\b')
GROK_RE = re.compile(r'(^|[\s;&|/])grok\b[^|;&\n]*\s(-p|--single)\b')   # Grok Build 后台模式
# Volvox 派活工具（taskmem 的 dispatch / dispatch_parallel）：返回里带派活编号 [rYYYYMMDD-HHMMSS-xxxx]，按编号查派活记录，子任务是确定的
DISPATCH_TOOL = re.compile(r'(^|__)dispatch(_parallel)?$')
RUN_ID_RE = re.compile(r'\b(r\d{8}-\d{6}-[0-9a-f]{4})\b')
RUN_STATUS = {'running': 'running', 'succeeded': 'completed', 'failed': 'failed', 'timeout': 'failed', 'cancelled': 'interrupted'}


def runtime_dir():
    return Path(os.environ['VOLVOX_RUNTIME']) if os.environ.get('VOLVOX_RUNTIME') else Path.home() / 'Library/Application Support/Volvox'


CHATCUT_SPAWN = re.compile(r'^mcp__chatcut_desktop__(submit_\w+|export|video_translation|isolate_voice|apply_script)$')


QUOTED_RE = re.compile(r'"((?:[^"\\]|\\.){8,})"|\'([^\']{8,})\'')


def agent_prompt(cmd):
    """从 `codex exec ... "提示词"` / `agy -p "提示词"` 里取出派给 Agent 的那句话（取不到返回空）。"""
    m = re.search(r'\s(?:-p|--print|--prompt|--single)\s+("(?:[^"\\]|\\.)*"|\'[^\']*\')', cmd)
    if m:
        text = m.group(1)[1:-1]
    else:
        tail = cmd.split(' exec ', 1)[-1] if ' exec ' in cmd else cmd
        found = [a or b for a, b in QUOTED_RE.findall(tail)]
        found = [f for f in found if not re.match(r'^[\w./~-]+$', f) and '=' not in f[:20]
                 and f == f.strip() and not re.search(r'\s-{1,2}\w', f) and not f.startswith('$')]
        text = max(found, key=len) if found else ''
    if '$' in text[:3]:
        return ''   # 提示词放在变量里，命令里看不到原文
    lines = [ln.strip() for ln in text.replace('\\n', '\n').split('\n') if ln.strip()]
    lines = [ln for ln in lines if not ln.startswith('共享任务')]
    return lines[0] if lines else ''


MSG_VER = 6   # 对话解析规则的版本：改了读法就 +1，缓存里的旧结果会重新解析

class ClaudeLog:
    """增量解析一个 Claude Code 会话（或子代理）日志。"""

    def __init__(self, path):
        self.path, self.offset, self.partial = path, 0, b''
        self.title = self.prompt = self.cwd = None
        self.t0 = self.t1 = None
        self.steps, self.spawns, self.pending = [], [], {}
        self.done = None   # 子代理：完成状态
        self.dirs, self.uses = {}, set()
        self.files = {}        # 碰过的产出文件：路径 → [write/edit/mention, 时间]
        self.memory_ids = []   # 这个对话开过 / 用过的共享任务编号（taskmem）
        self.rounds = []       # 每一轮：[开始时间, 你说的第一句（短）]，给任务页按轮分组用
        self.tokens = {}       # 日期 → token 数（输入 + 输出 + 写缓存；不算读缓存）
        self.seen_msgs = set()   # 操作过的文件夹 → [第一次, 最后一次]；命令里出现过的 codex / agy

    def update(self):
        try:
            size = self.path.stat().st_size
        except OSError:
            return self
        if size != self.offset and self.__dict__.get('_cold'):
            log_thaw(self)   # 收起来的对话又有新内容：先解开再接着读（步骤会被截短重排，收起来的内容按位置对不上了）
        if size < self.offset:
            self.__init__(self.path)
        if size == self.offset:
            return self
        for line in new_lines(self):
            head = line[:400]
            if any(k in head for k in SKIP_TYPES):
                continue   # API 原始请求备份等，对任务面板没用
            if len(line) > 50_000:
                line = B64_RE.sub(b'""', line)   # 截图的 base64 图片占了日志大半，先剥掉再解析
            try:
                self.feed(json.loads(line))
            except (ValueError, TypeError, AttributeError, KeyError):
                pass
        return self

    def add(self, step):
        self.steps.append(step)
        if len(self.steps) > MAX_STEPS + 100:
            self.steps = self.steps[-MAX_STEPS:]

    def feed(self, d):
        typ, t = d.get('type'), ts(d.get('timestamp'))
        if t:
            self.t0 = self.t0 or t
            self.t1 = t
        self.cwd = d.get('cwd') or self.cwd
        if typ == 'ai-title':
            self.title = d.get('aiTitle') or self.title
            return
        msg = d.get('message') or {}
        content = msg.get('content')
        if typ == 'user':
            if d.get('isMeta'):
                return
            items = [{'type': 'text', 'text': content}] if isinstance(content, str) else (content or [])
            for c in items:
                if not isinstance(c, dict):
                    continue
                if c.get('type') == 'tool_result':
                    step = self.pending.pop(c.get('tool_use_id'), None)
                    if step and str(step.get('tool', '')).endswith('task_open'):
                        m = MEM_ID_RE.search(result_text(c.get('content')))
                        if m:
                            self.remember(m.group(1))
                    if step:
                        step['result'] = clip(result_text(c.get('content')), 500)
                        step['error'] = bool(c.get('is_error'))
                        tur = d.get('toolUseResult')
                        sp = step.get('spawn')
                        if sp:
                            sp['done'], sp['error'] = True, bool(c.get('is_error'))
                            sp['result_text'] = short(result_text(c.get('content')), 200)
                            if sp.get('agent') == 'volvox':   # 派活工具：记下派活编号（几家比稿时有好几个）
                                sp['runs'] = list(dict.fromkeys(RUN_ID_RE.findall(result_text(c.get('content')))))
                            sp['step'] = dict(step)   # ChatCut 子任务的那一步单独留一份
                        if sp and isinstance(tur, dict) and tur.get('agentId'):
                            sp['agentId'] = tur['agentId']
                            sp['status'] = tur.get('status')
                        elif sp and sp.get('agent') == 'claude-sub':
                            m = re.search(r'agentId:\s*([a-z0-9]{8,})', result_text(c.get('content')))
                            if m:   # 后台派出：返回的是「已在后台启动」，编号写在文字里
                                sp['agentId'], sp['background'] = m.group(1), True
                elif c.get('type') == 'text':
                    self.read_notification(c.get('text') or '')
                    text = strip_reminders(c.get('text'))
                    if is_noise(text):
                        continue
                    self.prompt = self.prompt or user_words(text)
                    if t and getattr(self, 'rounds', None) is not None:
                        self.rounds.append([t, short(user_words(text), 60)])
                    for m in MEM_ID_RE.finditer(text):
                        self.remember(m.group(1))
                    self.add({'t': t, 'kind': 'user', 'text': short(user_words(text), 160), 'detail': clip(text)})
        elif typ == 'assistant':
            usage, mid = msg.get('usage') or {}, msg.get('id')
            if usage and t and mid and mid not in getattr(self, 'seen_msgs', set()):
                if not hasattr(self, 'tokens'):
                    self.tokens, self.seen_msgs = {}, set()
                self.seen_msgs.add(mid)
                day = datetime.fromtimestamp(t).strftime('%Y-%m-%d')
                self.tokens[day] = self.tokens.get(day, 0) + sum(int(usage.get(k) or 0) for k in (
                    'input_tokens', 'output_tokens', 'cache_creation_input_tokens'))
            for c in content or []:
                if not isinstance(c, dict):
                    continue
                if c.get('type') == 'text' and c.get('text', '').strip():
                    self.add({'t': t, 'kind': 'say', 'text': short(c['text'], 160), 'detail': clip(c['text'])})
                elif c.get('type') == 'tool_use':
                    name, inp = c.get('name', ''), c.get('input') or {}
                    self.touch(name, inp, t)
                    if name.endswith(('task_read', 'task_write')) and inp.get('task_id'):
                        self.remember(str(inp['task_id']))
                    step = {'t': t, 'kind': 'tool', 'tool': name, 'text': claude_desc(name, inp),
                            'detail': claude_detail(name, inp)}
                    sp = self.spawn_of(name, inp, t, c.get('id'))
                    if sp:
                        step['kind'], step['spawn'] = 'spawn', sp
                        self.spawns.append(sp)
                    self.pending[c.get('id')] = step
                    self.add(step)
        elif typ == 'system' and d.get('subtype') == 'turn_duration':
            self.add({'t': t, 'kind': 'mark', 'text': '本轮结束'})

    def read_notification(self, text):
        """后台跑完时 Claude 会收到 <task-notification>：用它判断派出去的活成功还是失败。"""
        if '<task-notification' not in text:
            return
        for block in re.findall(r'<task-notification>(.*?)</task-notification>', text, re.S):
            tid = re.search(r'<tool-use-id>(\S+?)</tool-use-id>', block)
            st = re.search(r'<status>(\w+)</status>', block)
            if not tid or not st:
                continue
            sp = next((x for x in self.spawns if x.get('tool_id') == tid.group(1)), None)
            if not sp:
                continue
            sp['bg_status'] = st.group(1)
            out = re.search(r'<output-file>(.+?)</output-file>', block)
            if out:
                sp['output_file'] = out.group(1).strip()

    @property
    def total_tokens(self):
        return sum((getattr(self, 'tokens', None) or {}).values())

    def remember(self, tid):
        if tid and tid not in self.memory_ids:
            self.memory_ids.append(tid)

    def touch(self, name, inp, t):
        """记下这一步碰过的文件夹，用来认领由脚本 / 循环批量启动的 Codex、agy 会话。"""
        if not t:
            return
        paths = []
        if name == 'Bash':
            cmd = str(inp.get('command', ''))
            if re.search(r'codex', cmd):
                self.uses.add('codex')
            if re.search(r'(^|[\s/;&|])agy\b', cmd):
                self.uses.add('agy')
            paths = PATH_RE.findall(cmd.replace('~/', str(HOME) + '/'))
            d = command_dir(cmd, None)
            if d:
                paths.append(d)
            for fp in paths[:40]:
                note_file(self.__dict__.setdefault('files', {}), fp, 'mention', t)
            for fp in redir_paths(cmd) + cmd_out_paths(cmd):   # printf … > 文件 / tee 文件 / ffmpeg … 输出文件：命令行写出来的也算它的产出
                if not fp.startswith('/'):
                    base = d or getattr(self, 'cwd', None)
                    if not base:
                        continue
                    fp = os.path.join(base, fp)
                note_file(self.__dict__.setdefault('files', {}), fp, 'write', t)
        elif inp.get('file_path') or inp.get('notebook_path'):
            fp = str(inp.get('file_path') or inp.get('notebook_path'))
            paths = [fp]
            if name in ('Write', 'Edit', 'MultiEdit', 'NotebookEdit'):
                note_file(self.__dict__.setdefault('files', {}), fp, 'write' if name == 'Write' else 'edit', t)
        for p in paths[:20]:
            p = os.path.normpath(p.rstrip('/'))
            for _ in range(4):   # 自己和往上三层
                if len(p) < 12:
                    break
                span = self.dirs.setdefault(p, [t, t])
                span[1] = max(span[1], t)
                p = os.path.dirname(p)

    def spawn_of(self, name, inp, t, tool_id):
        if name in ('Agent', 'Task'):
            return {'agent': 'claude-sub', 't': t, 'tool_id': tool_id, 'title': inp.get('description') or '子代理',
                    'prompt': inp.get('prompt', ''), 'subtype': inp.get('subagent_type')}
        if name == 'Bash':
            cmd = str(inp.get('command', ''))
            bare = bare_command(cmd)
            if re.search(r'\s--(help|version)\b|\bmcp\s+(add|list|remove)|\blogin\b', bare):
                return None   # 查帮助、配工具，不是派活
            full = expand_vars(cmd)
            if CODEX_RE.search(bare) and 'pgrep' not in bare and 'pkill' not in bare:
                said = agent_prompt(cmd)
                return {'agent': 'codex', 't': t, 'tool_id': tool_id, 'dir': command_dir(full, self.cwd),
                        'title': short(said, 60) if said else (inp.get('description') or 'Codex 任务'), 'prompt': cmd}
            if AGY_RE.search(bare.replace('""', '"x"')) and not re.search(r'\s(-p|--print|--prompt)\s+[\'"]?/', cmd):   # /usage 这类斜杠命令不开新对话
                said = agent_prompt(cmd)
                return {'agent': 'gemini', 't': t, 'tool_id': tool_id, 'dir': command_dir(full, self.cwd),
                        'title': short(said, 60) if said else (inp.get('description') or 'Gemini 任务'), 'prompt': cmd}
            if GROK_RE.search(bare.replace('""', '"x"')) and 'pgrep' not in bare:
                said = agent_prompt(cmd)
                return {'agent': 'grokbuild', 't': t, 'tool_id': tool_id, 'dir': command_dir(full, self.cwd),
                        'title': short(said, 60) if said else (inp.get('description') or 'Grok Build 任务'), 'prompt': cmd}
        if DISPATCH_TOOL.search(name) and 'taskmem' in name:
            return {'agent': 'volvox', 't': t, 'tool_id': tool_id, 'title': short(str(inp.get('prompt') or '派活'), 60),
                    'prompt': str(inp.get('prompt') or ''), 'to': inp.get('agent') or inp.get('agents') or ''}
        if CHATCUT_SPAWN.match(name):
            return {'agent': 'chatcut', 't': t, 'tool_id': tool_id, 'title': claude_desc(name, inp),
                    'prompt': json.dumps(inp, ensure_ascii=False, indent=1)}
        return None


# ---------------------------------------------------------------- Codex
CMD_RE = re.compile(r'cmd\s*:\s*"((?:[^"\\]|\\.)*)"')
def redir_paths(cmd):
    """命令里 > 文件 / tee 文件 写出的路径。先展开命令里自己赋值的变量和 $HOME；
    还带着 $ 或反引号的（$TMPDIR 这类只有那台机器那次会话才知道的值）不算——
    以前会被当成相对路径拼到项目文件夹上，产出里出现一个「Agent面板/$TMPDIR/x.txt」，点开打不开（12-06 用户报的）。"""
    out = []
    for m in REDIR_RE.finditer(expand_vars(cmd)):
        fp = m.group(2) or m.group(3)
        if '$' in fp or '`' in fp:
            continue
        out.append(os.path.expanduser(fp))
    return out


def cmd_out_paths(cmd):
    """命令行工具自己写出的文件：ffmpeg 的最后一个参数、-o / --output 后面的文件。
    12-08 用户在产出库里找不到 ffmpeg 合成的 MP4（不是 > 重定向写的，以前只认重定向）。"""
    out = []
    for seg in re.split(r'&&|\|\||[;\n]|\|(?![^"\']*["\'])', expand_vars(cmd)):
        if re.search(r'(^|[\s/])ffmpeg\s', seg + ' '):
            try:
                toks = shlex.split(seg)
            except ValueError:
                toks = []
            if len(toks) > 2 and not toks[-1].startswith('-') and toks[-2] not in ('-i', '-f'):
                out.append(toks[-1])
        for m in OUT_FLAG_RE.finditer(seg):
            out.append(m.group(2) or m.group(3))
    return [os.path.expanduser(fp) for fp in out if fp and '$' not in fp and '`' not in fp]


OUT_FLAG_RE = re.compile(r'(?:^|\s)(?:-o|--output|--out)(?:\s+|=)(?:([\'"])([^\'"\n]+?)\1|([^\s\'";|&<>()]+))')
REDIR_RE = re.compile(r'(?:(?<![<>&\d])>>?|\btee\s+(?:-a\s+)?)\s*(?:([\'"])([^\'"\n]+?\.[A-Za-z0-9]{1,6})\1|([^\s\'";|&<>()]+\.[A-Za-z0-9]{1,6}))')
PATCH_RE = re.compile(r'\*\*\* (?:Update|Add) File: (\S+)')


def codex_desc(p):
    name, raw = p.get('name', ''), str(p.get('input') or p.get('arguments') or '')
    if name == 'request_user_input_async':
        return '问你一个选择题'
    if name == 'sleep':
        return '等一会儿'
    m = PATCH_RE.search(raw)
    if name == 'apply_patch' or m:
        return '改 ' + Path(m.group(1)).name if m else '改文件'
    m = CMD_RE.search(raw)
    if m:
        try:
            cmd = json.loads('"' + m.group(1) + '"')
        except ValueError:
            cmd = m.group(1)
        return short('跑命令 ' + cmd, 80)
    try:
        args = json.loads(raw)
        if isinstance(args, dict) and args.get('cmd'):
            cmd = args['cmd'] if isinstance(args['cmd'], str) else ' '.join(args['cmd'])
            return short('跑命令 ' + cmd, 80)
    except ValueError:
        pass
    # Codex 常在一段脚本里调 tools.xxx(...)：读出真正调用的工具和第一个参数
    calls = re.findall(r'tools\.(\w+)\(\s*\{?\s*(?:\w+\s*:\s*)?["\'`]?([^"\'`,}\)]{0,60})', raw)
    if calls:
        tool, arg = calls[0]
        label = {'view_image': '看图 ', 'exec_command': '跑命令 ', 'request_user_input_async': '问你 ', 'write_stdin': '输入 ', 'web_search': '搜网页 ',
                 'apply_patch': '改文件 '}.get(tool, '调用 ' + tool + ' ')
        more = f'（共 {len(calls)} 个调用）' if len(calls) > 1 else ''
        return short(label + (Path(arg).name if tool == 'view_image' else arg) + more, 80)
    return '等命令跑完' if name == 'wait' else ('调用 ' + name if name else '工具调用')


class CodexLog:
    def __init__(self, path):
        self.path, self.offset, self.partial = path, 0, b''
        self.id = self.cwd = self.originator = self.prompt = None
        self.t0 = self.t1 = None
        self.steps, self.pending = [], {}
        self.state = None

    update = ClaudeLog.update
    add = ClaudeLog.add
    total_tokens = ClaudeLog.total_tokens

    def feed(self, d):
        t = ts(d.get('timestamp'))
        if t:
            self.t0 = self.t0 or t
            self.t1 = t
        p = d.get('payload') or {}
        typ = d.get('type')
        if typ == 'session_meta':
            sid = str(p.get('id') or '')
            self.id = sid if re.fullmatch(r'[\w-]{8,80}', sid) else self.id   # 只认正常格式的会话编号（日志里的异常字段不进页面）
            self.cwd = p.get('cwd')
            self.originator = p.get('originator') or p.get('source')
            self.t0 = ts(p.get('timestamp')) or self.t0
            return
        if typ == 'response_item':
            pt = p.get('type')
            if pt == 'message':
                text = '\n'.join(c.get('text', '') for c in p.get('content') or [] if isinstance(c, dict))
                if p.get('role') == 'user':
                    if is_noise(text):
                        return
                    self.prompt = self.prompt or user_words(text)
                    self.add({'t': t, 'kind': 'user', 'text': short(user_words(text), 160), 'detail': clip(text)})
                elif p.get('role') == 'assistant' and text.strip():
                    self.add({'t': t, 'kind': 'say', 'text': short(text, 160), 'detail': clip(text)})
            elif pt in ('custom_tool_call', 'function_call'):
                raw_in = str(p.get('input') or p.get('arguments') or '')
                for fp in PATCH_RE.findall(raw_in):
                    note_file(self.__dict__.setdefault('files', {}), fp if fp.startswith('/') else os.path.join(self.cwd or '/', fp), 'edit', t or 0)
                for fp in redir_paths(raw_in):   # 用命令行写的文件（printf … > 文件、tee 文件）也算它的产出
                    note_file(self.__dict__.setdefault('files', {}), fp if fp.startswith('/') else os.path.join(self.cwd or '/', fp), 'write', t or 0)
                step = {'t': t, 'kind': 'tool', 'tool': p.get('name'), 'text': codex_desc(p),
                        'detail': clip(p.get('input') or p.get('arguments'))}
                self.pending[p.get('call_id')] = step
                self.add(step)
            elif pt in ('custom_tool_call_output', 'function_call_output'):
                step = self.pending.pop(p.get('call_id'), None)
                if step:
                    out = p.get('output')
                    if isinstance(out, list):   # [{"type": "input_text", "text": ...}] → 只要文字
                        out = '\n'.join(str(o.get('text', '')) for o in out if isinstance(o, dict)) or json.dumps(out, ensure_ascii=False)
                    step['result'] = clip(out if isinstance(out, str) else json.dumps(out, ensure_ascii=False), 500)
        elif typ == 'event_msg':
            pt = p.get('type')
            it = p.get('item') or {} if pt == 'item_completed' else {}
            if it.get('type') == 'Extension' and it.get('kind') == 'image_gen.generation' and str(it.get('savedPath') or '').startswith('/'):
                note_file(self.__dict__.setdefault('files', {}), it['savedPath'], 'write', t or 0)   # 它自己生成的图
            if pt == 'token_count' and t:
                u = ((p.get('info') or {}).get('last_token_usage')) or {}
                n = int(u.get('input_tokens') or 0) - int(u.get('cached_input_tokens') or 0) + int(u.get('output_tokens') or 0)
                if n > 0:
                    if not hasattr(self, 'tokens'):
                        self.tokens = {}
                    day = datetime.fromtimestamp(t).strftime('%Y-%m-%d')
                    self.tokens[day] = self.tokens.get(day, 0) + n
            if pt == 'task_started':
                self.state = 'running'
            elif pt == 'task_complete':
                self.state = 'completed'
                self.add({'t': t, 'kind': 'mark', 'text': '本轮结束'})
            elif pt == 'turn_aborted':
                self.state = 'interrupted'
                self.add({'t': t, 'kind': 'mark', 'text': '被中断'})
            elif pt == 'error':
                self.state = 'failed'
                self.add({'t': t, 'kind': 'mark', 'text': '出错：' + short(p.get('message'), 100), 'error': True})


# ---------------------------------------------------------------- Gemini (agy)
def _varint(b, i):
    shift = res = 0
    while True:
        if i >= len(b):
            raise ValueError
        x = b[i]
        i += 1
        res |= (x & 0x7f) << shift
        if not x & 0x80:
            return res, i
        shift += 7
        if shift > 63:
            raise ValueError


def _pb(b):
    i, out = 0, []
    while i < len(b):
        key, i = _varint(b, i)
        fn, wt = key >> 3, key & 7
        if fn == 0:
            raise ValueError
        if wt == 0:
            v, i = _varint(b, i)
        elif wt == 1:
            v, i = b[i:i + 8], i + 8
        elif wt == 2:
            n, i = _varint(b, i)
            v, i = b[i:i + n], i + n
            if i > len(b):
                raise ValueError
        elif wt == 5:
            v, i = b[i:i + 4], i + 4
        else:
            raise ValueError
        out.append((fn, wt, v))
    return out


def _walk(b, strings, nums, depth=0):
    """agy 步骤是 protobuf：按顺序收集里面的文字和数字（不需要 .proto 定义）。
    用 memoryview 切：一步几十 MB 时，以前每往里走一层都整块复制一遍，读完 Gemini 的大对话后台内存涨到 1GB 多还不还给系统。"""
    try:
        fields = _pb(b if isinstance(b, memoryview) else memoryview(b))
    except (ValueError, IndexError):
        return False
    for _, wt, v in fields:
        if wt == 0:
            nums.append(v)
        elif wt == 2:
            try:
                s = str(v, 'utf-8')
                if s and not re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f]', s):
                    strings.append(s)
                    continue
            except UnicodeDecodeError:
                pass
            if depth < 10:
                _walk(v, strings, nums, depth + 1)
    return True


def agy_desc(name, args):
    try:
        a = json.loads(args) if args else {}
    except ValueError:
        a = {}
    path = a.get('Path') or a.get('TargetFile') or a.get('AbsolutePath') or a.get('File') or ''
    if 'read' in name or 'view' in name:
        return '读 ' + Path(path).name if path else '读文件'
    if 'write' in name or 'edit' in name or 'replace' in name:
        return '写 ' + Path(path).name if path else '改文件'
    if 'command' in name:
        return short('跑命令 ' + str(a.get('CommandLine') or a.get('Command') or ''), 80)
    if 'search' in name or 'grep' in name or 'find' in name:
        return short('搜索 ' + str(a.get('Query') or a.get('Pattern') or a.get('SearchPath') or ''), 80)
    return '调用 ' + name


AGY_VER = 2   # 读法改了就加 1：缓存里的旧对象会重读（2 = 「你说」改成和对话页同样的读法）


def _blob_varint(f):
    v = shift = 0
    while True:
        c = f.read(1)
        if not c or shift > 63:
            raise ValueError
        v |= (c[0] & 0x7f) << shift
        shift += 7
        if not c[0] & 0x80:
            return v


def _blob_fields(f, end):
    """从当前位置读到 end：每个字段给 (编号, 类型, 值)；长度字段只给 (起点, 长度)、内容跳过不读"""
    out = []
    while f.tell() < end:
        key = _blob_varint(f)
        fn, wt = key >> 3, key & 7
        if fn == 0:
            raise ValueError
        if wt == 0:
            v = _blob_varint(f)
        elif wt == 1 or wt == 5:
            f.seek(8 if wt == 1 else 4, os.SEEK_CUR)
            v = None
        elif wt == 2:
            n = _blob_varint(f)
            v = (f.tell(), n)
            if v[0] + n > end:
                raise ValueError
            f.seek(v[0] + n)
        else:
            raise ValueError
        out.append((fn, wt, v))
    return out


def _pb_usage_blob(c, rowid):
    """gen_metadata 里特别大的一行：只读出第 1 个字段里的「用量」(4) 和「模型」(21)，返回和 _pb 一样的 (编号, 类型, 字节)"""
    with c.blobopen('gen_metadata', 'data', rowid, readonly=True) as f:
        top = [v for fn, wt, v in _blob_fields(f, len(f)) if fn == 1 and wt == 2]
        if not top:
            return []
        s, n = top[-1]
        f.seek(s)
        out = []
        for fn, wt, v in _blob_fields(f, s + n):
            if wt == 2 and fn in (4, 21) and v[1] < 100_000:
                f.seek(v[0])
                out.append((fn, wt, f.read(v[1])))
        return out


def agy_tail(path, limit, where=''):
    """Gemini 对话库里最后 limit 步，按先后一行一行给（以前一次 fetchall 600 步：356MB 的对话一下多占 400 多 MB）。
    读完才关库；出错（比如 Gemini 正在写、锁住超时）照样抛 sqlite3.Error，调用的地方别拿读了一半的结果覆盖旧的。"""
    with closing(sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=1)) as c:
        w = ' where ' + where if where else ''
        lo = c.execute(f'select idx from steps{w} order by idx desc limit 1 offset ?', (limit - 1,)).fetchone()
        q = f'select idx, step_type, step_payload from steps{w}'
        if lo:
            q += (' and ' if where else ' where ') + 'idx >= ?'
        yield from c.execute(q + ' order by idx', (lo[0],) if lo else ())


class AgyConv:
    def __init__(self, cid):
        self.cid = cid
        self.path = AGY_DIR / 'conversations' / (cid + '.db')
        self.sig, self.steps = None, []
        self.tokens, self.model = 0, ''
        self.files = {}   # 它写过 / 改过的文件（对话里显示成文件按钮、进产出库）

    def read_usage(self, c):
        total, model = 0, ''
        try:
            sizes = c.execute('select rowid, length(data) from gen_metadata').fetchall()
        except sqlite3.Error:
            sizes = None
        for rowid, n in (sizes if sizes is not None else [(None, 0)]):
            try:
                if rowid is not None and (n or 0) > 2_000_000 and hasattr(c, 'blobopen'):
                    body = _pb_usage_blob(c, rowid)   # 一行一两百 MB（里面塞了整段上下文）：跳着读，只取用量和模型
                else:
                    rows = (c.execute('select data from gen_metadata where rowid = ?', (rowid,)).fetchall() if rowid is not None
                            else c.execute('select data from gen_metadata').fetchall())
                    body = []
                    for (data,) in rows:
                        top = dict((fn, v) for fn, wt, v in _pb(bytes(data or b'')) if wt == 2)
                        body += _pb(top.get(1, b''))
            except sqlite3.Error:
                return   # 库正忙 / 读一半出错：用量保持上次的，不拿一半的数覆盖
            except (ValueError, IndexError, TypeError):
                continue
            for fn, wt, v in body:
                if fn == 4 and wt == 2:
                    u = {f: x for f, w, x in _pb(v) if w == 0}
                    total += u.get(2, 0) + u.get(3, 0) + u.get(9, 0)
                elif fn == 21 and wt == 2:
                    try:
                        model = v.decode('utf-8')
                    except UnicodeDecodeError:
                        pass
        self.tokens, self.model = total, model

    def update(self):
        try:
            sig = tuple((p.stat().st_mtime, p.stat().st_size) for p in
                        (self.path, Path(str(self.path) + '-wal')) if p.exists())
        except OSError:
            return self
        if sig == self.sig and hasattr(self, 'files') and getattr(self, 'ver', 0) == AGY_VER:   # 旧缓存 / 旧读法：重读一遍
            return self
        if time.time() < self.__dict__.get('_retry_t', 0):
            return self   # 刚读失败过：过一分钟再试（库坏了也不会每 8 秒重读一遍）
        self.files = getattr(self, 'files', {})
        try:
            with closing(sqlite3.connect(f'file:{self.path}?mode=ro', uri=True, timeout=1)) as c:
                self.read_usage(c)
        except sqlite3.Error:
            self._retry_t = time.time() + 60
            return self
        steps, last_t = [], None
        files = {}
        err = []

        def rows():
            try:
                yield from agy_tail(self.path, MAX_STEPS)
            except sqlite3.Error as e:
                err.append(e)
        for idx, typ, payload in rows():
            if not isinstance(payload, (bytes, bytearray)):
                continue
            strings, nums = [], []
            _walk(bytes(payload), strings, nums)
            t = next((n for n in nums if 1.6e9 < n < 2.2e9), None) or last_t
            last_t = t
            k = next((i for i, s in enumerate(strings) if s.startswith('call_')), None)
            if k is not None and k + 1 < len(strings):
                name = strings[k + 1]
                args = strings[k + 2] if k + 2 < len(strings) and strings[k + 2].lstrip().startswith('{') else ''
                if re.search(r'write|edit|replace|create', name, re.I):
                    try:
                        a = json.loads(args) if args else {}
                    except ValueError:
                        a = {}
                    fp = a.get('Path') or a.get('TargetFile') or a.get('AbsolutePath') or a.get('File') if isinstance(a, dict) else None
                    if isinstance(fp, str) and fp.startswith('/'):
                        note_file(files, fp, 'write' if 'write' in name.lower() or 'create' in name.lower() else 'edit', t or 0)
                steps.append({'t': t, 'kind': 'tool', 'tool': name, 'text': agy_desc(name, args), 'detail': clip(args)})
                continue
            if typ == 14:
                # 你说的话：跟在一个 32 位编号后面（和对话页的读法一致）。以前取最长的字符串，常常取到 file:// 开头的一长串编码路径
                k = next((i for i, x in enumerate(strings) if re.fullmatch(r'[0-9a-f]{32}', x)), None)
                text = strings[k + 1] if k is not None and k + 1 < len(strings) else ''
                if not text or is_noise(text) or text.startswith('file://'):
                    continue
                steps.append({'t': t, 'kind': 'user', 'text': short(text, 160), 'detail': clip(text)})
                continue
            texts = [s for s in strings if len(s) > 12 and not re.fullmatch(r'[\w\-]{20,}', s) and not s.startswith(('file://', '{'))]
            if not texts:
                continue
            text = max(texts, key=len)
            steps.append({'t': t, 'kind': 'say', 'text': short(text, 160), 'detail': clip(text)})
        if err:   # 读到一半出错：旧的步骤留着，过一分钟再读（签名不改，下次还会重读）
            self._retry_t = time.time() + 60
            return self
        self.sig, self.ver = sig, AGY_VER
        self.files = files
        self.steps = steps
        return self


def agy_index():
    db = AGY_DIR / 'conversation_summaries.db'
    if not db.exists():
        return []
    try:
        with closing(sqlite3.connect(f'file:{db}?mode=ro', uri=True, timeout=1)) as c:
            rows = c.execute('select conversation_id, title, preview, step_count, last_modified_time, status, '
                             'killed, workspace_uris, last_user_input_time from conversation_summaries '
                             'where nesting_depth=0 order by last_modified_time desc limit 300').fetchall()
    except sqlite3.Error:
        return []
    out = []
    for cid, title, preview, steps, modified, status, killed, uris, started in rows:
        folder = ''
        try:
            from urllib.parse import unquote, urlsplit
            folder = os.path.normpath(unquote(urlsplit(json.loads(uris)[0]).path))
        except (ValueError, IndexError, TypeError):
            pass
        st = ('interrupted' if killed else 'running' if 'RUNNING' in (status or '')
              else 'completed' if 'IDLE' in (status or '') else 'idle')
        out.append({'cid': cid, 'title': user_words(title) or short(user_words(preview), 60), 'prompt': user_words(preview), 'steps_n': steps,
                    't0': ts(started) or ts(modified), 't1': ts(modified), 'dir': folder, 'status': st})
    return out


# ---------------------------------------------------------------- Grok Bot
def _grok_name(f):
    s = f.stem.upper()
    try:
        return __import__('base64').b32decode(s + '=' * (-len(s) % 8)).decode()
    except (ValueError, UnicodeDecodeError):
        return ''


def _agent_ref(v):
    """toAgent / fromAgent 存成了 Python 字典的字符串，取出 id 和名字。"""
    if isinstance(v, dict):
        return v.get('id'), v.get('name')
    m = re.search(r"'id':\s*'([^']+)'.*?'name':\s*'([^']*)'", str(v or ''))
    return (m.group(1), m.group(2)) if m else (None, None)


class GrokData:
    """读 Grok Bot 本地缓存：bot 名单（roster）+ 每个 bot 最近的对话记录（transcript.replicas）。"""

    def __init__(self):
        self.sig, self.rows, self.replicas = None, [], {}

    def update(self):
        folder = GROK_DIR / 'sand-client-persistence'
        try:
            files = [f for f in folder.glob('*.blob')]
            sig = tuple(sorted((f.name, f.stat().st_mtime) for f in files))
        except OSError:
            return self
        if sig == self.sig:
            return self
        self.sig, self.rows, self.replicas = sig, [], {}
        for f in files:
            name = _grok_name(f)
            try:
                if name.endswith('.roster.last-roster'):
                    self.rows = json.loads(f.read_text()).get('value', {}).get('rows') or []
                elif '.transcript.replicas.' in name:
                    self.replicas[name.rsplit('.', 1)[-1]] = json.loads(f.read_text()).get('value', {}).get('entries') or []
            except (OSError, ValueError):
                continue
        return self

    def steps(self, aid):
        """一个 bot 的每一步；同时找出它派活给了哪些 bot、建了哪些定时任务。"""
        steps, sent_to, autos = [], {}, {}
        for e in sorted(self.replicas.get(aid) or [], key=lambda e: int(e.get('seq') or 0)):
            t = ts(int(e.get('timestampMs') or 0))
            kind = e.get('kind')
            if kind == 'send-message':
                text = (e.get('message') or {}).get('content', '')
                steps.append({'t': t, 'kind': 'say', 'text': short(text, 160), 'detail': clip(text)})
            elif kind == 'message':
                text = e.get('content', '')
                to_id, to_name = _agent_ref(e.get('toAgent'))
                from_id, from_name = _agent_ref(e.get('fromAgent'))
                if to_id:
                    sent_to.setdefault(to_id, {'name': to_name, 't0': t, 't1': t})['t1'] = t
                    steps.append({'t': t, 'kind': 'spawn', 'text': short(f'派给 {to_name}：{text}', 160), 'detail': clip(text)})
                elif from_id:
                    steps.append({'t': t, 'kind': 'user', 'text': short(f'{from_name} 回报：{text}', 160), 'detail': clip(text)})
                elif e.get('role') == 'user':
                    steps.append({'t': t, 'kind': 'user', 'text': short(text, 160), 'detail': clip(text)})
                else:
                    steps.append({'t': t, 'kind': 'say', 'text': short(text, 160), 'detail': clip(text)})
            elif kind == 'user-attachment':
                steps.append({'t': t, 'kind': 'user', 'text': '发了附件 ' + str(e.get('file_name', ''))})
            elif kind == 'event':
                ev = e.get('event') or {}
                if ev.get('type') == 'automation-changed':
                    act = {'created': '创建', 'updated': '修改', 'deleted': '删除'}.get(ev.get('action'), ev.get('action'))
                    name = ev.get('automationName') or ev.get('automationId')
                    a = autos.setdefault(ev.get('automationId'), {'name': name, 'steps': [], 't0': t})
                    step = {'t': t, 'kind': 'tool', 'text': f'{act}定时任务「{name}」'}
                    a['steps'].append(step)
                    a['t1'], a['deleted'] = t, ev.get('action') == 'deleted'
                    steps.append(step)
                else:
                    steps.append({'t': t, 'kind': 'mark', 'text': '事件：' + short(json.dumps(ev, ensure_ascii=False), 100)})
        return steps, sent_to, autos


# ---------------------------------------------------------------- 归类
# 按内容主题归（大任务大多是多个 Agent 一起干的，按 Agent 分不开；很多对话都开在主目录，按文件夹也分不开）
# 规则按顺序匹配：先看文件夹，再看标题；你在面板里手动改过的优先（存在 categories.json）
CATEGORIES = [
    ('work', '💼 工作', r'english-exam|续报|竞品|教研', r'教研|竞品|英语|看板|51TALK|猿辅导|学而思|试卷|校考'),
    ('social', '📣 社媒运营', r'小红书|xhs', r'小红书|推文|Twitter|涨粉|X 账号|头像|avatar'),
    ('content', '🎬 内容创作', r'课程视频创建|抖音|-ep(/|$)|flow-video|最长的一秒|opus\d+|ChatCut', r'抖音|视频|选题|科普|人文|Flow|角色|封面|配乐|审片|剧本|教程|最长的一秒|主页背景|演示文稿|presentation|PPT|稿'),
    ('tools', '🛠 工具与本机', r'Agent面板|T10Desk|Volvox', r'Agent|额度|插件|存储|恢复|会话|对话记录|图片内容识别|github|artifact|网站|审美|面板|测试|语音|voice'),
    ('life', '🎵 生活杂事', r'', r'歌|生日|下载|音乐|电影'),
]
CATEGORY_NAMES = {k: n for k, n, _, _ in CATEGORIES}
CATEGORY_NAMES['other'] = '📦 其他'


# ---------------------------------------------------------------- Grok Build（xAI 命令行）
GROKB_DIR = HOME / '.grok/sessions'
GROK_CTX = {'grok-4.7': 256000, 'grok-4.7-build': 256000, 'grok-4.7-build-fast': 256000}


def grokb_desc(name, inp):
    """Grok Build 一步工具调用 → 一句人话"""
    inp = inp if isinstance(inp, dict) else {}
    fp = inp.get('file_path') or inp.get('path') or inp.get('target_file')
    if name in ('search_replace', 'write', 'edit_file', 'write_file'):
        return f'改 {os.path.basename(str(fp))}' if fp else '改文件'
    if name in ('read_file',):
        return f'读 {os.path.basename(str(fp))}' if fp else '读文件'
    if name == 'run_terminal_command':
        return '跑命令：' + short(inp.get('description') or inp.get('command') or '', 60)
    if name in ('grep', 'list_dir', 'glob'):
        return ('搜 ' if name == 'grep' else '看目录 ') + short(inp.get('pattern') or inp.get('query') or fp or '', 40)
    if name == 'spawn_subagent':
        return '派子代理：' + short(inp.get('description') or inp.get('prompt') or '', 60)
    if '__' in str(name):
        return '用工具 ' + str(name).replace('__', ' · ')
    return str(name)


class GrokBuildLog:
    """一段 Grok Build 对话：读 <会话>/updates.jsonl（每条带时间）+ summary.json + usage.json"""
    def __init__(self, folder):
        self.folder = folder
        self.path = folder / 'updates.jsonl'
        self.offset, self.partial = 0, b''
        self.id = folder.name
        self.cwd = self.prompt = None
        self.kind = 'interactive'
        self.t0 = self.t1 = None
        self.steps, self.pending = [], {}
        self.state = None
        self.ctx = None
        self._say = None    # 正在拼的那段回复（回复是一小段一小段来的）
        self._user = None
        try:
            sm = json.loads((folder / 'summary.json').read_text())
            self.cwd = (sm.get('info') or {}).get('cwd')
            self.kind = sm.get('session_kind') or 'interactive'
            self.model = sm.get('current_model_id')
        except (OSError, ValueError):
            self.model = None

    add = ClaudeLog.add

    def update(self):
        try:
            size = self.path.stat().st_size
        except OSError:
            return
        if size < self.offset:
            self.__init__(self.folder)
        if size == self.offset:
            return
        for raw in new_lines(self):
            if not raw.strip():
                continue
            try:
                self.feed(json.loads(raw))
            except ValueError:
                continue

    @property
    def total_tokens(self):
        try:
            u = json.loads((self.folder / 'usage.json').read_text())
            return int((u.get('session') or {}).get('totalTokens') or 0)
        except (OSError, ValueError):
            return 0

    def tokens_by_day(self):
        out = {}
        try:
            u = json.loads((self.folder / 'usage.json').read_text())
        except (OSError, ValueError):
            return out
        for tr in u.get('turns') or []:
            t = ts(tr.get('endedAt'))
            if t:
                day = datetime.fromtimestamp(t).strftime('%Y-%m-%d')
                out[day] = out.get(day, 0) + int(tr.get('totalTokens') or 0)
        return out

    def feed(self, d):
        t = d.get('timestamp')
        try:
            t = float(t) if t else None
        except (TypeError, ValueError):
            t = None
        if t:
            self.t0 = self.t0 or t
            self.t1 = t
        u = (d.get('params') or {}).get('update') or {}
        kind = u.get('sessionUpdate')
        meta = (d.get('params') or {}).get('_meta') or u.get('_meta') or {}
        if meta.get('totalTokens'):
            self.ctx = {'used': int(meta['totalTokens']), 't': t}
        if kind != 'agent_message_chunk':
            self._say = None
        if kind != 'user_message_chunk':
            self._user = None
        if kind == 'user_message_chunk':
            text = ((u.get('content') or {}).get('text')) or ''
            if self._user:
                self._user['detail'] = clip(self._user['detail'] + text)
                self._user['text'] = short(user_words(self._user['detail']), 160)
                if self.__dict__.get('_user_first'):   # 第一句话分几片发来：标题用拼完整的（不然只记了头一片）
                    self.prompt = user_words(self._user['detail'])
            else:
                self._user_first = not self.prompt
                self.prompt = self.prompt or user_words(text)
                self._user = {'t': t, 'kind': 'user', 'text': short(user_words(text), 160), 'detail': clip(text)}
                self.add(self._user)
            self.state = 'running'
        elif kind == 'agent_message_chunk':
            text = ((u.get('content') or {}).get('text')) or ''
            if self._say:
                self._say['detail'] = clip(self._say['detail'] + text)
                self._say['text'] = short(self._say['detail'], 160)
            elif text.strip():
                self._say = {'t': t, 'kind': 'say', 'text': short(text, 160), 'detail': clip(text)}
                self.add(self._say)
        elif kind == 'tool_call':
            name, inp = u.get('title') or 'tool', u.get('rawInput') or {}
            step = {'t': t, 'kind': 'tool', 'tool': name, 'text': grokb_desc(name, inp),
                    'detail': clip(json.dumps(inp, ensure_ascii=False))}
            fp = inp.get('file_path') if isinstance(inp, dict) else None
            if fp and name in ('search_replace', 'write', 'edit_file', 'write_file'):
                note_file(self.__dict__.setdefault('files', {}), fp, 'write', t or 0)
            self.pending[u.get('toolCallId')] = step
            self.add(step)
            self.state = 'running'
        elif kind == 'tool_call_update':
            step = self.pending.get(u.get('toolCallId'))
            if step and u.get('status') in ('completed', 'failed'):
                out = []
                for c in u.get('content') or []:
                    if isinstance(c, dict):
                        cc = c.get('content')
                        if isinstance(cc, dict) and cc.get('text'):
                            out.append(cc['text'])
                        elif c.get('type') == 'diff' and c.get('path'):
                            out.append('改了 ' + c['path'])
                step['result'] = clip('\n'.join(out), 500)
                if u.get('status') == 'failed':
                    step['error'] = True
                self.pending.pop(u.get('toolCallId'), None)
        elif kind == 'turn_completed':
            reason = u.get('stop_reason') or ''
            self.state = 'completed' if reason in ('end_turn', '') else 'interrupted' if 'cancel' in reason or 'interrupt' in reason else 'completed'
            self.add({'t': t, 'kind': 'mark', 'text': '本轮结束' if self.state == 'completed' else '被中断'})


def _grokb_is_probe_dir(name):
    """sessions 下的一级文件夹名是工作文件夹路径的 URL 编码；Volvox 读额度时都在 …/grok-probe 里开"""
    return urllib.parse.unquote(name).rstrip('/').endswith('/grok-probe')


# 读额度留下的空会话里会有的文件（grok 0.x 实测）：出现别的文件就说明不是我们留下的空会话，不动
GROKB_PROBE_FILES = {'chat_history.jsonl', 'events.jsonl', 'prompt_context.json', 'summary.json', 'summary.json.lock',
                     'system_prompt.txt', 'title_refresh_idx', 'updates.jsonl', 'updates.jsonl.lock'}


def grokb_prune_probe(probe_cwd, min_age=600):
    """把 Volvox 读 Grok Build 额度（monitor.poll_grokbuild_quota）时在 probe_cwd 里留下的空会话挪到废纸篓。
    不直接删（用户要求删文件 = 挪废纸篓）：每次清理在 ~/.Trash 里建一个「Volvox-Grok空会话-时间」文件夹，整批放进去，能整批找回。
    这是本模块唯一会挪走东西的地方，条件全部满足才挪，任何一条拿不准就跳过：
      1. 会话在 sessions/<probe_cwd 的编码>/ 下，且 summary.json 里记的 cwd 就是 probe_cwd；
      2. 文件夹里只有 GROKB_PROBE_FILES 里这几种普通文件（没有子文件夹、没有链接），且都不超过 2MB；
      3. 所有文件最后修改都在 min_age 秒以前（正在开着 / 刚关的不动）；
      4. summary.json：session_summary 为空、num_chat_messages ≤ 2（系统说明 + 环境说明）；
      5. updates.jsonl 每行都能解析，而且只有 hook_execution（没有你说的话、它的回复、工具调用）；
      6. chat_history.jsonl 每行都能解析，只有 system 和最多 1 条 user（启动时自动塞的环境说明），没有 assistant。
    挪之前再确认一次文件夹里只有上面列出的文件；整个会话文件夹原样挪走，不删任何文件。返回挪走的会话数。"""
    probe_cwd = str(probe_cwd).rstrip('/')
    cwds = {probe_cwd, os.path.realpath(probe_cwd).rstrip('/')}
    if not probe_cwd.endswith('/grok-probe') or not GROKB_DIR.is_dir():
        return 0
    groups = [d for d in GROKB_DIR.iterdir()
              if d.is_dir() and not d.is_symlink() and urllib.parse.unquote(d.name).rstrip('/') in cwds]
    removed, now = 0, time.time()

    def empty_session(s):
        names = os.listdir(s)
        if 'summary.json' not in names or not set(names) <= GROKB_PROBE_FILES:
            return False
        for n in names:
            st = os.lstat(s / n)
            if not stat_mod.S_ISREG(st.st_mode) or st.st_size > 2_000_000 or now - st.st_mtime < min_age:
                return False
        sm = json.loads((s / 'summary.json').read_text())
        if str((sm.get('info') or {}).get('cwd') or '').rstrip('/') not in cwds:
            return False
        if sm.get('session_summary') or int(sm.get('num_chat_messages') or 0) > 2:
            return False
        if 'updates.jsonl' in names:
            for ln in (s / 'updates.jsonl').read_bytes().splitlines():
                if ln.strip() and (((json.loads(ln).get('params') or {}).get('update') or {}).get('sessionUpdate')) != 'hook_execution':
                    return False
        if 'chat_history.jsonl' in names:
            users = 0
            for ln in (s / 'chat_history.jsonl').read_bytes().splitlines():
                if not ln.strip():
                    continue
                typ = json.loads(ln).get('type')
                if typ not in ('system', 'user'):
                    return False
                users += typ == 'user'
            if users > 1:
                return False
        return True

    bin_dir = None   # 这一批的废纸篓文件夹：真有要挪的才建
    for g in groups:
        for s in list(g.iterdir()):
            try:
                if s.is_symlink() or not s.is_dir() or not empty_session(s):
                    continue
                if not set(os.listdir(s)) <= GROKB_PROBE_FILES:
                    continue   # 检查完到挪之前又冒出了别的文件：留着
                if bin_dir is None:
                    # 建成功了再记下：建不成（后台没有写废纸篓的权限、盘满）就整批不挪了，
                    # 以前先赋值再建，建失败后还会把剩下几百个会话挨个解析一遍、每个都挪失败
                    d = Path.home() / '.Trash' / ('Volvox-Grok空会话-' + time.strftime('%Y%m%d-%H%M%S'))
                    try:
                        d.mkdir(parents=True, exist_ok=True)
                    except OSError:
                        return removed
                    bin_dir = d
                dest = bin_dir / s.name
                if dest.exists():
                    dest = bin_dir / f'{s.name}-{removed}'
                shutil.move(str(s), str(dest))   # 同一块盘上就是改名；跨盘时 shutil 会复制后再删原处
                removed += 1
            except (OSError, ValueError, TypeError, AttributeError):
                continue   # 读不了 / 格式不认识 / 挪的时候出错：都当成拿不准，留着
    return removed


def grokb_logs_scan(cache):
    """最近 RECENT_DAYS 天里动过的 Grok Build 对话（Volvox 读额度时开的空会话不算）"""
    if not GROKB_DIR.is_dir():
        return []
    out, now = [], time.time()
    # 会话按「工作文件夹」分在 sessions/<编码后的路径>/ 下：读额度用的 grok-probe 那一整组直接跳过，
    # 不再逐个 stat、建对象、进缓存（以前攒了 300 多个空会话，每轮都要过一遍）
    folders = [d for d in GROKB_DIR.iterdir() if not d.name.startswith('.') and not _grokb_is_probe_dir(d.name)]
    for f in (x for d in folders for x in d.glob('*/updates.jsonl')):
        try:
            if now - f.stat().st_mtime > 86400 * RECENT_DAYS:
                continue
        except OSError:
            continue
        key = str(f.parent)
        log = cache.get(key)
        if not log:
            log = cache[key] = GrokBuildLog(f.parent)
        log.update()
        if (log.cwd or '').rstrip('/').endswith('/grok-probe'):
            continue
        if log.t0 and (log.prompt or log.steps):
            out.append(log)
    return out


def auto_category(task):
    """先看标题，再看文件夹，最后看第一句话（文件夹不可靠：经常在别的项目文件夹里顺手开个对话）。"""
    if task.get('agent') == 'grok':
        return 'social'   # Grok bot 目前都在运营 X 账号
    title, folder = str(task.get('title') or ''), str(task.get('dir') or '')
    prompt = str(task.get('prompt') or '')[:300]
    for text, which in ((title, 3), (folder, 2), (prompt, 3)):
        for key, _, dir_re, title_re in CATEGORIES:
            pat = dir_re if which == 2 else title_re
            if pat and text and re.search(pat, text, re.I):
                return key
    return 'other'


# ---------------------------------------------------------------- 汇总
class TaskGraph:
    def __getstate__(self):
        d = self.__dict__.copy()
        d.pop('_tasks_snap', None)
        d.pop('_snap_t', None)    # 详情用的快照不进磁盘缓存（重启后第一轮整理会重新生成）
        d.pop('_detail_miss', None)
        d.pop('_evict_t', None)   # 清旧日志对象的计时和「用到过」的记录只在内存里（重启后重新攒一小时再清）
        d.pop('_touch', None)
        for k in ('_runs', 'runs', 'runs_linked', '_term_meta', '_sid_path', '_want_thaw', '_cold_sig', '_hot_sig'):   # 派活记录每次整理都重新读（有缓存），不进磁盘缓存
            d.pop(k, None)
        for k in ('_msg_cache', '_msg_inc', '_msg_ver', '_agy_msg'):   # 对话原文的缓存另有锁在改，不进磁盘缓存（重启后用到时再读）
            d.pop(k, None)
        return d

    def __init__(self):
        self.claude, self.subs, self.codex, self.agy = {}, {}, {}, {}
        self.codex_titles, self.codex_titles_at = {}, 0
        self.grok = GrokData()

    # 各来源的日志对象（带缓存）
    def claude_log(self, path):
        log = self.claude.get(path) or self.claude.setdefault(path, ClaudeLog(path))
        self.__dict__.setdefault('_touch', set()).add(path)   # 这一阵用到过的，清旧日志时不清（见 evict_old）
        return log.update()

    def codex_logs(self):
        cutoff = time.time() - 86400 * (RECENT_DAYS + 1)
        for day in sorted(CODEX_SESSIONS.glob('*/*/*'))[-(RECENT_DAYS + 2):]:   # 按日期分的文件夹
            for p in day.glob('*.jsonl'):
                try:
                    if p.stat().st_mtime < cutoff:
                        continue
                except OSError:
                    continue
                log = self.codex.get(p) or self.codex.setdefault(p, CodexLog(p))
                log.update()
        if time.time() - self.codex_titles_at > 30 and CODEX_STATE.exists():
            try:
                with closing(sqlite3.connect(f'file:{CODEX_STATE}?mode=ro', uri=True, timeout=1)) as c:
                    self.codex_titles = dict(c.execute('select id, title from threads order by updated_at desc limit 200'))
                self.codex_titles_at = time.time()
            except sqlite3.Error:
                pass
        return [l for l in self.codex.values() if l.id]

    def agy_messages(self, cid, limit=120):
        if not re.fullmatch(r'[\w-]{8,80}', cid or ''):
            return []
        p = AGY_DIR / 'conversations' / (cid + '.db')
        try:
            sig = tuple((x.stat().st_mtime, x.stat().st_size) for x in (p, Path(str(p) + '-wal')) if x.exists())
        except OSError:
            return []
        if not sig:
            return []
        cache = self.__dict__.setdefault('_agy_msg', {})
        hit = cache.get(cid)
        if hit and hit[0] == sig:
            return hit[1][-limit:]
        msgs = _agy_steps_messages(p, max(limit, 120))
        cache.pop(cid, None)
        cache[cid] = (sig, msgs)
        while len(cache) > 40:
            cache.pop(next(iter(cache)))
        return msgs[-limit:]

    def agy_conv(self, cid):
        conv = self.agy.get(cid) or self.agy.setdefault(cid, AgyConv(cid))
        self.__dict__.setdefault('_touch', set()).add(cid)
        return conv.update()

    def claude_roots(self):
        cutoff = time.time() - 86400 * RECENT_DAYS
        out = []
        for p in CLAUDE_PROJECTS.glob('*/*.jsonl'):
            try:
                if p.stat().st_mtime >= cutoff:
                    out.append(p)
            except OSError:
                pass
        return out

    # 把派出去的活和对方的会话对上号
    def link(self, root_path, log, codex_pool, agy_pool, used):
        children = []
        for sp in log.spawns:
            if sp['agent'] == 'volvox':   # 派活工具派的：按派活编号查记录（确定）
                for rid in sp.get('runs') or []:
                    run = self.runs.get(rid)
                    if run and rid not in self.runs_linked:
                        self.runs_linked.add(rid)
                        children.append(self.run_node(run, codex_pool, agy_pool, used))
                if not sp.get('done'):   # 刚派出去、回执还没回来
                    to = sp.get('to') if isinstance(sp.get('to'), str) else ''
                    children.append({'agent': {'fable': 'claude'}.get(to, to) if to in ('claude', 'fable', 'codex', 'gemini', 'grokbuild') else 'claude', 'title': sp['title'], 'prompt': sp['prompt'], 't0': sp['t'], 't1': None,
                                     'status': 'running', 'steps': [], 'id': f"volvox:{sp.get('tool_id')}", 'sure': True,
                                     'outcome': '正在派出去…'})
                continue
            node = {'agent': sp['agent'], 'title': sp['title'], 'prompt': sp['prompt'], 't0': sp['t'], 't1': None,
                    'status': 'running', 'steps': [], 'id': f"{sp['agent']}:{sp.get('tool_id')}"}
            if sp['agent'] == 'claude-sub' and re.match(r'^Async agent launched', sp.get('result_text') or ''):
                sp['background'] = True   # 后台派出的子代理：派出那一步只是「已启动」
            if sp['agent'] == 'claude-sub' and sp.get('agentId'):
                sub = root_path.parent / root_path.stem / 'subagents' / f"agent-{sp['agentId']}.jsonl"
                if sub.exists():
                    sl = self.claude_log(sub)
                    node.update(id='claude-sub:' + sp['agentId'], steps=sl.steps, t0=sl.t0 or sp['t'], t1=sl.t1,
                                tokens=sl.total_tokens, files=dict(getattr(sl, 'files', {}) or {}))
                if sp.get('background'):   # 后台子代理：有记录就看它最近有没有动静
                    node['status'] = 'running' if time.time() - (node.get('t1') or 0) < 600 else (
                        'completed' if node.get('steps') else 'unknown')
                else:
                    node['status'] = self.spawn_status(sp, node.get('t1'))
            elif sp['agent'] == 'claude-sub':
                node['status'] = self.spawn_status(sp, None)
            elif sp['agent'] == 'codex':
                best = self.pick(codex_pool, sp, used, key='codex',
                                 start=lambda l: l.t0, folder=lambda l: l.cwd,
                                 ok=lambda l: 'exec' in str(l.originator or '') and bool(l.prompt or l.steps))   # 刚启动就停了的空会话不算
                if best:
                    node.update(self.codex_node(best, node['title']), prompt=best.prompt or node['prompt'], guess=True)   # 按时间和文件夹对上的：可能对错
                else:
                    node['status'] = 'failed' if sp.get('error') else self.spawn_status(sp, None)
            elif sp['agent'] == 'gemini':
                best = self.pick(agy_pool, sp, used, key='gemini', start=lambda a: a['t0'],
                                 folder=lambda a: a['dir'], ok=lambda a: True)
                if best:
                    node.update(self.agy_node(best), prompt=best['prompt'] or node['prompt'], guess=True)
                else:
                    node['status'] = 'failed' if sp.get('error') else self.spawn_status(sp, None)
            elif sp['agent'] == 'grokbuild':
                # Grok Build 后台模式（grok -p）：命令跑完就有结果；结果是 JSON 时取它最后那句话当结论
                step = sp.get('step') or next((s for s in log.steps if s.get('spawn') is sp), None)
                node['steps'] = [{k: v for k, v in step.items() if k != 'spawn'}] if step else []
                node['status'] = self.spawn_status(sp, None)
                raw = sp.get('result_text') or (step or {}).get('result') or ''
                # 返回的 JSON 里带着它的会话编号：精确对上 Grok 自己的记录，子任务就有每一步
                ms = re.search(r'"session_?[iI]d"\s*:\s*"([0-9a-f-]{20,})"', raw)
                gl = next((g for g in getattr(self, 'grokb_pool', []) if ms and g.id == ms.group(1)), None)
                if gl:
                    used.add(id(gl))
                    node.update(steps=gl.steps, tokens=gl.total_tokens, dir=gl.cwd or node.get('dir'),
                                files=dict(getattr(gl, 'files', {}) or {}), sid=gl.id)
                m = re.search(r'"result"\s*:\s*"((?:[^"\\]|\\.)*)"', raw)
                if m:
                    try:
                        node['said'] = json.loads('"' + m.group(1) + '"')
                    except ValueError:
                        pass
                if node['status'] != 'running':
                    node['t1'] = sp.get('t_done') or sp['t']
            elif sp['agent'] == 'chatcut':
                step = sp.get('step') or next((s for s in log.steps if s.get('spawn') is sp), None)
                node['steps'] = [{k: v for k, v in step.items() if k != 'spawn'}] if step else []
                node['status'] = self.spawn_status(sp, sp['t'])
                node['t1'] = sp['t']
            node['outcome'] = self.outcome(node, sp)
            children.append(node)
        return children

    @staticmethod
    def outcome(node, sp):
        """一句话说清这个子任务的结果。"""
        def tidy(x):
            x = re.sub(r'\[([^\]]+)\]\([^)]+\)', r'\1', str(x or ''))          # [任务.md](file:///…) → 任务.md
            x = re.sub(r'(?m)^\s*hook: .*$', '', x)                               # Codex 的 hook 提示行
            x = re.sub(r'hook: \w+ Completed\s*', '', x)
            return short(x.replace('**', ''), 120)
        if node.get('said'):   # Grok Build 后台模式交回来的最后一句话
            return tidy(node['said'])
        said = ''
        for st in reversed(node.get('steps') or []):   # 子代理最后通过「交回报告」工具交上来的报告
            if str(st.get('tool', '')).endswith('SubagentHandback'):
                raw = st.get('detail') or ''
                m = re.search(r'"message"\s*:\s*"(.*)', raw, re.S)   # 报告很长时存的是截断的 JSON，直接取正文
                body = m.group(1) if m else raw
                body = body.replace('\\n', ' ').replace('\\"', '"')
                body = re.sub(r'^#+\s*', '', body.strip())
                said = tidy(body)
                break
        said = said or tidy(next((st.get('detail') or st['text'] for st in reversed(node.get('steps') or []) if st.get('kind') == 'say'), ''))
        res = tidy(sp.get('result_text') or '')
        if sp.get('error') and not (node.get('steps') or []):
            why = ('被自动审核拦下' if re.search(r'denied|拒绝|classifier|auto mode', res, re.I)
                   else '命令出错')
            return f'没执行：{why}' + (f'（{short(res, 60)}）' if why == '命令出错' and res else '')
        if said:
            return said
        if sp.get('output_file') and not said:
            try:
                with open(sp['output_file'], 'rb') as f:
                    f.seek(0, 2)
                    f.seek(max(0, f.tell() - 1500))
                    tail = f.read().decode('utf-8', 'ignore')
                lines = [ln.strip() for ln in tail.splitlines() if ln.strip() and not ln.strip().startswith(('[exited', 'Shell cwd', '退出码'))]
                if lines:
                    return tidy(lines[-1])
            except OSError:
                pass
        if sp.get('bg_status') == 'completed':
            return '后台跑完了（没找到它的对话记录）'
        if node.get('status') == 'unknown':
            return '派出去了，但没找到它的记录，也没收到结果'
        if res and not re.match(r'^(Command running in background|Async agent launched)', res):
            return res
        return ''

    def codex_node(self, l, fallback_title='Codex 任务'):
        return {'id': 'codex:' + l.id, 'agent': 'codex', 'steps': l.steps, 't0': l.t0, 't1': l.t1, 'dir': l.cwd,
                'tokens': l.total_tokens, 'files': dict(getattr(l, 'files', {}) or {}),
                'status': self.stale(l.state or 'running', l.t1), 'prompt': l.prompt or '',
                'title': short(title_words(self.codex_titles.get(l.id)) or title_words(l.prompt) or fallback_title, 60)}

    def agy_node(self, a):
        conv = self.agy_conv(a['cid'])
        return {'id': 'gemini:' + a['cid'], 'agent': 'gemini', 'steps': conv.steps, 't0': a['t0'], 't1': a['t1'],
                'tokens': conv.tokens, 'model': conv.model,
                'dir': a['dir'], 'status': self.stale(a['status'], a['t1']), 'prompt': a['prompt'] or '',
                'title': (Path(a['dir']).name + '：' if a['dir'] else '') + short(a['title'], 50)}

    @staticmethod
    def owner(roots, folder, start, need):
        """找认领人：用过这个 Agent、操作过这个文件夹、而且那段时间前后在操作它的 Claude 对话。"""
        if not folder or not start:
            return None
        folder = os.path.normpath(folder)
        best, gap = None, None
        for task, log in roots:
            if need not in log.uses:
                continue
            span = log.dirs.get(folder)
            if not span or not (span[0] - 120 <= start <= max(span[1], log.t1 or 0) + 1800):
                continue
            g = abs(start - span[1])
            if gap is None or g < gap:
                best, gap = task, g
        return best

    @staticmethod
    def spawn_status(sp, last):
        """派出去的活：拿到结果 = 完成（或出错）；没拿到结果、10 分钟没动静 = 不确定，不再算进行中。"""
        if sp.get('done'):
            if sp.get('error') or sp.get('status') in ('failed', 'error'):
                return 'failed'
            if re.match(r'^(Command running in background|Async agent launched)', sp.get('result_text') or ''):
                bg = sp.get('bg_status')   # 后台跑的：看跑完时收到的通知
                if bg == 'completed':
                    return 'completed'
                if bg in ('failed', 'killed', 'error'):
                    return 'failed'
                return 'running' if time.time() - (last or sp.get('t') or 0) < 600 else 'unknown'
            return 'completed'
        if time.time() - (last or sp.get('t') or 0) > 600:
            return 'unknown'
        return 'running'

    @staticmethod
    def stale(status, t1):
        """后台说「在跑」但 10 分钟没新动静的，显示为「会话开着」。"""
        if status == 'running' and time.time() - (t1 or 0) > 600:
            return 'open'
        return status

    @staticmethod
    def pick(pool, sp, used, key, start, folder, ok):
        """同一时间窗（派出后 15 分钟内开始）里找，文件夹一致的优先，时间最近的优先。"""
        best, best_score = None, None
        for item in pool:
            ident = id(item)
            if ident in used or not ok(item):
                continue
            s = start(item)
            if not s or not (sp['t'] - 20 <= s <= sp['t'] + 900):
                continue
            same = bool(sp.get('dir') and folder(item) and
                        os.path.normpath(folder(item)) == os.path.normpath(sp['dir']))
            if not same and abs(s - sp['t']) > 120:
                continue   # 文件夹对不上时，只认派出后 2 分钟内开始的，避免张冠李戴
            score = (0 if same else 1, abs(s - sp['t']))
            if best_score is None or score < best_score:
                best, best_score = item, score
        if best is not None:
            used.add(id(best))
        return best

    KEEP_DAYS = 31   # 用量页画最近 30 天，最后活动早于这个的日志对象对哪里都没用了

    def evict_old(self):
        """各来源的日志对象以前只加不删（磁盘缓存 taskgraph.pickle 长到 30 多 MB）：
        最后活动在 KEEP_DAYS 天前、而且上次清理以来没再用到的丢掉（再用到时会重新读），读额度留下的 grok-probe 空会话也丢掉。
        「用到」指 claude_log / agy_conv 被调过：比如最近的对话里挂着的很早以前的子代理，每轮都要用，不能清了又重读。
        不就地删：整份换成新的表，别的线程正拿着旧表读也不受影响。"""
        cutoff = time.time() - 86400 * self.KEEP_DAYS
        touched, self._touch = self.__dict__.get('_touch') or set(), set()

        def recent(log, path):
            if path in touched:
                return True
            last = getattr(log, 't1', None) or getattr(log, 't0', None)
            if last:
                return last >= cutoff
            try:
                return os.stat(path).st_mtime >= cutoff   # 还没解析出时间的（空文件 / agy 对话）：看文件
            except OSError:
                return False
        self.claude = {p: l for p, l in list(self.claude.items()) if recent(l, p)}
        self.codex = {p: l for p, l in list(self.codex.items()) if recent(l, p)}
        self.agy = {c: v for c, v in list(self.agy.items()) if c in touched or recent(None, v.path)}
        if hasattr(self, 'grokb_cache'):
            self.grokb_cache = {k: g for k, g in list(self.grokb_cache.items())
                                if not (g.cwd or '').rstrip('/').endswith('/grok-probe')
                                and not _grokb_is_probe_dir(Path(k).parent.name) and recent(g, g.path)}

    def frozen(self):
        return [log for logs in (self.claude, self.codex) for log in list(logs.values()) if log.__dict__.get('_cold')]

    def freeze_cold(self):
        now, n = time.time(), 0
        for logs in (self.claude, self.codex):
            for p, log in list(logs.items()):
                if log.__dict__.get('_cold') or now - (log.t1 or 0) < COLD_AFTER or now - log.__dict__.get('_warm_t', 0) < COLD_AFTER:
                    continue
                try:
                    if now - os.stat(p).st_mtime < COLD_AFTER:
                        continue
                except OSError:
                    continue
                n += log_freeze(log)
        return n

    def thaw_lists(self, lists):
        """这几份步骤（任务详情里的大任务和子任务）属于收起来的对话的：解开"""
        want = {id(x) for x in lists if x}
        if not want:
            return
        for log in self.frozen():
            c = log.__dict__.get('_cold')
            if c and id(c[1]) in want:
                log_thaw(log)

    def cold_fields(self, lists):
        """这几份步骤里还收着的长内容：{id(步骤列表): {第几步: (详情, 结果)}}。只读不改，调用时要拿着 _COLD_LOCK"""
        want = {id(x) for x in lists if x}
        out = {}
        for log in self.frozen() if want else []:
            c = log.__dict__.get('_cold')
            if c and id(c[1]) in want:
                out[id(c[1])] = {i: (d, r) for i, d, r in json.loads(zlib.decompress(c[0]))}
        return out

    def build(self, live):
        """live：监测后台的任务状态 {'claude:<sid>': 'running', ...}"""
        if not hasattr(self, 'grokb_cache'):
            self.grokb_cache = {}
        # 每小时清一次旧日志对象；刚启动的第一个小时先不清，攒够「这一阵用到过哪些」再清
        if '_evict_t' not in self.__dict__:
            self._evict_t = time.time()
        elif time.time() - self._evict_t > 3600:
            self._evict_t = time.time()
            self.evict_old()
        if time.time() - self.__dict__.get('_freeze_t', 0) > 600:   # 每 10 分钟把不活跃的对话收一次
            self._freeze_t = time.time()
            self.freeze_cold()
        self.grokb_pool = grokb_logs_scan(self.grokb_cache)
        codex_pool = self.codex_logs()
        agy_pool = agy_index()
        used, tasks, root_logs = set(), {}, []
        self.runs, self.runs_linked = self.dispatch_runs(), set()
        # 派活派出去的 Claude 会话（claude -p）：是子任务，不单独算大任务（找不到父对话时最后再单独列出）
        run_claude = {r.get('session'): rid for rid, r in self.runs.items() if r.get('agent') in ('claude', 'fable') and r.get('session')}
        roots = sorted(self.claude_roots(), key=lambda p: p.stat().st_mtime)
        for p in roots:
            log = self.claude_log(p)
            if not log.t0 or time.time() - (log.t1 or 0) > 86400 * RECENT_DAYS:
                continue   # 文件最近被碰过但实际最后活动在 3 天前的，不算最近
            sid = p.stem
            if sid in run_claude:
                continue
            if not log.prompt and not any(st['kind'] in ('tool', 'spawn', 'say') for st in log.steps):
                continue   # 开了窗口但一句话都没说的空对话
            children = self.link(p, log, codex_pool, agy_pool, used)
            status = self.stale(live.get('claude:' + sid) or ('completed' if time.time() - (log.t1 or 0) > 600 else 'running'), log.t1)
            tasks['claude:' + sid] = {'id': 'claude:' + sid, 'agent': 'claude',
                                      'title': short(log.title or title_words(log.prompt) or Path(log.cwd or '').name or '对话', 70),
                                      'prompt': log.prompt, 'dir': log.cwd, 't0': log.t0, 't1': log.t1,
                                      'status': status, 'steps': log.steps, 'children': children,
                                      'memory_ids': list(log.memory_ids),
                                      'tokens_self': log.total_tokens,
                                      'files': dict(getattr(log, 'files', {}) or {}),
                                      'rounds': list(getattr(log, 'rounds', []) or [])}
            for k in children:   # 子任务的提示词里带了「共享任务：编号」的，也归到大任务名下
                for m in MEM_ID_RE.finditer(str(k.get('prompt') or '')):
                    k['memory_id'] = m.group(1)
                    if m.group(1) not in tasks['claude:' + sid]['memory_ids']:
                        tasks['claude:' + sid]['memory_ids'].append(m.group(1))
            root_logs.append((tasks['claude:' + sid], log))
        # 派活记录里写着是哪个 Volvox 终端派的（父对话不是 Claude、或回执里没带编号时）：按终端找父对话（确定）
        by_term, terms = {}, self.term_sessions()
        for rid, run in sorted(self.runs.items()):
            if rid in self.runs_linked:
                continue
            self.runs_linked.add(rid)
            tm = terms.get(run.get('from_term') or '')
            key = f"{tm[0]}:{tm[1]}" if tm else 'run:' + rid
            by_term.setdefault(key, []).append(self.run_node(run, codex_pool, agy_pool, used))
        # 兜底：脚本 / 循环批量启动的，按「操作过同一个文件夹、时间对得上」认领
        for l in codex_pool:
            if id(l) in used or 'exec' not in str(l.originator or '') or not (l.prompt or l.steps):
                continue   # 没有需求也没有一步的空会话（刚启动就被停了）不认领，免得一排「Codex 任务」
            task = self.owner(root_logs, l.cwd, l.t0, 'codex')
            if task:
                used.add(id(l))
                task['children'].append(dict(self.codex_node(l), guess=True))
        for a in agy_pool:
            if id(a) in used:
                continue
            task = self.owner(root_logs, a['dir'], a['t0'], 'agy')
            if task:
                used.add(id(a))
                task['children'].append(dict(self.agy_node(a), guess=True))
        # 还没主人的、由程序启动的 Codex：同一文件夹同一天的归成一组「批量任务」，不再一个个散着
        batches = {}
        for l in codex_pool:
            if id(l) in used or 'exec' not in str(l.originator or '') or not l.t0 or not (l.prompt or l.steps):
                continue
            if time.time() - (l.t1 or 0) > 86400 * RECENT_DAYS:
                continue
            day = datetime.fromtimestamp(l.t0).strftime('%Y-%m-%d')
            key = f'batch:codex:{l.cwd}:{day}'
            b = batches.setdefault(key, {'id': key, 'agent': 'codex', 'dir': l.cwd, 'steps': [], 'children': [],
                                         'prompt': '这一组是由脚本或其他程序启动的 Codex 任务，没找到是哪个对话派的。'})
            used.add(id(l))
            b['children'].append(self.codex_node(l))
        for key, b in batches.items():
            kids = b['children']
            b['t0'] = min(k['t0'] for k in kids)
            b['t1'] = max(k['t1'] or k['t0'] for k in kids)
            b['status'] = 'running' if any(k['status'] == 'running' for k in kids) else 'completed'
            day = datetime.fromtimestamp(b['t0'])
            b['title'] = f"Codex 批量任务 · {Path(b['dir'] or '').name or '未知文件夹'} · {day.month}月{day.day}日（{len(kids)} 个）"
            tasks[key] = b
        for t in tasks.values():
            t['children'].sort(key=lambda k: k.get('t0') or 0)
            t['tokens'] = (t.get('tokens_self') or 0) + sum(k.get('tokens') or 0 for k in t['children'])
            starts = [r[0] for r in t.get('rounds') or []]
            for k in t['children']:   # 第几轮派出的 = 派出时间之前最近的那一轮（从 1 数）
                k['round'] = sum(1 for s0 in starts if s0 <= (k.get('t0') or 0)) or None
        # 没被认领的 Codex / agy 会话单独成大任务
        for l in codex_pool:
            if id(l) in used or not l.t0 or time.time() - (l.t1 or 0) > 86400 * RECENT_DAYS:
                continue
            tasks['codex:' + l.id] = {'id': 'codex:' + l.id, 'agent': 'codex', 'tokens_self': l.total_tokens,
                                      'title': short(title_words(self.codex_titles.get(l.id)) or title_words(l.prompt) or Path(l.cwd or '').name, 70),
                                      'prompt': l.prompt, 'dir': l.cwd, 't0': l.t0, 't1': l.t1,
                                      'status': self.stale(live.get('codex:' + l.id) or l.state or 'idle', l.t1),
                                      'steps': l.steps, 'children': [], 'files': dict(getattr(l, 'files', {}) or {})}
        for a in agy_pool:
            if id(a) in used or not a['t1'] or time.time() - a['t1'] > 86400 * RECENT_DAYS:
                continue
            tasks['gemini:' + a['cid']] = {'id': 'gemini:' + a['cid'], 'agent': 'gemini',
                                           'title': short((Path(a['dir']).name + '：' if a['dir'] else '') + (a['title'] or ''), 70),
                                           'prompt': a['prompt'], 'dir': a['dir'], 't0': a['t0'], 't1': a['t1'],
                                           'status': self.stale(a['status'], a['t1']), 'steps': None, 'cid': a['cid'], 'children': []}
        for g in getattr(self, 'grokb_pool', []):
            if id(g) in used or not g.t1 or time.time() - g.t1 > 86400 * RECENT_DAYS:
                continue
            tasks['grokbuild:' + g.id] = {'id': 'grokbuild:' + g.id, 'agent': 'grokbuild', 'tokens_self': g.total_tokens,
                                          'title': short(title_words(g.prompt) or Path(g.cwd or '').name or 'Grok Build 对话', 70),
                                          'prompt': g.prompt, 'dir': g.cwd, 't0': g.t0, 't1': g.t1,
                                          'status': self.stale(live.get('grokbuild:' + g.id) or g.state or 'idle', g.t1),
                                          'steps': g.steps, 'children': [], 'files': dict(getattr(g, 'files', {}) or {}),
                                          'tokens': g.total_tokens}
        for key, kids in by_term.items():
            parent = tasks.get(key)
            if parent:
                parent['children'].extend(kids)
                parent['children'].sort(key=lambda k: k.get('t0') or 0)
                parent['tokens'] = (parent.get('tokens_self') or 0) + sum(k.get('tokens') or 0 for k in parent['children'])
                continue
            for k in kids:   # 找不到是谁派的（在 Volvox 外面派的、父对话太旧）：单独列出来
                if time.time() - (k.get('t1') or k.get('t0') or 0) > 86400 * RECENT_DAYS:
                    continue
                tasks[k['id']] = dict(k, children=[], tokens_self=k.get('tokens') or 0, files=k.get('files') or {},
                                      t1=k.get('t1') or (time.time() if k['status'] == 'running' else k.get('t0')))   # 在跑的排在前面
        self.add_grok(tasks, live)
        for t in tasks.values():
            self.place(t)
        # 各家记录读得怎么样（设置 → 数据源）：n = 最近有动静的记录数，good = 认出了内容的
        cl = [self.claude.get(p) for p in roots]
        cl = [l for l in cl if l is not None]
        self.source_stats = {
            'claude': {'n': len(cl), 'good': sum(1 for l in cl if l.t0)},
            'codex': {'n': len(codex_pool), 'good': sum(1 for l in codex_pool if l.t0 and (l.prompt or l.steps))},
            'gemini': {'n': len(agy_pool), 'good': sum(1 for a in agy_pool if a.get('t1') and (a.get('title') or a.get('prompt')))},
            'grokbuild': {'n': len(getattr(self, 'grokb_pool', [])), 'good': sum(1 for g in getattr(self, 'grokb_pool', []) if g.t1 and (g.prompt or g.steps))},
            'dispatch': {'n': len(self.runs), 'good': sum(1 for r in self.runs.values() if r.get('status'))},
        }
        self.source_stats = {k: v for k, v in self.source_stats.items() if v['n'] or k in ('claude', 'codex')}
        return {k: t for k, t in tasks.items() if not TEST_DIR_RE.search(str(t.get('dir') or ''))}   # 回归测试开的对话不列

    def dispatch_runs(self):
        """Volvox 派活记录（dispatch/<编号>/run.json）：最近 RECENT_DAYS 天的，按文件修改时间缓存"""
        cache = self.__dict__.setdefault('_runs', {})
        root = runtime_dir() / 'dispatch'
        cutoff = datetime.fromtimestamp(time.time() - 86400 * RECENT_DAYS).strftime('r%Y%m%d')
        out = {}
        try:
            names = [n for n in os.listdir(root) if n.startswith('r') and n >= cutoff]
        except OSError:
            return out
        for n in names:
            f = root / n / 'run.json'
            try:
                mt = f.stat().st_mtime
            except OSError:
                continue
            hit = cache.get(n)
            if not hit or hit[0] != mt:
                try:
                    hit = (mt, json.loads(f.read_text()))
                except (OSError, ValueError):
                    continue
                cache[n] = hit
            out[n] = hit[1]
        for n in [k for k in cache if k not in out]:
            cache.pop(n, None)
        return out

    def term_sessions(self):
        """Volvox 终端编号 → (家, 会话编号)：派活记录里的 from_term 用它找父对话。
        只用到派活记录里出现过的终端（每 8 秒整理一次，不把几百个终端记录都读一遍），按文件修改时间缓存"""
        d = Path(os.environ.get('AGENTTERM_DIR') or runtime_dir() / 'terms')
        cache = self.__dict__.setdefault('_term_meta', {})
        out = {}
        for tid in {r.get('from_term') for r in self.runs.values() if r.get('from_term')}:
            f = d / (str(tid) + '.json')
            try:
                mt = f.stat().st_mtime
            except OSError:
                continue
            hit = cache.get(tid)
            if not hit or hit[0] != mt:
                try:
                    m = json.loads(f.read_text())
                except (OSError, ValueError):
                    continue
                hit = cache[tid] = (mt, (m.get('agent'), m.get('session_id')))
            if hit[1][0] and hit[1][1]:
                out[tid] = hit[1]
        miss = {r.get('from_term') for r in self.runs.values() if r.get('from_term')} - set(out)
        if miss:   # 终端模式的 Codex / Gemini 开终端时没有会话编号：后台认出来后记在 term-tids.json（「终端编号 → 家:会话编号」）
            try:
                tids = json.loads((runtime_dir() / 'term-tids.json').read_text())
            except (OSError, ValueError):
                tids = {}
            for tid in miss:
                v = str(tids.get(tid) or '')
                if ':' in v:
                    out[tid] = tuple(v.split(':', 1))
        return out

    def run_node(self, run, codex_pool, agy_pool, used):
        """一次派活 → 子任务。状态用派活记录里的（确定，不靠「多久没动静」猜）；每一步从对方的会话记录里读"""
        rid, ag, sid = run.get('id') or '', run.get('agent') or '', run.get('session') or ''
        kind = 'claude' if ag in ('claude', 'fable') else ag
        title = (str(run.get('label')) + '：' if run.get('label') else '') + str(run.get('title') or '派出去的活')
        node = {'id': 'run:' + rid, 'agent': kind, 'title': short(title, 60), 'prompt': str(run.get('prompt_full') or run.get('title') or ''),
                't0': run.get('t0'), 't1': run.get('t1') if run.get('status') != 'running' else None,
                'status': RUN_STATUS.get(run.get('status'), 'unknown'), 'steps': [], 'tokens': int(run.get('tokens') or 0),
                'dir': run.get('project') or run.get('cwd'), 'run': rid, 'sure': True, 'model': run.get('model') or None,
                'said': str(run.get('summary') or run.get('error') or '')[:600]}
        if not sid:
            node['outcome'] = self.outcome(node, {})
            return node
        if kind == 'codex':
            l = next((x for x in codex_pool if x.id == sid), None)
            if l:
                used.add(id(l))
                node.update(steps=l.steps, files=dict(getattr(l, 'files', {}) or {}))
        elif kind == 'gemini':
            a = next((x for x in agy_pool if x['cid'] == sid), None)
            if a:
                used.add(id(a))
                node['steps'] = self.agy_conv(sid).steps
        elif kind == 'grokbuild':
            g = next((x for x in getattr(self, 'grokb_pool', []) if x.id == sid), None)
            if g:
                used.add(id(g))
                node.update(steps=g.steps, files=dict(getattr(g, 'files', {}) or {}))
        elif kind == 'claude':
            paths = self.__dict__.setdefault('_sid_path', {})   # 会话编号 → 记录文件（不每次都搜一遍所有项目目录）
            hit = paths.get(sid)
            if not hit or (hit[1] is None and time.time() - hit[0] > 60) or (hit[1] is not None and not hit[1].exists()):
                hit = paths[sid] = (time.time(), next(iter(CLAUDE_PROJECTS.glob('*/' + sid + '.jsonl')), None))   # 没找到的一分钟后再找
            p = hit[1]
            if p:
                cl = self.claude_log(p)
                node.update(steps=cl.steps, files=dict(getattr(cl, 'files', {}) or {}))
        node['outcome'] = self.outcome(node, {})   # 界面上的「结论」读这个（派活记录里的回执 / 出错原因）
        return node

    @staticmethod
    def place(t):
        """汇总大任务和子任务碰过的文件；按文件和工作目录推断它属于哪个项目。"""
        files = {}
        for src, who in [(t.get('files') or {}, t['agent'])] + [(k.get('files') or {}, k['agent']) for k in t['children']]:
            for path, (kind, when) in src.items():
                old = files.get(path)
                if not old or when > old['t']:
                    files[path] = {'path': path, 'kind': kind if not old or kind != 'mention' else old['kind'],
                                   't': when, 'agent': who}
        t['outputs'] = sorted(files.values(), key=lambda f: -f['t'])[:300]
        votes = {}
        for f in t['outputs']:
            pr = project_of(f['path'])
            if pr:
                votes[pr] = votes.get(pr, 0) + (3 if f['kind'] != 'mention' else 1)
        for d in [t.get('dir')] + [k.get('dir') for k in t['children']]:
            pr = project_of(d)
            if pr:
                votes[pr] = votes.get(pr, 0) + 2
        t['project'] = max(votes, key=votes.get) if votes else None

    def project_view(self, live, path):
        """某个项目：相关的大任务 + 所有 Agent 产出的文件（不管存在哪）。"""
        tasks = [t for t in (self.__dict__.get('_tasks_snap') or self.build(live)).values() if t.get('project') == path]   # 用后台整理好的那份
        outs = {}
        for t in tasks:
            for f in t.get('outputs') or []:
                if f['path'] not in outs or f['t'] > outs[f['path']]['t']:
                    outs[f['path']] = dict(f, task=t['id'], task_title=t['title'])
        def card(t):
            kids = t['children']
            return {'id': t['id'], 'title': t['title'], 'agent': t['agent'], 'status': t['status'], 'dir': t.get('dir'),
                    't0': t['t0'], 't1': t['t1'], 'children_n': len(kids),
                    'children_by_agent': sorted({k['agent'] for k in kids}),
                    'running_children': sum(1 for k in kids if k['status'] == 'running'),
                    'failed_children': sum(1 for k in kids if k['status'] == 'failed'),
                    'tokens': (t.get('tokens_self') or 0) + sum(k.get('tokens') or 0 for k in kids),
                    'rounds_n': len(t.get('rounds') or []),
                    'outputs_n': len([f for f in t.get('outputs') or [] if f['kind'] != 'mention']),
                    'last_text': next((st['text'] for st in reversed(t['steps'] or []) if st.get('kind') != 'mark'), '')[:120]}
        return {'tasks': [card(t) for t in sorted(tasks, key=lambda t: -(t['t1'] or 0))],
                'outputs': sorted(outs.values(), key=lambda f: -f['t'])}

    def add_grok(self, tasks, live):
        g = getattr(self, 'grok', None) or GrokData()
        self.grok = g.update()
        rows = {r.get('id'): r for r in g.rows if not r.get('isRemovedFromSidebar')}
        parsed = {aid: g.steps(aid) for aid in rows}
        # A 和 B 互相发过消息时，先开口的是派活的一方（B 回报给 A 不算 B 派活）
        first = {(a, b): info['t0'] for a, p in parsed.items() for b, info in p[1].items()}
        is_child = {b for (a, b), t in first.items() if first.get((b, a)) is None or t <= first[(b, a)]}
        for aid in list(parsed):
            steps, sent_to, autos = parsed[aid]
            parsed[aid] = (steps, {b: i for b, i in sent_to.items() if b in is_child and b != aid}, autos)
        now = time.time()
        for aid, r in rows.items():
            if aid in is_child:
                continue   # 被别的 bot 派活的，挂在派活的那个下面
            steps, sent_to, autos = parsed[aid]
            t1 = ts(r.get('lastActivityAt') or r.get('updatedAt')) or (steps[-1]['t'] if steps else None)
            if not t1 or now - t1 > 86400 * RECENT_DAYS:
                continue
            recent = [st for st in steps if st.get('t') and now - st['t'] < 86400 * RECENT_DAYS] or steps[-50:]
            status = ('waiting' if r.get('awaitingUserResponse') else
                      'running' if now - t1 < 600 else 'idle')
            kids = []
            for cid, info in sent_to.items():
                cst = parsed.get(cid, ([], {}, {}))[0]
                c1 = cst[-1]['t'] if cst else info['t1']
                kids.append({'id': 'grok:' + cid, 'agent': 'grok', 'title': info['name'] or cid,
                             'prompt': (rows.get(cid) or {}).get('description') or '',
                             't0': info['t0'], 't1': c1, 'steps': cst,
                             'status': 'running' if c1 and now - c1 < 600 else 'completed'})
            for auto_id, a in autos.items():
                kids.append({'id': f'grok-auto:{aid}:{auto_id}', 'agent': 'grok-auto', 'title': a['name'],
                             'prompt': '', 't0': a['t0'], 't1': a.get('t1'), 'steps': a['steps'],
                             'status': 'closed' if a.get('deleted') else 'idle'})
            tasks['grok:' + aid] = {'id': 'grok:' + aid, 'agent': 'grok',
                                    'title': r.get('name') or 'Grok bot',
                                    'prompt': r.get('description') or '', 'dir': None,
                                    't0': recent[0]['t'] if recent else None, 't1': t1, 'status': status,
                                    'steps': recent, 'children': kids}

    def agy_tokens(self, cid):
        """只读一个 agy 对话的用量表（很小），按文件变化缓存。"""
        cache = self.__dict__.setdefault('agy_tok_cache', {})
        path = AGY_DIR / 'conversations' / (cid + '.db')
        try:
            sig = tuple((q.stat().st_mtime, q.stat().st_size) for q in (path, Path(str(path) + '-wal')) if q.exists())
        except OSError:
            return 0
        hit = cache.get(cid)
        if hit and hit[0] == sig:
            return hit[1]
        conv = AgyConv(cid)
        try:
            with closing(sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=1)) as c:
                conv.read_usage(c)
        except sqlite3.Error:
            return 0
        cache[cid] = (sig, conv.tokens)
        return conv.tokens

    def usage_summary(self):
        """各家今天 / 近 7 天用了多少 token（只算已解析的本机日志）。"""
        today = datetime.now().strftime('%Y-%m-%d')
        week = {(datetime.now().timestamp() - 86400 * i) for i in range(7)}
        week = {datetime.fromtimestamp(x).strftime('%Y-%m-%d') for x in week}
        out = {}
        for agent, logs in (('claude', list(self.claude.values())), ('codex', list(self.codex.values()))):
            tday = twk = 0
            for lg in logs:
                for d, n in (getattr(lg, 'tokens', None) or {}).items():
                    if d == today:
                        tday += n
                    if d in week:
                        twk += n
            out[agent] = {'today': tday, 'week': twk}
        # Gemini（agy）：用量表里没有每次调用的时间，按对话最后活动那天算（大致）
        gday = gwk = 0
        for a in agy_index():
            if not a.get('t1') or a['t1'] < 1e9:   # 有的对话时间是空值（年份 0）
                continue
            d = datetime.fromtimestamp(a['t1']).strftime('%Y-%m-%d')
            if d not in week:
                continue
            n = self.agy_tokens(a['cid'])
            gwk += n
            if d == today:
                gday += n
        out['gemini'] = {'today': gday, 'week': gwk}
        gb_logs = [g for g in getattr(self, 'grokb_cache', {}).values() if not (g.cwd or '').rstrip('/').endswith('/grok-probe')]
        gb_days = [(g, g.tokens_by_day()) for g in gb_logs]   # Grok Build：usage.json 里每一轮都有结束时间
        # 额度页：最近 30 天每天各家用量 + 最近 7 天每个项目用量
        days = [datetime.fromtimestamp(datetime.now().timestamp() - 86400 * i).strftime('%Y-%m-%d') for i in range(29, -1, -1)]
        dset = set(days)
        daily = {d: {'claude': 0, 'codex': 0, 'gemini': 0, 'grokbuild': 0} for d in days}
        projects = {}
        for agent, logs in (('claude', list(self.claude.values())), ('codex', list(self.codex.values()))):
            for lg in logs:
                proj = project_of(getattr(lg, 'cwd', None) or '') or ''
                for d, n in (getattr(lg, 'tokens', None) or {}).items():
                    if d in dset:
                        daily[d][agent] += n
                    if d in week:
                        p = projects.setdefault(proj, {'claude': 0, 'codex': 0, 'gemini': 0, 'grokbuild': 0})
                        p[agent] += n
        for a in agy_index():
            if not a.get('t1') or a['t1'] < 1e9:
                continue
            d = datetime.fromtimestamp(a['t1']).strftime('%Y-%m-%d')
            if d not in dset:
                continue
            n = self.agy_tokens(a['cid'])
            daily[d]['gemini'] += n
            if d in week:
                proj = project_of(a.get('cwd') or a.get('dir') or '') or ''
                projects.setdefault(proj, {'claude': 0, 'codex': 0, 'gemini': 0, 'grokbuild': 0})['gemini'] += n
        for g, byday in gb_days:
            proj = project_of(g.cwd or '') or ''
            for d, n in byday.items():
                if d in dset:
                    daily[d]['grokbuild'] += n
                if d in week:
                    projects.setdefault(proj, {'claude': 0, 'codex': 0, 'gemini': 0, 'grokbuild': 0})['grokbuild'] += n
        out['daily'] = [{'day': d, **daily[d]} for d in days]
        out['projects'] = sorted(({'project': k, **v, 'total': sum(v.values())} for k, v in projects.items()), key=lambda x: -x['total'])[:12]
        return out

    # ---- 对外：列表和详情
    def summary(self, live):
        tasks = self.build(live)
        self._tasks_snap = tasks      # 后台每 8 秒整理一次；点开任务详情直接用这一份，不再整个重扫日志
        self._snap_t = time.time()
        out = []
        overrides = getattr(self, 'category_overrides', {}) or {}
        for t in tasks.values():
            kids = t['children']
            count = {}
            for k in kids:
                count[k['agent']] = count.get(k['agent'], 0) + 1
            out.append({'id': t['id'], 'agent': t['agent'], 'title': t['title'], 'dir': t['dir'],
                        't0': t['t0'], 't1': t['t1'], 'status': t['status'],
                        'steps_n': len(t['steps'] or []), 'children_n': len(kids), 'children_by_agent': count,
                        'running_children': sum(1 for k in kids if k['status'] == 'running'),
                        'failed_children': sum(1 for k in kids if k['status'] == 'failed'),
                        'unknown_children': sum(1 for k in kids if k['status'] == 'unknown'),
                        'silence': round(time.time() - (t['t1'] or time.time())),   # 多久没动静（秒）
                        'tokens': (t.get('tokens_self') or 0) + sum(k.get('tokens') or 0 for k in kids),
                        'tokens_self': t.get('tokens_self') or 0,
                        'last_text': next((st['text'] for st in reversed(t['steps'] or []) if st.get('kind') != 'mark'), ''),
                        'category': overrides.get(t['id']) or auto_category(t),
                        'memory_ids': t.get('memory_ids') or [],
                        'category_manual': t['id'] in overrides,
                        'project': t.get('project'), 'outputs_n': len(t.get('outputs') or [])})
        out.sort(key=lambda x: -(x['t1'] or 0))
        return out[:200]

    # ---- 对话原文（总调度对话页用）：你说的 / 它回的，完整文字（每步详情只存 800 字，不够当聊天记录）
    def messages(self, task_id, limit=120):
        agent, _, sid = task_id.partition(':')
        if agent == 'gemini':
            return self.agy_messages(sid, limit)
        # 这里不拿整理任务的锁（后台整理可能同时在改这几个表）：先整份拷一份再找，拷贝本身是一步完成的
        src = (next((pth for pth in list(self.claude) if Path(pth).stem == sid), None) if agent == 'claude'
               else getattr(next((l for l in list(self.codex.values()) if l.id == sid), None), 'path', None) if agent == 'codex'
               else getattr(next((g for g in list(getattr(self, 'grokb_cache', {}).values()) if g.id == sid), None), 'path', None) if agent == 'grokbuild' else None)
        if not src and sid and re.fullmatch(r'[\w-]{8,80}', sid):
            # 刚开的新对话：后台下一轮扫描前还没登记，直接按编号去记录文件夹里找（不然头一两分钟读不到回复）
            pat = {'claude': os.path.expanduser('~/.claude/projects/*/' + sid + '.jsonl'),
                   'codex': os.path.expanduser('~/.codex/sessions/*/*/*/*' + sid + '.jsonl')}.get(agent)
            hit = sorted(glob.glob(pat)) if pat else []
            src = hit[0] if hit else None
        try:
            st = os.stat(src) if src else None
        except OSError:
            st = None
        key = (task_id, st.st_size if st else 0, st.st_mtime if st else 0)
        if self.__dict__.get('_msg_ver') != MSG_VER:   # 读法改了（比如新认出生成的图）：旧的解析结果不能再用
            self._msg_cache, self._msg_inc, self._msg_ver = {}, {}, MSG_VER
        cache = self.__dict__.setdefault('_msg_cache', {})
        if key in cache:
            res = cache.pop(key)    # 挪到最后：按最近用过的顺序排，满了先丢最久没看的
            cache[key] = res
            return res
        # 只解析新增的部分：同一个文件变长了就从上次读到的地方接着读（大对话几十 MB，不能每秒从头解析）
        inc = self.__dict__.setdefault('_msg_inc', {})
        S0 = inc.get(task_id)
        if not S0 or S0['src'] != src or not st or st.st_ino != S0['ino'] or st.st_size < S0['off']:
            S0 = {'src': src, 'ino': st.st_ino if st else 0, 'off': 0, 'out': [], 'asking': {}, 'last': None}
            inc.pop(task_id, None)
            inc[task_id] = S0
            while len(inc) > 80:          # 最多记 80 段对话的增量读取进度（最早打开的先丢，再打开时重读）
                inc.pop(next(iter(inc)))
        out = S0['out']
        for m in out:
            m.pop('ask', None)
        def push(role, t, text, tool=None):
            text = (text or '').strip()
            if role == 'assistant' and out and out[-1]['role'] == 'assistant':
                m = out[-1]
                if text:
                    m['text'] = (m['text'] + '\n\n' + text).strip()[:20000]
                if tool:
                    m['tools'].append(tool)
                return
            if role == 'assistant' and not text and not tool:
                return
            if role == 'user' and (not text or is_noise(text)):
                return
            out.append({'role': role, 't': t, 'text': text[:20000], 'tools': [tool] if tool else []})
        def lines(path):
            try:
                with open(path, 'rb') as f:
                    f.seek(S0['off'])
                    while True:
                        raw = f.readline()
                        if not raw or not raw.endswith(b'\n'):
                            break   # 最后半行还没写完：下次再读
                        S0['off'] = f.tell()
                        # 和 ClaudeLog.update 一样：API 原始请求备份等对话里用不到的行不解析；
                        # 超长行先剥掉截图的 base64 再解析（大对话 600 多 MB，大半是这些）
                        if agent == 'claude' and any(k in raw[:400] for k in SKIP_TYPES):
                            continue
                        if len(raw) > 50_000:
                            raw = B64_RE.sub(b'""', raw)
                        try:
                            yield json.loads(raw)
                        except ValueError:
                            continue
            except OSError:
                return
        if agent == 'claude':
            path = src   # 上面找好的（已登记的，或刚开的新对话按编号找到的）
            asking = S0['asking']   # 它问你的选择题（AskUserQuestion）：还没回答的挂在最后一条上，界面画成可点的卡
            for d in lines(path) if path else []:
                if d.get('isSidechain') or d.get('isMeta'):
                    continue
                typ, msg, t = d.get('type'), d.get('message') or {}, ts(d.get('timestamp'))
                if typ == 'system' and d.get('subtype') == 'compact_boundary':
                    S0['compacts'] = S0.get('compacts', 0) + 1   # 被自动 / 手动压缩过几次
                    continue
                c = msg.get('content')
                items = [{'type': 'text', 'text': c}] if isinstance(c, str) else (c or [])
                if typ == 'user':
                    for i in items:
                        # 自动判断档拦下的操作：挂在它那一轮回复上，界面画成「被拦下了 · 放行这一次」
                        if isinstance(i, dict) and i.get('type') == 'tool_result' and i.get('is_error'):
                            rc = i.get('content')
                            rtxt = rc if isinstance(rc, str) else ' '.join(x.get('text', '') for x in rc or [] if isinstance(x, dict))
                            if 'denied by the Claude Code auto mode classifier' in (rtxt or ''):
                                host = next((m for m in reversed(out) if m['role'] == 'assistant'), None)
                                if host is not None:
                                    reason = (rtxt.split('Reason:', 1)[1] if 'Reason:' in rtxt else '').strip().split('\n')[0][:300]
                                    host.setdefault('blocked', []).append({'what': S0.setdefault('tools', {}).get(i.get('tool_use_id'), ''), 'reason': reason, 't': t,
                                                                            # 被拦的是一条终端命令：留下编号和原文，「放行这一次」按原文加一条只管这一条命令的放行规则
                                                                            'id': i.get('tool_use_id') or '', 'cmd': S0.setdefault('cmds', {}).get(i.get('tool_use_id'), '')})
                        if isinstance(i, dict) and i.get('type') == 'tool_result' and i.get('tool_use_id') in asking:
                            q = asking.pop(i.get('tool_use_id'))
                            rc = i.get('content')
                            ans = rc if isinstance(rc, str) else ' '.join(x.get('text', '') for x in rc or [] if isinstance(x, dict))
                            ans = re.sub(r'^Your questions have been answered:\s*', '', ans or '').split('. You can now continue')[0]
                            host = next((m for m in reversed(out) if m['role'] == 'assistant'), None)
                            if host is not None:
                                host.setdefault('asks', []).append({'q': ' / '.join(x.get('question', '') for x in q['questions']), 'a': ans[:400], 'error': bool(i.get('is_error'))})
                    txt = '\n'.join(strip_reminders(i.get('text', '')) for i in items if isinstance(i, dict) and i.get('type') == 'text')
                    # 你用 ! 直接跑的终端命令：记录里是 <bash-input>…</bash-input>，紧跟一条 <bash-stdout>/<bash-stderr> 输出
                    # 命令显示成「! 命令」（界面才能跟「发送中」对上），输出挂在这条命令上，不单独算一句
                    bi = re.match(r'\s*<bash-input>([\s\S]*?)</bash-input>', txt)
                    if bi:
                        push('user', t, '! ' + bi.group(1).strip())
                        if out and out[-1]['role'] == 'user':
                            out[-1]['shell'] = ''
                        txt = txt[bi.end():]
                    if re.match(r'\s*<bash-(stdout|stderr)>', txt):
                        so = '\n'.join(x.strip() for x in re.findall(r'<bash-(?:stdout|stderr)>([\s\S]*?)</bash-(?:stdout|stderr)>', txt) if x.strip())
                        host = out[-1] if out and out[-1]['role'] == 'user' and 'shell' in out[-1] else None
                        if host is not None:
                            host['shell'] = so.replace('(Bash completed with no output)', '').strip()[:4000]
                        txt = ''
                    if txt.strip():
                        push('user', t, txt)
                elif typ == 'assistant':
                    for i in items:
                        if not isinstance(i, dict):
                            continue
                        if i.get('type') == 'text':
                            push('assistant', t, i.get('text'))
                        elif i.get('type') == 'tool_use':
                            desc = claude_desc(i.get('name'), i.get('input') or {})
                            tools = S0.setdefault('tools', {})
                            tools[i.get('id')] = desc if isinstance(desc, str) else str((desc or {}).get('text') or (desc or {}).get('label') or '')
                            while len(tools) > 300:
                                tools.pop(next(iter(tools)))
                            if i.get('name') == 'Bash' and isinstance((i.get('input') or {}).get('command'), str):
                                cmds = S0.setdefault('cmds', {})
                                cmds[i.get('id')] = i['input']['command'][:8000]
                                while len(cmds) > 300:
                                    cmds.pop(next(iter(cmds)))
                            if i.get('name') == 'ExitPlanMode' and str((i.get('input') or {}).get('plan') or '').strip():
                                push('assistant', t, '**方案**\n\n' + str(i['input']['plan']).strip())   # 方案原文放进对话里，确认前能读到
                            push('assistant', t, '', desc)
                            if i.get('name') == 'AskUserQuestion':
                                asking[i.get('id')] = {'t': t, 'questions': [{'question': str(x.get('question', ''))[:300], 'header': str(x.get('header', ''))[:40], 'multiSelect': bool(x.get('multiSelect')),
                                                                         'options': [{'label': str(o.get('label', ''))[:120], 'description': str(o.get('description', ''))[:200]} for o in (x.get('options') or [])[:8] if isinstance(o, dict)]}
                                                                        for x in ((i.get('input') or {}).get('questions') or [])[:4] if isinstance(x, dict)]}
            if asking and out and out[-1]['role'] == 'assistant':
                out[-1]['ask'] = list(asking.values())[-1]
        elif agent == 'codex':
            asking = S0.setdefault('asking', {})   # 它用 request_user_input_async 问你的选择题：问完这一轮就结束了，你的回答是下一句话
            for d in lines(src) if src else []:
                p2, t = d.get('payload') or {}, ts(d.get('timestamp'))
                if d.get('type') == 'event_msg' and p2.get('type') == 'item_completed':
                    it = p2.get('item') or {}
                    # Codex 自己生的图：它以为界面已经显示了（回复里不再贴），这里把图放进它这一轮的回复
                    if it.get('type') == 'Extension' and it.get('kind') == 'image_gen.generation' and it.get('status') == 'completed' and str(it.get('savedPath') or '').startswith('/'):
                        push('assistant', t, f"![生成的图片](<{it['savedPath']}>)")
                    continue
                if d.get('type') != 'response_item':
                    continue
                if p2.get('type') == 'message':
                    if p2.get('role') not in ('user', 'assistant'):
                        continue   # developer / system：Codex 自己的系统说明，不是对话
                    txt = '\n'.join(c.get('text', '') for c in p2.get('content') or [] if isinstance(c, dict))
                    if p2.get('role') == 'user' and asking and not txt.lstrip().startswith(('<', '# AGENTS.md')):
                        qs = [q for a in asking.values() for q in a['questions']]
                        asking.clear()   # 你说的下一句就是回答
                        host = next((m for m in reversed(out) if m['role'] == 'assistant'), None)
                        if host is not None:
                            host.setdefault('asks', []).append({'q': ' / '.join(q['question'] for q in qs), 'a': txt.strip()[:400], 'error': False})
                    push('user' if p2.get('role') == 'user' else 'assistant', t, txt)
                elif p2.get('type') in ('custom_tool_call', 'function_call'):
                    push('assistant', t, '', codex_desc(p2))
                    if p2.get('name') == 'request_user_input_async':
                        try:
                            qa = json.loads(p2.get('arguments') or '{}')
                        except ValueError:
                            qa = {}
                        qs = [{'question': str(x.get('title') or x.get('question') or '')[:300], 'header': '', 'multiSelect': False,
                               'options': [{'label': str(o if not isinstance(o, dict) else o.get('label', ''))[:120], 'description': ''} for o in (x.get('options') or [])[:8]]}
                              for x in ((qa.get('questions') if isinstance(qa, dict) else None) or [])[:4] if isinstance(x, dict)]
                        if qs:
                            asking[p2.get('call_id') or str(t)] = {'t': t, 'questions': qs, 'async': True}
            if asking and out and out[-1]['role'] == 'assistant':
                out[-1]['ask'] = list(asking.values())[-1]
        elif agent == 'grokbuild':
            # 和上面找 src 一样先整份拷一份再找：后台整理可能同时在往 grokb_cache 里加，直接遍历会报「字典在遍历时改了大小」
            g = next((g for g in list(getattr(self, 'grokb_cache', {}).values()) if g.id == sid), None)
            last = S0['last']
            for d in lines(g.path) if g else []:
                u, t = (d.get('params') or {}).get('update') or {}, d.get('timestamp')
                k = u.get('sessionUpdate')
                if k in ('user_message_chunk', 'agent_message_chunk'):
                    role, txt = ('user' if k == 'user_message_chunk' else 'assistant'), ((u.get('content') or {}).get('text') or '')
                    if last == role and out and out[-1]['role'] == role:
                        out[-1]['text'] = (out[-1]['text'] + txt)[:20000]
                    else:
                        push(role, t, txt)
                    last = role
                elif k == 'tool_call':
                    push('assistant', t, '', grokb_desc(u.get('title'), u.get('rawInput') or {}))
                    last = 'tool'
            S0['last'] = last
        if len(out) > 600:
            del out[:len(out) - 600]
        res = [dict(m, tools=list(m['tools']), **({'asks': list(m['asks'])} if m.get('asks') else {}), **({'blocked': list(m['blocked'])} if m.get('blocked') else {})) for m in out[-limit:]]
        for k in [k for k in cache if k[0] == task_id]:
            del cache[k]
        cache[key] = res
        while len(cache) > 40:      # 以前看过的每段对话都一直留着；只留最近看过的 40 段
            cache.pop(next(iter(cache)))
        return res

    def detail(self, task_id, live, fresh=True):
        # 只读后台每 8 秒整理好的那一份。以前查不到就当场整个重扫日志：后台刚重启时快照是空的，
        # 每个详情请求都重扫一遍、排队锁着别的请求，压力测试里最慢等了 525 秒。新任务等下一轮整理（页面会自己再问）
        tasks = self.__dict__.get('_tasks_snap')
        t = tasks.get(task_id) if tasks else None
        if not t:
            return None
        t = dict(t)
        if fresh:   # 拿到了整理的锁：收起来的长内容就地解开（不到 1 毫秒一段），之后半小时不再收
            self.thaw_lists([t.get('steps')] + [k.get('steps') for k in t.get('children') or []])
        if t['agent'] == 'gemini' and t.get('cid'):
            conv = self.agy_conv(t['cid']) if fresh else self.agy.get(t['cid'])   # 拿不到锁时用上次读好的，不在这里重读
            if conv is not None:
                t['steps'] = conv.steps
            if conv is not None and getattr(conv, 'files', None):   # Gemini 写过的文件：整理时没读它的每一步，这里补上再汇总产出
                t['files'] = {**(t.get('files') or {}), **conv.files}
                self.place(t)
        # 拷一份给页面：和「收起 / 解开」用同一把锁（后台整理可能正好在收这几段）；没拿到整理的锁时不改原数据，
        # 还收着的长内容只解到拷贝里
        with _COLD_LOCK:
            cold = {} if fresh else self.cold_fields([t.get('steps')] + [k.get('steps') for k in t.get('children') or []])

            def cp(lst):
                lst = lst or []
                add = cold.get(id(lst)) or {}
                out = []
                for i in range(max(0, len(lst) - MAX_STEPS), len(lst)):
                    d = {kk: vv for kk, vv in lst[i].items() if kk != 'spawn'}
                    if i in add:
                        if add[i][0] is not None:
                            d['detail'] = add[i][0]
                        if add[i][1] is not None:
                            d['result'] = add[i][1]
                    out.append(d)
                return out
            kids = [dict(k, steps=cp(k['steps']), steps_n=len(k['steps'] or [])) for k in t['children']]
            t['steps'] = cp(t['steps'])
        for k in kids:
            k.pop('spawn', None)
        t['children'] = kids
        t['tokens'] = (t.get('tokens_self') or 0) + sum(k.get('tokens') or 0 for k in t['children'])
        t['agent_names'] = AGENT_NAME
        overrides = getattr(self, 'category_overrides', {}) or {}
        t['category'] = overrides.get(task_id) or auto_category(t)
        t['categories'] = CATEGORY_NAMES
        return t


# ---------- Gemini（agy）对话原文：日常聊天 / 任务对话页用 ----------
def _agy_steps_messages(path, limit=120):
    """agy 对话库：类型 14 = 你说的，类型 15 = 它回的。回复正文在记录里会出现两次（只出现一次的是它的内部思考，不显示）。"""
    from collections import Counter
    out, last_t = [], None
    err = []

    def rows():
        try:
            yield from agy_tail(path, 600, 'step_type in (14, 15)')
        except sqlite3.Error as e:
            err.append(e)
    for idx, typ, payload in rows():
        if not isinstance(payload, (bytes, bytearray)):
            continue
        strings, nums = [], []
        _walk(bytes(payload), strings, nums)
        t = next((n for n in nums if 1.6e9 < n < 2.2e9), None) or last_t
        last_t = t
        if typ == 14:
            k = next((i for i, x in enumerate(strings) if re.fullmatch(r'[0-9a-f]{32}', x)), None)
            text = strings[k + 1] if k is not None and k + 1 < len(strings) else ''
            if text and not is_noise(text):
                out.append({'role': 'user', 't': t, 'text': text[:20000], 'tools': []})
            continue
        try:
            k = strings.index('agent_misalignment_response')
        except ValueError:
            k = 10
        rest, tok = strings[k + 1:], strings[0] if strings else ''
        cnt = Counter(rest)
        names = {rest[i + 1] for i, x in enumerate(rest) if x.startswith('call_') and i + 1 < len(rest)}   # 工具名也会重复出现，不是正文
        text = '\n\n'.join(dict.fromkeys(x for x in rest if cnt[x] > 1 and x != tok and x.strip() and x not in names
                                           and not x.startswith(('call_', '{')) and not re.fullmatch(r'[a-z]+(?:_[a-z]+)+', x)))
        tools = []
        for i, x in enumerate(rest):
            if x.startswith('call_') and i + 1 < len(rest):
                args = rest[i + 2] if i + 2 < len(rest) and rest[i + 2].lstrip().startswith('{') else ''
                tools.append(agy_desc(rest[i + 1], args))
        if not text and not tools:
            continue
        if out and out[-1]['role'] == 'assistant':     # 连着几步都是它：合成一条
            m = out[-1]
            if text:
                m['text'] = (m['text'] + '\n\n' + text).strip()[:20000]
            m['tools'] += tools
        else:
            out.append({'role': 'assistant', 't': t, 'text': text[:20000], 'tools': tools})
    if err:
        return []   # 读到一半出错：当没读到（和以前一样），下次再读
    return out[-limit:]


def find_session(agent, cwd, created, exclude=()):
    """Codex / Gemini 开终端时不知道会话编号：按「同一个文件夹、在终端开了之后才开始」找它的对话，取最早没被别的终端认领的那个。"""
    cwd = os.path.realpath(cwd or '')
    cands = []
    if agent == 'codex':
        # 只看终端打开那天前后的日期文件夹（sessions/年/月/日）：以前每次把几百个历史记录都 stat 一遍，在移动硬盘上很慢
        from datetime import datetime as _dt, timedelta as _td
        days = {(_dt.fromtimestamp(created) + _td(days=k)).strftime('%Y/%m/%d') for k in (-1, 0, 1)} | {_dt.now().strftime('%Y/%m/%d')}
        paths = [p for d in sorted(days) for p in glob.glob(os.path.expanduser(f'~/.codex/sessions/{d}/*.jsonl'))]
        for p in paths:
            try:
                if os.path.getmtime(p) < created - 60:
                    continue
                with open(p, 'rb') as fh:
                    d = json.loads(fh.readline())
            except (OSError, ValueError):
                continue
            pl = d.get('payload') or {}
            if d.get('type') != 'session_meta' or os.path.realpath(pl.get('cwd') or '') != cwd:
                continue
            t0 = ts(pl.get('timestamp')) or ts(d.get('timestamp')) or 0
            if t0 >= created - 30 and re.fullmatch(r'[\w-]{8,80}', str(pl.get('id') or '')):
                cands.append((t0, 'codex:' + pl['id']))
    elif agent == 'gemini':
        for a in agy_index():
            if os.path.realpath(a.get('dir') or '') == cwd and (a.get('t0') or 0) >= created - 30:
                cands.append((a['t0'], 'gemini:' + a['cid']))
    cands = sorted(c for c in cands if c[1] not in exclude)
    return cands[0][1] if cands else None


# ---------- 任务缓存：带签名的 pickle（防止缓存文件被换掉后在后台执行代码） ----------
_SIG = b'VOLVOX-SIG1'


def _cache_key():
    p = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'app-token')
    try:
        with open(p, 'rb') as f:
            k = f.read().strip()
        return k if len(k) >= 32 else None
    except OSError:
        return None


def cache_dumps(obj):
    import hashlib, hmac, pickle
    data = pickle.dumps(obj)
    k = _cache_key()
    return _SIG + hmac.new(k, data, hashlib.sha256).digest() + data if k else data


def cache_loads(blob):
    """只读带正确签名的缓存；没签名 / 签名不对的一律当没有（重新整理）。"""
    import hashlib, hmac, pickle
    k = _cache_key()
    if not k or not blob.startswith(_SIG):
        raise ValueError('任务缓存没有签名，重新整理')
    mac, data = blob[len(_SIG):len(_SIG) + 32], blob[len(_SIG) + 32:]
    if not hmac.compare_digest(mac, hmac.new(k, data, hashlib.sha256).digest()):
        raise ValueError('任务缓存签名不对，重新整理')
    return pickle.loads(data)


def cold_path(path):
    return Path(str(path) + '.cold')


def _hot_sig(g):
    """活跃部分有没有变：各日志读到哪了、各表多大（没变就不重写磁盘）"""
    hot = [l for logs in (g.claude, g.codex) for l in list(logs.values()) if not l.__dict__.get('_cold')]
    gb = list(getattr(g, 'grokb_cache', {}).values())
    return (len(hot), sum(getattr(l, 'offset', 0) for l in hot), len(gb), sum(getattr(x, 'offset', 0) for x in gb),
            len(g.agy), len(getattr(g, 'codex_titles', {}) or {}), g.__dict__.get('_evict_t'))


def cache_dumps_split(g, force=False):
    """存盘分两份：活跃的（变了才写，最多 5 分钟一次）+ 收起来的对话（收 / 解开过才写）。
    以前每 5 分钟把 34MB 整份重写一遍。返回 (活跃那份, 收起来那份)，没变的那份是 None。在整理的锁里调用。"""
    frozen = {k: {p: l for p, l in list(getattr(g, k).items()) if l.__dict__.get('_cold')} for k in ('claude', 'codex')}
    csig = _cold_sig(g)
    cold = None
    if force or csig != g.__dict__.get('_cold_sig'):
        cold = cache_dumps(frozen)
    hsig = _hot_sig(g)
    main = None
    if force or cold is not None or hsig != g.__dict__.get('_hot_sig'):
        h = TaskGraph.__new__(TaskGraph)
        h.__dict__.update(g.__getstate__())
        h.claude = {p: l for p, l in g.claude.items() if p not in frozen['claude']}
        h.codex = {p: l for p, l in g.codex.items() if p not in frozen['codex']}
        main = cache_dumps(h)
    return main, cold, (csig, hsig)


def cache_commit(g, sigs):
    """两份都写成功了：记下这次存的是什么样子（下次没变就不写）"""
    g._cold_sig, g._hot_sig = sigs


def _cold_sig(g):
    """收起来的那些对话：哪几段、各自收到哪、压缩块的校验（不用内存地址：解开再收的新块可能正好占同一个地址）"""
    return frozenset((str(p), getattr(l, 'offset', 0), len(l._cold[0]), zlib.crc32(l._cold[0]))
                     for k in ('claude', 'codex') for p, l in list(getattr(g, k).items()) if l.__dict__.get('_cold'))


def cache_merge_cold(g, path):
    """读回收起来的那份（活跃那份里已经有的以活跃那份为准）"""
    try:
        d = cache_loads(cold_path(path).read_bytes())
    except Exception:
        return 0   # 没有 / 坏了：这些对话下次用到时从头重读
    n = 0
    for k in ('claude', 'codex'):
        cur = getattr(g, k)
        for p, l in (d.get(k) or {}).items():
            if p not in cur:
                cur[p] = l
                n += 1
    g._cold_sig = None   # 磁盘上那份里可能还有已经回到活跃那份里的旧对话：启动后第一次存盘照写一遍
    g._hot_sig = _hot_sig(g)
    return n


def cache_load(path):
    g = cache_loads(Path(path).read_bytes())
    cache_merge_cold(g, path)
    return g


def cache_save(g, path):
    main, cold, sigs = cache_dumps_split(g, force=True)
    cache_write(cold_path(path), cold)   # 先写收起来的那份，再写活跃的
    cache_write(path, main)
    cache_commit(g, sigs)


def cache_write(path, blob):
    from fsutil import atomic_write   # 用到时才导入：taskgraph 也会被单独当脚本跑（脚本所在文件夹在 sys.path 里）
    atomic_write(path, blob, mode=0o600)


if __name__ == '__main__':
    # 首次整理在单独进程里做：解析几个上百 MB 的日志会留下几百 MB 内存碎片，进程退出就全还给系统。
    # 用法：python3 taskgraph.py <缓存文件>
    import pickle
    import sys
    import taskgraph as _tg   # 用模块名导入，缓存里的类才能被后台读回去
    g = _tg.TaskGraph()
    g.summary({})
    _tg.cache_save(g, sys.argv[1])
