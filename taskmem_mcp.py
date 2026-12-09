#!/usr/bin/env python3
"""taskmem：同一个大任务里，Claude Code / Codex / Gemini(agy) 共用的「任务记忆」。

MCP stdio 服务（每家 Agent 各起一个进程，读写同一批本机文件，用文件锁防冲突）。
存储：~/Library/Application Support/Volvox/task-memory/<任务编号>.json（另渲染一份 .md 方便人看）
只存结论和索引，不搬文件：产物只记路径、是什么、谁做的、状态。
"""
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import sys
import time
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import projbrain   # 项目内共享记忆（和 Volvox 项目页共用一份）
from fsutil import atomic_write   # noqa: E402  原子写（临时文件 + os.replace），各模块共用一份

STORE = Path(os.environ.get('TASKMEM_STORE') or Path.home() / 'Library/Application Support/Volvox/task-memory')   # 环境变量仅供测试
LOCK = STORE / '.lock'
PROTOCOL = '2025-06-18'
LIMITS = {'decisions': 12, 'todo': 10, 'dead_ends': 10, 'artifacts': 60, 'item': 140, 'text': 500}

INSTRUCTIONS = """共享任务记忆（taskmem）：让同一个大任务里的多个 Agent 接力时不用从头摸索、不重复返工。
- 你要把活派给别的 Agent（codex exec、agy -p、子代理等），而且这件事会有多步接力时：先调用 task_open 拿到任务编号，然后在派出去的提示词里加一行「共享任务：<编号>」。
- 你收到的提示词里有「共享任务：<编号>」时：开工先调用 task_read 看当前状态和已有产物（别重复做已经做过的、别再走「走不通的路」）；做完、结束前调用 task_write 写交接（做了什么、产出在哪、注意什么；有新定下的事 / 待办 / 走不通的路也一起写）。
- 只写结论，不写过程；每条尽量一句话。没有「共享任务」编号的普通对话不用管这个工具。
项目共享记忆（project_memory_*）：和「共享任务」不同，它属于整个项目、长期有效，只在这个项目文件夹里生效，三家 Agent 都会在项目的 AGENTS.md 里读到。
- 发现值得这个项目长期记住的事（定下来的做法、待办、踩过的坑、关键文件在哪）时，调用 project_memory_write 记一条；一条一句话，别记过程和临时状态。
- 想看全部条目（含已完成的待办）用 project_memory_read。
派活（dispatch*）：把活派给别家 Agent 时用这几个工具，不要自己在命令行里敲 codex exec / agy -p / grok -p / claude -p。
- 先 agents_status 看分工表和各家额度水位；再 dispatch（一件活）或 dispatch_parallel（几家比稿 / 拆开并行）。
- Volvox 会按分工表和额度挑人、失败自动换家、把完整日志存好，只回一张短回执；没做完就用 dispatch_status 等。
- 一定写清：要做什么、task_type、做成什么样算完成（acceptance）、相关文件路径；只读的活写 write=false。
- 审查别家的成果：task_type=review，exclude 填原作者。比稿做完后的选择交给用户。"""

