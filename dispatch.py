"""Volvox 派活执行器（总调度方案 v2）。

总调度不再自己敲 codex exec / agy -p / grok -p，而是调 Volvox 的派活工具（taskmem MCP 里的 dispatch*）：
Volvox 按「分工表 + 各家实时额度」挑人 → 用各家最稳的无界面方式启动 → 需要时开独立工作区 →
限流 / 额度用完 / 崩溃自动换下一家 → 完整日志落盘，只把 ≤300 字回执交回去。

分工表：~/Library/Application Support/Volvox/routing.json（设置里能改）。
每次派活：~/Library/Application Support/Volvox/dispatch/<编号>/（提示词、日志、回执、改动补丁）。
"""
import base64
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import threading
import time
import urllib.error
import urllib.request

from fsutil import atomic_write   # 原子写（临时文件 + os.replace），各模块共用一份
from gitmerge import apply_3way   # 补丁 3 方合并回项目（和 parallel.py 共用）
from agents import AGENTS, APP_BIN_DIRS, BIN_DIRS   # 各家命令行怎么写（目录表）

ROOT = Path(os.environ.get('VOLVOX_RUNTIME') or Path.home() / 'Library/Application Support/Volvox')
CFG = ROOT / 'routing.json'
RUNS = ROOT / 'dispatch'
INDEX = RUNS / 'index.json'
LOCK = threading.RLock()
ON_DONE = None   # 后台设置：派活做完时调用（念回执）

AGENT_NAME = {k: a['name'] for k, a in AGENTS.items() if a.get('dispatch')}   # 能派活的几家（顺序 = 目录表顺序）
DEFAULT_MODEL = {k: AGENTS[k].get('default_model') or '' for k in AGENT_NAME}
DEFAULT_EFFORT = {k: AGENTS[k].get('default_effort') or '' for k in AGENT_NAME}   # 只有 Codex 写了（不跟着它的全局配置走）

DEFAULT_TYPES = [
    ('hard', '最难最要紧：架构定方向、疑难 Bug、要想得很完整的方案', ['fable', 'claude', 'gemini'], {}),
    ('final_review', '重要成果的最终验收 / 复核', ['fable', 'claude', 'codex'], {}),
    ('architecture', '难的架构、大改动、跨很多文件', ['claude', 'fable', 'gemini'], {}),
    ('code', '日常开发、修 Bug、补测试', ['claude', 'codex', 'grokbuild'], {'claude': 'claude-sonnet-5-5'}),
    ('script', '边界清楚的脚本、批量处理、数据清洗', ['codex', 'grokbuild', 'claude'], {}),
    ('experiment', '试探、原型、并行小实验', ['grokbuild', 'gemini', 'codex'], {'grokbuild': 'grok-4.7-build-fast'}),
    ('hardware_legal', '硬件 / 电路 / 法律条文核查', ['grokbuild', 'claude'], {}),
    ('video', '看视频、审片、音视频拆解', ['gemini'], {}),
    ('visual_review', '界面 / 视觉评审', ['gemini', 'claude'], {}),
    ('long_doc', '长文档、整个项目初读', ['gemini', 'claude'], {}),
    ('research', '查最新资料：官方文档、论文', ['gemini', 'grokbuild'], {}),
    ('realtime', '查 X 上的讨论、刚发生的事', ['grokbuild', 'gemini'], {}),
    ('writing_zh', '中文长文、方案、报告、文案', ['claude', 'fable', 'gemini'], {}),
    ('image_real', '生图：写实、精准改图', ['codex', 'gemini'], {}),
    ('image_layout', '生图：信息图、海报排版、快速多版', ['gemini', 'codex'], {}),
    ('review', '审查（自动排除原作者，换一家审）', ['codex', 'claude', 'gemini', 'grokbuild'], {}),
]
MODES = {'eco': '省额度', 'balanced': '均衡', 'quality': '极致质量'}

INFRA_RE = re.compile(r'cannot ask for approval|rate.?limit|usage limit|quota|429|overloaded|too many requests|exceeded your|insufficient|credit balance|'
                      r'ECONN|ETIMEDOUT|network error|unauthori[sz]ed|not logged in|please (log|sign) ?in|login required|'
                      r'额度|限流|登录', re.I)


# ---------------------------------------------------------------- 分工表
def default_config():
    return {'mode': 'balanced', 'types': [{'id': i, 'name': n, 'order': o, 'models': m} for i, n, o, m in DEFAULT_TYPES],
            'cloud': []}


def load_config():
    try:
        c = json.loads(CFG.read_text())
        base = default_config()
        known = {t['id'] for t in c.get('types', [])}
        c['types'] = c.get('types') or base['types']
        c['types'] += [t for t in base['types'] if t['id'] not in known]   # 新加的类型补进去
        c.setdefault('mode', 'balanced')
        c.setdefault('cloud', [])
        return c
    except (OSError, ValueError):
        return default_config()


MASK = '••••••••'


def public_config():
    """给页面看的配置：云端任务的密钥只说「已填」，不把原文发到页面上。"""
    c = load_config()
    c['cloud'] = [dict(r, key=MASK if r.get('key') else '', secret=MASK if r.get('secret') else '') for r in c.get('cloud') or []]
    return c


def save_config(c):
    base = default_config()
    old_cloud = {r.get('url'): r for r in load_config().get('cloud') or []}
    out = {'mode': c.get('mode') if c.get('mode') in MODES else 'balanced', 'types': [], 'cloud': []}
    ids = {t['id'] for t in base['types']}
    for t in c.get('types') or []:
        if t.get('id') in ids:
            order = [a for a in t.get('order') or [] if a in AGENT_NAME]
            out['types'].append({'id': t['id'], 'name': next(x['name'] for x in base['types'] if x['id'] == t['id']),
                                 'order': list(dict.fromkeys(order)) or next(x['order'] for x in base['types'] if x['id'] == t['id']),
                                 'models': {k: str(v)[:60] for k, v in (t.get('models') or {}).items() if k in AGENT_NAME}})
    for r in c.get('cloud') or []:
        if r.get('url', '').startswith('https://'):
            prev = old_cloud.get(r['url']) or {}
            keep = lambda k: prev.get(k, '') if str(r.get(k) or '') == MASK else str(r.get(k) or '')[:400]   # 没改（还是打码的）就用原来的
            out['cloud'].append({'name': str(r.get('name') or '云端任务')[:40], 'url': r['url'][:400],
                                 'key': keep('key'), 'secret': keep('secret'),
                                 'note': str(r.get('note') or '')[:200]})
    atomic_write(CFG, json.dumps(out, ensure_ascii=False, indent=1), mode=0o600)   # 里面有云端任务的密钥：只有你自己能读
    return load_config()


