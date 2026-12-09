"""Volvox · 飞书机器人：人不在电脑前时，用手机飞书批准操作、发任务、收成品（12-07）。

怎么连：全靠飞书官方命令行 lark-cli（~/.npm-global/bin/lark-cli，用它配置好的应用和「机器人身份」）。
- 收：`lark-cli event consume <事件> --as bot` 走飞书的长连接（Mac 主动连出去，不开任何端口），一行一个 JSON；
  收两种事件：私聊消息 im.message.receive_v1、卡片按钮 card.action.trigger（后者要在飞书后台扫码开通，没开时用「回复卡片」代替）。
  注意：consume 把「标准输入关了」当成退出信号——后台（launchd）的标准输入是空的，所以必须给它一个一直开着的管道；
  后台退出时管道跟着关，它自己就停了，不会留下孤儿进程。
- 发：`lark-cli im +messages-send / +messages-reply`，卡片更新用开放接口 PATCH /im/v1/messages/{id}。

安全：
- 只认一个人：lark-cli 配置里登录过的那个飞书账号（open_id）。别人私聊、群里 @ 它、别人点卡片，一律不理；
- 只在私聊里工作；批准复用手机页的 mobile.approve（先核对还是同一个问题和选项，不是就不按）；
- 发给对话复用 mobile.send（只发给闲着的；控制字符去掉，不能借它按任意键）；新开总调度时也去掉控制字符。

什么时候推：默认只在你离开电脑（键盘鼠标 3 分钟没动）时推；你从飞书发出去的话，它的回复不管在不在都转回来。
设置里可以改成「在电脑前也推」，也可以整个关掉（开关存在运行目录 feishu.json，后台重启后保持）。
"""
from collections import deque
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import threading
import time

import mobile

HOME = Path.home()
LARK = HOME / '.npm-global/bin/lark-cli'
AGENT_NAME = {'claude': 'Claude', 'codex': 'Codex', 'gemini': 'Gemini', 'grokbuild': 'Grok Build', 'fable': 'Fable'}
EVENTS = ('im.message.receive_v1', 'card.action.trigger')
IMAGE_EXT = {'.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'}
SEND_EXT = IMAGE_EXT | {'.md', '.txt', '.pdf', '.docx', '.doc', '.xlsx', '.xls', '.pptx', '.csv', '.json', '.html', '.htm',
                        '.mp4', '.mov', '.m4v', '.webm', '.mp3', '.wav', '.m4a', '.zip', '.svg'}
MAX_IMAGE = 10 * 1024 * 1024     # 飞书图片上限 10MB
MAX_FILE = 30 * 1024 * 1024      # 文件上限 30MB（更大的只报路径）
STUCK_SECS = 20 * 60             # 「在干活」却 20 分钟没有任何输出：可能卡住了
QUEUE_SECS = 30 * 60             # 它在忙时排队的话，最多等半小时
DANGER = re.compile(r'\b(rm|rmdir|sudo|chmod|chown|mv|dd|mkfs|kill|pkill|killall|git\s+(push|reset|clean)|curl[^|]*\|\s*(ba)?sh|drop\s+table|truncate)\b|>\s*/|删除|覆盖', re.I)
RANK = {'yes': 0, 'clear': 1, 'session': 2, 'auto': 3, 'always': 4, 'feedback': 5, 'no': 6}

_mon = None
_root = None
_lock = threading.RLock()        # 下面所有共享的字典 / 列表都在这把锁里读写
_hub_lock = threading.Lock()     # 开总调度一次只开一个（连发两条时不会开出两个）
# 默认关：从没配置过（运行目录里没有 feishu.json）的新用户不该看到一个自己没开过的机器人在报错。
# 存过配置的人以 feishu.json 为准（_load_cfg），不受这个默认值影响
_cfg = {'on': False, 'always': False, 'away_min': 3}
_gen = [0]                       # 开关每切一次加一：睡着的线程看到它变了就马上醒
_owner = ''                      # 你的 open_id（ou_…）
_owner_name = ''
_status = {}                     # 各部分的状态 / 出错原因，设置页显示
_procs = {}                      # 事件 → 正在跑的 lark-cli consume
_seen = {}                       # 收到过的消息 / 卡片事件编号（去重）
_cards = {}                      # 卡片编号 → 审批快照 {term, question, options, items, msg, sig, done, busy}
_card_by_msg = {}                # 飞书消息编号 → 卡片编号（不随卡片淘汰：认出「过期的卡片」）
_card_by_sig = {}                # 审批指纹 → 卡片编号（问题还在屏幕上时只推一次；问题消失就删，下次同样的问题会再推）
_msg_term = {}                   # 机器人发的普通消息编号 → 终端编号（回复这条 = 发给那个对话）
_pending = {}                    # 终端编号 → {'msg': 你在飞书发的那条消息, 't': 发出时间}：它回复后转回飞书
_queue = {}                      # 终端编号 → [(文字, 飞书消息编号, 放进来的时间)]：它在忙，等它闲下来再发
_numbering = []                  # 上次「状态」列表里的编号 → 终端编号
_stuck_sent = {}                 # 终端编号 → 已经提醒过「可能卡住」的那次输出时间
_hub_term = [None]               # 从飞书开出来 / 用过的总调度终端
_focus = {}                      # 现在跟谁说：{'term': 终端编号} 或 {'new': 某家}（下一句开直接聊）；空 = 交给总调度
_focus_t = [0.0]                 # 上次按「跟谁说」发话 / 选人的时间
FOCUS_SECS = 2 * 3600
_last_seq = [None]
_idle_cache = [0.0, 0.0]


# ================================================================ 配置 / 状态
def _cfg_file():
    return Path(_root) / 'feishu.json'


def _load_cfg():
    try:
        _cfg.update(json.loads(_cfg_file().read_text()))
    except (OSError, ValueError):
        pass


def _save_cfg():
    with _lock:
        tmp = _cfg_file().with_suffix('.tmp')
        tmp.write_text(json.dumps(_cfg, ensure_ascii=False))
        os.replace(tmp, _cfg_file())


def _on():
    with _lock:
        return bool(_cfg.get('on')) and bool(_owner)


def _set(part, value):
    with _lock:
        _status[part] = value


def _sleep(secs):
    """睡 secs 秒；开关一切就提前醒"""
    g, end = _gen[0], time.time() + secs
    while time.time() < end and _gen[0] == g:
        time.sleep(0.5)