TOOLS = [
    {'name': 'project_memory_write',
     'description': '给当前项目的共享记忆加一条（整个项目长期有效，Claude/Codex/Gemini 都能在 AGENTS.md 里读到）。只记值得长期记住的：已定的做法、待办、走不通的路、关键文件在哪。',
     'inputSchema': {'type': 'object', 'properties': {
         'kind': {'type': 'string', 'enum': list(projbrain.KINDS), 'description': 'decision=已定的事 todo=待办 dead_end=走不通的路 artifact=关键文件 note=备注'},
         'text': {'type': 'string', 'description': '一句话，300 字以内'},
         'project': {'type': 'string', 'description': '可选：项目文件夹路径，默认是当前工作目录所在的项目'}},
         'required': ['kind', 'text']}},
    {'name': 'project_memory_read',
     'description': '读当前项目的全部共享记忆条目（含已完成的待办）。平时 AGENTS.md 里已经有，不必每次读。',
     'inputSchema': {'type': 'object', 'properties': {'project': {'type': 'string'}}}},
    {'name': 'task_open',
     'description': '开一个共享任务（或用 task_id 重新打开已有的），返回任务编号。派活给别的 Agent 前调用一次，把「共享任务：<编号>」写进派出去的提示词。',
     'inputSchema': {'type': 'object', 'properties': {
         'title': {'type': 'string', 'description': '任务名，短一点，例如「最长的一秒 配乐连贯」'},
         'goal': {'type': 'string', 'description': '这件事最终要达到什么，一两句话'},
         'task_id': {'type': 'string', 'description': '可选：已有的任务编号，用来重新打开'}},
         'required': ['title', 'goal']}},
    {'name': 'task_read',
     'description': '读共享任务的当前状态：目标、已定的事、待办、走不通的路、产物清单。默认不带交接记录；需要时 log="recent" 看最近 5 条，或用 query 按关键词查。',
     'inputSchema': {'type': 'object', 'properties': {
         'task_id': {'type': 'string'},
         'log': {'type': 'string', 'enum': ['none', 'recent', 'all'], 'description': '要不要带交接记录，默认 none'},
         'query': {'type': 'string', 'description': '可选：按关键词筛交接记录'}},
         'required': ['task_id']}},
    {'name': 'task_write',
     'description': '做完一段活后写交接（只追加，不会覆盖别人的）。可以顺便登记产物、补充已定的事 / 待办 / 走不通的路、勾掉做完的待办。',
     'inputSchema': {'type': 'object', 'properties': {
         'task_id': {'type': 'string'},
         'agent': {'type': 'string', 'description': '你是谁，例如 Claude / Codex / Gemini / Claude 子代理'},
         'did': {'type': 'string', 'description': '做了什么、结果如何，一两句话'},
         'notes': {'type': 'string', 'description': '可选：后面的人要注意什么'},
         'outputs': {'type': 'array', 'description': '可选：产物', 'items': {'type': 'object', 'properties': {
             'path': {'type': 'string'}, 'what': {'type': 'string'},
             'state': {'type': 'string', 'description': '例如 草稿 / 已通过 / 作废'}}, 'required': ['path', 'what']}},
         'decisions': {'type': 'array', 'items': {'type': 'string'}, 'description': '可选：新定下来的事'},
         'todo': {'type': 'array', 'items': {'type': 'string'}, 'description': '可选：新增待办'},
         'done_todo': {'type': 'array', 'items': {'type': 'string'}, 'description': '可选：已完成的待办（写原文或开头几个字）'},
         'dead_ends': {'type': 'array', 'items': {'type': 'string'}, 'description': '可选：试过但走不通的路，写清为什么'}},
         'required': ['task_id', 'agent', 'did']}},
    {'name': 'task_list',
     'description': '列出最近的共享任务（编号、名字、更新时间），找不到编号时用。',
     'inputSchema': {'type': 'object', 'properties': {}}},
]


# ---------------------------------------------------------------- 存储
def cut(s, n):
    s = re.sub(r'\s+', ' ', str(s or '')).strip()
    return s if len(s) <= n else s[:n - 1] + '…'


def path_of(tid):
    if not re.fullmatch(r'[\w一-鿿\-]{3,60}', tid or ''):
        raise ValueError('任务编号格式不对：' + str(tid))
    return STORE / (tid + '.json')


class Locked:
    def __enter__(self):
        STORE.mkdir(parents=True, exist_ok=True)
        self.f = open(LOCK, 'a')
        fcntl.flock(self.f, fcntl.LOCK_EX)
        return self

    def __exit__(self, *a):
        fcntl.flock(self.f, fcntl.LOCK_UN)
        self.f.close()


def load(tid):
    p = path_of(tid)
    if not p.exists():
        raise ValueError(f'没有这个共享任务：{tid}（可以用 task_list 查最近的）')
    return json.loads(p.read_text())


def save(task):
    task['updated'] = time.time()
    p = path_of(task['id'])
    atomic_write(p, json.dumps(task, ensure_ascii=False, indent=1))
    p.with_suffix('.md').write_text(render(task, log='all'))


def stamp(t):
    return datetime.fromtimestamp(t).strftime('%m-%d %H:%M')