# ---------------------------------------------------------------- 各家能不能用、额度水位
def _bin(name):
    extra = [os.path.expanduser(d) for d in BIN_DIRS + APP_BIN_DIRS]
    return shutil.which(name, path=os.pathsep.join(extra + os.environ.get('PATH', '').split(os.pathsep)))


BIN = {k: AGENTS[k]['bin'] for k in AGENT_NAME}


def remaining(agent, quota):
    """剩余百分比（看最紧的那个窗口）；没有数据返回 None。"""
    key = (AGENTS.get(agent) or {}).get('base', agent)   # Fable 的额度就是 Claude 的
    ws = (quota.get(key) or {}).get('windows') or []
    if agent == 'claude':
        ws = [w for w in ws if 'fable' not in (w.get('name') or '')]
    elif agent == 'fable':
        ws = [w for w in ws if 'fable' in (w.get('name') or '') or w.get('name') == 'five_hour']
    elif agent == 'gemini':
        ws = [w for w in ws if (w.get('name') or '').startswith('gemini-')] or ws
    used = [float(w.get('used') or 0) for w in ws if w.get('used') is not None]
    return round(100 - max(used)) if used else None


def level(rem):
    return 'unknown' if rem is None else 'green' if rem > 30 else 'yellow' if rem >= 15 else 'red'


def agents_status(quota):
    cfg = load_config()
    out = []
    for a in AGENT_NAME:
        rem = remaining(a, quota)
        out.append({'id': a, 'name': AGENT_NAME[a], 'available': bool(_bin(BIN[a])), 'remaining_pct': rem, 'level': level(rem),
                    'default_model': DEFAULT_MODEL[a] or '默认'})
    return {'mode': cfg['mode'], 'mode_name': MODES[cfg['mode']], 'agents': out,
            'types': [{'id': t['id'], 'name': t['name'], 'order': t['order']} for t in cfg['types']],
            'cloud_routines': [{'name': r['name'], 'note': r.get('note', '')} for r in cfg['cloud']],
            'rules': rules_text(cfg, out)}


def rules_text(cfg=None, status=None):
    cfg = cfg or load_config()
    lv = {s['id']: s for s in status or []}
    tag = lambda a: AGENT_NAME[a] + ({'green': '', 'yellow': '（黄灯）', 'red': '（红灯）', 'unknown': ''}[lv[a]['level']] if a in lv else '')
    rows = [f"- {t['name']}（task_type={t['id']}）：" + ' → '.join(tag(a) for a in t['order']) for t in cfg['types']]
    return ('分工表（task_type → 首选 → 备选；Volvox 会按额度水位自动挑，绿 >30% / 黄 15–30% / 红 <15%）：\n' + '\n'.join(rows) +
            f"\n当前模式：{MODES[cfg['mode']]}。Fable 5.2 是 Claude 包月里单独的一份周额度，绿灯就优先用在最难最要紧的活上。")


def pick(task_type, prefer, exclude, quota, mode=None):
    """按分工表 + 水位排出候选顺序。返回 [(agent, model, why)]。"""
    cfg = load_config()
    mode = mode or cfg['mode']
    t = next((x for x in cfg['types'] if x['id'] == task_type), None)
    order = list(t['order']) if t else ['claude', 'codex', 'gemini', 'grokbuild']
    if prefer and prefer != 'auto':
        order = [prefer] + [a for a in order if a != prefer]
    order = [a for a in order if a not in (exclude or []) and _bin(BIN[a])]
    special = task_type in ('hard', 'final_review', 'video')
    green, yellow, red = [], [], []
    for a in order:
        lv = level(remaining(a, quota))
        if lv in ('green', 'unknown') or (lv == 'yellow' and (mode == 'quality' or special)):
            green.append(a)
        elif lv == 'yellow':
            yellow.append(a)
        else:
            red.append(a)
    if mode == 'eco' and 'fable' in green and task_type not in ('hard', 'final_review'):
        green.remove('fable'); yellow.append('fable')
    seq = green + yellow + ([prefer] if prefer in red else [])
    # 指名要谁做（不是 auto）：黄灯也排第一，只有红灯才往后让；以前黄灯会被绿灯的挤到后面，指名 Codex 却派给了 Gemini
    if prefer and prefer != 'auto' and prefer in yellow:
        seq = [prefer] + [a for a in seq if a != prefer]
    models = (t or {}).get('models') or {}
    return [(a, models.get(a) or DEFAULT_MODEL[a], 'yellow' if a in yellow else 'red' if a in red else 'green') for a in seq]


# ---------------------------------------------------------------- 派活记录
def _load_index():
    try:
        return json.loads(INDEX.read_text())
    except (OSError, ValueError):
        return []


RUNS_MEM = {}


def _save(run):
    with LOCK:
        RUNS_MEM[run['id']] = run
        if len(RUNS_MEM) > 200:          # 内存里只留最近 200 次（没跑完的不丢；其余要看时从磁盘读）
            for k in [k for k, v in RUNS_MEM.items() if v.get('status') not in ('running', 'queued')][:len(RUNS_MEM) - 200]:
                RUNS_MEM.pop(k, None)
        RUNS.mkdir(parents=True, exist_ok=True)
        (RUNS / run['id']).mkdir(exist_ok=True)
        (RUNS / run['id'] / 'run.json').write_text(json.dumps(run, ensure_ascii=False, indent=1))
        idx = [r for r in _load_index() if r != run['id']] + [run['id']]
        INDEX.write_text(json.dumps(idx[-400:]))


