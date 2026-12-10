#!/usr/bin/env python3
"""Agent 面板后台：汇总 Claude Code / Codex / Gemini(agy) / Grok Bot 的额度和任务。

只监听 127.0.0.1，数据不出本机。由 launchd (local.volvox.backend) 常驻。
菜单栏 Volvox 和完整面板都读 GET /api/state。
"""
from collections import deque
from contextlib import closing
from datetime import datetime
import base64
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
os.environ.pop('MallocLargeCache', None)   # 只给后台自己用（见 install.sh），别传给它开的子进程（各家 Agent、额度探测）
from pathlib import Path
import re
import select
import shutil
import sqlite3
import subprocess
import threading
import time
from urllib.parse import quote, unquote, urlsplit
import pickle
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))


def _git_guard():
    """没装苹果命令行工具的 Mac 上，/usr/bin/git 只是个占位：一调用就弹「安装命令行开发者工具」窗口。
    打包版自带 Python，不再要求装它，所以这时在 PATH 最前面放一个同名小脚本，后台（和它开的子进程）调 git 都先经过它：
    装好了命令行工具就照常转给 /usr/bin/git；还没装就直接报「git 不可用」，不弹窗——用 git 的功能（改动对比、并行比稿）按「不是 git 仓库」处理。
    装了 Homebrew 等别的 git，或者命令行工具本来就在：什么都不做。"""
    if shutil.which('git') != '/usr/bin/git':
        return
    try:
        if subprocess.run(['/usr/bin/xcode-select', '-p'], capture_output=True, timeout=5).returncode == 0:
            return
    except (OSError, subprocess.TimeoutExpired):
        return
    d = Path(__file__).resolve().parent / 'shims'
    body = ('#!/bin/sh\n# Volvox 放的（见 monitor.py _git_guard）：没装苹果命令行工具时，别让 /usr/bin/git 弹安装窗口\n'
            'if /usr/bin/xcode-select -p >/dev/null 2>&1; then exec /usr/bin/git "$@"; fi\n'
            'echo "git 不可用：这台 Mac 还没装苹果命令行开发者工具（终端里运行 xcode-select --install 可安装）" >&2\n'
            'exit 1\n')
    try:
        d.mkdir(exist_ok=True)
        f = d / 'git'
        if not f.exists() or f.read_text() != body:
            f.write_text(body)
        f.chmod(0o755)
    except OSError:
        return
    os.environ['PATH'] = f'{d}{os.pathsep}{os.environ.get("PATH", "")}'


_git_guard()
import taskgraph  # noqa: E402
import projbrain  # noqa: E402  项目内共享记忆 + 共享 Skill
import workspace  # noqa: E402
import connect  # noqa: E402  首次引导：检查 / 连接各家 Agent
import onboard  # noqa: E402  新手陪练：一键安装 / 登录、重启后台小助手、练手项目、删除前预览
import dispatch  # noqa: E402  派活执行器（总调度方案 v2）
import voice  # noqa: E402  选声音 / 念给你听 / 说话转文字
import toolbox  # noqa: E402  工具箱：这台 Mac 上的 MCP / Skill / 命令行工具
import xuanti  # noqa: E402  热榜（⌘5）：转发到选题台服务 + 查看端的 AI 代跑
import mobile  # noqa: E402  手机页：同一个 Wi-Fi 里看进度、批准（默认关，设置里打开才监听）
import feishu  # noqa: E402  飞书机器人：人不在电脑前时用手机飞书批准、发任务、收成品（走 lark-cli 长连接）
from urllib.parse import parse_qs  # noqa: E402
import secrets  # noqa: E402
from fsutil import atomic_write   # noqa: E402  原子写（临时文件 + os.replace），各模块共用一份
# 2026-12-07 结构整理：公共底座（运行目录、全局锁、小工具）、各家额度探测、各家会话解析搬到了独立模块。
# 名字全部照旧 import 回来：monitor.py 里其它代码、Monitor 的方法调用都不用改。
from monbase import HOME, ROOT, LOCK, clean_title, short, parse_time, HealthBook  # noqa: E402
from quotas import (QuotaProbes, GEMINI_EVERY, CODEX_EVERY, CLAUDE_EVERY, CHATCUT_EVERY, FLOW_MONTHLY,  # noqa: E402
                    GOOGLE_FILE, GOOGLE_DEBUG, GROK_BUILD_SESSIONS, grokbuild_usage, parse_cn_reset,
                    gemini_blocks_from_snippets)
from sessions import (SessionScan, GROK_DIR, AGY_DB, tail_records, claude_doing, CMD_RE, PATCH_RE,  # noqa: E402
                      codex_doing)

PANEL = ROOT / 'panel'
HOST, PORT = '127.0.0.1', int(os.environ.get('VOLVOX_PORT') or 8790)   # 测试时可另开端口
STATE_LOCK = threading.Lock()

APP_LABEL = {'claude': 'Claude Code', 'codex': 'Codex', 'gemini': 'Gemini', 'grok': 'Grok Bot', 'grokbuild': 'Grok Build',
             'chatcut': 'ChatCut', 'google': 'Gemini 生图 / Flow', 'doubao': '豆包语音'}
FRESH = 600                  # 10 分钟内有动静才算「正在跑」
QUOTA_FILE = ROOT / 'quota.json'
CATEGORY_FILE = ROOT / 'categories.json'   # 你在任务面板里手动改的归类
GRAPH_CACHE = ROOT / 'taskgraph.pickle'   # 任务面板解析结果，重启后接着用，只读新增部分
TOKEN_FILE = ROOT / 'ext-token'
APP_TOKEN_FILE = ROOT / 'app-token'      # 工作台页面调文件接口用；只写进本机页面里
TERM_TOKEN_FILE = ROOT / 'term-token'    # agentterm.py 生成的终端令牌