def render(task, log='none', query=None):
    lines = [f"# 共享任务 {task['id']}：{task['title']}", f"目标：{task['goal']}"]
    for key, head in (('decisions', '已定的事'), ('todo', '待办'), ('dead_ends', '走不通的路')):
        items = task['state'].get(key) or []
        if items:
            lines.append(f'\n## {head}')
            lines += [f'- {x}' for x in items]
    arts = task.get('artifacts') or []
    if arts:
        lines.append(f'\n## 产物（{len(arts)}）')
        lines += [f"- {a['path']} · {a['what']} · {a.get('by', '')}{(' · ' + a['state']) if a.get('state') else ''}"
                  for a in arts]
    entries = task.get('log') or []
    if query:
        q = query.lower()
        entries = [e for e in entries if q in json.dumps(e, ensure_ascii=False).lower()]
    if log == 'recent':
        entries = entries[-5:]
    if log != 'none' or query:
        lines.append(f'\n## 交接记录（{len(entries)} 条）')
        for e in entries:
            s = f"- {stamp(e['t'])} {e['agent']}：{e['did']}"
            if e.get('notes'):
                s += f"（注意：{e['notes']}）"
            lines.append(s)
    elif entries:
        lines.append(f"\n（另有 {len(entries)} 条交接记录，需要时 task_read 带 log=\"recent\" 或 query 查看）")
    return '\n'.join(lines)


def _items(v):
    """列表参数：Agent 有时直接传一个字符串（按字符遍历会出乱子），统一成列表；其他类型当没传。"""
    if isinstance(v, str):
        return [v]
    return [x for x in v if isinstance(x, (str, int, float))] if isinstance(v, list) else []


def merge(items, new, limit):
    for x in _items(new):
        x = cut(x, LIMITS['item'])
        if x and x not in items:
            items.append(x)
    return items[-limit:]   # 超出上限只留最新的，防止记忆越滚越长


def count(task, kind, chars):
    st = task.setdefault('stats', {'reads': 0, 'read_chars': 0, 'writes': 0, 'write_chars': 0})
    st[kind + 's'] += 1
    st[kind + '_chars'] += chars


# ---------------------------------------------------------------- 工具
def task_open(a):
    with Locked():
        if a.get('task_id') and path_of(a['task_id']).exists():
            task = load(a['task_id'])
        else:
            slug = re.sub(r'[^\w一-鿿]+', '-', a.get('title', '任务')).strip('-')[:16] or '任务'
            tid = f"{datetime.now():%m%d}-{slug}-{secrets.token_hex(2)}"
            task = {'id': tid, 'title': cut(a['title'], 60), 'goal': cut(a['goal'], 300), 'created': time.time(),
                    'state': {'decisions': [], 'todo': [], 'dead_ends': []}, 'artifacts': [], 'log': [],
                    'opened_from': os.getcwd()}
        save(task)
    return (f"共享任务编号：{task['id']}\n派活时在提示词里加一行：共享任务：{task['id']}\n"
            f"（对方会先 task_read 再干活，做完 task_write 交接。）\n\n" + render(task))


def task_read(a):
    with Locked():
        task = load(a['task_id'])
        text = render(task, a.get('log') or 'none', a.get('query'))
        count(task, 'read', len(text))
        save(task)
    return text


def task_write(a):
    with Locked():
        task = load(a['task_id'])
        now, agent = time.time(), cut(a.get('agent') or 'Agent', 30)
        entry = {'t': now, 'agent': agent, 'did': cut(a['did'], LIMITS['text'])}
        if a.get('notes'):
            entry['notes'] = cut(a['notes'], LIMITS['text'])
        outs = a.get('outputs') or []
        outs = [o for o in outs if isinstance(o, dict)] if isinstance(outs, list) else []   # 格式不对的产物条目跳过
        if outs:
            entry['outputs'] = [o.get('path') for o in outs]
        task['log'].append(entry)
        st = task['state']
        st['decisions'] = merge(st.get('decisions') or [], a.get('decisions'), LIMITS['decisions'])
        st['dead_ends'] = merge(st.get('dead_ends') or [], a.get('dead_ends'), LIMITS['dead_ends'])
        todo = merge(st.get('todo') or [], a.get('todo'), LIMITS['todo'])
        for done in _items(a.get('done_todo')):
            d = cut(done, LIMITS['item'])
            if not d:
                continue   # 空串以前会 startswith('') 命中全部，把待办清空
            # 原样对上就算；前 8 个字对上也算（Agent 常常只抄半句），太短的只认原样
            todo = [x for x in todo if not (x == d or (len(d) >= 8 and x.startswith(d[:8])))]
        st['todo'] = todo
        arts = {x['path']: x for x in task.get('artifacts') or []}
        for o in outs:
            if o.get('path'):
                arts[o['path']] = {'path': cut(o['path'], 200), 'what': cut(o.get('what'), 80), 'by': agent,
                                   'state': cut(o.get('state'), 20), 't': now}
        task['artifacts'] = sorted(arts.values(), key=lambda x: x.get('t', 0))[-LIMITS['artifacts']:]
        count(task, 'write', len(json.dumps(a, ensure_ascii=False)))
        save(task)
    return f"已写入共享任务 {task['id']}（第 {len(task['log'])} 条交接）。"