def get(rid):
    if not re.fullmatch(r'r\d{8}-\d{6}-[0-9a-f]{4}', rid or ''):
        return None
    with LOCK:
        if rid in RUNS_MEM:
            return RUNS_MEM[rid]
    try:
        r = json.loads((RUNS / rid / 'run.json').read_text())
    except (OSError, ValueError):
        return None
    if r.get('status') in ('running', 'queued'):
        live = _adopt(r)   # 后台重启过，但进程还在跑 / 已经跑完留下了输出：接着收尾，不记成失败
        if live:
            return live
        r['status'], r['error'] = 'failed', 'Volvox 后台重启过，这次派活中断了'
    return r


def list_runs(terms=None, project=None, limit=60):
    out = []
    for rid in reversed(_load_index()):
        r = get(rid)
        if not r:
            continue
        if terms and r.get('from_term') not in terms:
            continue
        if project and r.get('project') != project:
            continue
        out.append(public(r))
        if len(out) >= limit:
            break
    return out


def public(r):
    return {k: v for k, v in r.items() if k not in ('prompt_full',)}


# ---------------------------------------------------------------- 开工
PROCS = {}


def _git(cwd, *args, check=False):
    # core.quotePath=false：中文文件名原样输出（不然是 \344\270\255 这种八进制转义）；
    # 按 UTF-8 解码、坏字节替换掉：遇到 GBK 等非 UTF-8 的文件名 / 内容也不抛错
    return subprocess.run(['git', '-c', 'core.quotePath=false', '-C', str(cwd), *args], capture_output=True,
                          encoding='utf-8', errors='replace', timeout=60, check=check)


def _status(cwd):
    """git status 的改动清单，一行一个「XY 路径」。用 -z 拿原样路径（带空格 / 中文的不加引号），改名只记新名字。"""
    toks = _git(cwd, 'status', '--porcelain', '-uall', '-z').stdout.split('\0')
    out, i = [], 0
    while i < len(toks):
        t = toks[i]
        i += 1
        if len(t) < 4:
            continue
        if t[0] in 'RC':
            i += 1   # -z 格式里改名 / 复制后面跟着原来的名字
        out.append(t)
    return '\n'.join(out)


def is_git(p):
    try:
        return _git(p, 'rev-parse', '--show-toplevel').returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def _new_id():
    return time.strftime('r%Y%m%d-%H%M%S-') + os.urandom(2).hex()


def start(req, quota, allowed):
    """req: task_type, prompt, project, files, acceptance, prefer, model, effort, write, isolation, exclude,
            from_term, batch, label, shared_task。返回 run（status=running）。"""
    project = str(req.get('project') or '')
    if not project or not os.path.isdir(project) or not allowed(project):
        raise ValueError('项目文件夹不对：要在 Volvox 管的项目里')
    prompt = str(req.get('prompt') or '').strip()
    if not prompt:
        raise ValueError('没有说要做什么')
    cands = pick(req.get('task_type') or '', req.get('prefer') or 'auto', req.get('exclude') or [], quota)
    if not cands:
        raise ValueError('没有能派的 Agent（都没装、被排除了，或者额度都红灯了）')
    rid = _new_id()
    run = {'id': rid, 'batch': req.get('batch') or '', 'label': str(req.get('label') or '')[:40],
           'from_term': str(req.get('from_term') or ''), 'project': project, 'task_type': req.get('task_type') or '',
           'title': re.sub(r'\s+', ' ', prompt)[:60], 'prompt_full': prompt[:20000],
           'files': [str(f) for f in (req.get('files') or [])][:30], 'acceptance': [str(a) for a in (req.get('acceptance') or [])][:12],
           'write': bool(req.get('write', True)), 'isolation': req.get('isolation') or 'auto',
           'model_req': str(req.get('model') or ''), 'effort': str(req.get('effort') or ''),
           'shared_task': str(req.get('shared_task') or ''),
           'candidates': [c[0] for c in cands], 'fallback': [], 'status': 'running', 't0': time.time(), 't1': None,
           'agent': cands[0][0], 'model': '', 'summary': '', 'error': '', 'changed': [], 'diff': None, 'tokens': None,
           'cwd': project, 'worktree': '', 'out_dir': '', 'merged': False}
    # 隔离：同时有几家在写同一个项目（比稿 / 并行）时，写代码的开独立工作区，其他的写到独立输出目录
    iso = run['isolation']
    if iso == 'auto':
        iso = ('worktree' if is_git(project) else 'artifact') if (run['write'] and run['batch']) else 'none'
    if iso == 'worktree' and not is_git(project):
        iso = 'artifact'
    run['isolation'] = iso
    d = RUNS / rid
    d.mkdir(parents=True, exist_ok=True)
    if iso == 'worktree':
        top = _git(project, 'rev-parse', '--show-toplevel').stdout.strip()
        base = _git(top, 'stash', 'create').stdout.strip() or _git(top, 'rev-parse', 'HEAD').stdout.strip()
        wt = d / 'worktree'
        r = _git(top, 'worktree', 'add', '--detach', str(wt), base)
        if r.returncode != 0:
            raise ValueError('开独立工作区失败：' + r.stderr[-200:])
        sub = os.path.relpath(project, top)
        run.update(worktree=str(wt), git_top=top, git_base=base, cwd=str(wt / sub) if sub != '.' else str(wt))
    elif iso == 'artifact':
        out = d / 'out'
        out.mkdir(exist_ok=True)
        run['out_dir'] = str(out)
    if run['write'] and iso == 'none' and is_git(project):
        run['git_before'] = _status(project)
    _save(run)
    th = threading.Thread(target=_work, args=(run, cands), daemon=True)
    th.start()
    return public(run)