def app_token():
    try:
        t = APP_TOKEN_FILE.read_text().strip()
        if len(t) >= 32:
            return t
    except OSError:
        pass
    t = secrets.token_urlsafe(32)
    fd = os.open(APP_TOKEN_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.write(fd, t.encode())
    os.close(fd)
    return t


# 这些页面可以带 ?k= 换 cookie（见 Handler.page_login）；/app 没换过就给下面这页说明
PAGE_LOGIN_PATHS = ('/app', '/app.html', '/popover', '/popover.html', '/tasks', '/tasks.html', '/', '/index.html')
PAGE_LOGIN_HTML = ('<!doctype html><meta charset="utf-8"><title>Volvox</title>'
                   '<body style="background:#111114;color:#a0a0ab;font:14px -apple-system,PingFang SC;display:grid;place-items:center;height:100vh;margin:0">'
                   '<div style="max-width:460px;line-height:1.8"><b style="color:#e8e8ee;font-size:16px">这个地址要从 Volvox 里打开</b><br>'
                   '直接在浏览器里输网址进不来（防止别的程序偷看你的工作台）。<br><br>'
                   '① 屏幕最上面一排小图标里找 Volvox 的图标，点它 →「在浏览器打开工作台」。<br>'
                   '② 没看到图标？说明 Volvox 还没启动：打开「访达 → 应用程序」，双击 Volvox，再回到第 ① 步。<br>'
                   '<span style="color:#6b6b76">每次给的是一次性链接，所以收藏这个网址没有用。</span></div></body>')
QUOTA_ALERTS = (80, 95)      # 额度用到这两个档位时提醒


# ---------------------------------------------------------------- 监测核心
class Monitor(SessionScan, QuotaProbes):   # 会话扫描在 sessions.py、额度探测在 quotas.py
    def __init__(self):
        self.ctx = {}   # 会话 → 上下文用了多少（Claude 状态栏 / Codex 日志）
        ROOT.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.tasks = {}
        self.quota = {app: None for app in APP_LABEL}
        try:
            saved = json.loads(QUOTA_FILE.read_text())
            self.quota.update({k: v for k, v in saved.items() if k in APP_LABEL})
        except (OSError, ValueError):
            pass
        self.events = deque(maxlen=100)
        self.sequence = 0
        self.dedup = {}
        self.positions, self.partial = {}, {}
        self.health = HealthBook()
        self.started = time.time()
        self.last_scan = 0
        self.gemini_next = 0
        self.codex_next = 0
        self.chatcut_next = 0
        self.load_google()
        self.graph_lock = threading.Lock()
        self.graph_kick = threading.Event()   # 有人在等新结果（刚做完一轮、详情里还没有）：后台马上整理，不等满 8 秒
        self.msg_lock = threading.Lock()   # 读对话原文用自己的锁：后台整理任务清单（可能要几分钟）时，对话照样能读
        self.graph, self.task_summary, self.graph_ready = taskgraph.TaskGraph(), [], False
        try:
            app_token()     # 签名用的钥匙要先在
            self.graph = taskgraph.cache_load(GRAPH_CACHE)
        except Exception:
            for f in (GRAPH_CACHE, taskgraph.cold_path(GRAPH_CACHE)):
                try:
                    f.unlink()   # 没签名的旧缓存：丢掉，下面会重新整理
                except OSError:
                    pass
        self.gemini_lock = threading.Lock()
        self.baseline_done = set()   # 首次扫描某来源时不发提醒

    # ---- 事件与提醒
    def emit(self, app, kind, text, key, stamp):
        if stamp - self.dedup.get(key, 0) < 15:
            return
        self.dedup[key] = stamp
        tk = key[0] if isinstance(key, tuple) and key else ''
        if tk and tk in self.__dict__.get('vrun', ()):
            return   # 派活开出来的会话：不单独提醒（派活做完时念回执）
        silent = bool(tk) and time.time() - self.__dict__.setdefault('silent', {}).get(tk, 0) < 120   # 对话模式里自己念，提醒就不念了
        if kind == 'completed' and tk and voice.load().get('readout_replies'):
            # 做完了：等它把回复写进记录，再把结论第一句接在提醒后面念
            threading.Thread(target=self._emit_later, args=(app, kind, text, tk, stamp, silent), daemon=True).start()
            return
        self._append(app, kind, text, stamp, silent, tk)

    def _append(self, app, kind, text, stamp, silent=False, key=''):
        self.sequence += 1
        self.events.append({'id': self.sequence, 'app': app, 'kind': kind,
                            'text': text, 'time': stamp, 'silent': silent, 'key': key})   # key：哪段对话（飞书机器人按它找回复和产出）

    def _emit_later(self, app, kind, text, tk, stamp, silent):
        time.sleep(2.5)
        try:
            if self.graph_ready:
                with self.msg_lock:
                    msgs = self.graph.messages(tk)
                last = next((m['text'] for m in reversed(msgs) if m['role'] == 'assistant' and m.get('text')), '')
                say = voice.speakable(last, 70)
                if say:
                    text = text + '。' + say
        except Exception:
            pass
        with LOCK:
            self._append(app, kind, text, stamp, silent, tk)

    def dispatch_done(self, run):
        # 派出去的活做完：念一句回执
        if not voice.load().get('readout_dispatch'):
            return
        name = dispatch.AGENT_NAME.get(run.get('agent'), run.get('agent'))
        st = {'succeeded': '做完了', 'failed': '没做成', 'timeout': '超时停下了', 'cancelled': '取消了'}.get(run.get('status'), run.get('status'))
        text = f'{name} 派活{st}' + ('：' + voice.speakable(run.get('summary') or run.get('error') or '', 70) if (run.get('summary') or run.get('error')) else '')
        with LOCK:
            self._append({'fable': 'claude'}.get(run.get('agent'), run.get('agent')), 'dispatch', text, time.time())

    def transition(self, app, sid, status, title=None, stamp=None, baseline=False,
                   turn=None, doing=None, source=''):
        if not sid:
            return
        stamp = stamp or time.time()
        with LOCK:
            key = app + ':' + sid
            task = self.tasks.setdefault(key, {'app': app, 'id': sid, 'status': 'unknown',
                                               'title': title or APP_LABEL[app], 'updated': 0})
            if title:
                task['title'] = title
            if doing is not None:
                task['doing'] = doing
            if stamp < task['updated']:
                return
            old = task['status']
            task.update(status=status, updated=stamp, source=source)
            if status != 'approval':
                task.pop('ask', None)
            if turn:
                task['turn'] = turn
            if status in ('completed', 'failed', 'interrupted', 'closed'):
                task['doing'] = None
                if not baseline and old != status and hasattr(self, 'graph_kick'):
                    self.graph_kick.set()      # 一轮做完：马上整理，产出的文件尽快出现在对话里
            if baseline or old == status:
                return
            name = APP_LABEL[app]
            msg = {'approval': f'{name} 在等你审批：{task["title"]}',
                   'waiting': f'{name} 在等你回复：{task["title"]}',
                   'completed': f'{name} 本轮做完了：{task["title"]}',
                   'failed': f'{name} 出错停下了：{task["title"]}'}.get(status)
            if msg:
                self.emit(app, status, msg, (key, status, task.get('turn', '')), stamp)

    def set_doing(self, app, sid, doing, stamp):
        with LOCK:
            task = self.tasks.get(app + ':' + sid)
            if task and doing and stamp >= task.get('doing_at', 0):
                task['doing'], task['doing_at'] = doing, stamp

    def set_quota(self, app, windows, stamp, source, extra=None, baseline=False):
        windows = [w for w in windows if w.get('used') is not None]
        if not windows:
            return
        with LOCK:
            prev = self.quota.get(app)
            if prev and prev['updated'] > stamp:
                return
            # 没带 extra 的来源（如会话日志）沿用上次的重置卡 / 余额信息
            keep = (prev or {}).get('extra') or {}
            self.quota[app] = {'windows': windows, 'updated': stamp, 'source': source,
                               'extra': extra if extra is not None else keep}
            try:   # 存盘：后台重启后先显示上次的数字，不用等各家重新回传
                QUOTA_FILE.write_text(json.dumps(self.quota, ensure_ascii=False))
            except OSError:
                pass
        if baseline:
            return
        for w in windows:
            for level in QUOTA_ALERTS:
                if w['used'] >= level:
                    key = (app, w['name'], level, w.get('resets'))
                    if key not in self.dedup:
                        self.emit(app, 'quota', f'{APP_LABEL[app]} {w["label"]}额度已用 {round(w["used"])}%',
                                  key, stamp)
                        self.dedup[key] = stamp   # 同一重置周期内只提醒一次

    # ---- Claude Code / Codex 的钩子 spool
    def hook(self, data):
        app, event = data.get('app'), data.get('event')
        if app not in ('claude', 'codex', 'grokbuild'):
            return
        sid, stamp = data.get('session'), data.get('time', time.time())
        if data.get('vrun') and sid:
            self.__dict__.setdefault('vrun', set()).add(app + ':' + str(sid))
        if app == 'codex' and sid and data.get('term') and not data.get('vrun'):
            self.remember_term(str(data['term']), 'codex:' + str(sid))
        title = clean_title(data.get('title'), data.get('cwd', ''), APP_LABEL[app]) if data.get('title') else None
        if event == 'StatusLine':
            ctx = data.get('context') or {}
            if sid and ctx.get('used_percentage') is not None:
                self.ctx['claude:' + str(sid)] = {'pct': ctx.get('used_percentage'), 'size': ctx.get('context_window_size'), 't': stamp}
            rates = data.get('rate_limits') or {}
            names = {'five_hour': ('5 小时', 300), 'seven_day': ('本周', 10080),
                     'spend_limit': ('花费上限', None)}
            windows = []
            for k, (label, mins) in names.items():
                r = rates.get(k) or {}
                if r.get('used_percentage') is not None:
                    windows.append({'name': k, 'label': label, 'minutes': mins,
                                    'used': float(r['used_percentage']),
                                    'resets': parse_time(r.get('resets_at'))})
            have = {w['name'] for w in windows}
            windows += [w for w in getattr(self, 'claude_scoped', []) if w['name'] not in have]
            self.set_quota('claude', windows, stamp, 'Claude Code 状态栏')
            if title and ('claude:' + str(sid)) in self.tasks:
                self.tasks['claude:' + sid]['title'] = title
            return
        status = {'PermissionRequest': 'approval', 'UserPromptSubmit': 'running',
                  'PostToolUse': 'running', 'SessionStart': 'idle',
                  'SessionEnd': 'closed', 'StopFailure': 'failed',
                  'Stop': 'completed', 'StopCancelled': 'interrupted'}.get(event)
        if event == 'Notification' and data.get('notification_type') == 'permission_prompt':
            status = 'approval'
        if status:
            self.transition(app, sid, status, title, stamp, turn=data.get('turn'), source='钩子')
            if status == 'approval' and data.get('ask') and sid:
                # 它在问你选择题：题目挂在这个会话上，对话页画成可点的卡；状态一变就清掉
                with LOCK:
                    t = self.tasks.get(app + ':' + sid)
                    if t is not None:
                        t['ask'] = {'questions': data['ask'], 't': stamp}
            if app == 'grokbuild' and event == 'PostToolUse' and data.get('tool'):
                self.set_doing(app, sid, str(data['tool']).replace('run_terminal_command', '跑命令').replace('search_replace', '改文件').replace('read_file', '读文件'), stamp)

    def scan(self):
        for step in (self.scan_spool, self.scan_codex, self.scan_claude,
                     self.scan_gemini_tasks, self.scan_grok):
            try:
                step()
                self.health[step.__name__] = 'ok'
            except Exception as e:  # 单个来源出错不影响其他来源
                self.health[step.__name__] = '出错：' + short(str(e), 60)
        self.last_scan = time.time()

    def snapshot(self):
        now = time.time()
        with LOCK:
            tasks = []
            for t in self.tasks.values():
                t = dict(t)
                if t['status'] == 'running' and now - t['updated'] > FRESH:
                    t['status'] = 'open'          # 会话开着但最近没动静
                if t['status'] == 'closed' or (t['status'] in ('idle', 'open', 'completed', 'interrupted')
                                               and now - t['updated'] > 86400):
                    continue
                tasks.append(t)
            order = {'approval': 0, 'waiting': 1, 'failed': 2, 'running': 3, 'completed': 4}
            tasks.sort(key=lambda x: (order.get(x['status'], 5), -x['updated']))
            return {'time': now, 'started': self.started, 'updated': self.last_scan,
                    'tasks': tasks[:40], 'quota': self.quota, 'events': list(self.events),
                    'health': self.health.copy(), 'labels': APP_LABEL,
                    'usage': getattr(self, 'token_usage', {}), 'context': dict(self.ctx)}

    # 数据源的名字和「多久没读成功算不正常」（秒）
    SOURCES = [
        ('log:claude', 'Claude Code 对话记录', '~/.claude/projects', 3600), ('log:codex', 'Codex 对话记录', '~/.codex/sessions', 3600),
        ('log:gemini', 'Gemini（agy）对话记录', '~/.gemini/antigravity-cli（私有格式，手写解码）', 3600),
        ('log:grokbuild', 'Grok Build 对话记录', '~/.grok/sessions', 3600), ('log:dispatch', '派活记录', 'Volvox 自己的', 3600),
        ('tasks', '任务面板整理', '把上面这些拼成任务和子任务', 600),
        ('claude', 'Claude 会话状态', '~/.claude/projects', 600), ('codex', 'Codex 任务库', '~/.codex/state_5.sqlite（Codex 私有）', 600),
        ('grok', 'Grok Bot 本地缓存', 'Grok Bot 应用的本地数据（私有）', 0), ('index', '文件索引', '', 0),
        ('claude-account', 'Claude 额度', 'Claude 私有的用量接口（/api/oauth/usage）', 6 * 3600),
        ('codex-account', 'Codex 额度', 'Codex 账号接口', 6 * 3600), ('gemini', 'Gemini 额度', 'agy /usage', 6 * 3600),
        ('grokbuild', 'Grok Build 额度', 'grok /usage（读终端画面）', 12 * 3600),
        ('google', 'Gemini 网页 / Flow 额度', '浏览器扩展读网页文字', 24 * 3600), ('chatcut', 'ChatCut 积分', '', 24 * 3600),
        ('doubao', '豆包语音余量', '', 24 * 3600), ('schedule', '定时任务', '', 0),
    ]

    def sources(self):
        now, out, known = time.time(), [], set()
        health, meta = self.health.view()
        for key, name, where, stale in self.SOURCES:
            known.add(key)
            if key not in health:
                continue   # 没用到的来源（没装、没配）不列
            msg, m = health.get(key), meta.get(key, {})
            ok_t = m.get('ok_t')
            if msg != 'ok':
                level = 'warn' if key == 'grok' and '没开' in str(msg) else 'bad'
            elif stale and ok_t and now - ok_t > stale:
                level, msg = 'warn', f'已经 {int((now - ok_t) // 3600) or 1} 小时没读成功过了'
            else:
                level = 'ok'
            out.append({'key': key, 'name': name, 'where': where, 'level': level, 'msg': '' if msg == 'ok' else msg,
                        'ok_t': ok_t, 't': m.get('t'), 'err_t': m.get('err_t'), 'n': m.get('n')})
        for key, msg in list(health.items()):   # 不在名单里的（各步扫描、新加的来源）：出错时才列出来
            if key not in known and msg != 'ok' and key != 'google-last-post':
                m = meta.get(key, {})
                name = {'scan_spool': '钩子事件', 'scan_claude': 'Claude 会话扫描', 'scan_codex': 'Codex 会话扫描',
                        'scan_gemini_tasks': 'Gemini 会话扫描', 'scan_grok': 'Grok 会话扫描'}.get(key, key)
                out.append({'key': key, 'name': name, 'where': '', 'level': 'ok' if msg == 'ok' else 'bad', 'msg': '' if msg == 'ok' else msg,
                            'ok_t': m.get('ok_t'), 't': m.get('t'), 'err_t': m.get('err_t'), 'n': m.get('n')})
        return out

    def run(self):
        threading.Thread(target=self.gemini_loop, daemon=True).start()
        threading.Thread(target=self.schedule_loop, daemon=True).start()
        threading.Thread(target=self.setup_loop, daemon=True).start()
        threading.Thread(target=voice.idle_loop, daemon=True).start()
        # 工具箱：后台一启动就先扫一遍（登录 shell 的 PATH 也顺便取好），打开工具箱时不用等
        threading.Thread(target=lambda: toolbox.scan(None, str(ROOT / 'toolbox-seen.json')), daemon=True).start()
        dispatch.ON_DONE = self.dispatch_done
        # 设好回执之后再接管上次没收尾的派活（以前 dispatch 在 import 时自己起这个线程）
        threading.Thread(target=lambda: (time.sleep(5), dispatch.adopt_orphans()), daemon=True).start()
        threading.Thread(target=self.graph_loop, daemon=True).start()
        while True:
            self.scan()
            time.sleep(2)

    def live_status(self):
        with LOCK:
            live = {k: t['status'] for k, t in self.tasks.items()}
        # Volvox 自己开的终端（含程序模式）：以终端的 busy 为准。程序模式（claude -p）一轮结束时钩子常收不到 Stop，
        # 状态停在 running，之前只能靠「10 分钟没动静」兜底，停下以后大屏还要显示 10 分钟「在跑」
        at, terms = getattr(self, 'live_terms', (0, []))
        if time.time() - at < 15:   # 终端列表是 2 秒内拉的才信（终端守护断了就照旧）
            for t in terms:
                sid, busy = t.get('session_id'), (t.get('status') or {}).get('busy')
                if not sid or not t.get('alive') or busy is None or t.get('waiting'):
                    continue   # 没有会话编号 / 已结束 / 看不出忙不忙 / 在等你批准：不动
                key = (t.get('agent') if t.get('agent') in ('codex', 'gemini', 'grokbuild') else 'claude') + ':' + sid
                if busy:
                    live[key] = 'running'
                elif live.get(key) in (None, 'running'):
                    live[key] = 'open'   # 会话开着、没在干活
        return live

    def graph_loop(self):
        """任务面板：每 8 秒增量整理一次；每 5 分钟存一次盘。首次从移动硬盘读日志要半分钟左右。"""
        saved = 0
        if not GRAPH_CACHE.exists():
            # 首次整理放子进程里做（几百 MB 临时内存随进程退出释放），做完从缓存读回来
            try:
                subprocess.run([sys.executable, str(Path(taskgraph.__file__)), str(GRAPH_CACHE)],
                               timeout=900, cwd=str(ROOT), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                loaded = taskgraph.cache_load(GRAPH_CACHE)
                with self.graph_lock:
                    self.graph = loaded
                saved = time.time()
            except Exception as e:
                self.health['tasks'] = '首次整理出错，改在后台直接整理：' + short(str(e), 60)
        while True:
            try:
                with self.graph_lock:
                    self.graph.category_overrides = self.load_categories()
                    self.task_summary = self.graph.summary(self.live_status())
                    self.token_usage = self.graph.usage_summary()
                    gb = grokbuild_usage()
                    if gb:
                        self.token_usage['grokbuild'] = gb
                    for g in getattr(self.graph, 'grokb_pool', []):   # Grok Build 每段对话的上下文用量
                        if g.ctx and g.ctx.get('used'):
                            size = taskgraph.GROK_CTX.get(g.model or '', 256000)
                            self.ctx['grokbuild:' + g.id] = {'pct': round(g.ctx['used'] / size * 100), 'size': size, 't': g.ctx.get('t') or g.t1}
                self.graph_ready = True
                if time.time() - saved > 300:
                    with self.graph_lock:
                        data, cold, sigs = taskgraph.cache_dumps_split(self.graph)   # 没变的那份不写
                    if cold is not None:   # 先写收起来的那份：写一半断了，活跃那份还是旧的、对得上
                        taskgraph.cache_write(taskgraph.cold_path(GRAPH_CACHE), cold)
                    if data is not None:
                        taskgraph.cache_write(GRAPH_CACHE, data)
                    taskgraph.cache_commit(self.graph, sigs)   # 都写成功才记下「存到哪了」（写失败下次重写）
                    saved = time.time()
                self.health['tasks'] = 'ok'
                for k, st in (getattr(self.graph, 'source_stats', None) or {}).items():   # 各家对话记录读得怎么样
                    n, good = st.get('n', 0), st.get('good', 0)
                    self.health.note('log:' + k, not (n >= 3 and good == 0),
                                     f'读到 {n} 个记录，一个也没认出来（这家可能升级改了格式）', count=good)
            except Exception as e:
                self.health['tasks'] = '任务面板整理出错：' + short(str(e), 80)
            time.sleep(1.5)                  # 两轮之间至少歇一下
            self.graph_kick.wait(6.5)
            self.graph_kick.clear()

    def load_categories(self):
        try:
            return json.loads(CATEGORY_FILE.read_text())
        except (OSError, ValueError):
            return {}

    def remember_term(self, term_id, tid, replace=False):
        """钩子带来了「哪个终端 = 哪段对话」：直接记进 term-tids.json，不用再按文件夹和时间去猜。
        replace：终端里开了新对话（SessionStart）就换成新的；别的事件只在还没记过时补上。"""
        f = ROOT / 'term-tids.json'
        with self.__dict__.setdefault('_tt_lock', threading.Lock()):
            try:
                known = json.loads(f.read_text())
            except (OSError, ValueError):
                known = {}
            if known.get(term_id) == tid or (term_id in known and not replace):
                return
            known[term_id] = tid
            if len(known) > 3000:
                known = dict(list(known.items())[-2000:])
            atomic_write(f, json.dumps(known))

    def term_session(self, term_id):
        """Codex / Gemini 终端对应哪段对话（它们开终端时没有会话编号）。找到就记进 term-tids.json，以后直接用、重启不丢。"""
        f = ROOT / 'term-tids.json'
        try:
            known = json.loads(f.read_text())
        except (OSError, ValueError):
            known = {}
        if term_id in known:
            return known[term_id]
        # 刚问过没找到：20 秒内不再扫（要扫移动硬盘上几百个记录文件；页面每几秒就来问，以前一起问把后台拖死）
        miss = self.__dict__.setdefault('_ts_miss', {})
        if time.time() - miss.get(term_id, 0) < 20:
            return None
        miss[term_id] = time.time()
        if len(miss) > 2000:
            miss.clear()
        try:
            t = next((x for x in self.term_call('/api/terms').get('terms', []) if x.get('id') == term_id), None)
        except Exception:
            return None
        if not t or t.get('agent') not in ('codex', 'gemini') or t.get('session_id'):
            return None
        if not t.get('alive') and time.time() - float(t.get('created') or 0) > 86400:
            return None   # 早就结束的旧终端：找不到就算了
        with self.__dict__.setdefault('_ts_lock', threading.Lock()):   # 同一时间只扫一个
            tid = taskgraph.find_session(t['agent'], t.get('cwd'), float(t.get('created') or 0), set(known.values()))
        if tid:
            self.remember_term(term_id, tid)
        return tid

    def task_detail(self, task_id):
        # 里面还没有这个任务 / 快照比正常的 8 秒一轮还旧很多：叫后台马上整理一轮（这次先给旧的，页面几秒后再问就是新的）
        # 以前超过 3 秒就叫，任务页开着时几乎每次来问都叫，整理比 8 秒一轮还勤；做完一轮时另有地方会叫（transition）
        # 这里最多 10 秒叫一次（不存在的任务编号也不会一直叫）
        snap = self.graph.__dict__.get('_tasks_snap') or {}
        now = time.time()
        if (task_id not in snap or now - self.graph.__dict__.get('_snap_t', 0) > 15) and now - getattr(self, '_detail_kick_t', 0) > 10:
            self._detail_kick_t = now
            self.graph_kick.set()
        # 后台正在整理任务图时不排队干等：最多等 1 秒，拿不到锁就直接读上一轮整理好的快照
        got = self.graph_lock.acquire(timeout=1)
        try:
            if got:
                self.graph.category_overrides = self.load_categories()
            for _ in range(3):
                try:
                    return self.graph.detail(task_id, self.live_status(), fresh=got)
                except RuntimeError:   # 没拿锁时正好碰上整理在改同一份数据：再读一次
                    time.sleep(0.05)
            return None
        finally:
            if got:
                self.graph_lock.release()

    def set_category(self, task_id, category):
        if category not in taskgraph.CATEGORY_NAMES:
            return False
        cats = self.load_categories()
        cats[task_id] = category
        CATEGORY_FILE.write_text(json.dumps(cats, ensure_ascii=False, indent=1))
        with self.graph_lock:
            self.graph.category_overrides = cats
            self.task_summary = self.graph.summary(self.live_status())
        return True

    # ---- 定时任务：到点在指定项目里开一个 Agent 终端，等它准备好再把话发进去
    def term_call(self, path, body=None):
        import urllib.request
        tok = TERM_TOKEN_FILE.read_text().strip()
        req = urllib.request.Request(f'http://127.0.0.1:{onboard.TERM_PORT}' + path, data=json.dumps(body).encode() if body is not None else None,
                                     headers={'X-Term-Token': tok, 'Content-Type': 'application/json'}, method='POST' if body is not None else 'GET')
        with urllib.request.urlopen(req, timeout=15) as r:
            return json.loads(r.read() or b'{}')

    def run_schedule(self, sc, why='到点'):
        try:
            t = self.term_call('/api/terms', {'agent': sc.get('agent', 'claude'), 'cwd': sc['project'], 'project': sc['project'],
                                              'title': '定时 · ' + (sc.get('name') or '定时任务'), 'model': sc.get('model') or None, 'effort': sc.get('effort') or None})
        except Exception as e:
            self.health['schedule'] = '定时任务没开起来：' + short(str(e), 60)
            return None
        sc = dict(sc, prompt=upgrade_prompt(sc.get('prompt', '')))
        cfg = workspace.load_config()
        for x in cfg.get('schedules', []):
            if x.get('id') == sc.get('id'):
                x['last_run'] = time.time(); x['last_term'] = t.get('id'); x['last_why'] = why
                if isinstance(x.get('prompt'), str):
                    x['prompt'] = upgrade_prompt(x['prompt'])   # 旧版巡检提示词顺手写回新写法
        workspace.save_config(cfg)
        self.feed_when_ready(t, sc.get('prompt', ''))
        return t

    def open_and_say(self, agent, cwd, title, prompt, on_error=None, extra=None):
        """开一个 Agent 终端，等它准备好把话发进去（飞书机器人开总调度 / 直接聊用；和定时任务同一套）。
        extra：kind（程序模式）/ perm / model / effort，和工作台开终端时一样。
        出错交给 on_error(说明)，不写定时任务的健康状态（不然设置页「定时任务」会无故报红）。返回 (终端, 出错说明)"""
        body = {'agent': agent, 'cwd': cwd, 'project': cwd, 'title': title}
        body.update({k: v for k, v in (extra or {}).items() if v})
        try:
            t = self.term_call('/api/terms', body)
        except Exception as e:
            return None, '终端没开起来：' + short(str(e), 60)
        self.feed_when_ready(t, prompt, on_error)
        return t, ''

    def feed_when_ready(self, t, prompt, on_error=None):
        prompt = re.sub(r'[\x00-\x1f\x7f-\x9f]', ' ', prompt or '')   # 只当文字发：去掉回车、Ctrl+C、Esc 序列这类控制字符
        def feed():
            # 等它启动好：有过输出、安静 1.5 秒、没卡在首次设置提问上；最多等 3 分钟（卡在提问上就一直等，用户选完自动发）
            end = time.time() + 180
            seen = False
            while time.time() < end:
                time.sleep(1.5)
                try:
                    cur = next((x for x in self.term_call('/api/terms')['terms'] if x['id'] == t['id']), None)
                except Exception:
                    continue
                if not cur or not cur.get('alive'):
                    return
                if cur.get('last_output'):
                    seen = True
                if t['id'] in term_blocked() or cur.get('waiting'):
                    end = max(end, time.time() + 60)
                    continue
                if seen and time.time() - cur['last_output'] > 1.5:
                    break
            try:
                self.term_call(f"/api/terms/{t['id']}/input", {'text': prompt, 'enter': False})
                time.sleep(0.4)
                self.term_call(f"/api/terms/{t['id']}/input", {'text': '', 'enter': True})
            except Exception as e:
                if on_error:
                    on_error('话没发进去：' + short(str(e), 60))
                else:
                    self.health['schedule'] = '定时任务没发出去：' + short(str(e), 60)
        threading.Thread(target=feed, daemon=True).start()

    # 每次都一样的启动确认，用户说直接替他选（12-04）：
    #   Codex「Hooks need review」→ 选 2「Trust all and continue」（Volvox 自己的钩子改过后每个新终端都会问）
    #   Grok Build「Do you trust the contents of this directory?」→ 按 y（第一次进某个文件夹会问）
    AUTO_SETUP = [
        ('codex', re.compile(r'(?:hooks? (?:need|needs) review|Review hooks)[\s\S]{0,400}Trust all and continue', re.I), ['\x1b[B', '\r'], 'Codex 钩子确认'),
        # Codex「有新版本：1. Update now 2. Skip 3. Skip until next version」：回车默认是「马上更新」，更新完 Codex 会退出、对话断掉。
        # 按 Esc = 跳过（自动测试里真碰上：消息的回车把它更新退出了）；想更新时在终端里自己跑 codex 选更新
        ('codex', re.compile(r'Update\s*now[\s\S]{0,600}Skip\s*until\s*next\s*version', re.I), ['\x1b'], 'Codex 跳过更新提示'),
        ('grokbuild', re.compile(r'Do you trust the contents of this directory[\s\S]{0,400}Yes, proceed', re.I), ['y'], 'Grok Build 信任文件夹'),
        # Claude「Is this a project you created or one you trust?」：光标默认在「No, exit」，第二项才是「Yes, I trust this folder」（按 1 会退出）
        # Gemini（agy）「Do you trust the contents of this project?」：光标默认就在「Yes, I trust this folder」上，回车即可
        ('gemini', re.compile(r'Do\s*you\s*trust\s*the\s*contents\s*of\s*this\s*project\?[\s\S]{0,400}[>❯›]\s*Yes,\s*I\s*trust\s*this\s*folder[\s\S]{0,200}enter\s*Confirm', re.I), ['\r'], 'Gemini 信任文件夹'),
        # （Claude「全部放行」的 Bypass 警告不在这里替用户点：点了 Claude 会永久写进 ~/.claude/settings.json；
        #   改成启动时用 --settings 只对这段会话跳过，见 agentterm.CLAUDE_FULL）
        ('claude', re.compile(r'Accessing\s*workspace[\s\S]{0,300}Is\s*this\s*a\s*project\s*you\s*created[\s\S]{0,700}Yes,\s*I\s*trust\s*this\s*folder[\s\S]{0,80}Enter\s*to\s*confirm', re.I), ['\x1b[B', '\r'], 'Claude 信任文件夹'),
    ]

    def setup_loop(self):
        done = {}
        while True:
            time.sleep(2)
            try:
                allt = self.term_call('/api/terms').get('terms', [])
            except Exception:
                continue
            self.live_terms = (time.time(), allt)   # live_status 用：Volvox 自己开的终端确切知道它在不在干活
            terms = [t for t in allt if t.get('alive') and t.get('kind') != 'cx' and t.get('agent') in ('codex', 'grokbuild', 'claude', 'gemini')]   # 程序模式没有屏幕，不用替它按键
            now = time.time()
            for t in terms:
                if now - (t.get('last_output') or 0) < 0.8 or now - done.get(t['id'], 0) < 15:
                    continue   # 还在刷屏 / 刚答过
                try:
                    lp = ROOT / 'terms' / (t['id'] + '.log')
                    size = lp.stat().st_size
                    if size > 300_000:
                        continue   # 只看刚启动的终端（启动确认只在开头出现；长对话里同样的字不算）
                    with lp.open('rb') as f:
                        f.seek(max(0, size - 5000))
                        raw = f.read()
                except OSError:
                    continue
                tail = re.sub(r'[ \t]+', ' ', ANSI_RE.sub(b' ', raw).decode('utf-8', 'replace'))[-1200:]
                for agent, rx, keys, what in self.AUTO_SETUP:
                    if t['agent'] != agent or not rx.search(tail):
                        continue
                    if '信任' in what or '钩子' in what:
                        # 开源版默认不替你点「信任这个文件夹 / 这些钩子」：不可信的仓库能借它跑自己的命令和钩子。
                        # 想恢复自动确认：在 ~/Library/Application Support/Volvox/workspace.json 里加 "auto_trust": true
                        try:
                            if not workspace.load_config().get('auto_trust'):
                                continue
                        except Exception:
                            continue
                    # 问题之后又有明显的新输出（已经答过了在跑），就不算
                    m = list(rx.finditer(tail))[-1]
                    if len(tail) - m.end() > 300:
                        continue
                    done[t['id']] = now
                    AUTO_DONE[t['id']] = now
                    try:
                        for k in keys:
                            self.term_call(f"/api/terms/{t['id']}/input", {'text': k, 'enter': False})
                            time.sleep(0.4)
                        print(f"{time.strftime('%H:%M:%S')} 自动确认：{what}（终端 {t['id']}）", file=sys.stderr, flush=True)
                    except Exception:
                        pass

    def schedule_loop(self):
        # 启动时把存着的旧版巡检提示词升级一次（界面上看到的也是新写法）；执行时 run_schedule 还会再兜一次
        try:
            cfg = workspace.load_config()
            changed = False
            for x in cfg.get('schedules', []):
                if isinstance(x.get('prompt'), str) and upgrade_prompt(x['prompt']) != x['prompt']:
                    x['prompt'] = upgrade_prompt(x['prompt'])
                    changed = True
            if changed:
                workspace.save_config(cfg)
        except Exception as e:
            self.health['schedule'] = '定时任务提示词升级出错：' + short(str(e), 60)
        while True:
            time.sleep(30)
            try:
                now = datetime.now()
                hm, wd, today = now.strftime('%H:%M'), now.isoweekday(), now.strftime('%Y-%m-%d')
                for sc in workspace.load_config().get('schedules', []):
                    if not sc.get('on', True) or sc.get('time') != hm or wd not in (sc.get('days') or [1, 2, 3, 4, 5, 6, 7]):
                        continue
                    last = sc.get('last_run') or 0
                    if datetime.fromtimestamp(last).strftime('%Y-%m-%d %H:%M') == now.strftime('%Y-%m-%d %H:%M'):
                        continue
                    if os.path.isdir(sc.get('project', '')):
                        self.run_schedule(sc)
            except Exception as e:
                self.health['schedule'] = '定时任务出错：' + short(str(e), 60)

    def gemini_loop(self):
        # 每家单独兜底：某一家读额度时抛了没接住的异常，只记一行日志、这一轮跳过它，不能把整个线程打死（打死后 6 家额度全停更）
        polls = (self.poll_gemini_quota, self.poll_claude_account, self.poll_codex_account,
                 self.poll_chatcut, self.poll_grokbuild_quota, self.poll_doubao)
        while True:
            for poll in polls:
                try:
                    poll()
                except Exception as e:
                    print(f"{time.strftime('%H:%M:%S')} 读额度出错（{poll.__name__}）：{type(e).__name__}: {e}", file=sys.stderr, flush=True)
            time.sleep(20)


# ---- 旧版「早上巡检」提示词（C1 之前存进 workspace.json 的）：curl 本机接口不带令牌，现在会 403。
# 只认这一种精确写法，升级成和 overview.js Patrol.prompt() 一样的带令牌头写法；别的内容一个字不动
OLD_PATROL_CURL = re.compile(r'curl -s http://127\.0\.0\.1:8790/api/(tasks|state)\b')
TOKEN_CURL = 'curl -s -H "X-App-Token: $(cat "$HOME/Library/Application Support/Volvox/app-token")" http://127.0.0.1:8790/api/'


def upgrade_prompt(text):
    return OLD_PATROL_CURL.sub(lambda m: TOKEN_CURL + m.group(1), text) if isinstance(text, str) else text


# ---- 终端停在 CLI 自己的首次设置提问上（信任目录、审核钩子、登录…）：这时不能往里打字，也不能当普通「批准」按回车
SETUP_ASK = re.compile(r'(Do you trust[^\n]{0,80}|trust (?:the|this) (?:files|folder|contents|directory)[^\n]{0,60}|Review hooks|hooks? (?:need|needs) review'
                       r'|Sign in with|Log ?in (?:with|to)|Please (?:log|sign) in|Select (?:a )?(?:login|theme)[^\n]{0,40}|Choose (?:the )?text style'
                       r'|Press Enter to continue)', re.I)
READY_AFTER = re.compile(r'\? for shortcuts|Auto mode:|shift\+tab to cycle|esc to interrupt|Ctrl\+x\s*:?\s*shortcuts|context left|bypass permissions', re.I)
def delguard_list():
    """删除保护（delguard.py）最近 15 分钟拦下、还没处理的删除：终端 id → {cmd, t, sha}（sha：这条命令的指纹，点允许时交回来）"""
    out = {}
    for f in (ROOT / 'delguard').glob('*.json'):
        try:
            d = json.loads(f.read_text())
            if time.time() - float(d.get('t') or 0) < 900:
                out[f.stem] = {'cmd': str(d.get('cmd') or '')[:400], 't': d.get('t'), 'sha': str(d.get('sha') or '')}
            else:
                f.unlink()
        except (OSError, ValueError):
            pass
    return out


AUTO_DONE = {}   # 终端 id → 后台自动答掉启动确认的时间（之后屏幕上残留的那句问话不算卡住）
AUTO_PAT = re.compile(r'Review hooks|hooks? (?:need|needs) review|Do you trust the contents|trust this folder|trust (?:the|this) (?:files|folder|contents|directory)', re.I)
ANSI_RE = re.compile(rb'\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>78]|[\x00-\x08\x0b-\x1f]')


_BLOCKED_MEMO = {'sig': None, 'out': {}}


def term_blocked():
    """前端每 2 秒问一次：终端日志都没变（大小、时间）就直接给上次的结果，不再重读一遍日志尾巴。"""
    d = ROOT / 'terms'
    now = time.time()
    try:
        sig = tuple(sorted((p.name, st.st_size, st.st_mtime) for p in d.glob('*.log')
                           for st in [p.stat()] if now - st.st_mtime < 6 * 3600))
    except OSError:
        sig = None
    sig = (sig, tuple(sorted(AUTO_DONE.items())), int(now // 30))
    if sig[0] is not None and sig == _BLOCKED_MEMO['sig']:
        return dict(_BLOCKED_MEMO['out'])
    out = _term_blocked()
    _BLOCKED_MEMO.update(sig=sig, out=dict(out))
    return out


def _term_blocked():
    out = {}
    d = ROOT / 'terms'
    now = time.time()
    try:
        logs = [p for p in d.glob('*.log') if not p.name.endswith('.cx.log') and now - p.stat().st_mtime < 6 * 3600]   # 程序模式的运行日志不是屏幕
    except OSError:
        return out
    for p in logs:
        try:
            size = p.stat().st_size
            with p.open('rb') as f:
                f.seek(max(0, size - 6000))
                raw = f.read()
        except OSError:
            continue
        text = ANSI_RE.sub(b' ', raw).decode('utf-8', 'replace')
        text = re.sub(r'[ \t]+', ' ', text)
        tail = text[-900:]
        m = None
        for m in SETUP_ASK.finditer(tail):
            pass
        if m and READY_AFTER.search(tail[m.end():]):
            m = None   # 问题后面已经出现了 Agent 的正常界面（比如 Gemini 启动时一闪而过的「选登录方式」，随后自动登录了）：残留，不算卡住
        if m:
            done = AUTO_DONE.get(p.stem)
            try:
                newer = done and p.stat().st_mtime > done + 0.5
            except OSError:
                newer = False
            if newer and AUTO_PAT.search(m.group(0)):
                continue   # 已经自动确认过，后面又有新输出：残留的问话
            out[p.stem] = m.group(0).strip()[:90]
    return out


# ---------------------------------------------------------------- HTTP

def brain_root(p):
    """项目大脑只给工作台认识的项目用（项目本身或它的关联子文件夹）"""
    p = os.path.realpath(str(p or ''))
    for pr in workspace.list_projects():
        for c in [pr.get('path')] + list(pr.get('children') or []):
            if c and os.path.realpath(c) == p and os.path.isdir(p):
                return Path(p)
    return None


THEMES = ROOT / 'themes'


def list_themes():
    """每个子文件夹一套主题：theme.json 里写名字、明暗、配色；壁纸/缩略图按文件名找"""
    out = []
    for d in sorted(THEMES.iterdir()) if THEMES.is_dir() else []:
        try:
            t = json.loads((d / 'theme.json').read_text())
        except (OSError, ValueError):
            continue
        t['id'] = d.name
        for key in ('background', 'preview'):
            name = t.get(key)
            if name and (d / name).is_file():
                t[key + 'Url'] = f'/themes/{d.name}/{name}?v={int((d / name).stat().st_mtime)}'
        out.append(t)
    out.sort(key=lambda t: (t.get('order', 99), t['id']))
    return out


ASSET_TYPES = {'.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2', '.svg': 'image/svg+xml',
               '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8'}


def web_root_url(path):
    """本机 .html 预览：给它所在项目（没有就所在文件夹）签一个只读前缀，页面里的相对路径（css / js / 图片）就能加载。"""
    import base64
    real = os.path.realpath(path)
    root = os.path.dirname(real)
    try:
        for pr in sorted(workspace.list_projects(), key=lambda x: -len(x.get('path', ''))):
            pp = os.path.realpath(pr.get('path', ''))
            if pp and (real == pp or real.startswith(pp + '/')):
                root = pp
                break
    except Exception:
        pass
    sig = hmac.new(app_token().encode(), root.encode(), 'sha256').hexdigest()[:20]
    b64 = base64.urlsafe_b64encode(root.encode()).decode().rstrip('=')
    rel = os.path.relpath(real, root)
    return f'/fs/h/{sig}/{b64}/' + '/'.join(quote(x) for x in rel.split('/'))


def web_root_file(rest):
    """解开 /fs/h/ 后面的部分，校验签名，返回允许读的绝对路径（不行返回 None）。"""
    import base64
    parts = rest.split('/', 2)
    if len(parts) < 3:
        return None
    sig, b64, relp = parts
    try:
        root = base64.urlsafe_b64decode(b64 + '=' * (-len(b64) % 4)).decode()
    except Exception:
        return None
    good = hmac.new(app_token().encode(), root.encode(), 'sha256').hexdigest()[:20]
    if not hmac.compare_digest(sig, good):
        return None
    target = os.path.realpath(os.path.join(root, unquote(relp)))
    if not (target == root or target.startswith(os.path.realpath(root) + '/')) or not workspace.allowed(target) or not os.path.isfile(target):
        return None
    return target

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, code, data, ctype='application/json; charset=utf-8'):
        if not isinstance(data, bytes):
            data = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        if ctype.startswith('text/html'):
            self.send_header('X-Frame-Options', 'SAMEORIGIN')   # 不许别的网站把面板套进 iframe
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def allowed(self):
        # 只接本机；校验 Host 防止网页通过 DNS 重绑定读取
        host = (self.headers.get('Host') or '').rsplit(':', 1)[0]
        return self.client_address[0] == '127.0.0.1' and host in ('127.0.0.1', 'localhost')

    # 慢请求记账：超过 3 秒的请求记进 slow.log（地址不含查询参数里的令牌），排查「整个面板卡住」用
    def _timed(self, fn):
        t0 = time.time()
        try:
            return fn()
        finally:
            dt = time.time() - t0
            if dt > 3 and "wait=" not in self.path:   # 故意等结果的长连接（派活结果）不算慢
                try:
                    with open(ROOT / 'slow.log', 'a') as f:
                        f.write(f"{time.strftime('%m-%d %H:%M:%S')} {dt:.1f}s {self.command} {urlsplit(self.path).path}\n")
                except OSError:
                    pass

    def do_GET(self):
        return self._timed(self._do_GET)

    def do_POST(self):
        return self._timed(self._do_POST)

    def _do_GET(self):
        if not self.allowed():
            return self.reply(403, {'error': '只允许本机访问'})
        path = urlsplit(self.path).path
        if path == '/health':
            return self.reply(200, {'ok': True})
        # 页面入口带 ?k=<应用令牌 或 一次性口令>：换成 HttpOnly cookie，再 302 到去掉 k 的干净地址（C1）
        if path in PAGE_LOGIN_PATHS and 'k' in parse_qs(urlsplit(self.path).query):
            return self.page_login(path)
        # 读接口也要令牌（X-App-Token 头 / ?t= / 页面换来的 abt cookie）：本机别的程序不能直接 curl 走任务和对话（C1）
        if (path in ('/api/state', '/api/tasks', '/api/memory') or path.startswith(('/api/tasks/', '/api/memory/'))) \
                and not self.app_ok(parse_qs(urlsplit(self.path).query)):
            return self.reply(403, {'error': '需要令牌'})
        if path == '/api/ws/debug/threads':
            # 后台每个线程此刻在执行哪几行（只给带应用令牌的本机请求）：排查卡住
            if not self.app_ok(parse_qs(urlsplit(self.path).query)):
                return self.reply(403, {'error': '需要令牌'})
            import traceback
            names = {th.ident: th.name for th in threading.enumerate()}
            out = {f'{names.get(i, i)}': traceback.format_stack(fr)[-6:] for i, fr in sys._current_frames().items()}
            return self.reply(200, out)
        if path == '/api/state':
            return self.reply(200, self.server.monitor.snapshot())
        if path == '/api/tasks':
            mon = self.server.monitor
            # Volvox 派活工具开出来的会话（提示词末尾带「Volvox 派活说明」）不单独列：它们显示在发起它的那段对话的派活卡里
            # 直接聊（运行目录 / chats 里开的）是聊天，不是任务：不在任务列表里出现，在左边「四位伙伴」点进去聊
            chats = str(ROOT / 'chats')
            tasks = [t for t in mon.task_summary if '（Volvox 派活' not in (t.get('prompt') or '')[:40] + (t.get('title') or '')
                     and not str(t.get('dir') or '').startswith(chats)]
            return self.reply(200, {'ready': mon.graph_ready, 'tasks': tasks,
                                    'categories': taskgraph.CATEGORY_NAMES})
        if path == '/api/memory' or path.startswith('/api/memory/'):
            # 共享任务记忆（taskmem 写的文件），只读
            store = ROOT / 'task-memory'
            tid = unquote(path[len('/api/memory/'):]) if path.startswith('/api/memory/') else ''
            if not tid:
                items = []
                for f in sorted(store.glob('*.json'), key=lambda f: f.stat().st_mtime, reverse=True)[:50]:
                    try:
                        d = json.loads(f.read_text())
                        items.append({'id': d['id'], 'title': d['title'], 'updated': d.get('updated'),
                                      'log_n': len(d.get('log') or []), 'stats': d.get('stats') or {}})
                    except (OSError, ValueError, KeyError):
                        continue
                return self.reply(200, {'memories': items})
            if not re.fullmatch(r'[\w\u4e00-\u9fff\-]{3,60}', tid) or not (store / (tid + '.json')).exists():
                return self.reply(404, {'error': '没有这个共享任务'})
            d = json.loads((store / (tid + '.json')).read_text())
            st = d.get('stats') or {}
            # 粗估 token：中文约 1 字 ≈ 1 token，按字符数算偏保守
            d['token_estimate'] = {'read': st.get('read_chars', 0), 'write': st.get('write_chars', 0)}
            return self.reply(200, d)
        if path.startswith('/api/tasks/') and path.endswith('/messages'):
            mon = self.server.monitor
            tid = unquote(path[len('/api/tasks/'):-len('/messages')])
            with mon.msg_lock:
                msgs = mon.graph.messages(tid)
                comp = mon.graph.__dict__.get('_msg_inc', {}).get(tid, {}).get('compacts', 0)
            # 增量（对话视图轮询用）：带 from_t + from_role = 页面手里的「锚点」那条，只回从那条起往后的（那条自己也回，
            # 最后几条可能还在变）；skip = 锚点前面还有几条，total = 整段几条。找不到锚点就整段回、标 full。不带参数时和以前完全一样
            q = parse_qs(urlsplit(self.path).query)
            if q.get('from_t'):
                raw_t = q['from_t'][0]
                try:
                    ft = float(raw_t)
                except ValueError:
                    ft = None
                fr = (q.get('from_role') or [''])[0]
                # 锚点必须唯一命中：新追加的消息和锚点撞了同一个 (角色, 时间)（比如 Gemini 缺时间戳沿用上一条的），
                # 从后往前找到第一个就用会接错位置，再赶上 120 条滑窗滚动，中间的消息会被悄悄丢掉。命中不是正好一处就整段回
                hits = [k for k in range(len(msgs)) if msgs[k].get('role') == fr and msgs[k].get('t') is not None and (
                    (isinstance(msgs[k]['t'], (int, float)) and ft is not None and float(msgs[k]['t']) == ft)
                    or (isinstance(msgs[k]['t'], str) and msgs[k]['t'] == raw_t))]
                i = hits[0] if len(hits) == 1 else None
                if i is None:
                    return self.reply(200, {'messages': msgs, 'compacts': comp, 'skip': 0, 'total': len(msgs), 'full': True})
                return self.reply(200, {'messages': msgs[i:], 'compacts': comp, 'skip': i, 'total': len(msgs)})
            return self.reply(200, {'messages': msgs, 'compacts': comp})
        if path.startswith('/api/tasks/'):
            detail = self.server.monitor.task_detail(unquote(path[len('/api/tasks/'):]))
            return self.reply(200, detail) if detail else self.reply(404, {'error': '没有这个任务'})
        if path in ('/popover', '/popover.html'):
            try:
                return self.reply(200, (PANEL / 'popover.html').read_bytes(), 'text/html; charset=utf-8')
            except OSError:
                return self.reply(500, {'error': '面板文件缺失'})
        if path in ('/tasks', '/tasks.html'):
            return self.to_app()   # 旧任务页已归档（2026-12-07）：跳工作台
        if path.startswith('/fs/h/'):
            f = web_root_file(path[len('/fs/h/'):])
            return workspace.send_file(self, f, cors=True) if f else self.reply(404, {'error': '没有这个文件或不允许读'})
        if path.startswith('/api/ws/') or path.startswith('/fs/'):
            return self.workspace_get(path)
        if path.startswith('/bs/'):
            # 游戏风「全部任务」的调度大屏（Three.js 人脑），整页放在 iframe 里
            base = (PANEL / 'bigscreen').resolve()
            f = (base / unquote(path[4:])).resolve()
            ext = f.suffix.lower()
            types = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
                     '.png': 'image/png', '.woff2': 'font/woff2'}
            if base not in f.parents or ext not in types or f.name.startswith('.') or not f.is_file():
                return self.reply(404, {'error': '没有这个文件'})
            return self.reply(200, f.read_bytes(), types[ext])
        m = re.fullmatch(r'/plugins/([\w-]+)/(.+)', path)
        if m:
            # 插件页面在沙箱 iframe 里跑（没有同源权限），这里只给静态文件
            f = workspace.plugin_file(unquote(m.group(1)), unquote(m.group(2)))
            if not f:
                return self.reply(404, {'error': '没有这个插件文件'})
            import mimetypes
            ctype = mimetypes.guess_type(str(f))[0] or 'application/octet-stream'
            data = f.read_bytes()
            self.send_response(200)
            self.send_header('Content-Type', ctype + ('; charset=utf-8' if ctype.startswith('text/') or 'javascript' in ctype else ''))
            self.send_header('Content-Security-Policy', "sandbox allow-scripts; connect-src 'none'")
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        if path in ('/app', '/app.html'):
            # 页面里写着应用令牌和终端令牌：必须已经换过 cookie（或带 X-App-Token），本机随便 curl 拿不到（C1）
            if not self.app_ok(parse_qs(urlsplit(self.path).query)):
                app_token()   # 新装时确保令牌文件已生成，Volvox.app 下次重试就能读到
                return self.reply(401, PAGE_LOGIN_HTML.encode(), 'text/html; charset=utf-8')
            try:
                html = (PANEL / 'app.html').read_text()
            except OSError:
                return self.reply(500, {'error': '工作台页面缺失'})
            try:
                term = TERM_TOKEN_FILE.read_text().strip()
            except OSError:
                term = ''
            html = html.replace('__APP_TOKEN__', app_token()).replace('__TERM_TOKEN__', term).replace('__TERM_PORT__', str(onboard.TERM_PORT))
            body = html.encode()
            # 文件接口用 HttpOnly + SameSite=Lax 的 cookie 认证：图片/视频/预览网页的地址里不用带令牌。
            # 用 Lax 不用 Strict：从外部链接点进来 / 302 跳转时 Strict 不带 cookie，口令已经用掉了就只剩 401；
            # Lax 下别的网站发的 fetch / XHR / 图片 / iframe / POST 照样不带 cookie，只有用户自己点开的整页 GET 会带
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Frame-Options', 'SAMEORIGIN')
            self.send_header('Set-Cookie', f'abt={app_token()}; Path=/; HttpOnly; SameSite=Lax')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        m = re.fullmatch(r'/vendor/(monaco|vditor)/([\w./-]+\.(js|css|ttf|svg|json|woff2?|png|wasm))', path)
        if m and '..' not in m.group(2):
            # Monaco（VS Code 编辑器）和 Vditor（所见即所得文档编辑器）有子目录，单独放行
            base_dir = (PANEL / 'vendor' / m.group(1)).resolve()
            f = (base_dir / m.group(2)).resolve()
            if str(f).startswith(str(base_dir) + '/') and f.is_file():
                ct = {'js': 'text/javascript; charset=utf-8', 'css': 'text/css; charset=utf-8', 'ttf': 'font/ttf',
                      'svg': 'image/svg+xml', 'json': 'application/json', 'woff': 'font/woff', 'woff2': 'font/woff2',
                      'png': 'image/png', 'wasm': 'application/wasm'}[m.group(3)]
                data = f.read_bytes()
                self.send_response(200)
                self.send_header('Content-Type', ct)
                self.send_header('Cache-Control', 'max-age=86400')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            return self.reply(404, {'error': '未找到'})
        m = re.fullmatch(r'/(vendor|app)/([\w.-]+\.(js|css|woff2|svg|png|json))', path)
        if m:
            f = PANEL / m.group(1) / m.group(2)
            if f.is_file():
                return self.reply(200, f.read_bytes(), ASSET_TYPES['.' + m.group(3)])
        if path in ('/', '/index.html'):
            return self.to_app()   # 旧额度页已归档（2026-12-07）：跳工作台
        # 主题：内置的随安装拷到 Volvox/themes/<id>/，自定义的也存在这里（theme.json + 壁纸 + 缩略图）
        if path == '/api/themes':
            return self.reply(200, {'themes': list_themes()})
        m = re.fullmatch(r'/themes/([a-z0-9-]+)/([\w.-]+\.(jpg|png|webp|json))', path)
        if m:
            f = THEMES / m.group(1) / m.group(2)
            if f.is_file():
                return self.reply(200, f.read_bytes(), ASSET_TYPES['.' + m.group(3)])
        m = re.fullmatch(r'/assets/([a-z0-9-]+\.(png|woff2|svg))', path)
        if m:
            f = PANEL / 'assets' / m.group(1)
            if f.is_file():
                return self.reply(200, f.read_bytes(), ASSET_TYPES['.' + m.group(2)])
        return self.reply(404, {'error': '未找到'})

    def to_app(self):
        """旧页 /、/tasks（index.html、tasks.html）2026-12-07 移到 归档/旧页-2026-12-07/：302 到工作台 /app，参数原样带上。
        （以前给这两页用的 embed()：?embed=1 时换成工作台样式，只有它们用，一起去掉了；panel/app/embed.css 文件没删）"""
        q = urlsplit(self.path).query
        self.send_response(302)
        self.send_header('Location', '/app' + ('?' + q if q else ''))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', '0')
        self.end_headers()

    # ---------- 工作台：文件 ----------
    def page_login(self, path):
        """页面入口换令牌（C1）：?k= 是应用令牌，或 Volvox.app「在浏览器打开」时写下的一次性口令（app-otc，2 分钟内有效、用一次就删）。
        对了就种 HttpOnly cookie、302 到去掉 k 的同一地址（其余参数保留）；不对就给说明页。"""
        sp = urlsplit(self.path)
        q = parse_qs(sp.query, keep_blank_values=True)
        k = (q.pop('k', None) or [''])[0].encode('utf-8', 'surrogateescape')
        ok = len(k) >= 32 and hmac.compare_digest(k, app_token().encode())
        if not ok and len(k) >= 32:
            otc = ROOT / 'app-otc'
            try:
                fresh = time.time() - otc.stat().st_mtime < 120
                code = otc.read_text().strip().encode()
            except OSError:
                fresh, code = False, b''
            if fresh and len(code) >= 32 and hmac.compare_digest(k, code):
                try:
                    otc.unlink()   # 一次性：用过就删；删不掉说明被别人抢先用了
                    ok = True
                except OSError:
                    ok = False
        if not ok:
            return self.reply(401, PAGE_LOGIN_HTML.encode(), 'text/html; charset=utf-8')
        from urllib.parse import urlencode
        loc = path + ('?' + urlencode(q, doseq=True) if q else '')
        self.send_response(302)
        self.send_header('Location', loc)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Referrer-Policy', 'no-referrer')
        # Lax（不是 Strict）：从外部链接点进 /app?k=… 时这一跳算跨站，Strict 的 cookie 在跳过去那一步不带，口令却已经删了（见上面页面入口的说明）
        self.send_header('Set-Cookie', f'abt={app_token()}; Path=/; HttpOnly; SameSite=Lax')
        self.send_header('Content-Length', '0')
        self.end_headers()

    def app_ok(self, q):
        tok = self.headers.get('X-App-Token') or (q.get('t') or [''])[0]
        if not tok:
            m = re.search(r'(?:^|;\s*)abt=([\w-]+)', self.headers.get('Cookie') or '')
            tok = m.group(1) if m else ''
        # 按字节比：头里带了非 ASCII 字符时 compare_digest 比字符串会抛错
        return bool(tok) and hmac.compare_digest(tok.encode('utf-8', 'surrogateescape'), app_token().encode())

    def workspace_get(self, path):
        q = parse_qs(urlsplit(self.path).query)
        if not self.app_ok(q):
            return self.reply(403, {'error': '令牌不对'})
        arg = lambda k, d='': (q.get(k) or [d])[0]
        mon = self.server.monitor
        if path == '/fs/raw':
            return workspace.send_file(self, arg('path'))
        if path == '/fs/sprite':
            f = workspace.sprite(arg('path'))
            if not f:
                return self.reply(404, {'error': '没有'})
            data = f.read_bytes()
            self.send_response(200)
            self.send_header('Content-Type', 'image/jpeg')
            self.send_header('Cache-Control', 'max-age=86400')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        if path == '/fs/thumb':
            f = workspace.thumbnail(arg('path'), int(arg('s', '480')) if arg('s', '480').isdigit() else 480)
            if not f:
                return self.reply(404, {'error': '没有缩略图'})
            self.send_response(200)
            data = f.read_bytes()
            self.send_header('Content-Type', 'image/png')
            self.send_header('Cache-Control', 'max-age=86400')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        if path == '/api/ws/brain':
            root = brain_root(arg('path'))
            return self.reply(200, projbrain.summary(root)) if root else self.reply(400, {'error': '不是工作台里的项目'})
        if path == '/api/ws/brain-global':
            return self.reply(200, {'skills': projbrain.global_skills()})
        if path == '/api/ws/projects':
            projects = workspace.list_projects()
            # 项目类型要扫文件夹 + 查索引，30 个项目硬盘忙时要好几秒：记住结果，超过 1 分钟的在后台重算，不让页面等
            tc = mon.__dict__.get('_ptype')
            if tc is None:   # 重启后先读上次算好的项目类型（以前重启后第一次要把 30 个项目全扫一遍，等好几秒）
                try:
                    tc = {k: tuple(v) for k, v in json.loads((ROOT / 'ptype-cache.json').read_text()).items()}
                except (OSError, ValueError):
                    tc = {}
                mon._ptype = tc
            stale, manual_types = [], workspace.load_config().get('types') or {}
            for pr in projects:
                c = tc.get(pr['path'])
                if not c:
                    c = tc[pr['path']] = (time.time(), workspace.detect_type(pr['path'], mon.index.counts(pr['path'])))
                elif time.time() - c[0] > 60:
                    stale.append(pr['path'])
                manual = manual_types.get(pr['path'])   # 手动改过的类型马上生效
                pr['type'] = manual if manual in workspace.TYPE_NAMES else c[1]
            lk = mon.__dict__.setdefault('_ptype_lock', threading.Lock())
            if stale and lk.acquire(blocking=False):
                def redo(paths=stale):
                    try:
                        for pp in paths:
                            try:
                                tc[pp] = (time.time(), workspace.detect_type(pp, mon.index.counts(pp)))
                            except Exception:
                                pass
                    finally:
                        lk.release()
                    try:
                        (ROOT / 'ptype-cache.json').write_text(json.dumps(dict(tc)))
                    except (OSError, RuntimeError, TypeError):
                        pass
                threading.Thread(target=redo, daemon=True).start()
            hid = [{'path': h, 'name': os.path.basename(h)} for h in workspace.load_config().get('hidden', []) if os.path.isdir(h)]
            par = workspace.load_config().get('parents') or {}
            for pr in projects:
                if pr['path'] in par:
                    pr['parent'] = par[pr['path']]
                kids = [c for c, p in par.items() if p == pr['path']]
                if kids:
                    pr['children'] = kids
            return self.reply(200, {'projects': projects, 'index': mon.index.state, 'roots': workspace.roots(), 'hidden': hid})
        if path == '/api/ws/project':
            p = arg('path')
            if not workspace.allowed(p) or not os.path.isdir(p):
                return self.reply(404, {'error': '没有这个项目'})
            pv = mon.__dict__.setdefault('_pv_cache', {})
            if mon.graph_ready and mon.graph_lock.acquire(timeout=3):
                try:
                    view = pv[p] = mon.graph.project_view(mon.live_status(), p)
                finally:
                    mon.graph_lock.release()
            else:   # 整理中：先给上一次的结果，下次刷新再拿新的
                view = pv.get(p) or {'tasks': [], 'outputs': []}
            view = {'tasks': view['tasks'], 'outputs': [dict(f) for f in view['outputs']]}
            for f in view['outputs']:
                f['exists'] = os.path.exists(f['path'])
                f['kind_'] = workspace.kind_of(f['path'])
            counts = mon.index.counts(p)
            return self.reply(200, {'path': p, 'name': os.path.basename(p), 'progress': workspace.read_progress(p),
                                    'type': workspace.detect_type(p, counts), 'counts': counts, 'recent': mon.index.recent(p, limit=120),
                                    'tasks': view['tasks'], 'agent_outputs': view['outputs'][:300]})
        if path == '/api/ws/state':
            try:
                return self.reply(200, json.loads((ROOT / 'workbench-state.json').read_text()))
            except (OSError, ValueError):
                return self.reply(200, {})
        if path == '/api/ws/ports':
            return self.reply(200, {'ports': workspace.listening_ports(arg('project') or None)})
        if path == '/api/ws/git-original':
            return self.reply(200, {'text': workspace.git_original(arg('path'))})
        if path == '/api/ws/diff':
            return self.reply(200, {'diff': workspace.git_diff(arg('path'))})
        if path == '/api/ws/marks':
            return self.reply(200, {'marks': workspace.marks(arg('project'))})
        if path == '/api/ws/schedules':
            return self.reply(200, {'schedules': workspace.load_config().get('schedules', [])})
        if path == '/api/ws/can-trash':
            return self.reply(200, workspace.can_trash(arg('path')))
        if path == '/api/ws/models':
            return self.reply(200, mon.models())
        if path == '/api/ws/blocked':
            return self.reply(200, {'blocked': term_blocked(), 'delg': delguard_list()})
        if path == '/api/ws/wave':
            return self.reply(200, workspace.waveform(arg('path')) or {'peaks': []})
        if path == '/api/ws/build':
            # 界面文件的版本（装了新版本，打开着的窗口自己刷新）
            try:
                b = max(f.stat().st_mtime for f in (ROOT / 'panel' / 'app').glob('*.*'))
            except (OSError, ValueError):
                b = 0
            return self.reply(200, {'build': int(b)})
        if path == '/api/ws/voice':
            return self.reply(200, {'config': voice.public(), 'whisper': voice.whisper_status()})
        if path == '/fs/chatimg':
            p = arg('path') or ''
            real = os.path.realpath(p) if p else ''
            ext = os.path.splitext(real)[1].lower()
            mime = {'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp'}.get(ext)
            dirs = [os.path.realpath(os.environ.get('TMPDIR') or '/tmp'), str(HOME / 'Desktop'), str(HOME / 'Downloads'), str(ROOT)]
            ok = mime and os.path.isfile(real) and (workspace.allowed(real) or any(real.startswith(d.rstrip('/') + '/') for d in dirs)
                                                    or re.match(r'^/private/var/folders/[^/]+/[^/]+/T/', real))
            if not ok:
                return self.reply(404, {'error': '这张图读不了'})
            data = Path(real).read_bytes()
            self.send_response(200)
            self.send_header('Content-Type', mime)
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        if path in ('/api/ws/review', '/api/ws/review/check'):   # 审图画布：这张图的审图单（check：顺便看看新版出来没有）
            import review
            try:
                return self.reply(200, (review.check if path.endswith('/check') else review.get)(arg('path') or ''))
            except ValueError as e:
                return self.reply(400, {'error': str(e)})
        if path == '/api/ws/allowrules':
            # 「以后都不问」的放行规则（各家审批时永久写进配置的），可以在界面上撤销
            import allowrules
            proj = arg('project') or ''
            ok = proj and (workspace.allowed(proj) or os.path.realpath(proj) == os.path.realpath(str(ROOT / 'chats')))   # 直接聊的文件夹也算
            try:
                allowrules.expire_once()   # 顺手撤掉到期的「放行这一次」
            except OSError:
                pass
            return self.reply(200, {'groups': allowrules.list_rules(proj if ok else None)})
        if path == '/api/ws/suggest':
            # Claude Code 自带的「猜你下一句」：它回完后在输入框 ❯ 后面用灰字（ESC[2m）写一句建议，从终端记录里读出来（不额外花额度）
            tid = arg('term') or ''
            if not re.fullmatch(r'[\w-]{4,40}', tid):
                return self.reply(400, {'error': '终端编号不对'})
            lp = ROOT / 'terms' / (tid + '.log')
            text = ''
            try:
                with open(lp, 'rb') as f:
                    f.seek(max(0, os.path.getsize(lp) - 120000))
                    tail = f.read().decode('utf-8', 'ignore')
                i = tail.rfind('❯')
                if i >= 0:
                    seg = tail[i:i + 700]
                    typed = re.match(r'❯[ \xa0]?\x1b\[38;2;255;255;255m(\S)', seg)   # 输入框里已经有字（白色）：不是建议
                    m = None if typed else re.search(r'\x1b\[2m([^\x1b\r\n]{1,300})\x1b\[22m', seg)
                    if m:
                        text = m.group(1).strip()
            except OSError:
                pass
            return self.reply(200, {'text': text})
        if path == '/api/ws/toolbox':
            proj = arg('project') or ''
            proj = proj if proj and os.path.isdir(proj) else None
            return self.reply(200, toolbox.scan(proj, str(ROOT / 'toolbox-seen.json')))
        if path == '/api/ws/toolbox/readme':
            proj = arg('project') or ''
            txt = toolbox.readme(arg('name') or '', proj if proj and os.path.isdir(proj) else None, str(ROOT / 'toolbox-seen.json'))
            return self.reply(200, {'text': txt}) if txt is not None else self.reply(404, {'error': '没有这个 Skill'})
        if path == '/api/ws/termsession':
            return self.reply(200, {'tid': mon.term_session(arg('term'))})
        if path == '/api/ws/chatsearch':
            # 直接聊的内容搜索：只搜开在 运行目录 / chats 里的对话；每段返回第一处命中的前后一小段
            mon = self.server.monitor
            needle = (arg('q') or '').strip().lower()
            agent = arg('agent') or ''
            chats = str(ROOT / 'chats')
            hits = []
            if needle and mon.graph_ready:
                for t in list(mon.task_summary):
                    if not str(t.get('dir') or '').startswith(chats) or (agent and t.get('agent') != agent):
                        continue
                    with mon.msg_lock:
                        msgs = mon.graph.messages(t['id'])
                    for m in msgs:
                        txt = re.sub(r'\s+', ' ', m.get('text') or '')
                        i = txt.lower().find(needle)
                        if i >= 0:
                            hits.append({'tid': t['id'], 'agent': t.get('agent'), 'role': m.get('role'),
                                         'snippet': ('…' if i > 24 else '') + txt[max(0, i - 24):i + 60] + ('…' if i + 60 < len(txt) else '')})
                            break
                    if len(hits) >= 200:
                        break
            return self.reply(200, {'hits': hits})
        if path == '/api/ws/chatdir':
            d = ROOT / 'chats'
            d.mkdir(exist_ok=True)
            old_note = ('# Volvox 直接聊\n\n这里是用户在 Volvox 里「直接聊」的地方：普通聊天，不是项目。'
                        '不要派活、不要建项目、不要出方案卡；用户没让你改文件就别改。用户提到别处的文件时按他给的路径去看。\n')
            # 以前写的「不要出方案卡」被 Codex 当成「不许写方案」，用户开了「先出方案」它也不给方案（12-05）
            note = ('# Volvox 直接聊\n\n这里是用户在 Volvox 里「直接聊」的地方：普通聊天，不是项目。'
                    '不要派活、不要建项目、不要输出 volvox-plan 新项目卡（那是总调度用的；用户让你先出方案时照常给方案）；'
                    '用户没让你改文件就别改。用户提到别处的文件时按他给的路径去看。\n')
            for n in ('CLAUDE.md', 'AGENTS.md', 'GEMINI.md'):
                f = d / n
                try:
                    if not f.exists() or f.read_text(encoding='utf-8') == old_note:   # 用户自己改过的不动
                        f.write_text(note, encoding='utf-8')
                except OSError:
                    pass
            return self.reply(200, {'path': str(d)})
        if path == '/api/ws/voice/tts':
            audio = voice.tts(arg('text', ''), arg('agent', ''))
            if not audio:
                return self.reply(503, {'error': '豆包语音合成不了（没填 Key / 没网 / 额度用完），用系统声音'})
            return self.reply(200, audio, 'audio/mpeg')
        if path == '/api/ws/dispatch/agents':
            return self.reply(200, dispatch.agents_status(mon.quota))
        if path == '/api/ws/dispatch/config':
            return self.reply(200, {'config': dispatch.public_config(), 'modes': dispatch.MODES, 'agents': dispatch.AGENT_NAME})
        if path == '/api/ws/dispatch/runs':
            terms = [x for x in arg('terms').split(',') if x]
            return self.reply(200, {'runs': dispatch.list_runs(terms or None, arg('project') or None)})
        if path == '/api/ws/sources':   # 设置 → 数据源：每个来源最后一次读成功是什么时候、读到几条、现在正不正常
            return self.reply(200, {'sources': self.server.monitor.sources()})
        if path == '/api/ws/dispatch/log':
            r = dispatch.get(arg('id'))
            if not r:
                return self.reply(404, {'error': '没有这次派活'})
            d = dispatch.RUNS / r['id']
            f = {'patch': d / 'changes.patch', 'prompt': d / 'prompt.txt'}.get(arg('kind')) or d / f"log-{r.get('agent')}.txt"
            try:   # 只读最后 1MB（stderr 没有上限，整份读进来可能很大）；下面整理「过程」也用这一份
                with open(f, 'rb') as fh:
                    fh.seek(max(0, os.path.getsize(f) - 1048576))
                    raw = fh.read().decode('utf-8', 'replace')
            except OSError:
                raw = ''
            text = raw[-60000:]
            # 还在跑：把到目前为止的输出整理成几行接在后面（以前要等做完才看得到）
            if arg('kind') in ('', 'log') and r.get('status') == 'running' and r.get('out_file'):   # 面板点「日志」带的是 kind=log
                try:
                    with open(r['out_file'], 'rb') as fh:
                        fh.seek(max(0, os.path.getsize(r['out_file']) - 400000))
                        live = dispatch.progress(r.get('agent'), fh.read().decode('utf-8', 'replace'))
                except Exception:   # 读不了 / 输出里有认不出的东西：只是看不到进度，日志照给
                    live = ''
                if live:
                    text = (text + '\n' if text else '') + '----- 进行中 -----\n' + live[-60000:]
            elif arg('kind') in ('', 'log') and r.get('status') != 'running':
                # 做完了：日志里是原始输出（一行行 JSON），先把它整理成几行「过程」放在最前面，原始的照样留在后面
                try:   # 分隔行要整行认（回执正文里也可能出现这几个字）：「----- stdout -----」或「----- stdout（后台重启后补收）-----」
                    ms = list(re.finditer(r'^----- stdout[^\n]*-----$', raw, re.M))
                    steps = dispatch.progress(r.get('agent'), raw[ms[-1].end():]) if ms else ''
                except Exception:
                    steps = ''
                if steps:
                    text = '----- 过程 -----\n' + steps[-30000:] + '\n\n----- 原始日志 -----\n' + text
            return self.reply(200, {'text': text or '（还没有）'})
        if path == '/api/ws/dispatch/run':
            ids = [x for x in arg('id').split(',') if x]
            return self.reply(200, {'runs': dispatch.wait(ids, float(arg('wait') or 0))})
        if path == '/api/ws/changes':
            return self.reply(200, workspace.git_changes(arg('path')) or {'git': False})
        if path == '/api/ws/plugins':
            return self.reply(200, {'plugins': workspace.list_plugins()})
        if path == '/api/ws/dir':
            items = workspace.list_dir(arg('path'))
            return self.reply(200, {'items': items}) if items is not None else self.reply(404, {'error': '打不开'})
        if path == '/api/ws/search':
            return self.reply(200, {'results': mon.index.search(arg('q'), arg('project') or None)})
        if path == '/api/ws/setup':
            cfg = workspace.load_config()
            st = connect.status()
            return self.reply(200, {'roots': cfg.get('roots', []), 'rootsOk': workspace.roots(), 'onboarded': bool(cfg.get('onboarded')),
                                    'home': str(HOME), 'suggest': str(HOME / 'Volvox'), 'coach': cfg.get('coach') or {}, 'jobs': onboard.jobs(), **st})
        if path == '/api/ws/term-health':   # 后台小助手（终端守护）连不上时：原因 + 技术细节
            return self.reply(200, onboard.term_health())
        if path == '/api/ws/session-live':
            sid = arg('sid') or ''
            if not re.fullmatch(r'[0-9a-fA-F-]{36}', sid):
                return self.reply(400, {'error': 'sid'})
            procs = []
            try:
                out = subprocess.run(['ps', '-axo', 'pid=,ppid=,command='], capture_output=True, text=True, timeout=5).stdout
                for ln in out.splitlines():
                    parts = ln.split(None, 2)
                    if len(parts) == 3 and sid in parts[2] and 'session-live' not in parts[2]:
                        procs.append({'pid': int(parts[0]), 'ppid': int(parts[1])})
            except Exception:
                pass
            # Claude Code 自己的登记表：~/.claude/sessions/<pid>.json 记着每个在跑的进程开着哪段对话（普通终端里直接敲 claude 开的也在）
            seen = {x['pid'] for x in procs}
            try:
                for f in (HOME / '.claude' / 'sessions').glob('*.json'):
                    try:
                        d = json.loads(f.read_text())
                        pid = int(d.get('pid') or 0)
                        if d.get('sessionId') != sid or not pid or pid in seen:
                            continue
                        os.kill(pid, 0)   # 进程还在
                        pp = subprocess.run(['ps', '-o', 'ppid=', '-p', str(pid)], capture_output=True, text=True, timeout=3).stdout.strip()
                        procs.append({'pid': pid, 'ppid': int(pp or 0)})
                    except (OSError, ValueError):
                        continue
            except OSError:
                pass
            return self.reply(200, {'procs': procs})
        if path == '/api/ws/webbase':
            f = arg('path')
            if not workspace.allowed(f) or not os.path.isfile(f):
                return self.reply(404, {'error': '没有这个文件'})
            return self.reply(200, {'url': web_root_url(f)})
        if path == '/api/ws/text':
            try:
                lim = min(2_000_000, max(256, int(arg('limit') or 2_000_000)))
            except ValueError:
                lim = 2_000_000
            r = workspace.read_text(arg('path'), lim)
            return self.reply(200, r) if r is not None else self.reply(404, {'error': '打不开'})
        if path == '/api/ws/info':
            r = workspace.media_info(arg('path'))
            return self.reply(200, r) if r is not None else self.reply(404, {'error': '打不开'})
        return self.reply(404, {'error': '未找到'})

    def panel_post_ok(self):
        """面板 / Popover / 菜单栏发来的写操作：要应用令牌（头或页面换来的 cookie），且不是别的网页跨站发的。
        只看 Origin 不够：本机别的程序可以随手伪造 Origin 头"""
        return self.headers.get('Origin') in (None, f'http://127.0.0.1:{PORT}', f'http://localhost:{PORT}') and self.app_ok({})

    def workspace_post(self, path):
        if self.headers.get('Origin') not in (None, f'http://127.0.0.1:{PORT}', f'http://localhost:{PORT}'):
            return self.reply(403, {'error': '只接受工作台提交'})
        if not self.app_ok({}):
            return self.reply(403, {'error': '令牌不对'})
        try:
            data = json.loads(self.rfile.read(min(int(self.headers.get('Content-Length', '0')), 40_000_000 if path in ('/api/ws/attach', '/api/ws/voice', '/api/ws/review/file') else 4_000_000)) or b'{}')
        except ValueError:
            return self.reply(400, {'error': '无效内容'})
        mon = self.server.monitor
        if path == '/api/ws/xt':   # 热榜：转发到选题台服务（只放行热榜 / 监测账号 / 设置的接口）
            if data.get('info'):
                return self.reply(200, xuanti.info())
            try:
                code, out = xuanti.call(data.get('method'), data.get('path'), data.get('body'))
            except xuanti.XtError as e:
                return self.reply(e.code, {'error': str(e)})
            return self.reply(code, out if out is not None else {})
        if path == '/api/ws/mobile':   # 设置页的「手机也能看、能批准」开关 / 换链接
            return self.reply(200, mobile.control(data))
        if path == '/api/ws/feishu':   # 设置页的飞书机器人：开关 / 在电脑前也推 / 发测试消息
            return self.reply(200, feishu.control(data))
        if path == '/api/ws/setup':
            act = data.get('action')
            cfg = workspace.load_config()
            if act == 'roots':
                rs = [os.path.realpath(os.path.expanduser(str(r))) for r in (data.get('roots') or []) if str(r).strip()]
                if data.get('create'):
                    for r in rs:
                        if not os.path.exists(r) and r.startswith(os.path.realpath(str(HOME)) + '/'):
                            os.makedirs(r, exist_ok=True)
                bad = [r for r in rs if not os.path.isdir(r)]
                if bad:
                    return self.reply(400, {'error': '找不到这个文件夹：' + bad[0]})
                if not rs:
                    return self.reply(400, {'error': '至少要有一个项目文件夹'})
                cfg['roots'] = list(dict.fromkeys(rs))
                workspace.save_config(cfg)
                threading.Thread(target=mon.index.full_scan, daemon=True).start()   # 新的项目文件夹马上建索引
                return self.reply(200, {'ok': True, 'roots': cfg['roots']})
            if act == 'onboarded':
                cfg['onboarded'] = bool(data.get('on', True))
                workspace.save_config(cfg)
                return self.reply(200, {'ok': True})
            if act == 'connect':
                return self.reply(200, connect.connect(data.get('agent')))
            if act == 'install':      # 一键安装：后台代跑安装命令（做不到全自动的返回 manual：最少步骤）
                return self.reply(200, onboard.install(str(data.get('agent') or '')))
            if act == 'login':        # 打开登录：后台跑登录命令、盯到真的登录好、自动接上
                return self.reply(200, onboard.login(str(data.get('agent') or '')))
            if act == 'login-input':  # 把网页上的验证码贴回登录程序
                return self.reply(200, onboard.login_input(str(data.get('agent') or ''), str(data.get('text') or '')[:400]))
            if act == 'login-cancel':
                return self.reply(200, onboard.cancel(str(data.get('agent') or '')))
            if act == 'recheck':      # 重新检查（Gemini 会真的问一次）
                connect._which_cache.clear()
                if data.get('agent') == 'gemini':
                    connect.gemini_login(force=True)
                return self.reply(200, {'ok': True})
            if act == 'coach':        # 新手陪练的进度：存在后台，中途退出、过几天回来都能接上
                c = data.get('state') if isinstance(data.get('state'), dict) else {}
                cfg['coach'] = {k: c[k] for k in ('on', 'started', 'graduated', 'task', 'project', 'accepted', 'reverted', 'exited', 'autoRoot') if k in c and isinstance(c[k], (str, bool, int, float, type(None)))}
                workspace.save_config(cfg)
                return self.reply(200, {'ok': True})
            if act == 'practice':     # 练手项目「试试 Volvox」+ 给你练「批准删除」的草稿文件
                r = onboard.practice()
                if r.get('ok') and r.get('created'):
                    threading.Thread(target=mon.index.rescan, args=([r['path']],), daemon=True).start()
                return self.reply(200, r)
            if act == 'disconnect':
                return self.reply(200, connect.disconnect(data.get('agent')))
            return self.reply(400, {'error': '不认识的操作'})
        if path == '/api/ws/state':
            # 多个页面（应用窗口、浏览器）都会存状态：每份带版本号，拿旧版本来存的拒掉并把最新的给它，让它合并后再存——谁也不覆盖谁
            with STATE_LOCK:
                f = ROOT / 'workbench-state.json'
                try:
                    cur = json.loads(f.read_text())
                except (OSError, ValueError):
                    cur = {}
                rev = int(cur.get('_rev') or 0)
                if data.get('_base') != rev:
                    return self.reply(409, {'error': 'stale', 'state': cur})
                data.pop('_base', None)
                data['_rev'] = rev + 1
                raw = json.dumps(data, ensure_ascii=False)
                if len(raw) > 2_000_000:
                    return self.reply(413, {'error': '太大'})
                atomic_write(f, raw)
            return self.reply(200, {'ok': True, 'rev': rev + 1})
        if path == '/api/ws/dispatch':
            act = data.get('action') or 'start'
            try:
                if act == 'start':
                    run = dispatch.start(data, mon.quota, workspace.allowed)
                    return self.reply(200, {'runs': dispatch.wait([run['id']], float(data.get('wait') or 0))})
                if act == 'parallel':
                    batch = 'b' + time.strftime('%m%d%H%M%S') + os.urandom(2).hex()
                    common = {k: v for k, v in data.items() if k not in ('tasks', 'action')}
                    ids = []
                    for i, t in enumerate((data.get('tasks') or [])[:4]):
                        ids.append(dispatch.start({**common, **t, 'batch': batch, 'label': t.get('label') or f'方案{"ABCD"[i]}'}, mon.quota, workspace.allowed)['id'])
                    return self.reply(200, {'batch': batch, 'runs': dispatch.wait(ids, float(data.get('wait') or 0))})
                if act == 'cancel':
                    return self.reply(200, {'run': dispatch.public(dispatch.cancel(str(data.get('id'))) or {})})
                if act == 'merge':
                    return self.reply(200, {'run': dispatch.public(dispatch.merge(str(data.get('id'))))})
                if act == 'discard':
                    return self.reply(200, {'run': dispatch.public(dispatch.discard(str(data.get('id'))))})
                if act == 'config':
                    dispatch.save_config(data.get('config') or {})
                    return self.reply(200, {'config': dispatch.public_config()})
                if act == 'cloud':
                    return self.reply(200, dispatch.cloud_trigger(str(data.get('name') or ''), str(data.get('text') or '')))
            except ValueError as e:
                return self.reply(400, {'error': str(e)})
            return self.reply(400, {'error': '未知操作'})
        if path == '/api/ws/toolbox':
            # 工具箱管理（页面上每一步都先让用户确认过）：MCP 实测、Skill 开关 / 删除、MCP 停用 / 启用 / 删除 / 复制、命令行工具卸载 / 更新
            toolbox.LIB, toolbox.STASH, toolbox.BACKUP = str(ROOT / 'skill-library'), str(ROOT / 'mcp-stash.json'), str(ROOT / 'backups' / 'toolbox')
            act = data.get('action')
            proj = data.get('project') or None
            try:
                if not toolbox.RAW or proj:
                    toolbox.scan(proj if proj and os.path.isdir(proj) else None, str(ROOT / 'toolbox-seen.json'))
                if act == 'check':
                    n = toolbox.check_mcp([data['name']] if data.get('name') else None, force=bool(data.get('force')), auto=not data.get('name'))
                    return self.reply(200, {'ok': True, 'started': n})
                if act == 'skill_set':
                    return self.reply(200, {'ok': True, 'msg': toolbox.skill_set(str(data.get('name')), str(data.get('agent')), bool(data.get('on')))})
                if act == 'skill_delete':
                    return self.reply(200, {'ok': True, 'msg': toolbox.skill_delete(str(data.get('name')))})
                if act == 'mcp':
                    return self.reply(200, {'ok': True, 'msg': toolbox.mcp_action(str(data.get('op')), str(data.get('name')), str(data.get('agent')), data.get('src'))})
                if act == 'batch_delete':
                    items = data.get('items')
                    if not isinstance(items, list):
                        return self.reply(400, {'error': '清单不对'})
                    res = toolbox.batch_delete(items)
                    return self.reply(200, {'ok': True, 'results': res, 'done': sum(r['ok'] for r in res), 'failed': sum(not r['ok'] for r in res)})
                if act == 'cli':
                    msg, out = toolbox.cli_run(str(data.get('name')), str(data.get('op')))
                    return self.reply(200, {'ok': True, 'msg': msg, 'output': out})
            except toolbox.ToolboxError as e:
                return self.reply(400, {'error': str(e)})
            except (OSError, subprocess.SubprocessError) as e:
                return self.reply(400, {'error': '没做成：' + str(e)[:160]})
            return self.reply(400, {'error': '未知操作'})
        if path == '/api/ws/voice':
            act = data.get('action')
            try:
                if act == 'config':
                    return self.reply(200, {'config': voice.save(data.get('config') or {})})
                if act == 'preview':
                    v = voice.load()
                    voice.speak(str(data.get('text') or '你好，我是 Volvox 的语音提醒。Claude 本轮做完了。'), voice=data.get('voice') or v['voice'], rate=data.get('rate') or v['rate'])
                    return self.reply(200, {'ok': True})
                if act == 'text':
                    return self.reply(200, {'text': voice.speakable(data.get('text') or '', int(data.get('limit') or 120))})
                if act == 'speak':
                    text = voice.speakable(data.get('text') or '', int(data.get('limit') or 120)) if data.get('plain') is not True else str(data.get('text') or '')
                    voice.speak(text, wait=bool(data.get('wait')), voice=data.get('voice'), rate=data.get('rate'))
                    return self.reply(200, {'ok': True, 'text': text})
                if act == 'stop':
                    voice.stop()
                    return self.reply(200, {'ok': True})
                if act == 'transcribe':
                    return self.reply(200, {'text': voice.transcribe(str(data.get('b64') or ''), str(data.get('mime') or ''))})
                if act == 'convo':
                    tid = str(data.get('tid') or '')
                    sil = mon.__dict__.setdefault('silent', {})
                    if data.get('on') and tid:
                        sil[tid] = time.time()
                    else:
                        sil.pop(tid, None)
                    return self.reply(200, {'ok': True})
            except ValueError as e:
                return self.reply(400, {'error': str(e)})
            return self.reply(400, {'error': '未知操作'})
        if path == '/api/ws/delguard':
            # 删除保护拦下的删除：允许（3 分钟内放行）/ 不删
            term = str(data.get('term') or '')
            if not re.fullmatch(r'[\w-]{4,40}', term):
                return self.reply(400, {'error': '终端编号不对'})
            # sha：界面上看到的那条命令的指纹（delguard_list 给的）。带了就只批准这一条：
            # 写 {"sha": …} 进 .allow，不再靠 .pending 猜（点之前又拦下一条别的，以前会错批那条没见过的）
            sha = str(data.get('sha') or '')
            if sha and not re.fullmatch(r'[0-9a-f]{32}', sha):
                return self.reply(400, {'error': '命令指纹不对'})
            g = ROOT / 'delguard'
            g.mkdir(parents=True, exist_ok=True)
            if data.get('op') == 'allow':
                atomic_write(g / (term + '.allow'), json.dumps({'sha': sha}) if sha else str(time.time()))   # 没带 sha（旧界面）：照旧按时间
            f = g / (term + '.json')
            try:
                cur = str(json.loads(f.read_text()).get('sha') or '') if sha else ''
            except (OSError, ValueError, AttributeError):
                cur = ''
            if not sha or not cur or cur == sha:   # 处理的就是界面上这条才撤掉；中间又拦下了别的，留着接着问
                try:
                    f.unlink()
                except OSError:
                    pass
            return self.reply(200, {'ok': True})
        if path == '/api/ws/allowrules/site':   # 网站权限：这个项目里以后都允许 / 不许访问某个网站
            import allowrules
            proj = str(data.get('project') or '')
            ok = proj and (workspace.allowed(proj) or os.path.realpath(proj) == os.path.realpath(str(ROOT / 'chats')))
            if not ok:
                return self.reply(400, {'error': '先进一个项目'})
            try:
                allowrules.add_site(proj, str(data.get('agent') or ''), str(data.get('domain') or ''), bool(data.get('allow')))
            except (ValueError, OSError) as e:
                return self.reply(400, {'error': str(e)})
            return self.reply(200, {'ok': True})
        if path == '/api/ws/allow-once':
            # 「放行这一次」：自动判断拦下的那条终端命令，按记录里的原文加一条只管它的放行规则，10 分钟后自动撤（12-09）
            import allowrules
            proj = str(data.get('project') or '')
            ok = proj and (workspace.allowed(proj) or os.path.realpath(proj) == os.path.realpath(str(ROOT / 'chats')))
            if not ok:
                return self.reply(400, {'error': '先进一个项目'})
            tid, bid = str(data.get('task') or ''), str(data.get('id') or '')
            mon = self.server.monitor
            with mon.msg_lock:
                msgs = mon.graph.messages(tid, limit=600) if tid.startswith('claude:') else []
            hit = next((b for m in msgs for b in (m.get('blocked') or []) if bid and b.get('id') == bid), None)
            if not hit or not hit.get('cmd'):
                return self.reply(400, {'error': '在对话记录里找不到这条被拦的命令（只有终端命令能放行一次）'})
            try:
                r = allowrules.allow_once(proj, hit['cmd'])
            except (ValueError, OSError) as e:
                return self.reply(400, {'error': str(e)})
            t = threading.Timer(r['minutes'] * 60 + 5, allowrules.expire_once); t.daemon = True; t.start()
            return self.reply(200, {'ok': True, **r})
        if path == '/api/ws/allowrules/remove':
            import allowrules
            proj = str(data.get('project') or '')
            ok = proj and (workspace.allowed(proj) or os.path.realpath(proj) == os.path.realpath(str(ROOT / 'chats')))
            try:
                allowrules.remove_rule(proj if ok else None, str(data.get('agent') or ''), str(data.get('file') or ''), str(data.get('rule') or ''))
            except (ValueError, OSError) as e:
                return self.reply(400, {'error': str(e)})
            return self.reply(200, {'ok': True})
        if path == '/api/ws/attach':
            # 粘贴的截图 / 拖进来的文件：存进项目里的 .volvox/inbox/，把路径交给 Agent
            proj = str(data.get('project') or '')
            is_chats = proj and os.path.realpath(proj) == os.path.realpath(str(ROOT / 'chats'))   # 直接聊的文件夹也能贴图
            if not proj or not (is_chats or workspace.allowed(proj)) or not os.path.isdir(proj):
                return self.reply(400, {'error': '不是工作台里的项目'})
            name = re.sub(r'[^\w.\-\u4e00-\u9fff]+', '_', os.path.basename(str(data.get('name') or 'file')))[-80:] or 'file'
            try:
                raw = base64.b64decode(str(data.get('b64') or ''), validate=False)
            except ValueError:
                return self.reply(400, {'error': '内容不对'})
            if not raw:
                return self.reply(400, {'error': '空文件'})
            d = Path(proj) / '.volvox' / 'inbox'
            d.mkdir(parents=True, exist_ok=True)
            out = d / (time.strftime('%m%d-%H%M%S-') + name)
            out.write_bytes(raw)
            return self.reply(200, {'ok': True, 'path': str(out)})
        if path == '/api/ws/brain':
            root = brain_root(data.get('path'))
            if not root:
                return self.reply(400, {'error': '不是工作台里的项目'})
            act = data.get('action')
            try:
                if act == 'add':
                    projbrain.add(root, data.get('kind'), data.get('text'), by='你')
                elif act == 'edit':
                    projbrain.update(root, str(data.get('id')), text=data.get('text'), kind=data.get('kind'))
                elif act == 'done':
                    projbrain.update(root, str(data.get('id')), done=bool(data.get('done')))
                elif act == 'del':
                    projbrain.remove(root, str(data.get('id')))
                elif act == 'skill_new':
                    projbrain.skill_new(root, str(data.get('name') or ''), str(data.get('desc') or ''), str(data.get('body') or ''))
                elif act == 'skill_copy':
                    projbrain.skill_copy(root, str(data.get('src') or ''))
                elif act == 'skill_del':
                    projbrain.skill_delete(root, str(data.get('name') or ''))
                else:
                    return self.reply(400, {'error': '未知操作'})
            except (ValueError, OSError) as e:
                return self.reply(400, {'error': str(e)})
            return self.reply(200, projbrain.summary(root))
        if path == '/api/ws/theme-custom':
            # 自定义主题：前端已经把图缩好、算好配色，这里只落盘；只能删 custom- 开头的
            act = data.get('action')
            if act == 'delete':
                tid = str(data.get('id', ''))
                if not re.fullmatch(r'custom-[a-z0-9-]+', tid) or not (THEMES / tid).is_dir():
                    return self.reply(400, {'error': '只能删自定义主题'})
                for f in (THEMES / tid).iterdir():
                    f.unlink()
                (THEMES / tid).rmdir()
                return self.reply(200, {'ok': True})
            if act == 'save':
                def jpeg(uri):
                    m = re.fullmatch(r'data:image/jpeg;base64,([A-Za-z0-9+/=]+)', str(uri or ''))
                    return base64.b64decode(m.group(1)) if m else None
                bg, prev = jpeg(data.get('image')), jpeg(data.get('preview'))
                if not bg or not prev:
                    return self.reply(400, {'error': '图片格式不对'})
                tid = 'custom-' + time.strftime('%Y%m%d-%H%M%S')
                d = THEMES / tid
                d.mkdir(parents=True, exist_ok=True)
                (d / 'bg.jpg').write_bytes(bg)
                (d / 'preview.jpg').write_bytes(prev)
                name = str(data.get('name') or '我的主题')[:24]
                style = {k: str(v)[:60] for k, v in (data.get('style') or {}).items() if re.fullmatch(r'[a-zA-Z0-9]+', k)}
                t = {'displayName': {'zh': name, 'en': name}, 'category': 'custom', 'order': 900,
                     'mode': 'light' if data.get('mode') == 'light' else 'dark', 'background': 'bg.jpg', 'preview': 'preview.jpg',
                     'backgroundFit': 'cover', 'backgroundPosition': str(data.get('backgroundPosition') or 'center')[:30], 'style': style}
                (d / 'theme.json').write_text(json.dumps(t, ensure_ascii=False, indent=2))
                return self.reply(200, {'ok': True, 'id': tid})
            return self.reply(400, {'error': '未知操作'})
        if path.startswith('/api/ws/review/'):   # 审图画布：存审图单 / 原图快照 / 合成图 / 手动接版本
            import review
            op = path[len('/api/ws/review/'):]
            try:
                if op == 'save':
                    return self.reply(200, review.save(str(data.get('path') or ''), data.get('s') or {}))
                if op == 'snap':
                    return self.reply(200, review.snap(str(data.get('path') or '')))
                if op == 'file':
                    return self.reply(200, {'path': review.put_file(str(data.get('sid') or ''), str(data.get('name') or ''), str(data.get('data') or ''))})
                if op == 'link':
                    return self.reply(200, review.link(str(data.get('path') or ''), str(data.get('new') or ''), bool(data.get('drop'))))
            except (ValueError, OSError) as e:
                return self.reply(400, {'error': str(e)})
            return self.reply(404, {'error': '未知操作'})
        if path == '/api/ws/snapshot':
            out = workspace.snapshot(str(data.get('path', '')), data.get('t'), data.get('rect'))
            return self.reply(200, {'ok': bool(out), 'path': out})
        if path == '/api/ws/term-restart':   # 重启后台小助手（它正常回应时默认不动：重启会结束正在跑的终端）
            return self.reply(200, onboard.term_restart(bool(data.get('force'))))
        if path == '/api/ws/del-preview':    # 高危确认框：它要删什么、在哪、删了能不能找回（照快照的真实情况）
            proj = str(data.get('project') or '')
            if proj and not workspace.allowed(proj):
                proj = ''
            return self.reply(200, onboard.del_preview(proj, str(data.get('cwd') or proj), str(data.get('cmd') or '')[:4000], str(data.get('key') or '')))
        if path == '/api/ws/snapshot-task':
            return self.reply(200, workspace.snapshot_task(str(data.get('key', '')), str(data.get('project', ''))))
        if path == '/api/ws/snapshot-msg':   # 每句话发出前拍一份（退回到这句之前用）
            return self.reply(200, workspace.snapshot_msg(str(data.get('key', '')), str(data.get('project', ''))))
        if path.startswith('/api/ws/par/'):   # 手动开的并行任务：每家独立副本 / 独立输出文件夹
            import parallel
            op, key, agent, proj = path[len('/api/ws/par/'):], str(data.get('key') or ''), str(data.get('agent') or ''), str(data.get('project') or '')
            try:
                if op == 'create':
                    if not workspace.allowed(proj):
                        return self.reply(400, {'error': '不是工作台里的项目'})
                    return self.reply(200, parallel.create(key, proj, agent))
                if op == 'status':
                    return self.reply(200, {'items': parallel.status(key)})
                if op == 'merge':
                    return self.reply(200, parallel.merge(key, agent))
                if op == 'discard':
                    return self.reply(200, parallel.discard(key, agent))
            except (ValueError, OSError, subprocess.SubprocessError) as e:
                return self.reply(400, {'error': str(e)})
            return self.reply(404, {'error': 'not found'})
        if path == '/api/ws/rewind-msg':
            try:
                at = float(data.get('at') or 0)
            except (TypeError, ValueError):
                return self.reply(400, {'error': '时间不对'})
            return self.reply(200, workspace.rewind_msg(str(data.get('key', '')), str(data.get('project', '')), at, bool(data.get('apply')),
                                                        data.get('confirm') if isinstance(data.get('confirm'), dict) else None))
        if path == '/api/ws/undo-task':
            return self.reply(200, workspace.undo_task(str(data.get('key', '')), str(data.get('project', '')), bool(data.get('apply')), data.get('confirm') if isinstance(data.get('confirm'), dict) else None))
        if path == '/api/ws/parent':
            return self.reply(200, workspace.set_parent(str(data.get('child', '')), str(data.get('parent', '') or '')))
        if path == '/api/ws/schedule':
            cfg = workspace.load_config()
            lst = cfg.setdefault('schedules', [])
            act, item = data.get('action'), data.get('item') or {}
            if act == 'save':
                if not re.fullmatch(r'\d{2}:\d{2}', str(item.get('time', ''))) or not item.get('prompt') or not workspace.allowed(str(item.get('project', ''))):
                    return self.reply(200, {'ok': False, 'error': '时间、项目、要说的话都要填'})
                item = {k: item.get(k) for k in ('id', 'name', 'time', 'days', 'project', 'agent', 'model', 'effort', 'prompt', 'on')}
                item['id'] = item.get('id') or secrets.token_hex(4)
                if item.get('agent') not in ('claude', 'codex', 'gemini', 'grokbuild'):   # 没指定：用已经登录并接上的第一位，不写死 Claude
                    ag = connect.status()['agents']
                    item['agent'] = next((k for k in ('claude', 'codex', 'gemini', 'grokbuild') if ag.get(k, {}).get('installed') and ag[k].get('loggedIn')), 'claude')
                old = next((x for x in lst if x.get('id') == item['id']), None)
                if old:
                    old.update(item)
                else:
                    lst.append(item)
                workspace.save_config(cfg)
                return self.reply(200, {'ok': True, 'schedules': lst})
            if act == 'delete':
                cfg['schedules'] = [x for x in lst if x.get('id') != item.get('id')]
                workspace.save_config(cfg)
                return self.reply(200, {'ok': True, 'schedules': cfg['schedules']})
            if act == 'run':
                sc = next((x for x in lst if x.get('id') == item.get('id')), None)
                if not sc:
                    return self.reply(200, {'ok': False, 'error': '找不到这个定时任务'})
                t = mon.run_schedule(sc, '手动跑一次')
                return self.reply(200, {'ok': bool(t), 'term': t, 'schedules': workspace.load_config().get('schedules', [])})
            return self.reply(400, {'error': '不认识的操作'})
        if path == '/api/ws/mark':
            return self.reply(200, workspace.set_mark(str(data.get('path', '')), bool(data.get('star', True)), str(data.get('note', ''))[:200]))
        if path == '/api/ws/package':
            r = workspace.package(str(data.get('project', '')), [str(x) for x in (data.get('files') or [])], str(data.get('name', '')))
            if r.get('ok'):
                threading.Thread(target=mon.index.rescan, args=([r['dir']],), daemon=True).start()
            return self.reply(200, r)
        if path == '/api/ws/newproject':
            r = workspace.new_project(str(data.get('name', '')), str(data.get('type', '')), str(data.get('goal', ''))[:500], str(data.get('parent', '') or ''))
            if r.get('ok'):
                threading.Thread(target=mon.index.rescan, args=([r['path']],), daemon=True).start()
            return self.reply(200, r)
        if path == '/api/ws/addproject':
            r = workspace.add_project(str(data.get('path', '')))
            if r.get('ok') and not r.get('already'):
                threading.Thread(target=mon.index.scan_dir_safe, args=(r['path'],), daemon=True).start()
            return self.reply(200, r)
        if path == '/api/ws/type':
            cfg = workspace.load_config()
            cfg.setdefault('types', {})[str(data.get('path', ''))] = str(data.get('type', ''))
            workspace.save_config(cfg)
            return self.reply(200, {'ok': True})
        if path == '/api/ws/rescan':
            dirs = [str(d) for d in (data.get('dirs') or [])][:200]
            threading.Thread(target=mon.index.rescan, args=(dirs,), daemon=True).start()
            return self.reply(200, {'ok': True})
        if path == '/api/ws/write':
            return self.reply(200, workspace.write_text(str(data.get('path', '')), str(data.get('text', '')),
                                                        data.get('mtime')))
        if path == '/api/ws/pin':
            cfg = workspace.load_config()
            p = str(data.get('path', ''))
            key = 'hidden' if data.get('hide') else 'pinned'
            lst = cfg.setdefault(key, [])
            if data.get('on', True):
                if p not in lst:
                    lst.append(p)
            elif p in lst:
                lst.remove(p)
            workspace.save_config(cfg)
            return self.reply(200, {'ok': True})
        return self.reply(404, {'error': '未找到'})

    def do_HEAD(self):
        if self.allowed() and urlsplit(self.path).path == '/fs/raw':
            return self.workspace_get('/fs/raw')
        self.send_response(405)
        self.send_header('Content-Length', '0')
        self.end_headers()

    def _do_POST(self):
        if not self.allowed():
            return self.reply(403, {'error': '只允许本机访问'})
        if urlsplit(self.path).path.startswith('/api/ws/'):
            return self.workspace_post(urlsplit(self.path).path)
        if urlsplit(self.path).path == '/api/google':
            # 只收自家 Chrome 扩展：自定义头会触发 CORS 预检，普通网页发不过来；再校验令牌
            try:
                token = TOKEN_FILE.read_text().strip()
            except OSError:
                token = ''
            mon = self.server.monitor
            mon.health['google-last-post'] = time.strftime('%H:%M:%S')
            if not token or not hmac.compare_digest(self.headers.get('X-Agent-Panel-Token', ''), token):
                mon.health['google'] = '扩展发来的令牌不对（重新运行 install.sh 后要在 Chrome 里刷新扩展）'
                return self.reply(403, {'error': '令牌不对'})
            length = int(self.headers.get('Content-Length', '0'))
            if length > 200_000:
                return self.reply(413, {'error': '内容过长'})
            try:
                data = json.loads(self.rfile.read(length))
            except ValueError:
                return self.reply(400, {'error': '无效内容'})
            ok = self.server.monitor.receive_google(data)
            return self.reply(200, {'ok': ok})
        if urlsplit(self.path).path == '/api/tasks/category':
            if not self.panel_post_ok():   # 以前只看 Origin（本机程序能伪造）：现在要令牌
                return self.reply(403, {'error': '只接受面板页面提交'})
            try:
                data = json.loads(self.rfile.read(min(int(self.headers.get('Content-Length', '0')), 4096)))
            except ValueError:
                return self.reply(400, {'error': '无效内容'})
            ok = self.server.monitor.set_category(str(data.get('id', '')), str(data.get('category', '')))
            return self.reply(200, {'ok': ok})
        if urlsplit(self.path).path == '/api/google/manual':
            # 只接受面板页面自己发的（带应用令牌、不是别的网页跨站发的），防止别的网页 / 本机程序乱写
            if not self.panel_post_ok():
                return self.reply(403, {'error': '只接受面板页面提交'})
            length = int(self.headers.get('Content-Length', '0'))
            if length > 4096:
                return self.reply(413, {'error': '内容过长'})
            try:
                data = json.loads(self.rfile.read(length))
            except ValueError:
                return self.reply(400, {'error': '无效内容'})
            return self.reply(200, {'ok': self.server.monitor.receive_google_manual(data)})
        if urlsplit(self.path).path == '/api/refresh':
            # 只接受带应用令牌的（工作台 / 菜单栏带头，Popover 靠页面换来的 cookie）；以前同源 Origin 也放行，本机程序伪造 Origin 就能绕过。
            # 10 秒内重复点只算一次，免得一次起一堆线程
            if not self.panel_post_ok():
                return self.reply(403, {'error': '只接受面板页面'})
            mon = self.server.monitor
            if time.time() - getattr(mon, '_last_refresh', 0) < 10:
                return self.reply(200, {'ok': True, 'skipped': True})
            mon._last_refresh = time.time()
            threading.Thread(target=mon.poll_gemini_quota, kwargs={'force': True}, daemon=True).start()
            threading.Thread(target=mon.poll_codex_account, kwargs={'force': True}, daemon=True).start()
            threading.Thread(target=mon.poll_claude_account, kwargs={'force': True}, daemon=True).start()
            threading.Thread(target=mon.poll_chatcut, kwargs={'force': True}, daemon=True).start()
            threading.Thread(target=mon.poll_grokbuild_quota, kwargs={'force': True}, daemon=True).start()
            return self.reply(200, {'ok': True})
        return self.reply(404, {'error': '未找到'})


def main():
    # 工具箱的 Skill 库 / MCP 暂存 / 备份目录：启动时就设好（以前要等第一次操作才设，重启后停用的东西看不到）
    toolbox.LIB, toolbox.STASH, toolbox.BACKUP = str(ROOT / 'skill-library'), str(ROOT / 'mcp-stash.json'), str(ROOT / 'backups' / 'toolbox')
    mon = Monitor()
    mon.index = workspace.Index()
    xuanti.start()   # 查看端：盯着选题台的 AI 代跑（ai-worker.js），没在跑就起一个

    def index_loop():
        time.sleep(20)   # 等外置盘挂好、别和首次整理任务抢
        while True:
            # 上次全量扫描时没挂上的根目录（外接盘晚挂载）现在出现了：马上补扫，不等满 6 小时
            late = any(os.path.isdir(r) for r in mon.index.state.get('missing') or [])
            if late or not mon.index.state.get('last_full') or time.time() - mon.index.state['last_full'] > 6 * 3600:
                try:
                    mon.index.full_scan()
                except Exception as e:
                    mon.health['index'] = '文件索引出错：' + str(e)[:80]
            try:
                workspace.prune_cache()   # 一天一次：清 30 天前的缩略图 / 撤销快照（只清 Volvox 自己生成的）
            except Exception:
                pass
            time.sleep(600)
    threading.Thread(target=index_loop, daemon=True).start()
    threading.Thread(target=mon.run, daemon=True).start()
    # 能同时打开的文件 / 连接：launchd 默认只给 256 个，请求一多就「Too many open files」全部出错（12-05 压力测试真碰上了）
    try:
        import resource
        soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
        want = 8192 if hard == resource.RLIM_INFINITY else min(8192, hard)
        if soft < want:
            resource.setrlimit(resource.RLIMIT_NOFILE, (want, hard))
    except (ImportError, ValueError, OSError):
        pass

    class Server(ThreadingHTTPServer):
        daemon_threads = True

        def handle_error(self, request, client_address):
            # 页面关了 / 刷新了、连接被对方断开：正常现象，不打整段报错（以前一百多个线程同时写报错日志，把后台拖死）
            if isinstance(sys.exc_info()[1], (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError)):
                return
            super().handle_error(request, client_address)

    server = Server((HOST, PORT), Handler)
    server.monitor = mon
    mobile.boot(mon, ROOT, PANEL)
    feishu.boot(mon, ROOT)
    print('Agent 面板后台已启动 http://%s:%d' % (HOST, PORT), flush=True)
    server.serve_forever()


if __name__ == '__main__':
    main()