def task_list(a):
    STORE.mkdir(parents=True, exist_ok=True)
    rows = []
    for p in sorted(STORE.glob('*.json'), key=lambda p: p.stat().st_mtime, reverse=True)[:10]:
        try:
            t = json.loads(p.read_text())
            rows.append(f"- {t['id']} · {t['title']} · 更新于 {stamp(t.get('updated', t['created']))} · {len(t.get('log', []))} 条交接")
        except (OSError, ValueError, KeyError):
            continue
    return '最近的共享任务：\n' + ('\n'.join(rows) if rows else '（还没有）')


# ---------------------------------------------------------------- 派活（调 Volvox 后台）
VOLVOX = Path(os.environ.get('VOLVOX_RUNTIME') or Path.home() / 'Library/Application Support/Volvox')
TYPES_DOC = ('hard=最难最要紧 · final_review=重要成果最终验收 · architecture=难的架构 / 大改动 · code=日常开发修 Bug · script=脚本批量处理 · '
             'experiment=试探原型并行小实验 · hardware_legal=硬件电路法律核查 · video=看视频审片 · visual_review=界面视觉评审 · '
             'long_doc=长文档 / 整个项目初读 · research=查最新资料 · realtime=查 X 上的讨论和刚发生的事 · writing_zh=中文长文文案 · '
             'image_real=生图写实 · image_layout=生图信息图排版 · review=审查')
AGENT_ENUM = ['auto', 'fable', 'claude', 'codex', 'gemini', 'grokbuild']


def _api(path, body=None, timeout=70):
    import urllib.request
    import urllib.error
    tok = (VOLVOX / 'app-token').read_text().strip()
    port = os.environ.get('VOLVOX_PORT', '8790')
    req = urllib.request.Request(f'http://127.0.0.1:{port}{path}', data=json.dumps(body, ensure_ascii=False).encode() if body is not None else None,
                                 headers={'X-App-Token': tok, 'Content-Type': 'application/json'}, method='POST' if body is not None else 'GET')
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read() or b'{}')
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read()).get('error')
        except ValueError:
            msg = str(e)
        raise ValueError(msg or str(e))
    except OSError as e:
        raise ValueError('连不上 Volvox 后台：' + str(e))


NAMES = {'claude': 'Claude', 'fable': 'Fable 5.2', 'codex': 'Codex', 'gemini': 'Gemini', 'grokbuild': 'Grok Build'}
STATUS = {'running': '还在做', 'succeeded': '做完了', 'failed': '失败', 'timeout': '超时停下', 'cancelled': '已取消'}


def _fmt(r):
    took = int((r.get('t1') or time.time()) - r.get('t0', time.time()))
    head = f"[{r['id']}] {(r.get('label') + ' · ') if r.get('label') else ''}{NAMES.get(r.get('agent'), r.get('agent'))}（{r.get('model')}）· {STATUS.get(r['status'], r['status'])} · {took // 60} 分 {took % 60} 秒"
    lines = [head]
    if r.get('fallback'):
        lines.append('换过：' + '；'.join(f"{NAMES.get(f['agent'], f['agent'])}（{f['why']}）" for f in r['fallback']))
    if r['status'] == 'running':
        lines.append("还没做完：过一会儿调用 dispatch_status，run_ids 填 " + r['id'] + " 再看。")
    if r.get('summary'):
        lines.append('回执：' + r['summary'][:900])
    if r.get('error'):
        lines.append('问题：' + r['error'][:300])
    if r.get('changed'):
        lines.append(f"改动的文件（{len(r['changed'])} 个）：" + '；'.join(r['changed'][:12]) + (' …' if len(r['changed']) > 12 else ''))
    if r.get('worktree') and r['status'] == 'succeeded':
        lines.append('改动在独立工作区里，还没并回项目：要不要并回去由用户在 Volvox 里决定（派活卡上的「并回项目」）。')
    if r.get('out_dir'):
        lines.append('产出目录：' + r['out_dir'])
    return '\n'.join(lines)