def _wrap(run):
    lines = [f"（Volvox 派活 {run['id']}）", run['prompt_full'], '', '（Volvox 派活说明：']
    lines.append(f"- 项目：{run['project']}")
    if run['worktree']:
        lines.append(f"- 你在独立工作区 {run['cwd']} 里做（这是项目的一份副本）。改完不用合并，Volvox 会让用户决定要不要并回去。")
    if run['out_dir']:
        lines.append(f"- 这次所有新做出来的文件都写到 {run['out_dir']}，不要改项目里原有的文件。")
    if not run['write']:
        lines.append('- 只读：不要新建、修改或删除任何文件。')
    if run['files']:
        lines.append('- 相关文件：' + '；'.join(run['files']))
    if run['acceptance']:
        lines.append('- 做成什么样算完成：' + '；'.join(run['acceptance']))
    if run['shared_task']:
        lines.append(f"- 共享任务：{run['shared_task']}（开工先 task_read，做完 task_write 写交接）")
    lines.append('- 开工前先看一眼项目里的 进度.md（如果有）。')
    lines.append('- 最后一条消息只写回执，300 字以内：结论；产出 / 改了的文件（写路径）；风险或没做完的。过程细节不要写进回执。）')
    return '\n'.join(lines)


def _cmd(agent, model, run, last_file):
    """按目录表（agents.py 里的 dispatch）拼无界面命令：
    固定参数 → 能写 / 只读 → after → 加可写目录 → 模型 → 思考强度 → 提示词（看 prompt：stdin / 参数里 / 最后）"""
    p = _wrap(run)
    b = _bin(BIN[agent])
    spec = AGENTS[agent]['dispatch']
    eff = run['effort'] or DEFAULT_EFFORT[agent]
    # 模型参数不在固定参数里的（Codex）：没选也带上默认模型；Claude 的 --model {model} 本来就在 args 里
    mdl = model or ('' if '{model}' in ' '.join(spec['args']) else DEFAULT_MODEL[agent])
    vals = {'prompt': p, 'cwd': run['cwd'], 'last_file': str(last_file), 'model': model or DEFAULT_MODEL[agent], 'effort': eff}
    # 一遍替换：换进去的值（提示词、路径）里就算有 {xx} 也不会再被替换
    fill = lambda xs: [re.sub(r'\{(\w+)\}', lambda m: str(vals[m.group(1)]) if m.group(1) in vals else m.group(0), x) for x in xs]
    cmd = [b] + fill(spec['args'] + (spec['write'] if run['write'] else spec['read']) + spec.get('after', []))
    if spec.get('add_dir') and (run['out_dir'] or (spec.get('add_dir_worktree') and run['worktree'])):
        cmd += spec['add_dir'] + [run['out_dir'] or run['cwd']]
    if mdl and spec.get('model'):
        cmd += fill(spec['model'])
    if eff and spec.get('effort'):
        cmd += fill(spec['effort'])
    if spec['prompt'] == 'last':
        cmd.append(p)
    return cmd, (p if spec['prompt'] == 'stdin' else None)


_GROK_KEYS = ('default', 'default_reasoning_effort')
_GROK_HOLD = {'n': 0, 'orig': None}
_GROK_LOCK = threading.Lock()


def _grok_models(text):
    """取 [models] 里 grok 会被 -m 改掉的两个键（原样的右侧文本）。"""
    vals, sec = {}, None
    for line in text.splitlines():
        m = re.match(r'\s*\[([^\]]+)\]\s*(#.*)?$', line)
        if m:
            sec = m.group(1).strip()
            continue
        if sec == 'models':
            m = re.match(r'\s*([A-Za-z_]+)\s*=\s*(.*?)\s*$', line)
            if m and m.group(1) in _GROK_KEYS:
                vals[m.group(1)] = m.group(2)
    return vals


def _grok_cfg_guard():
    """grok 带 -m 启动会把 [models] 的默认模型改掉：记下原值（并行派活只记第一次的）。"""
    f = Path.home() / '.grok/config.toml'
    with _GROK_LOCK:
        if _GROK_HOLD['n'] == 0:
            try:
                _GROK_HOLD['orig'] = _grok_models(f.read_text())
            except OSError:
                _GROK_HOLD['orig'] = None
        _GROK_HOLD['n'] += 1
    return f


def _grok_cfg_restore(f, model):
    """最后一个派活结束时，只把 [models] 里被改成本次模型的那两个键改回原值；文件里别的内容（期间用户 / 工具箱改的）一律不碰。"""
    with _GROK_LOCK:
        _GROK_HOLD['n'] = max(0, _GROK_HOLD['n'] - 1)
        orig = _GROK_HOLD['orig']
        if _GROK_HOLD['n'] or orig is None:
            return
        try:
            text = f.read_text()
        except OSError:
            return
        now = _grok_models(text)
        if now.get('default', '').strip('"\'') != model:
            return          # 默认模型已经不是本次派活设的了（用户自己又改过）：不动
        out, sec = [], None
        for line in text.splitlines(keepends=True):
            m = re.match(r'\s*\[([^\]]+)\]\s*(#.*)?$', line)
            if m:
                sec = m.group(1).strip()
            elif sec == 'models':
                k = re.match(r'\s*([A-Za-z_]+)\s*=', line)
                if k and k.group(1) in _GROK_KEYS:
                    if k.group(1) not in orig:
                        continue
                    line = f'{k.group(1)} = {orig[k.group(1)]}\n'
            out.append(line)
        new = ''.join(out)
        if new != text:
            atomic_write(f, new)


def _output(agent):
    """派活输出的格式（目录表里的 dispatch.output）：codex-jsonl / gemini-stream / claude-stream / json；不认识的当 json"""
    return ((AGENTS.get(agent) or {}).get('dispatch') or {}).get('output', 'json')