def _env():
    env = dict(os.environ)
    env['PATH'] = ':'.join([str(HOME / '.npm-global/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', env.get('PATH', '')])
    env.setdefault('LANG', 'zh_CN.UTF-8')
    return env


def _load_owner():
    """你是谁：lark-cli 配置里登录过的飞书账号（「高思明 (ou_xxx)」）。机器人只认这一个人。"""
    global _owner, _owner_name
    if not LARK.exists():   # 打开了机器人但这台电脑上没有 lark-cli：说清楚缺的是什么
        _set('error', '这台电脑上还没装飞书命令行 lark-cli：装好并登录（lark-cli auth login）之后再打开飞书机器人')
        return False
    try:
        r = subprocess.run([str(LARK), 'config', 'show'], capture_output=True, text=True, timeout=20, env=_env(),
                           cwd=_root, stdin=subprocess.DEVNULL)
        m = re.search(r'"users"\s*:\s*"([^"]*?)\s*\((ou_[0-9a-zA-Z]+)\)', r.stdout)
        if m:
            with _lock:
                _owner_name, _owner = m.group(1).strip(), m.group(2)
            _set('error', '')
            return True
    except (OSError, subprocess.SubprocessError):
        pass
    _set('error', '没找到你的飞书账号：在终端里跑一次 lark-cli auth login（登录过一次就行，过期也没关系）')
    return False


def status():
    with _lock:
        return {'on': bool(_cfg.get('on')), 'always': bool(_cfg.get('always')), 'away_min': _cfg.get('away_min', 3),
                'installed': LARK.exists(), 'owner': _owner_name, 'owner_ok': bool(_owner),
                'listen': {k: _status.get('listen:' + k, '没开') for k in EVENTS},
                'card_scan': _status.get('card_scan') or '',
                'error': (_status.get('error') or '') if _cfg.get('on') else '',   # 关着就不报错（设置页有 error 就标红）
                'last_push': _status.get('last_push') or ''}


def control(data):
    """设置页调：action = status / on / off / always / test"""
    act = (data or {}).get('action') or 'status'
    if act in ('on', 'off'):
        with _lock:
            _cfg['on'] = act == 'on'
            _last_seq[0] = None      # 重新打开时不补推关着那段时间攒下的提醒
            _gen[0] += 1
        _save_cfg()
        if act == 'on' and not _owner:
            _load_owner()
        if act == 'off':
            _stop_all()
            _set('error', '')   # 关掉以后不留着上次的报错
    elif act == 'always':
        with _lock:
            _cfg['always'] = bool((data or {}).get('value'))
        _save_cfg()
    elif act == 'test':
        if not _owner and not _load_owner():
            return dict(status(), test='没找到你的飞书账号：先在终端里跑一次 lark-cli auth login')
        try:
            send_md('**Volvox 飞书机器人连上了**\n\n人不在电脑前时：等你批准的操作、做完的任务和成品、出错和卡住都会发到这里。\n\n' + HELP)
            return dict(status(), test='发出去了，看一下飞书')
        except LarkError as e:
            return dict(status(), test='没发出去：' + str(e))
    return status()


# ================================================================ 调 lark-cli
class LarkError(Exception):
    pass


def _lark(args, cwd=None, timeout=60):
    try:
        r = subprocess.run([str(LARK)] + list(args), capture_output=True, text=True, timeout=timeout, env=_env(),
                           cwd=cwd or _root, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError) as e:
        raise LarkError(str(e)[:200])
    try:
        out = json.loads(r.stdout) if r.stdout.strip() else {}
    except ValueError:
        out = {}
    if r.returncode != 0 or (isinstance(out, dict) and out.get('ok') is False):
        try:
            err = json.loads(r.stderr) if r.stderr.strip().startswith('{') else {}
        except ValueError:
            err = {}
        msg = (out.get('error') if isinstance(out, dict) else '') or err.get('error') or r.stderr.strip() or r.stdout.strip()
        if isinstance(msg, dict):
            msg = msg.get('message') or json.dumps(msg, ensure_ascii=False)
        raise LarkError(str(msg)[-300:] or ('退出码 %d' % r.returncode))
    return out


def _find_key(obj, key):
    if isinstance(obj, dict):
        if isinstance(obj.get(key), str):
            return obj[key]
        for v in obj.values():
            hit = _find_key(v, key)
            if hit:
                return hit
    elif isinstance(obj, list):
        for v in obj:
            hit = _find_key(v, key)
            if hit:
                return hit
    return ''


def _cut(s, n):
    s = str(s or '').strip()
    return s if len(s) <= n else s[:n - 1] + '…'


def _remember(d, k, v, cap=400):
    with _lock:
        d[k] = v
        while len(d) > cap:
            d.pop(next(iter(d)))


def send_md(text, reply_to=None, term=None):
    """发一段 Markdown（飞书「富文本」）；reply_to = 回复你的哪条消息；term = 回复这条消息就是发给哪个对话。返回飞书消息编号。"""
    if not _owner:
        raise LarkError('没找到你的飞书账号')
    text = _cut(text, 3800)
    if reply_to:
        out = _lark(['im', '+messages-reply', '--as', 'bot', '--message-id', reply_to, '--markdown', text])
    else:
        out = _lark(['im', '+messages-send', '--as', 'bot', '--user-id', _owner, '--markdown', text])
    mid = _find_key(out, 'message_id')
    if mid and term:
        _remember(_msg_term, mid, term)
    _set('last_push', time.strftime('%H:%M:%S'))
    return mid


def send_card(card):
    out = _lark(['im', '+messages-send', '--as', 'bot', '--user-id', _owner, '--msg-type', 'interactive',
                 '--content', json.dumps(card, ensure_ascii=False)])
    _set('last_push', time.strftime('%H:%M:%S'))
    return _find_key(out, 'message_id')


def update_card(msg_id, card):
    if not msg_id:
        return
    try:
        _lark(['api', 'PATCH', '/open-apis/im/v1/messages/' + msg_id, '--as', 'bot',
               '--data', json.dumps({'content': json.dumps(card, ensure_ascii=False)}, ensure_ascii=False)])
    except LarkError as e:
        _set('error', '卡片没更新：' + str(e)[:120])


def send_file(path, reply_to=None):
    """图片直接发图，其他作为文件发；lark-cli 只收「当前文件夹里的相对路径」，所以在文件所在的文件夹里跑。"""
    p = Path(path)
    try:
        size = p.stat().st_size
    except OSError:
        return False
    img = p.suffix.lower() in IMAGE_EXT and size <= MAX_IMAGE
    if not img and size > MAX_FILE:
        return False
    flag = '--image' if img else '--file'
    args = (['im', '+messages-reply', '--as', 'bot', '--message-id', reply_to] if reply_to
            else ['im', '+messages-send', '--as', 'bot', '--user-id', _owner])
    try:
        _lark(args + [flag, './' + p.name], cwd=str(p.parent), timeout=180)
        return True
    except LarkError as e:
        _set('error', f'{p.name} 没发出去：' + str(e)[:120])
        return False


# ================================================================ 你在不在电脑前
def _idle_secs():
    now = time.time()
    if now - _idle_cache[0] < 5:
        return _idle_cache[1]
    v = 0.0
    try:
        out = subprocess.run(['/usr/sbin/ioreg', '-c', 'IOHIDSystem', '-d', '4'], capture_output=True, text=True, timeout=5,
                             stdin=subprocess.DEVNULL).stdout
        m = re.search(r'"HIDIdleTime"\s*=\s*(\d+)', out)
        if m:
            v = int(m.group(1)) / 1e9
    except (OSError, subprocess.SubprocessError):
        pass
    _idle_cache[:] = [now, v]
    return v


def _should_push():
    return bool(_cfg.get('always')) or _idle_secs() >= 60 * float(_cfg.get('away_min') or 3)


# ================================================================ 审批卡片
def _label(raw, plan):
    """和工作台 perm.js 的 label 一致：终端里的英文选项 → 中文按钮 (text, kind)"""
    s = re.sub(r'\s*\((?:y|p|esc|a|n)\)\s*$', '', str(raw or ''), flags=re.I).strip()

    def cut(x):
        x = str(x or '').replace('`', '').strip()
        return x if len(x) <= 28 else x[:26] + '…'
    first = [
        (r'always-approve mode|don.t ask again for anything', lambda m: ('', 'hide')),
        (r'^Yes, implement this plan', lambda m: ('照这个做', 'yes')),
        (r'clear context and implement', lambda m: ('清空上下文再照做', 'clear')),
        (r'stay in Plan mode', lambda m: ('再改改', 'feedback')),
        (r'^Yes, and use auto mode', lambda m: ('照这个做（自动判断）', 'yes')),
        (r'manually approve edits', lambda m: ('照这个做（每步问我）', 'yes')),
        (r'^build in auto-review$', lambda m: ('照这个做（自动判断）', 'yes')),
        (r'^approve$', lambda m: ('照这个做', 'yes')),
        (r'^request changes$', lambda m: ('再改改', 'feedback')),
    ]
    for rx, f in first:
        m = re.search(rx, s, re.I)
        if m:
            return f(m)
    if plan and re.search(r'accept edits', s, re.I) and re.match(r'Yes', s, re.I):
        return '照这个做（改文件不问）', 'yes'
    more = [
        (r'switch to accept edits', lambda m: ('允许，这次对话改文件都不问', 'session')),
        (r'switch to auto mode', lambda m: ('允许，之后交给自动判断', 'auto')),
        (r'always allow access to (.+?) from this project', lambda m: ('允许，以后这个文件夹都不问', 'always')),
        (r'don.t ask again for (?:domain:\s*)?([\w-]+(?:\.[\w-]+)+)\b', lambda m: (f'允许，以后访问「{m.group(1)}」都不问', 'always')),
        (r"always allow in this conversation for commands that start with ['`](.+?)['`]", lambda m: (f'允许，这次对话里「{cut(m.group(1))}」开头的都不问', 'session')),
        (r"always allow for commands that start with ['`](.+?)['`]", lambda m: (f'允许，以后「{cut(m.group(1))}」开头的都不问', 'always')),
        (r'don.t ask again for commands that start with (.+)$', lambda m: (f'允许，以后「{cut(m.group(1))}」开头的都不问', 'always')),
        (r'don.t ask again for these files', lambda m: ('允许，以后这几个文件都不问', 'always')),
        (r'(for|in) this (session|conversation)|allow edits in', lambda m: ('允许，这次对话里都不问', 'session')),
        (r'don.t ask again', lambda m: ('允许，以后都不问', 'always')),
        (r'^Allow for this session$', lambda m: ('允许（这次对话都能用这个 App）', 'session')),
        (r'^Deny$', lambda m: ('拒绝', 'no')),
        (r'^Always allow:?\s*(.+)$', lambda m: (f'允许，以后「{cut(m.group(1))}」都不问', 'always')),
        (r'^Never allow:?\s*(.+)$', lambda m: (f'不允许，以后「{cut(m.group(1))}」也不允许', 'no')),
        (r'Tell Claude what to change|tell Codex what to do differently|type to add feedback|tell .* what to do', lambda m: ('再改改' if plan else '不行，我说下怎么改', 'feedback')),
        (r'^No\b|cancel', lambda m: ('先不做' if plan else '拒绝', 'no')),
        (r'^Yes\b', lambda m: ('照这个做' if plan else '允许', 'yes')),
    ]
    for rx, f in more:
        m = re.search(rx, s, re.I)
        if m:
            return f(m)
    return (s if len(s) <= 40 else s[:38] + '…'), 'yes'


def _is_plan(w):
    return bool(w) and (w.get('kind') == 'grokplan' or bool(re.search(r'^Would you like to proceed\?|Implement this plan|plan approval', w.get('question') or '', re.I)))


def _choices(w):
    """按钮清单 [{i: 原选项序号, text, kind}]：顺序和工作台一样；高风险的不给「以后都不问」；没有「说怎么改」的补一个"""
    plan, danger = _is_plan(w), bool(DANGER.search(w.get('hint') or ''))
    items = []
    for i, o in enumerate(w.get('options') or []):
        text, kind = (o.get('label'), o.get('kind')) if o.get('kind') else _label(o.get('label'), plan)
        if kind == 'hide' or (danger and kind in ('always', 'session', 'auto')):
            continue
        items.append({'i': i, 'text': text, 'kind': kind, 'raw': o.get('label') or ''})
    items.sort(key=lambda x: (RANK.get(x['kind'], 9), x['i']))
    if not plan and not any(x['kind'] == 'feedback' for x in items):
        no = next((x for x in items if x['kind'] == 'no' and re.match(r'^No\b|^拒绝', x['raw'])), None)
        if no:
            items.insert(items.index(no), {'i': no['i'], 'text': '不行，我说下怎么改', 'kind': 'feedback', 'raw': no['raw']})
    return items, plan, danger


def _what(t):
    w, name = t['waiting'], t['name']
    q = w.get('question') or ''
    if w.get('blocked'):
        return f'{name} 这一步被自动判断拦下了，要你决定：{w["blocked"]}'
    if re.search(r'create|write|edit|make this edit|Allow (Edit|Write)|apply', q, re.I):
        return f'{name} 要改文件，等你批准'
    if re.search(r'run|command|proceed|execution|Bash', q, re.I):
        return f'{name} 要跑一条命令，等你批准'
    return q or f'{name} 要做一步操作，等你批准'


def _card_json(snap, done=None, note=None):
    t, items, plan, danger = snap['term_info'], snap['items'], snap['plan'], snap['danger']
    title = f'{t["name"]} 的方案写好了' if plan else (f'⚠ {t["name"]} 要做高风险操作' if danger else f'{t["name"]} 等你批准')
    els = [{'tag': 'markdown', 'content': f'**{t["project"]}** · {_cut(t.get("title") or "（没有标题）", 60)}'}]
    if not plan:
        els.append({'tag': 'markdown', 'content': _what(t)})
    hint = (t['waiting'].get('hint') or '').strip()
    if hint:
        els.append({'tag': 'markdown', 'content': '```\n' + _cut(hint, 900).replace('```', "'''") + '\n```'})
    if done:
        els.append({'tag': 'markdown', 'content': f'**{done}**'})
    else:
        for k, it in enumerate(items):
            els.append({'tag': 'button', 'text': {'tag': 'plain_text', 'content': f'{k + 1}. {it["text"]}'},
                        'type': 'primary_filled' if k == 0 and it['kind'] == 'yes' and not danger else ('danger' if it['kind'] == 'no' else 'default'),
                        'width': 'fill', 'behaviors': [{'type': 'callback', 'value': {'vx': snap['cid'], 'k': k}}]})
        els.append({'tag': 'markdown', 'content': note or '<font color="grey">按钮点不了时：回复这张卡片，发编号（比如 1）选；直接写一句话 = 不行，按你说的改</font>'})
    return {'schema': '2.0', 'config': {'update_multi': True, 'width_mode': 'fill'},
            'header': {'title': {'tag': 'plain_text', 'content': title},
                       'template': 'grey' if done else ('red' if danger else 'orange')},
            'body': {'elements': els}}


def _sig(t):
    w = t['waiting']
    return hashlib.sha1(json.dumps([t['id'], w.get('question'), w.get('options'), w.get('hint')], sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:16]


def _push_approval(t, sg):
    items, plan, danger = _choices(t['waiting'])
    if not items:
        return
    cid = secrets.token_hex(5)
    snap = {'cid': cid, 'term': t['id'], 'question': t['waiting'].get('question'), 'options': t['waiting'].get('options'),
            'items': items, 'plan': plan, 'danger': danger, 'term_info': t, 'sig': sg, 'done': None, 'busy': False, 'msg': ''}
    _remember(_card_by_sig, sg, cid, 400)   # 先占上：发卡片的这几秒里下一轮不会再推一张
    try:
        snap['msg'] = send_card(_card_json(snap))
    except LarkError as e:
        with _lock:
            _card_by_sig.pop(sg, None)
        _set('error', '审批卡片没发出去：' + str(e)[:150])
        return
    _remember(_cards, cid, snap, 200)
    if snap['msg']:
        _remember(_card_by_msg, snap['msg'], cid, 2000)


def _answer(snap, k, text='', plain=False):
    """选卡片上的第 k 个按钮；text = 「不行，我说下怎么改」后面要发的话；plain = 选「说怎么改」但不附话（= 直接拒绝）。
    返回给你看的结果（空 = 不用另外回话）。同一张卡片同一时间只处理一次（连点、按钮和回复同时来都只算第一下）。"""
    with _lock:
        if snap.get('done'):
            return '这张卡片已经处理过了：' + snap['done']
        if snap.get('busy'):
            return '正在处理上一下，稍等'
        if k is None or not 0 <= k < len(snap['items']):
            return f'没有第 {(k or 0) + 1} 个选项'
        it = snap['items'][k]
        # 高风险操作：「允许」要点两次——第一下只是「我看到了」，卡片上提示再确认；60 秒内再选同一项才真的按下去
        if snap.get('danger') and it['kind'] == 'yes' and not (snap.get('armed') == k and time.time() - snap.get('armed_t', 0) < 60):
            snap['armed'], snap['armed_t'] = k, time.time()
            arm = True
        else:
            arm = False
    if arm:
        update_card(snap['msg'], _card_json(snap, note='<font color="red">⚠ 这是高风险操作（可能删文件、覆盖改动或改系统）。看清上面的命令后，**再点一次（或再回一次「允许」）才会放行**；不放心就点拒绝。</font>'))
        return '⚠ 高风险操作：请再确认一次。'
    with _lock:
        if it['kind'] == 'feedback' and not text and not plain:
            snap['await_fb'] = k
            ask = True
        else:
            snap['busy'] = True
            ask = False
    if ask:
        update_card(snap['msg'], _card_json(snap, note='**回复这张卡片，说说要怎么改**（选完「不行」会把你的话发给它）'))
        return ''
    try:
        code, res = mobile.approve({'term': snap['term'], 'question': snap['question'], 'options': snap['options'], 'index': it['i'], 'text': text})
    except Exception as e:
        code, res = 500, {'error': str(e)[:100]}
    with _lock:
        snap['busy'] = False
        if code == 200:
            snap['done'] = f'已选：{it["text"]}' + (f'（附话：{_cut(text, 40)}）' if text else '') + time.strftime('  %H:%M')
            if text:
                _pending[snap['term']] = {'msg': snap.get('reply_msg') or snap['msg'], 't': time.time()}
        elif code == 409 and '还在进行' in str(res.get('error')):
            return '正在处理上一下，稍等'
        else:
            snap['done'] = '没按上：' + str(res.get('error') or code)
        done = snap['done']
    update_card(snap['msg'], _card_json(snap, done=done))
    return done


def _first_time(key):
    """消息 / 事件去重：第一次见到返回 True（判断和记下在同一把锁里，同一条并发来两次也只处理一次）"""
    with _lock:
        if not key or key in _seen:
            return False
        _seen[key] = time.time()
        while len(_seen) > 1000:
            _seen.pop(next(iter(_seen)))
        return True


def _on_card(ev):
    if not _on() or ev.get('operator_id') != _owner:
        return
    if not _first_time('card:' + str(ev.get('event_id') or ev.get('token') or time.time())):
        return
    try:
        val = json.loads(ev.get('action_value') or '{}')
    except ValueError:
        return
    if val.get('fx'):   # 「状态」卡片上的按钮：选跟谁说
        return _pick(val, ev.get('message_id') or '')
    try:
        k = int(val.get('k'))
    except (TypeError, ValueError):
        return
    with _lock:
        snap = _cards.get(str(val.get('vx') or ''))
    if snap:
        _answer(snap, k)


def _reply_to_card(snap, text, mid):
    """不点按钮、直接回复卡片：「1」= 选第 1 个；「允许 / 拒绝」；别的话 = 不行，按你说的改"""
    snap['reply_msg'] = mid
    s = text.strip()
    items = snap['items']

    def find(kind):
        return next((k for k, it in enumerate(items) if it['kind'] == kind), None)
    if re.fullmatch(r'\d{1,2}', s):
        r = _answer(snap, int(s) - 1)
    elif re.fullmatch(r'(允许|可以|同意|好|行|ok|y|yes)[。!！]?', s, re.I):
        k = find('yes')
        r = _answer(snap, k) if k is not None else '这张卡片没有「允许」，回复编号选一个'
    elif re.fullmatch(r'(拒绝|不行|不可以|不要|no|n)[。!！]?', s, re.I):
        # 有的家（Claude）没有单独的「拒绝」，只有「不行，告诉它怎么改」：选它、不附话 = 拒绝
        k = find('no')
        if k is None:
            k = find('feedback')
        r = _answer(snap, k, plain=True) if k is not None else '这张卡片没有「拒绝」，回复编号选一个'
    else:
        # 一句话 = 不行，按你说的改：优先「说怎么改」，没有就选「拒绝 / 先不做」再把话发过去（方案确认也是这样要它改）
        k = snap.get('await_fb')
        if k is None:
            k = find('feedback')
        if k is None:
            k = find('no')
        r = _answer(snap, k, _cut(mobile._clean(s), 2000)) if k is not None else '这一步不能附话，回复编号选一个'
    if r:
        send_md(r, reply_to=mid)


# ================================================================ 收到你的消息
HELP = ('**怎么用**\n'
        '- 直接发一句话 = 新任务，交给总调度（它会派给合适的 Agent）\n'
        '- 直接跟某家聊（不经过总调度）：名字加冒号，比如「Gemini：搜一下最近的 AI 视频模型」；或者「问Claude …」「找 Codex …」（Claude / Codex / Gemini / Grok 都行）\n'
        '- 发「状态」= 一张卡片列出开着的对话，点「跟它说」，之后发的话都给它；也能点新开跟某家的直接聊；发「退出」回到总调度\n'
        '- 回复我发的某条消息 = 接着跟那个对话说\n'
        '- 审批卡片：点按钮，或者回复编号；直接回一句话 = 不行，按你说的改\n'
        '- 发图片 / 文件：会存到电脑上，路径一起交给 Agent')


def _on_message(ev):
    if not _on() or ev.get('sender_id') != _owner or ev.get('chat_type') != 'p2p':
        return
    mid = ev.get('message_id') or ev.get('id') or ''
    if not _first_time('msg:' + mid):
        return
    text = str(ev.get('content') or '').strip()
    mtype = ev.get('message_type') or 'text'
    if mtype in ('image', 'file', 'media', 'audio', 'post'):
        got = _download(mid, text)
        if got:
            text = re.sub(r'\[(?:Image|File|图片|文件)[^\]]*\]', '', text).strip()
            text = (text + '\n' if text else '请看我发来的文件：') + '\n'.join(f'（附件：{p}）' for p in got)
    if not text:
        return
    parent = ev.get('reply_to') or ev.get('root_id') or ''
    with _lock:
        cid = _card_by_msg.get(parent)
        snap = _cards.get(cid) if cid else None
        term = _msg_term.get(parent)
        numbering = list(_numbering)
    if cid:
        if snap:
            return _reply_to_card(snap, text, mid)
        return send_md('这张审批卡片太旧了，已经认不出来。发「状态」看看现在有哪些在等你。', reply_to=mid)
    if term:
        return _to_term(term, text, mid)
    s = text.strip()
    if re.fullmatch(r'/?(状态|列表|对话|跟谁说|切换|status)', s, re.I):
        return _send_list(mid)
    if re.fullmatch(r'/?(退出|回总调度|总调度|exit)', s, re.I):
        with _lock:
            _focus.clear()
        return send_md('好，之后发的话交给总调度。', reply_to=mid)
    if re.fullmatch(r'/?(帮助|help|\?|？)', s, re.I):
        return send_md(HELP, reply_to=mid)
    m = re.match(r'^#?(\d{1,2})[\s.、:：]+([\s\S]+)$', s)
    if m and 0 < int(m.group(1)) <= len(numbering):
        return _to_term(numbering[int(m.group(1)) - 1], m.group(2).strip(), mid)
    m = AT_RE.match(s)
    if m:
        who = (m.group(1) or m.group(2) or m.group(3)).lower().replace(' ', '')
        return _new_direct('grokbuild' if who.startswith('grok') else who, m.group(4).strip(), mid)
    with _lock:   # 在「状态」卡片上选过跟谁说：发给它（2 小时没再说话就回到总调度，免得忘了还选着它）
        f = dict(_focus)
        stale = bool(f) and time.time() - _focus_t[0] > FOCUS_SECS
        if stale:
            _focus.clear()
        _focus_t[0] = time.time()
    if stale:
        send_md('上次选的对象已经两个多小时没说话了，这句交给总调度。发「状态」可以重新选。', reply_to=mid)
        return _new_task(text, mid)
    if f.get('new'):
        return _new_direct(f['new'], text, mid)
    if f.get('term'):
        t = mobile._find(f['term'])
        if t and t.get('alive'):
            return _to_term(f['term'], text, mid)
        with _lock:
            _focus.clear()
        send_md('之前选的那个对话已经结束了，这句交给总调度。发「状态」可以重新选。', reply_to=mid)
    return _new_task(text, mid)


def _download(mid, text):
    keys = re.findall(r'\b((?:img|file)_[0-9A-Za-z_-]{6,})', text)
    if not keys:
        return []
    d = Path(_root) / 'chats' / '飞书收到的文件'
    d.mkdir(parents=True, exist_ok=True)
    got = []
    for k in keys[:6]:
        name = time.strftime('%m%d-%H%M%S-') + re.sub(r'[^0-9A-Za-z_-]', '', k)[-8:]
        try:
            _lark(['im', '+messages-resources-download', '--as', 'bot', '--message-id', mid, '--file-key', k,
                   '--type', 'image' if k.startswith('img_') else 'file', '--output', name], cwd=str(d), timeout=180)
        except LarkError as e:
            _set('error', '附件没下下来：' + str(e)[:120])
            continue
        p = next(iter(sorted(d.glob(name + '*'))), None)   # 扩展名由 lark-cli 按文件类型补上
        if p and p.is_file():
            got.append(str(p))
    return got


def _term_line(t):
    st = {'wait': '等批准', 'run': '干活中', 'idle': '闲着', 'done': '结束了'}.get(t['state'], t['state'])
    return f'[{st}] **{t["name"]}** · {t["project"]} · {_cut(t.get("title") or "（没有标题）", 30)}'


def _focus_name():
    """现在跟谁说（给你看的一句话）"""
    with _lock:
        f = dict(_focus)
    if f.get('new'):
        return f'下一句开一段跟 {AGENT_NAME.get(f["new"], f["new"])} 的直接聊'
    if f.get('term'):
        t = mobile._find(f['term'])
        if t and t.get('alive'):
            return f'在跟 {AGENT_NAME.get(t.get("agent"), t.get("agent"))} 说（{_cut(t.get("title") or "", 20)}）'
    return '交给总调度'


def _list_card():
    """「状态」卡片：开着的对话各一个「跟它说」按钮；下面是新开直接聊、回到总调度"""
    terms = mobile.state()['terms'][:20]
    with _lock:
        _numbering[:] = [t['id'] for t in terms]
    els = [{'tag': 'markdown', 'content': f'现在：**{_focus_name()}**'}]
    if not terms:
        els.append({'tag': 'markdown', 'content': '现在没有开着的对话。'})
    for i, t in enumerate(terms):
        els.append({'tag': 'markdown', 'content': f'{i + 1}. ' + _term_line(t)})
        els.append({'tag': 'button', 'text': {'tag': 'plain_text', 'content': f'跟它说（{t["name"]}）'}, 'type': 'default', 'width': 'fill',
                    'behaviors': [{'type': 'callback', 'value': {'fx': 'term', 'term': t['id']}}]})
    els.append({'tag': 'markdown', 'content': '**新开一段直接聊**（不经过总调度）'})
    for a in ('claude', 'codex', 'gemini', 'grokbuild'):
        els.append({'tag': 'button', 'text': {'tag': 'plain_text', 'content': AGENT_NAME[a]}, 'type': 'default', 'width': 'fill',
                    'behaviors': [{'type': 'callback', 'value': {'fx': 'new', 'agent': a}}]})
    els.append({'tag': 'button', 'text': {'tag': 'plain_text', 'content': '交给总调度（默认）'}, 'type': 'primary_filled', 'width': 'fill',
                'behaviors': [{'type': 'callback', 'value': {'fx': 'hub'}}]})
    return {'schema': '2.0', 'config': {'update_multi': True, 'width_mode': 'fill'},
            'header': {'title': {'tag': 'plain_text', 'content': '跟谁说'}, 'template': 'blue'}, 'body': {'elements': els}}


def _send_list(mid):
    try:
        send_card(_list_card())
    except LarkError as e:   # 卡片发不了就退回文字列表
        terms = mobile.state()['terms'][:20]
        lines = [f'{i + 1}. ' + _term_line(t) for i, t in enumerate(terms)] or ['现在没有开着的对话。']
        send_md('\n'.join(lines) + '\n\n回「编号 + 内容」发给它，比如「1 接着做」（卡片没发出去：' + _cut(str(e), 60) + '）', reply_to=mid)


def _pick(val, card_msg):
    """点了「状态」卡片上的按钮：之后发的话都给它，直到再选别的或者发「退出」"""
    fx = val.get('fx')
    with _lock:
        _focus.clear()
        if fx == 'term' and val.get('term'):
            _focus['term'] = str(val['term'])
        elif fx == 'new' and val.get('agent') in AGENT_NAME:
            _focus['new'] = val['agent']
        _focus_t[0] = time.time()
    now = _focus_name()
    update_card(card_msg, _list_card())
    tip = {'term': '之后发的话都发给它。', 'new': '发一句话就开始。', 'hub': '之后发的话交给总调度。'}.get(fx, '')
    send_md(f'好，{now}。{tip}发「状态」可以换人，发「退出」回到总调度。')


def _to_term(term, text, mid):
    t = mobile._find(term)
    if not t or not t.get('alive'):
        return send_md('这个对话已经结束了。直接发一句话可以开新任务。', reply_to=mid)
    code, res = mobile.send({'term': term, 'text': text})
    name = AGENT_NAME.get(t.get('agent'), t.get('agent'))
    if code == 200:
        with _lock:
            _pending[term] = {'msg': mid, 't': time.time()}
        return send_md(f'发给 {name} 了，它回复后我转给你。', reply_to=mid, term=term)
    if code == 409 and re.search(r'干活|还在进行', str(res.get('error'))):
        with _lock:
            _queue.setdefault(term, []).append((text, mid, time.time()))
        return send_md(f'{name} 正在干活，等它停下我再发过去。', reply_to=mid, term=term)
    send_md('没发出去：' + str(res.get('error') or code), reply_to=mid, term=term)


def _root_projects():
    try:
        import workspace
        return workspace.roots()
    except Exception:
        return []


def _hub_intro(root, agent='claude'):
    return ('（你是 Volvox 的「总调度」（由 ' + AGENT_NAME.get(agent, agent) + ' 担任）。你的工作目录 ' + root + ' 是所有项目的总文件夹，里面每个子文件夹是一个项目，'
            '项目进度写在各自的 进度.md 里。这段对话是用户在手机飞书上发起的：他不在电脑前，看不到工作台的确认卡，'
            '所以不要输出 volvox-plan 代码块；新项目先用两三句话说项目名、第一步计划，问他「可以吗」，他回复同意后你自己建文件夹、写 进度.md、开工或派活；'
            '用户说的是已有项目的事就直接去那个项目里做。你的回复会原样转到他手机上：写短一点，结论放最前面，做出来的文件写完整路径（Volvox 会把文件发给他）。'
            '派活：用 taskmem 里的派活工具——先 agents_status，再 dispatch（一件活）或 dispatch_parallel（几家比稿 / 拆开并行），没做完用 dispatch_status 等；'
            '不要自己在命令行里敲 codex exec / agy -p / grok -p / claude -p。派活时写清 task_type、怎样算完成（acceptance）、相关文件路径。'
            '会扣 Grok Bot 储值、对外发布、删除文件、强推代码之前先问用户。状态写进各项目的 进度.md 和共享任务，不靠对话记忆。）  ')


PHONE_NOTE = '（补充说明：这条是用户在手机飞书上发的，他看不到工作台的确认卡——需要确认就用一两句话问，他回复同意后你直接做；回复写短，做出来的文件写完整路径）'
# 直接聊的写法（飞书里打 @ 会弹出选人，所以主要用前两种）：
#   「Gemini：搜一下…」名字 + 冒号 / 逗号；「问Gemini 搜一下…」「找 / 跟 + 名字」；「@Gemini …」（复制来的也认）
# 只写名字不加冒号（「Claude 的额度还剩多少」）不算，免得聊到某家就被当成要直接找它。名字大小写都行，Grok 也可以写 Grok Build
_WHO = r'(claude|codex|gemini|grok(?:\s*build)?)(?![A-Za-z])'
AT_RE = re.compile(r'^(?:[@＠]\s*' + _WHO + r'\s*[:：,，]?|(?:找|问|跟)\s*' + _WHO + r'\s*[:：,，]?|' + _WHO + r'\s*[:：,，])\s*([\s\S]*)$', re.I)
FEISHU_TITLE = '飞书 · '   # 工作台看到这个开头、还没归到任务里的终端，会把它认领成任务 / 直接聊（direct.js adoptFeishu）


def _prefs():
    """工作台里你给各家选的设置（权限档、直接聊 / 总调度的模型和思考强度、程序模式开关），飞书开的对话照样用"""
    try:
        return json.loads((Path(_root) / 'workbench-state.json').read_text())
    except (OSError, ValueError):
        return {}


def _features():
    now = time.time()
    hit = _status.get('_features')
    if hit and now - hit[0] < 120:
        return hit[1]
    try:
        feats = _mon.term_call('/health').get('features') or []
    except Exception:
        feats = []
    _set('_features', (now, feats))
    return feats


def _open_opts(agent, where):
    """开终端的参数，和工作台一样：where = 'chat'（直接聊）/ 'hub'（总调度）"""
    p = _prefs()
    cx = not p.get('cxOff') and ('cx' if agent == 'codex' else 'cx-' + agent) in _features()
    models, efforts = (p.get('chatModels'), p.get('chatEfforts')) if where == 'chat' else (p.get('hubModels'), p.get('hubEfforts'))
    return {'kind': 'cx' if cx else '', 'perm': (p.get('perms') or {}).get(agent) or 'auto',
            'model': (models or {}).get(agent) or '', 'effort': (efforts or {}).get(agent) or ''}


def _open(agent, cwd, title, prompt, mid, where):
    def failed(why):
        _safe(send_md, f'{AGENT_NAME.get(agent, agent)} 没收到这句话：' + why, mid)
    t, err = _mon.open_and_say(agent, cwd, FEISHU_TITLE + title, prompt, on_error=failed, extra=_open_opts(agent, where))
    if t:
        with _lock:
            _pending[t.get('id')] = {'msg': mid, 't': time.time()}
    return t, err


def _new_direct(agent, text, mid):
    """@某家：新开一段直接聊（开在 Volvox 的 chats 文件夹里，和工作台「直接聊」同一个地方），不经过总调度"""
    text = _cut(mobile._clean(text), 2000)
    name = AGENT_NAME.get(agent, agent)
    if not text:
        with _lock:   # 只写了名字：等下一句再开
            _focus.clear()
            _focus['new'] = agent
            _focus_t[0] = time.time()
        return send_md(f'好，下一句话开一段跟 {name} 的直接聊。', reply_to=mid)
    d = Path(_root) / 'chats'
    d.mkdir(exist_ok=True)
    t, err = _open(agent, str(d), re.sub(r'\s+', ' ', text)[:24], text, mid, 'chat')
    if not t:
        return send_md(f'{name} 没开起来：' + err, reply_to=mid)
    with _lock:   # 开了直接聊：之后发的话接着跟它聊，直到换人或发「退出」
        _focus.clear()
        _focus['term'] = t.get('id')
        _focus_t[0] = time.time()
    send_md(f'开了一段跟 {name} 的直接聊，它回复后我转给你。之后发的话都接着跟它聊，发「退出」回到总调度。电脑上在「直接聊」里也能看到。',
            reply_to=mid, term=t.get('id'))


def _new_task(text, mid):
    """新任务：发给开着的总调度（忙就排队）；没有就开一个新的总调度（用工作台选的那家，在项目总文件夹里）"""
    text = _cut(mobile._clean(text), 2000)
    with _hub_lock:   # 连发两条时第二条等第一条把总调度开好，发给同一个
        terms = mobile.state()['terms']
        hub = (next((t for t in terms if t['id'] == _hub_term[0]), None)
               or next((t for t in terms if re.match('^(' + FEISHU_TITLE + ')?总调度', t.get('title') or '')), None))
        if hub:
            _hub_term[0] = hub['id']
            return _to_term(hub['id'], text + '  ' + PHONE_NOTE, mid)
        root = (_root_projects() or [None])[0]
        if not root:
            return send_md('还没设置项目总文件夹：在电脑上的 Volvox 设置里选一个。', reply_to=mid)
        agent = _prefs().get('hubAgent') or 'claude'
        if agent not in AGENT_NAME or agent == 'fable':
            agent = 'claude'
        t, err = _open(agent, root, '总调度 · ' + AGENT_NAME[agent], _hub_intro(root, agent) + text, mid, 'hub')
        if not t:
            return send_md('总调度没开起来：' + err, reply_to=mid)
        _hub_term[0] = t.get('id')
    send_md(f'开了一个总调度（{AGENT_NAME[agent]}）来做这件事，它回复后我转给你。', reply_to=mid, term=_hub_term[0])


# ================================================================ 盯着：审批、做完、出错、卡住
def _turn_outputs(tid, since):
    """这一轮做出来的文件（since 之后写的）。独立的 Gemini 对话不在整理好的快照里带文件，要读一次详情"""
    snap = _mon.graph.__dict__.get('_tasks_snap') or {}
    outs = (snap.get(tid) or {}).get('outputs')
    if not outs:
        try:
            outs = (_mon.task_detail(tid) or {}).get('outputs')
        except Exception:
            outs = None
    res = []
    for f in outs or []:
        if f.get('kind') == 'mention' or float(f.get('t') or 0) < since - 5:
            continue
        p = f.get('path') or ''
        if Path(p).suffix.lower() in SEND_EXT and os.path.isfile(p):
            res.append(p)
    return res[:4]


def _ts(v):
    if isinstance(v, (int, float)):
        return v / 1000 if v > 1e12 else float(v)
    if isinstance(v, str) and v:
        try:
            from datetime import datetime
            return datetime.fromisoformat(v.replace('Z', '+00:00')).timestamp()
        except ValueError:
            return 0.0
    return 0.0


def _last_turn(tid, before):
    """before 这个时间之前最后一轮：(你说那句话的时间, 它的回复)。按时间定位，下一轮已经开始也不会串到下一轮"""
    try:
        with _mon.msg_lock:
            msgs = list(_mon.graph.messages(tid))
    except Exception:
        return 0.0, ''
    start, reply = 0.0, ''
    for m in reversed(msgs):
        t = _ts(m.get('t'))
        if t and t > before:
            continue
        if m.get('role') == 'assistant' and not reply and (m.get('text') or '').strip():
            reply = m['text'].strip()
        if m.get('role') == 'user':
            start = t
            break
    reply = re.sub(r'```volvox-plan[\s\S]*?```', '', reply).strip()
    return start, reply


def _term_of_tid(tid):
    """会话编号 → 开着的终端（同一段对话关了又开过时，只认开着的那个）"""
    for t in mobile._terms():
        if not t.get('alive'):
            continue
        try:
            if mobile._tid_of(t) == tid:
                return t
        except Exception:
            continue
    return None


def _on_turn_done(ev):
    """一轮做完 / 在等你回复 / 出错：从飞书发起的，把完整回复转回来；否则人不在时推一句话 + 这轮做出来的文件"""
    tk = ev.get('key') or ''
    if not tk:
        if _should_push():
            send_md(ev['text'])
        return
    time.sleep(12)   # 等后台把这轮回复和产出整理进任务图（做完时会马上整理一轮）
    if not _on():
        return
    t = _term_of_tid(tk)
    term = t['id'] if t else None
    with _lock:
        pend = _pending.get(term) if term else None
        if pend and float(ev.get('time') or time.time()) >= pend['t'] - 5:
            _pending.pop(term, None)   # 这一轮是你从飞书发的那句之后的：回给那条消息
        else:
            pend = None                # 比你发话还早的一轮（上一轮刚做完）：不抢，留给下一轮
    if not pend and not _should_push():
        return
    ev_t = float(ev.get('time') or time.time())
    start, reply = _last_turn(tk, ev_t + 15)
    since = start or (pend['t'] if pend else ev_t - 120)
    files = _turn_outputs(tk, since)
    head = {'completed': '做完了', 'waiting': '在等你回复', 'failed': '出错停下了'}.get(ev['kind'], '')
    name = AGENT_NAME.get(ev.get('app'), ev.get('app'))
    title = re.sub(r'^.*?[:：]', '', ev.get('text') or '', count=1).strip()
    body = reply if pend else _cut(reply, 400)
    msg = f'**{name} {head}**' + (f'：{_cut(title, 40)}' if title else '') + ('\n\n' + body if body else '')
    if files:
        msg += '\n\n做出来的文件：\n' + '\n'.join('- ' + f for f in files)
    if term:
        with _lock:
            on_it = _focus.get('term') == term
        msg += '\n\n<font color="grey">' + ('之后发的话接着跟它说；发「退出」回到总调度' if on_it else '回复这条 = 接着跟它说') + '</font>'
    try:
        mid = send_md(msg, reply_to=(pend or {}).get('msg'), term=term)
        for f in files:
            send_file(f, reply_to=mid or None)
    except LarkError as e:
        _set('error', '没推出去：' + str(e)[:150])


def _watch_events():
    from monbase import LOCK   # 后台往提醒队列里加东西时拿的同一把锁：拷一份再读，免得读到一半被改
    with LOCK:
        evs = list(getattr(_mon, 'events', []))
    with _lock:
        if _last_seq[0] is None:
            _last_seq[0] = max([e['id'] for e in evs] or [0])   # 刚开：之前的不补推
            return
        new = [e for e in evs if e['id'] > _last_seq[0]]
        if new:
            _last_seq[0] = new[-1]['id']
    for ev in new:
        kind = ev.get('kind')
        if kind in ('completed', 'waiting', 'failed'):
            threading.Thread(target=_safe, args=(_on_turn_done, ev), daemon=True).start()
        elif kind in ('quota', 'dispatch') and _should_push():
            threading.Thread(target=_safe, args=(send_md, ev.get('text') or ''), daemon=True).start()


def _watch_terms():
    terms = mobile.state()['terms']
    now = time.time()
    alive = {t['id'] for t in terms}
    live_sigs = set()
    push = _should_push()
    for t in terms:
        if t['state'] == 'wait' and t.get('waiting') and not t['waiting'].get('setup'):
            sg = _sig(t)
            live_sigs.add(sg)
            with _lock:
                known = sg in _card_by_sig
            if not known and push:
                _push_approval(t, sg)
        elif t['state'] == 'idle':
            with _lock:
                q = _queue.get(t['id'])
                item = q.pop(0) if q else None
                if q is not None and not q:
                    _queue.pop(t['id'], None)
            if item:
                _to_term(t['id'], item[0], item[1])
        elif t['state'] == 'run' and push and now - float(t.get('last') or now) > STUCK_SECS:
            if _stuck_sent.get(t['id']) != t.get('last'):
                _stuck_sent[t['id']] = t.get('last')
                send_md(f'**{t["name"]} 可能卡住了**：{t["project"]} · {_cut(t.get("title"), 40)}\n\n'
                        f'已经 {int((now - float(t["last"])) // 60)} 分钟没有任何输出。回复这条可以给它发话；要停下它得回电脑上。', term=t['id'])
    # 问题已经不在屏幕上了（在电脑上处理了 / 它自己往下走了）：收起卡片按钮，并且忘掉这个指纹——
    # 以后同一段对话再问一模一样的问题（比如第二次跑同一条命令）还会再推
    stale = []
    with _lock:
        for sg, cid in list(_card_by_sig.items()):
            if sg in live_sigs:
                continue
            snap = _cards.get(cid)
            if snap and snap.get('busy'):
                continue   # 正在批准：按完回车到屏幕刷新之间问题会先消失，别抢在它前面写「已经处理过了」
            _card_by_sig.pop(sg, None)
            if snap and not snap.get('done') and snap.get('msg'):
                snap['done'] = '已经处理过了（在电脑上，或者它自己往下走了）'
                stale.append(snap)
    for snap in stale:
        update_card(snap['msg'], _card_json(snap, done=snap['done']))
    # 排队的话：对话结束了马上告诉你；等太久（半小时）也放弃
    drop = []
    with _lock:
        for term, q in list(_queue.items()):
            if term not in alive:
                drop += [(x, '这个对话已经结束了，这句没发：') for x in q]
                _queue.pop(term, None)
                continue
            drop += [(x, '等了半小时它还在忙，这句没发：') for x in q if now - x[2] >= QUEUE_SECS]
            q[:] = [x for x in q if now - x[2] < QUEUE_SECS]
            if not q:
                _queue.pop(term, None)
    for (text, mid, _), why in drop:
        _safe(send_md, why + _cut(text, 60), mid)


def _safe(fn, *a, **k):
    try:
        return fn(*a, **k)
    except Exception as e:
        _set('error', f'{getattr(fn, "__name__", "")} 出错：' + str(e)[:150])
        return None


def _loop():
    while True:
        time.sleep(3)
        if not _on():
            continue
        _safe(_watch_events)
        _safe(_watch_terms)


# ================================================================ 收事件（长连接）
def _consume(key, handler):
    backoff = 5
    while True:
        if not _cfg.get('on'):   # 关着：不去找 lark-cli，也不报任何错；开关一切 _sleep 会马上醒
            _set('listen:' + key, '没开')
            _sleep(5)
            continue
        if not LARK.exists():
            _set('listen:' + key, '没找到 lark-cli')
            _sleep(60)
            continue
        with _lock:   # 判断开关和登记进程在同一把锁里：关开关时要么还没起，要么一定能被 _stop_all 找到
            if not (_cfg.get('on') and _owner):
                _status['listen:' + key] = '没开' if not _cfg.get('on') else '没找到你的飞书账号'
                p = None
            else:
                try:
                    # stdin 必须是开着的管道：consume 读到「输入结束」就退出（后台的标准输入是空的）
                    p = subprocess.Popen([str(LARK), 'event', 'consume', key, '--as', 'bot'], stdin=subprocess.PIPE,
                                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=_env(), cwd=_root, bufsize=1)
                    _procs[key] = p
                    _status['listen:' + key] = '正在连接…'
                except OSError as e:
                    _status['listen:' + key] = '启动失败：' + str(e)[:100]
                    p = False
        if p is None:
            _sleep(5)
            continue
        if p is False:
            _sleep(60)
            continue
        err = deque(maxlen=40)

        def read_err(p=p, err=err):
            try:
                for line in p.stderr:
                    err.append(line)
                    if '[event] ready' in line:
                        _set('listen:' + key, '已连上')
            except (OSError, ValueError):
                pass
        rt = threading.Thread(target=read_err, daemon=True)
        rt.start()
        started = time.time()
        try:
            for line in p.stdout:
                line = line.strip()
                if not line.startswith('{'):
                    continue
                try:
                    ev = json.loads(line)
                except ValueError:
                    continue
                threading.Thread(target=_safe, args=(handler, ev), daemon=True).start()
        except (OSError, ValueError):
            pass
        finally:
            _close(p, pipes=True)
            rt.join(timeout=3)
            with _lock:
                if _procs.get(key) is p:
                    _procs.pop(key, None)
        msg = ''.join(err)[-1500:]
        if not _cfg.get('on'):
            _set('listen:' + key, '没开')
            continue   # 是你关的：不用退避，回到上面等你再打开
        scan = re.search(r'https://open\.feishu\.cn/page/launcher\?[^\s"\\]+', msg.replace('\\u0026', '&'))
        if key == 'card.action.trigger' and scan:
            _set('card_scan', scan.group(0))
            _set('listen:' + key, '没开通：要在飞书后台扫码开通卡片回调（没开也能用：回复卡片发编号）')
        else:
            last = re.findall(r'"message"\s*:\s*"([^"]+)"', msg)
            _set('listen:' + key, '断开了，稍后自动重连' + ('：' + _cut(last[-1] if last else msg.strip().splitlines()[-1], 120) if msg.strip() else ''))
        backoff = 5 if time.time() - started > 300 else min(backoff * 2, 600)
        _sleep(backoff)


def _close(p, pipes=False):
    """先关输入让它自己体面退出，3 秒不退再 terminate，再不退就 kill。
    pipes=True 才关输出管道——只由读管道的那个线程自己收尾时用（别的线程关了它正在读的管道，读的线程会出错退出）"""
    try:
        if p.stdin:
            p.stdin.close()
    except OSError:
        pass
    for step in (p.terminate, p.kill):
        try:
            p.wait(timeout=3)
            break
        except subprocess.TimeoutExpired:
            try:
                step()
            except OSError:
                pass
    if pipes:
        for f in (p.stdout, p.stderr):
            try:
                f and f.close()
            except OSError:
                pass


def _stop_all():
    with _lock:
        procs = list(_procs.values())
    for p in procs:
        threading.Thread(target=_close, args=(p,), daemon=True).start()


def boot(mon, root):
    global _mon, _root
    _mon, _root = mon, str(root)
    _load_cfg()
    if _cfg.get('on'):   # 关着就不去问 lark-cli「你是谁」（没装 / 没登录会报错）；打开开关时 control() 会再问
        _load_owner()
    threading.Thread(target=_consume, args=('im.message.receive_v1', _on_message), daemon=True, name='feishu-msg').start()
    threading.Thread(target=_consume, args=('card.action.trigger', _on_card), daemon=True, name='feishu-card').start()
    threading.Thread(target=_loop, daemon=True, name='feishu-loop').start()