def _project(a):
    return a.get('project') or os.getcwd()


def agents_status(a):
    d = _api('/api/ws/dispatch/agents')
    lv = {'green': '绿', 'yellow': '黄', 'red': '红', 'unknown': '未知'}
    rows = [f"- {x['name']}（{x['id']}）：{'能用' if x['available'] else '没装'} · 额度{lv[x['level']]}" + (f"（剩 {x['remaining_pct']}%）" if x['remaining_pct'] is not None else '') for x in d['agents']]
    cloud = ('\nGrok Bot 云端定时任务（cloud_routine 可触发，异步、结果不回到这里）：' + '、'.join(r['name'] for r in d['cloud_routines'])) if d['cloud_routines'] else ''
    return '各家现在：\n' + '\n'.join(rows) + '\n\n' + d['rules'] + cloud


def dispatch_task(a):
    body = {'action': 'start', 'task_type': a.get('task_type', ''), 'prompt': a.get('prompt', ''), 'project': _project(a),
            'files': a.get('files') or [], 'acceptance': a.get('acceptance') or [], 'prefer': a.get('agent') or 'auto',
            'model': a.get('model') or '', 'effort': a.get('effort') or '', 'write': a.get('write', True) is not False,
            'exclude': a.get('exclude') or [], 'shared_task': a.get('shared_task') or '', 'isolation': a.get('isolation') or 'auto',
            'from_term': os.environ.get('AGENTBAR_TERM', ''), 'wait': min(int(a.get('wait_sec') or 40), 50)}
    d = _api('/api/ws/dispatch', body)
    return '\n\n'.join(_fmt(r) for r in d['runs'])


def dispatch_parallel(a):
    tasks = [{'prefer': t.get('agent') or 'auto', 'label': t.get('label') or '', **({'prompt': t['prompt']} if t.get('prompt') else {})} for t in (a.get('tasks') or [])][:4]
    if len(tasks) < 2:
        raise ValueError('并行 / 比稿至少要两家')
    body = {'action': 'parallel', 'tasks': tasks, 'task_type': a.get('task_type', ''), 'prompt': a.get('prompt', ''), 'project': _project(a),
            'files': a.get('files') or [], 'acceptance': a.get('acceptance') or [], 'write': a.get('write', True) is not False,
            'shared_task': a.get('shared_task') or '', 'from_term': os.environ.get('AGENTBAR_TERM', ''), 'wait': min(int(a.get('wait_sec') or 40), 50)}
    d = _api('/api/ws/dispatch', body)
    return (f"比稿 / 并行编号 {d['batch']}（每家在独立的工作区或输出目录里做，互不覆盖；最后选哪个交给用户）\n\n" +
            '\n\n'.join(_fmt(r) for r in d['runs']))


def dispatch_status(a):
    ids = a.get('run_ids') or ([a['run_id']] if a.get('run_id') else [])
    if not ids:
        raise ValueError('要给 run_ids')
    d = _api('/api/ws/dispatch/run?id=' + ','.join(ids) + '&wait=' + str(min(int(a.get('wait_sec') or 40), 50)), timeout=70)
    return '\n\n'.join(_fmt(r) for r in d['runs']) or '没找到这些派活'


def cloud_routine(a):
    d = _api('/api/ws/dispatch', {'action': 'cloud', 'name': a.get('name', ''), 'text': a.get('text', '')})
    return ('已触发 Grok Bot 云端任务「%s」：它在云端异步跑，结果会出现在 Grok Bot 里（或这个任务自己设定的去处），不会回到这里。' % a.get('name')) if d.get('ok') else ('触发失败：%s %s' % (d.get('status'), d.get('error', '')))