def _parse(agent, out, last_file):
    """返回 (回复文字, token 数, 是否出错, 会话编号)。"""
    text, tok, err, sid = '', None, False, ''
    kind = _output(agent)
    if kind == 'codex-jsonl':
        try:
            text = Path(last_file).read_text().strip()
        except OSError:
            pass
        for ln in out.splitlines()[::-1]:
            try:
                d = json.loads(ln)
            except ValueError:
                continue
            if not isinstance(d, dict):
                continue
            u = d.get('usage') or (d.get('msg') or {}).get('usage') or {}
            if u and tok is None:
                tok = (u.get('input_tokens') or 0) + (u.get('output_tokens') or 0)
            if d.get('type') in ('thread.started',) and not sid:
                sid = d.get('thread_id', '')
            if d.get('type') in ('error', 'turn.failed'):
                err = True
        return text, tok, err or not text, sid
    d = {}
    if kind == 'gemini-stream':   # stream-json：取最后那行 result；旧的整段 json（后台重启前开工的）照旧认
        for ln in out.splitlines()[::-1]:
            if '"result"' not in ln:
                continue
            try:
                e = json.loads(ln)
            except ValueError:
                continue
            if isinstance(e, dict) and e.get('event') == 'result' and isinstance(e.get('result'), dict):
                d = e['result']
                break
    if kind == 'claude-stream':   # Claude / Grok Build 的 stream-json：取最后那行 type=result；旧的整段 json 照旧认
        for ln in out.splitlines()[::-1]:
            if '"result"' not in ln:
                continue
            try:
                e = json.loads(ln)
            except ValueError:
                continue
            if isinstance(e, dict) and e.get('type') == 'result':
                d = e
                break
    if not d:
        try:
            d = json.loads(out[out.find('{'):]) if '{' in out else {}
        except ValueError:
            d = {}
    if not isinstance(d, dict):
        d = {}
    if kind == 'gemini-stream':
        text = (d.get('response') or '').strip()
        tok = (d.get('usage') or {}).get('total_tokens')
        err = d.get('status') not in (None, 'SUCCESS') or not text
        sid = d.get('conversation_id', '')
    else:
        text = str(d.get('result') or d.get('text') or '').strip()
        u = d.get('usage') or {}
        tok = u.get('total_tokens') or ((u.get('input_tokens') or u.get('inputTokens') or 0) + (u.get('output_tokens') or u.get('outputTokens') or 0)
                                        + (u.get('cache_read_input_tokens') or 0)) or None   # Grok Build 用驼峰写法（inputTokens 已含缓存命中）
        err = bool(d.get('is_error')) or not text
        sid = d.get('session_id') or d.get('sessionId') or ''
    return text, tok, err, sid


def progress(agent, raw):
    """跑到一半的输出整理成人能看的几行：Codex（--json）和 Gemini（stream-json）是一行一个事件；
    Claude / Grok 的 json 要做完才一次给出，这里没东西。raw 可能从半行开始，认不出的行跳过。"""
    lines, text, step = [], [], None
    kind = _output(agent)

    def flush():
        if text:
            lines.append(''.join(text).strip())
            text.clear()
    for ln in raw.splitlines():
        try:
            e = json.loads(ln)
        except ValueError:
            continue
        if not isinstance(e, dict):
            continue
        if kind == 'codex-jsonl':
            it = e.get('item') or {}
            if e.get('type') == 'item.started' and it.get('type') == 'command_execution':
                lines.append('▶ 跑命令：' + str(it.get('command', ''))[:300])
            elif e.get('type') == 'item.completed':
                if it.get('type') == 'agent_message':
                    lines.append(str(it.get('text', '')).strip())
                elif it.get('type') == 'file_change':
                    lines.append('✎ 改文件：' + '、'.join(str(c.get('path', '')) for c in it.get('changes') or [])[:300])
                elif it.get('type') == 'command_execution' and it.get('exit_code') not in (None, 0):
                    lines.append(f"  （退出码 {it.get('exit_code')}）")
            elif e.get('type') in ('error', 'turn.failed'):
                er = e.get('error')
                lines.append('✗ ' + str(e.get('message') or (er.get('message') if isinstance(er, dict) else er) or '出错')[:300])
        elif kind == 'gemini-stream':
            u = e.get('step_update') or {}
            if u.get('step_index') != step:
                flush()
                step = u.get('step_index')
            if u.get('step_type') == 'agent_response' and u.get('text_delta'):
                text.append(u['text_delta'])
            elif u.get('step_type') == 'tool' and u.get('state') == 'ACTIVE':
                ps = (u.get('tool_info') or {}).get('parameters') or {}
                arg = next((str(v) for v in ps.values() if isinstance(v, str)), '')
                lines.append('▶ ' + str(u.get('tool_name', '工具')) + ('：' + arg[:300] if arg else ''))
        elif kind == 'claude-stream':
            if e.get('type') == 'assistant':   # Claude：一条消息里有文字和工具调用
                msg = e.get('message') if isinstance(e.get('message'), dict) else {}
                for c in msg.get('content') or []:
                    if not isinstance(c, dict):
                        continue
                    if c.get('type') == 'text' and str(c.get('text') or '').strip():
                        lines.append(str(c['text']).strip())
                    elif c.get('type') == 'tool_use':
                        lines.append(_tool_line(c.get('name'), c.get('input')))
            elif e.get('type') == 'tool_call' and e.get('subtype') == 'started':   # Grok Build：{"shellToolCall": {"args": {...}}}
                tc = e.get('tool_call') if isinstance(e.get('tool_call'), dict) else {}
                name = next((k for k in tc if k.endswith('ToolCall')), '')
                body = tc.get(name) if name and isinstance(tc.get(name), dict) else {}
                lines.append(_tool_line(name[:-8] if name else '工具', body.get('args')))
            elif e.get('type') == 'result' and e.get('is_error'):
                lines.append('✗ ' + str(e.get('result') or e.get('error') or '出错')[:300])
    flush()
    return '\n'.join(x for x in lines if x)