DISPATCH_TOOLS = [
    {'name': 'agents_status', 'description': '看分工表和各家 Agent（Fable 5.2 / Claude / Codex / Gemini / Grok Build）现在能不能用、额度水位。派活前先看一眼。',
     'inputSchema': {'type': 'object', 'properties': {}}},
    {'name': 'dispatch', 'description': '把一件活派给别家 Agent（Volvox 按分工表和额度挑人、失败自动换家、只回短回执）。最多等 wait_sec 秒，没做完返回编号，用 dispatch_status 接着等。task_type 可选：' + TYPES_DOC,
     'inputSchema': {'type': 'object', 'required': ['prompt', 'task_type'], 'properties': {
         'prompt': {'type': 'string', 'description': '要做什么：目标、约束、要什么格式的结果'},
         'task_type': {'type': 'string', 'description': '活的类型（见上）'},
         'acceptance': {'type': 'array', 'items': {'type': 'string'}, 'description': '做成什么样算完成，一条一句'},
         'files': {'type': 'array', 'items': {'type': 'string'}, 'description': '相关文件的绝对路径（传路径，不要贴全文）'},
         'project': {'type': 'string', 'description': '项目文件夹的绝对路径（默认当前文件夹；总调度派活时要写）'},
         'agent': {'type': 'string', 'enum': AGENT_ENUM, 'description': '指定谁做；默认 auto 按分工表'},
         'model': {'type': 'string', 'description': '指定模型（一般不用填）'},
         'effort': {'type': 'string', 'description': '思考强度（一般不用填）'},
         'write': {'type': 'boolean', 'description': '能不能改文件；只读的活（审查、调研）写 false'},
         'exclude': {'type': 'array', 'items': {'type': 'string', 'enum': AGENT_ENUM[1:]}, 'description': '不要派给谁（审查时排除原作者）'},
         'shared_task': {'type': 'string', 'description': '共享任务编号（有的话）'},
         'wait_sec': {'type': 'integer', 'description': '最多等几秒（默认 40，最多 50）'}}}},
    {'name': 'dispatch_parallel', 'description': '同一件事让 2～4 家各做一遍（比稿）或者拆开并行。每家在独立工作区 / 输出目录里，互不覆盖；做完由用户在 Volvox 里比较、选择。只用在关键决策上。',
     'inputSchema': {'type': 'object', 'required': ['prompt', 'tasks'], 'properties': {
         'prompt': {'type': 'string', 'description': '共同的要求'},
         'tasks': {'type': 'array', 'items': {'type': 'object', 'properties': {'agent': {'type': 'string', 'enum': AGENT_ENUM}, 'label': {'type': 'string'}, 'prompt': {'type': 'string', 'description': '这一家单独的要求（可不填）'}}}},
         'task_type': {'type': 'string'}, 'acceptance': {'type': 'array', 'items': {'type': 'string'}},
         'files': {'type': 'array', 'items': {'type': 'string'}}, 'project': {'type': 'string'}, 'write': {'type': 'boolean'},
         'shared_task': {'type': 'string'}, 'wait_sec': {'type': 'integer'}}}},
    {'name': 'dispatch_status', 'description': '看派出去的活做到哪了、拿回执；最多等 wait_sec 秒（默认 40）。',
     'inputSchema': {'type': 'object', 'properties': {'run_ids': {'type': 'array', 'items': {'type': 'string'}}, 'wait_sec': {'type': 'integer'}}}},
    {'name': 'cloud_routine', 'description': '触发用户在 Grok Bot 里设好的云端定时任务（Mac 合盖也能跑；异步，结果不回到这里）。名字见 agents_status。不会扣储值的任务才自动触发；拿不准就先问用户。',
     'inputSchema': {'type': 'object', 'required': ['name'], 'properties': {'name': {'type': 'string'}, 'text': {'type': 'string', 'description': '要它做的事'}}}},
]
TOOLS += DISPATCH_TOOLS

HANDLERS = {'task_open': task_open, 'task_read': task_read, 'task_write': task_write, 'task_list': task_list}


# ---------------------------------------------------------------- MCP stdio
CLIENT = {'name': ''}


def _who():
    n = (CLIENT.get('name') or '').lower()
    return 'Claude' if 'claude' in n else 'Codex' if 'codex' in n else 'Gemini' if ('gemini' in n or 'antigravity' in n or 'agy' in n) else (CLIENT.get('name') or 'Agent')