def _tool_line(name, args):
    """一次工具调用写成一行：跑命令 / 改文件 / 其它工具 + 第一个参数"""
    name, args = str(name or '工具'), args if isinstance(args, dict) else {}
    if name in ('Bash', 'shell') or args.get('command') and name.lower().startswith(('bash', 'shell')):
        return '▶ 跑命令：' + str(args.get('command', ''))[:300]
    path = args.get('file_path') or args.get('notebook_path') or args.get('path') or args.get('filePath') or ''
    if name in ('Edit', 'Write', 'MultiEdit', 'NotebookEdit') or name.lower() in ('edit', 'write', 'editfile', 'writefile', 'strreplace') and path:
        return '✎ 改文件：' + str(path)[:300]
    arg = path or next((str(v) for v in args.values() if isinstance(v, str)), '')
    return '▶ ' + name + ('：' + arg[:300] if arg else '')


def _work(run, cands):
    d = RUNS / run['id']
    outs = []   # 各家的标准输出文件：最后存完结果再删
    for i, (agent, model, lv) in enumerate(cands):
        if run.get('cancel'):
            break
        model = run['model_req'] if (run['model_req'] and i == 0) else model
        run.update(agent=agent, model=model or '默认', status='running', attempt_t0=time.time())
        _save(run)
        last = d / f'last-{agent}.txt'
        try:
            cmd, stdin = _cmd(agent, model, run, last)
        except Exception as e:
            run['fallback'].append({'agent': agent, 'why': str(e)[:120]})
            continue
        (d / 'prompt.txt').write_text(_wrap(run))
        guard = _grok_cfg_guard() if agent == 'grokbuild' and model else None
        env = {k: v for k, v in os.environ.items() if not k.startswith(('CLAUDECODE', 'CLAUDE_CODE_', 'AGENTTERM'))}
        env['VOLVOX_RUN'] = run['id']
        env['PATH'] = os.pathsep.join([os.path.expanduser(x) for x in BIN_DIRS] + [env.get('PATH', '/usr/bin:/bin')])
        logf = d / f'log-{agent}.txt'
        outp = d / f'out-{agent}.txt'
        try:
            # 标准输出直接写文件（以前整段进内存，Codex 的 --json 事件流能有几十 MB）；
            # 写文件还有个好处：后台重启时它不会因为管道断了跟着死，重启后能接着认领（见 _adopt）
            with open(logf, 'w') as lf, open(outp, 'wb') as of:
                pr = subprocess.Popen(cmd, cwd=run['cwd'], stdin=subprocess.PIPE if stdin else subprocess.DEVNULL, stdout=of,
                                      stderr=lf, env=env, start_new_session=True)
                PROCS[run['id']] = pr
                run.update(pid=pr.pid, out_file=str(outp))
                _save(run)   # 先把进程号记到盘上：后台重启后靠它认出还在跑的进程
                try:
                    pr.communicate(input=stdin.encode() if stdin else None, timeout=int(run.get('timeout') or 3600))
                except subprocess.TimeoutExpired:
                    _killpg(pr.pid, signal.SIGTERM)
                    try:
                        pr.wait(timeout=10)
                    except subprocess.TimeoutExpired:      # 不理 SIGTERM：强制结束整组进程
                        _killpg(pr.pid, signal.SIGKILL)
                        try:
                            pr.wait(timeout=5)
                        except subprocess.TimeoutExpired:
                            pass
                    run.update(status='timeout', error='超过时限，已停下')
                out = _read_out(outp)
                lf.write('\n----- stdout -----\n' + out[-200000:])
            # 尾巴已经存进日志（和以前一样只留最后 200KB），整份不再占盘；但要等最后记完结果再删：
            # 在这里就删的话，后台恰好在收尾前重启，重启后找不到输出文件，这次派活会被判成中断
            outs.append(outp)
        except OSError as e:
            run['fallback'].append({'agent': agent, 'why': '启动失败：' + str(e)[:100]})
            continue
        finally:
            PROCS.pop(run['id'], None)
            if guard:
                try:
                    _grok_cfg_restore(guard, model)
                except OSError:
                    pass
        if run.get('cancel'):
            run.update(status='cancelled', error='你取消了')
            break
        if run['status'] == 'timeout':
            break
        text, tok, err, sid = _parse(agent, out or '', last)
        run['tokens'] = tok
        run['session'] = sid
        tail = ''
        try:
            tail = logf.read_text()[-3000:]
        except OSError:
            pass
        if err and (pr.returncode != 0 or INFRA_RE.search(tail + (out or '')[-3000:])) and i + 1 < len(cands):
            # 限流、额度用完、没登录、崩溃：自动换下一家
            why = (INFRA_RE.search(tail + (out or '')[-3000:]) or [None])[0] or f'退出码 {pr.returncode}'
            run['fallback'].append({'agent': agent, 'why': str(why)[:80]})
            _save(run)
            continue
        why = ''
        if err:   # 失败时把真正的原因找出来写清楚（需要批准的命令、报错……）
            m = re.search(r'permission required:[^\n]{0,200}|"stopReason":\s*"(?!end_turn)[^"]+"|error[:：][^\n]{0,200}', (out or '') + '\n' + tail, re.I)
            why = m.group(0) if m else tail.strip()[-200:]
        run.update(summary=text[:1200], error=('没做完：' + why[:300]) if err else '')
        run['_final'] = 'failed' if err else 'succeeded'   # 改动统计完再标完成（不然别人会在中间读到「做完了」却没有改动清单）
        break
    else:
        if run['status'] == 'running':
            run.update(status='failed', error='候选的几家都没能开工：' + '；'.join(f"{AGENT_NAME.get(f['agent'])} {f['why']}" for f in run['fallback']))
    _collect(run)
    if run['status'] == 'running':
        run['status'] = run.pop('_final', 'failed')
    run.pop('_final', None)
    run['t1'] = time.time()
    _save(run)
    for p in outs:
        try:
            p.unlink()
        except OSError:
            pass
    if ON_DONE and not run.get('batch'):
        try:
            ON_DONE(run)
        except Exception:
            pass