def _registered(root):
    """只往 Volvox 登记过的项目里写：项目根（设置里选的项目文件夹）下面的某个项目，或单独加的项目。
    项目根本身、家目录、/ 这些不算（AGENTS.md 会被下面所有项目继承，CLAUDE.md 会被追加一行）。"""
    try:
        cfg = json.loads((VOLVOX / 'workspace.json').read_text())
    except (OSError, ValueError):
        return False
    real = os.path.realpath(str(root))
    if real in (os.path.realpath(str(Path.home())), '/', '/Users', '/Volumes'):
        return False
    paths = lambda k: [os.path.realpath(p).rstrip('/') for p in (cfg.get(k) or []) if isinstance(p, str) and p.strip()]
    if any(real.startswith(b + '/') for b in paths('roots')):
        return True
    chats = os.path.realpath(str(VOLVOX / 'chats'))
    if real == chats or real.startswith(chats + '/'):
        return True   # 「直接聊」的对话文件夹（Volvox 自己的运行目录）：直接聊的工作目录就是 chats 本身，没有子文件夹
    return any(real == b or real.startswith(b + '/') for b in paths('extra_projects'))


def project_memory_write(a):
    root = projbrain.project_root(a.get('project') or os.getcwd())
    if not _registered(root):
        raise ValueError(f'「{root}」不在 Volvox 登记的项目里，没有写。共享记忆只能记在 Volvox 管的项目文件夹里（设置 → 项目文件夹）。')
    e = projbrain.add(root, a.get('kind'), a.get('text'), by=_who())
    return f'已记到项目「{root.name}」的共享记忆（{projbrain.KINDS[e["kind"]]}）：{e["text"]}'


def project_memory_read(a):
    root = projbrain.project_root(a.get('project') or os.getcwd())
    ent = projbrain.load(root)['entries']
    if not ent:
        return f'项目「{root.name}」还没有共享记忆。'
    rows = [f'[{projbrain.KINDS.get(e.get("kind"), "备注")}{"·已完成" if e.get("done") else ""}] {e.get("text")}（{e.get("by")}）' for e in ent]
    return f'项目「{root.name}」的共享记忆（{len(ent)} 条）：\n' + '\n'.join(rows)


def reply(mid, result=None, error=None):
    msg = {'jsonrpc': '2.0', 'id': mid}
    if error:
        msg['error'] = error
    else:
        msg['result'] = result
    sys.stdout.write(json.dumps(msg, ensure_ascii=False) + '\n')
    sys.stdout.flush()


def main():
    for line in sys.stdin:
        try:
            m = json.loads(line)
        except ValueError:
            continue
        if not isinstance(m, dict):
            continue
        method, mid = m.get('method'), m.get('id')
        if mid is None:
            continue   # 通知不用回
        # 坏参数（类型不对、缺字段）只回一条错误，服务本身不能崩（崩了这一家 Agent 的 taskmem 工具就全没了）
        try:
            params = m.get('params') if isinstance(m.get('params'), dict) else {}
            if method == 'initialize':
                ci = params.get('clientInfo')
                CLIENT['name'] = str(ci.get('name', '')) if isinstance(ci, dict) else ''
                ver = params.get('protocolVersion') or PROTOCOL
                reply(mid, {'protocolVersion': ver, 'capabilities': {'tools': {}},
                            'serverInfo': {'name': 'taskmem', 'version': '1.0'}, 'instructions': INSTRUCTIONS})
            elif method == 'tools/list':
                reply(mid, {'tools': TOOLS})
            elif method == 'tools/call':
                fn = HANDLERS.get(params.get('name')) if isinstance(params.get('name'), str) else None
                if not fn:
                    reply(mid, error={'code': -32601, 'message': '没有这个工具'})
                    continue
                args = params.get('arguments') or {}
                try:
                    if not isinstance(args, dict):
                        raise ValueError('参数格式不对：arguments 要是一个对象')
                    text, err = fn(args), False
                except KeyError as e:
                    text, err = f'出错：缺少参数 {e}', True
                except Exception as e:   # TypeError / AttributeError 等：参数类型不对
                    text, err = '出错：' + (str(e) or type(e).__name__), True
                reply(mid, {'content': [{'type': 'text', 'text': text}], 'isError': err})
            elif method == 'ping':
                reply(mid, {})
            else:
                reply(mid, error={'code': -32601, 'message': 'Method not found'})
        except Exception as e:
            try:
                reply(mid, error={'code': -32603, 'message': '内部错误：' + str(e)[:200]})
            except Exception:
                pass


HANDLERS.update({'project_memory_write': project_memory_write, 'project_memory_read': project_memory_read,
                 'agents_status': agents_status, 'dispatch': dispatch_task, 'dispatch_parallel': dispatch_parallel,
                 'dispatch_status': dispatch_status, 'cloud_routine': cloud_routine})


if __name__ == '__main__':
    main()