def _collect(run):
    """这次改了什么：独立工作区出补丁；直接在项目里改的对比前后 git 状态；输出目录列文件。"""
    try:
        if run['worktree']:
            wt = run['worktree']
            _git(wt, 'add', '-A')
            stat = _git(wt, 'diff', '--cached', '--numstat', '-z').stdout
            # 补丁按字节原样写：GBK 等非 UTF-8 的文件内容 / 文件名解码会出错，以前整份补丁因此没写出来，成果像丢了
            patch = subprocess.run(['git', '-c', 'core.quotePath=false', '-C', str(wt), 'diff', '--cached', '--binary'],
                                   capture_output=True, timeout=60).stdout
            (RUNS / run['id'] / 'changes.patch').write_bytes(patch)
            # -z：「增\t删\t路径\0」；改名是「增\t删\t\0原名\0新名\0」（取新名）
            toks, files, i = stat.split('\0'), [], 0
            while i < len(toks):
                f = toks[i].split('\t', 2)
                i += 1
                if len(f) < 3:
                    continue
                if f[2] == '' and i + 1 < len(toks):
                    f[2] = toks[i + 1]
                    i += 2
                files.append(f)
            run['changed'] = [os.path.join(run['git_top'], f[2]) for f in files][:80]
            run['diff'] = {'files': len(files), 'add': sum(int(f[0]) for f in files if f[0].isdigit()), 'del': sum(int(f[1]) for f in files if f[1].isdigit())}
        elif run['out_dir']:
            run['changed'] = [str(p) for p in sorted(Path(run['out_dir']).rglob('*')) if p.is_file()][:80]
            run['diff'] = {'files': len(run['changed'])}
        elif run.get('git_before') is not None:
            after = _status(run['project'])
            top = _git(run['project'], 'rev-parse', '--show-toplevel').stdout.strip()
            new = set(after.splitlines()) - set(run['git_before'].splitlines())
            run['changed'] = [os.path.join(top, ln[3:]) for ln in sorted(new)][:80]
            run['diff'] = {'files': len(run['changed'])}
    except (OSError, subprocess.SubprocessError, ValueError):
        pass


def _killpg(pid, sig):
    try:
        os.killpg(pid, sig)
    except OSError:   # 已经退出了（ProcessLookupError）：不算出错，别被当成「启动失败」
        pass


def _read_out(path, cap=8 * 1024 * 1024):
    """读派活的标准输出文件；太大就只要开头 1MB + 结尾（Codex 的会话号在开头，用量和结果在结尾）。"""
    try:
        with open(path, 'rb') as f:
            size = os.fstat(f.fileno()).st_size
            if size <= cap:
                data = f.read()
            else:
                head = f.read(1024 * 1024)
                f.seek(size - (cap - len(head)))
                data = head + b'\n' + f.read()
    except OSError:
        return ''
    return data.decode('utf-8', 'replace')


def _pid_alive(r):
    """记下的进程还在不在、是不是还是那家 Agent（防进程号被别的程序复用）。"""
    try:
        pid = int(r.get('pid') or 0)
    except (TypeError, ValueError):
        return False
    want = os.path.basename(BIN.get(r.get('agent'), '') or '')
    if pid <= 1 or not want:   # 不认识的 Agent：'' in cmd 恒成立，会把任何进程都当成它
        return False
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    try:
        line = subprocess.run(['ps', '-o', 'pgid=,stat=,etime=,command=', '-p', str(pid)],
                              capture_output=True, text=True, timeout=5).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return True
    parts = line.split(None, 3)
    if len(parts) < 4:
        return False
    pgid, stat, etime, cmd = parts
    # 派活开的进程自己是一个进程组的组长（start_new_session）；已经是僵尸的不算；命令行里得有那家 Agent
    if pgid != str(pid) or stat.startswith('Z') or want not in cmd:
        return False
    # 防进程号复用：进程的启动时间要和这次派活开工的时间对得上（差 2 分钟以上就是别的进程碰巧拿到了这个号，
    # 比如用户自己开的交互式 Agent 终端，cancel 时会被整组误杀）
    secs = _etime_secs(etime)
    t0 = r.get('attempt_t0')
    if t0 and secs is not None and abs(time.time() - secs - float(t0)) > 120:
        return False
    return True


def _etime_secs(s):
    """ps 的 etime（[[dd-]hh:]mm:ss）→ 秒；认不出返回 None"""
    m = re.fullmatch(r'(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)', s.strip())
    if not m:
        return None
    d, h, mi, se = (int(x or 0) for x in m.groups())
    return ((d * 24 + h) * 60 + mi) * 60 + se


def _adopt(r):
    """后台重启后读到一条「还在做」的记录：
    - 记了进程号、进程还在 → 接着盯，等它做完按输出收尾；
    - 进程已经结束、输出文件还在 → 直接按输出收尾；
    - 老记录（这次改动之前开的，没记进程号 / 输出在管道里已经丢了）→ 判断不了，返回 None，照旧算中断。"""
    if not r.get('pid') or not r.get('out_file'):
        return None
    with LOCK:
        if r['id'] in RUNS_MEM:   # 先查内存再查输出文件：这次还在跑 / 刚收尾的派活以内存里的为准
            return RUNS_MEM[r['id']]
        if not os.path.exists(r['out_file']):
            return None
        alive = _pid_alive(r)
        r['note'] = '后台重启过：' + ('它还在做，接着等它做完' if alive else '进程已经结束，正在按它的输出收尾')
        RUNS_MEM[r['id']] = r
    threading.Thread(target=_finish_orphan, args=(r,), daemon=True).start()
    return r


def _stop_orphan(r):
    """后台重启后接管的进程（没有 Popen 对象）：先请整组退出，10 秒后还在就强制结束。"""
    _killpg(int(r['pid']), signal.SIGTERM)

    def force():
        time.sleep(10)
        if _pid_alive(r):
            _killpg(int(r['pid']), signal.SIGKILL)
    threading.Thread(target=force, daemon=True).start()


def _finish_orphan(r):
    # 和 _work 一样按开工时间 + 时限算超时：接管的进程卡死 / 不理 SIGTERM 也不会一直挂着
    deadline = float(r.get('attempt_t0') or time.time()) + int(r.get('timeout') or 3600)
    timed_out = False
    while _pid_alive(r):
        if not timed_out and time.time() > deadline:
            timed_out = True
            _stop_orphan(r)
        time.sleep(5)
    try:
        agent = r.get('agent')
        d = RUNS / r['id']
        out = _read_out(r['out_file'])
        try:
            with open(d / f'log-{agent}.txt', 'a') as lf:
                lf.write('\n----- stdout（后台重启后补收）-----\n' + out[-200000:])
        except OSError:
            pass
        text, tok, err, sid = _parse(agent, out, d / f'last-{agent}.txt')
        r.update(tokens=tok, session=sid or r.get('session', ''), summary=text[:1200],
                 error='没做完：后台重启过，它结束时没留下结果（详情看日志）' if err else '')
        _collect(r)
        r['status'] = 'cancelled' if r.get('cancel') else 'timeout' if timed_out else 'failed' if err else 'succeeded'
        if r.get('cancel'):
            r['error'] = '你取消了'
        elif timed_out:
            r['error'] = '超过时限，已停下'
    except Exception as e:
        r.update(status='failed', error='后台重启后收尾出错：' + str(e)[:200])
    r['t1'] = time.time()
    r['note'] = '后台重启过，这次派活是重启后补收的结果'
    _save(r)
    try:
        os.unlink(r['out_file'])
    except OSError:
        pass
    if ON_DONE and not r.get('batch'):
        try:
            ON_DONE(r)
        except Exception:
            pass


def cancel(rid):
    r = get(rid)
    if not r or r['status'] != 'running':
        return r
    r['cancel'] = True
    pr = PROCS.get(rid)
    if not pr and r.get('pid') and _pid_alive(r):   # 后台重启后接管的进程：没有 Popen 对象，按进程组停（10 秒后强制）
        _stop_orphan(r)
    if pr:
        try:
            os.killpg(pr.pid, signal.SIGTERM)
        except OSError:
            pass

        def force():   # 10 秒后还没退出：强制结束
            time.sleep(10)
            if pr.poll() is None:
                try:
                    os.killpg(pr.pid, signal.SIGKILL)
                except OSError:
                    pass
        threading.Thread(target=force, daemon=True).start()
    return r


def merge(rid):
    """把独立工作区里的改动并回项目（3 方合并；冲突时不动项目，告诉用户）。"""
    r = get(rid)
    if not r or not r.get('worktree') or r.get('merged'):
        raise ValueError('这次派活没有可合并的改动')
    patch = RUNS / rid / 'changes.patch'
    if not patch.exists() or not patch.read_bytes().strip():   # 按字节读：补丁里可能有非 UTF-8 的内容
        raise ValueError('没有改动')
    if r.get('status') == 'running':
        raise ValueError('它还在做，等做完再合并')
    # 拦暂存、查冲突、合并、撤回暂存：和 parallel.merge 同一份（gitmerge.py）
    rel, reset_err = apply_3way(r['git_top'], patch.read_bytes())
    if reset_err:
        r['note'] = '改动已合并，但撤回暂存没成功（git 里这些文件处于暂存状态）：' + reset_err
    r['merged'] = True
    discard(rid, keep_record=True)
    _save(r)
    return r


def discard(rid, keep_record=True):
    r = get(rid)
    if not r:
        raise ValueError('没有这次派活')
    if r.get('status') == 'running' and not r.get('merged'):
        raise ValueError('它还在做，先停下再丢弃')
    if r.get('worktree') and os.path.isdir(r['worktree']):
        rm = _git(r['git_top'], 'worktree', 'remove', '--force', r['worktree'])
        if rm.returncode != 0 and os.path.isdir(r['worktree']):
            raise ValueError('独立工作区没删掉：' + rm.stderr[-200:])
    r['discarded'] = not r.get('merged')
    _save(r)
    return r


def wait(rids, sec):
    end = time.time() + max(0, min(float(sec or 0), 55))
    while time.time() < end:
        if all((get(x) or {}).get('status') != 'running' for x in rids):
            break
        time.sleep(1)
    return [public(get(x)) for x in rids if get(x)]


def adopt_orphans():
    """后台启动后扫一遍上次没收尾的派活：进程还在 / 留下了输出的，接着收尾（不用等有人打开派活页面）。"""
    for rid in _load_index()[-400:]:
        try:
            st = json.loads((RUNS / rid / 'run.json').read_text()).get('status')
        except (OSError, ValueError, AttributeError):
            continue
        if st in ('running', 'queued'):
            get(rid)


# 不在 import 时自己起扫描线程：由后台（monitor.py run()）设好 ON_DONE 之后显式启动，
# 免得 import 一下（测试 / 别的脚本）就去接管真实运行目录里的派活


# ---------------------------------------------------------------- Grok Bot 云端定时任务
def cloud_trigger(name, text):
    cfg = load_config()
    r = next((x for x in cfg['cloud'] if x['name'] == name), None)
    if not r:
        raise ValueError('设置里没有这个云端任务：' + name)
    body = json.dumps({'text': text, 'source': 'volvox', 'time': int(time.time())}, ensure_ascii=False).encode()
    h = {'Content-Type': 'application/json'}
    if r.get('key'):
        h['Authorization'] = 'Bearer ' + r['key']
    if r.get('secret'):
        # Standard Webhooks 签名：v1,<base64(HMAC-SHA256(密钥, id.时间.正文))>
        mid, ts = 'msg_' + os.urandom(8).hex(), str(int(time.time()))
        key = base64.b64decode(r['secret'][6:]) if r['secret'].startswith('whsec_') else r['secret'].encode()
        sig = base64.b64encode(hmac.new(key, f'{mid}.{ts}.'.encode() + body, hashlib.sha256).digest()).decode()
        h.update({'webhook-id': mid, 'webhook-timestamp': ts, 'webhook-signature': 'v1,' + sig})
    req = urllib.request.Request(r['url'], data=body, headers=h, method='POST')
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return {'ok': 200 <= resp.status < 300, 'status': resp.status}
    except urllib.error.HTTPError as e:
        return {'ok': False, 'status': e.code, 'error': e.read()[:300].decode('utf-8', 'replace')}
