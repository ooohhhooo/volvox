"""Volvox 后台 · 各家会话 / 日志解析（Codex、Claude Code、agy、Grok Bot 的任务和「正在做什么」）。

2026-12-07 结构整理时从 monitor.py 原样搬出来，逻辑一行没改：
- 顶层的常量和函数（GROK_DIR、AGY_DB、tail_records、claude_doing、codex_doing ……）monitor.py 照旧 import 回去；
- Monitor 的扫描方法放在 SessionScan 里，Monitor 继承它，self.scan_xxx() 的用法不变。
方法里用到的 self.transition / self.set_doing / self.tasks 等都还在 Monitor 本体上。
"""
import base64
from contextlib import closing
import json
import os
from pathlib import Path
import re
import sqlite3
import time
from urllib.parse import unquote, urlsplit

from monbase import HOME, ROOT, LOCK, clean_title, short, parse_time

GROK_DIR = HOME / 'Library/Application Support/Grok Bot'
AGY_DB = HOME / '.gemini/antigravity-cli/conversation_summaries.db'


def tail_records(path, limit=2_000_000):
    """只读文件末尾一段做基线，丢掉被截断的首行。"""
    try:
        with path.open('rb') as f:
            size = path.stat().st_size
            start = max(0, size - limit)
            f.seek(start)
            data = f.read(limit)
        lines = data.splitlines()
        if start:
            lines = lines[1:]
        out = []
        for line in lines:
            try:
                out.append(json.loads(line))
            except ValueError:
                continue
        return out, size
    except OSError:
        return [], 0


def claude_doing(name, inp):
    """把 Claude 的工具调用翻成一句人话。"""
    inp = inp if isinstance(inp, dict) else {}
    base = lambda p: Path(str(p)).name
    if name == 'Bash':
        return short(inp.get('description') or ('跑命令 ' + str(inp.get('command', ''))))
    if name in ('Edit', 'MultiEdit', 'NotebookEdit'):
        return '改 ' + base(inp.get('file_path') or inp.get('notebook_path', ''))
    if name == 'Write':
        return '写 ' + base(inp.get('file_path', ''))
    if name == 'Read':
        return '读 ' + base(inp.get('file_path', ''))
    if name in ('Grep', 'Glob'):
        return short('搜索 ' + str(inp.get('pattern', '')))
    if name in ('Agent', 'Task'):
        return short('派子代理：' + str(inp.get('description', '')))
    if name in ('WebSearch', 'WebFetch'):
        return short('查网页 ' + str(inp.get('query') or inp.get('url') or ''))
    if name == 'AskUserQuestion':
        return '在问你问题'
    if name.startswith('mcp__'):
        return '调用 ' + name.split('__')[-1]
    return '调用 ' + name


CMD_RE = re.compile(r'cmd\s*:\s*"((?:[^"\\]|\\.)*)"')
PATCH_RE = re.compile(r'\*\*\* (?:Update|Add) File: (\S+)')


def codex_doing(p):
    name, raw = p.get('name', ''), str(p.get('input') or p.get('arguments') or '')
    m = PATCH_RE.search(raw)
    if name == 'apply_patch' or m:
        return '改 ' + Path(m.group(1)).name if m else '改文件'
    m = CMD_RE.search(raw)
    if m:
        return short('跑命令 ' + m.group(1).encode().decode('unicode_escape', 'ignore'))
    try:
        args = json.loads(raw)
        if isinstance(args, dict) and args.get('cmd'):
            cmd = args['cmd'] if isinstance(args['cmd'], str) else ' '.join(args['cmd'])
            return short('跑命令 ' + cmd)
    except ValueError:
        pass
    if name == 'wait':
        return '等命令跑完'
    return '调用 ' + name if name else None


class SessionScan:
    """Monitor 的会话扫描 / 日志解析部分（混入类，单独用不了：要靠 Monitor 本体的状态和 transition）"""

    # ---- 逐行解析日志
    def codex_record(self, sid, title, d, baseline=False):
        stamp = parse_time(d.get('timestamp')) or time.time()
        p = d.get('payload') or {}
        typ = p.get('type')
        if d.get('type') == 'response_item' and typ in ('custom_tool_call', 'function_call'):
            doing = codex_doing(p)
            if doing:
                self.transition('codex', sid, 'running', title, stamp, baseline, source='Codex 日志')
                self.set_doing('codex', sid, doing, stamp)
            return
        if d.get('type') != 'event_msg':
            return
        if typ == 'token_count':
            info = p.get('info') or {}
            win, last = info.get('model_context_window'), (info.get('last_token_usage') or {}).get('input_tokens')
            if sid and win and last:
                self.ctx['codex:' + str(sid)] = {'pct': round(last / win * 100), 'size': win, 't': stamp}
        if typ == 'token_count' and isinstance(p.get('rate_limits'), dict):
            rl, windows = p['rate_limits'], []
            for k in ('primary', 'secondary'):
                r = rl.get(k) or {}
                if r.get('used_percent') is None:
                    continue
                mins = r.get('window_minutes')
                label = '本周' if mins and mins >= 10080 else (f'{round(mins / 60)} 小时' if mins else k)
                windows.append({'name': k, 'label': label, 'minutes': mins,
                                'used': float(r['used_percent']), 'resets': parse_time(r.get('resets_at'))})
            self.set_quota('codex', windows, stamp, 'Codex 会话日志', baseline=baseline)
            return
        status = {'task_started': 'running', 'task_complete': 'completed',
                  'turn_aborted': 'interrupted', 'error': 'failed'}.get(typ)
        if status:
            self.transition('codex', sid, status, title, stamp, baseline, p.get('turn_id'),
                            doing='开始新一轮' if status == 'running' else None, source='Codex 日志')

    def claude_record(self, sid, title, d, baseline=False):
        stamp = parse_time(d.get('timestamp')) or time.time()
        typ = d.get('type')
        if typ == 'ai-title' and d.get('aiTitle'):
            with LOCK:
                t = self.tasks.get('claude:' + sid)
                if t:
                    t['title'] = clean_title(d['aiTitle'])
            return
        if typ == 'assistant':
            for c in (d.get('message') or {}).get('content') or []:
                if isinstance(c, dict) and c.get('type') == 'tool_use':
                    self.transition('claude', sid, 'running', None, stamp, baseline, source='Claude 日志')
                    self.set_doing('claude', sid, claude_doing(c.get('name', ''), c.get('input')), stamp)
            return
        if typ == 'system' and d.get('subtype') == 'turn_duration':
            self.transition('claude', sid, 'completed', None, stamp, baseline, source='Claude 日志')
        elif typ == 'user' and d.get('promptId') and not d.get('isMeta') and not any(
                isinstance(c, dict) and c.get('type') == 'tool_result'
                for c in ((d.get('message') or {}).get('content') or []) if not isinstance(c, str)):
            # 工具返回结果在日志里也是 user 记录，要排除，只认你真正发的消息
            self.transition('claude', sid, 'running', None, stamp, baseline,
                            doing='读你的新消息', source='Claude 日志')

    def watch_file(self, app, sid, title, path):
        key = str(path)
        parser = self.codex_record if app == 'codex' else self.claude_record
        try:
            size = path.stat().st_size
            if key not in self.positions or size < self.positions[key]:
                records, pos = tail_records(path)
                for r in records:
                    parser(sid, title, r, baseline=True)
                self.positions[key] = pos
                return
            if size == self.positions[key]:
                return
            with path.open('rb') as f:
                f.seek(self.positions[key])
                raw = f.read(4_000_000)
            self.positions[key] += len(raw)
            lines = (self.partial.pop(key, b'') + raw).split(b'\n')
            self.partial[key] = lines.pop()
            for line in lines:
                try:
                    parser(sid, title, json.loads(line))
                except (ValueError, TypeError, KeyError, AttributeError):
                    pass
        except OSError:
            pass

    # ---- 各来源扫描
    def scan_codex(self):
        p = HOME / '.codex/state_5.sqlite'
        if not p.exists():
            self.health['codex'] = '没找到 Codex 本地数据'
            return
        try:
            with closing(sqlite3.connect(f'file:{p}?mode=ro', uri=True, timeout=1)) as c:
                rows = c.execute('select id,rollout_path,title,cwd from threads '
                                 'where archived=0 order by updated_at desc limit 20').fetchall()
            for sid, path, title, cwd in rows:
                self.watch_file('codex', sid, clean_title(title, cwd), Path(path))
            self.health['codex'] = 'ok'
        except sqlite3.Error:
            self.health['codex'] = 'Codex 任务库暂时读不了'

    def scan_claude(self):
        alive = set()   # 进程还在的会话（以前为了它把整个文件夹再读一遍、再解析一遍，每 2 秒两遍；现在一遍里顺便记下）
        for p in (HOME / '.claude/sessions').glob('*.json'):
            if not p.stem.isdigit():
                continue   # 只读进程元数据，不碰 .key 等凭据文件
            try:
                meta = json.loads(p.read_text())
                os.kill(int(meta['pid']), 0)
                sid = meta['sessionId']
                alive.add(sid)
                title = clean_title(meta.get('name'), meta.get('cwd', ''))
                self.tasks.setdefault('claude:' + sid, {'app': 'claude', 'id': sid, 'title': title,
                                                        'status': 'idle', 'updated': 0})
                slug = re.sub(r'[^a-zA-Z0-9]', '-', meta.get('cwd', ''))
                path = HOME / '.claude/projects' / slug / (sid + '.jsonl')
                if path.exists():
                    self.watch_file('claude', sid, None, path)
            except (OSError, ValueError, KeyError):
                continue
        # 进程已退出的 Claude 会话标成已关闭
        with LOCK:
            for t in self.tasks.values():
                if t['app'] == 'claude' and t['id'] not in alive and t['status'] != 'closed':
                    t['status'], t['doing'] = 'closed', None
        self.health['claude'] = 'ok'

    def scan_spool(self):
        for p in sorted((ROOT / 'spool').glob('*.json'))[:300]:
            try:
                self.hook(json.loads(p.read_text()))
                p.unlink()
            except (ValueError, OSError):
                continue

    def scan_gemini_tasks(self):
        if not AGY_DB.exists():
            return
        baseline = 'gemini-tasks' not in self.baseline_done
        try:
            with closing(sqlite3.connect(f'file:{AGY_DB}?mode=ro', uri=True, timeout=1)) as c:
                rows = c.execute(
                    "select conversation_id,title,preview,step_count,last_modified_time,status,killed,workspace_uris "
                    "from conversation_summaries where nesting_depth=0 "
                    "order by last_modified_time desc limit 12").fetchall()
        except sqlite3.Error:
            self.health['gemini'] = 'agy 任务库暂时读不了'
            return
        for cid, title, preview, steps, modified, status, killed, uris in rows:
            stamp = parse_time(modified) or 0
            if time.time() - stamp > 86400 * 2:
                continue
            st = ('interrupted' if killed else 'running' if 'RUNNING' in (status or '')
                  else 'completed' if 'IDLE' in (status or '') else 'idle')
            # 很多对话的第一句都一样（「请阅读 任务.md」），用工作文件夹名区分
            folder = ''
            try:
                folder = Path(unquote(urlsplit(json.loads(uris)[0]).path)).name
            except (ValueError, IndexError, TypeError):
                pass
            label = title or short(preview, 40)
            label = f'{folder}：{label}' if folder else label
            self.transition('gemini', cid, st, clean_title(label, '', 'agy 对话'),
                            stamp, baseline, doing=f'已走 {steps} 步' if st == 'running' else None,
                            source='agy 对话库')
            with LOCK:
                self.tasks['gemini:' + cid]['steps'] = steps
        self.baseline_done.add('gemini-tasks')

    def grok_blob(self, suffix):
        return self.grok_blobs(suffix)[suffix]

    def grok_blobs(self, *suffixes):
        """Grok Bot 的本地缓存文件名是 base32 编码的键名。几个键一次找齐（以前每个键把文件夹整个过一遍）；
        返回 {后缀: (内容, 修改时间)}，找不到 / 读不了的是 (None, 0)。"""
        folder = GROK_DIR / 'sand-client-persistence'
        out = {}
        for f in folder.glob('*.blob'):
            if len(out) == len(suffixes):
                break
            s = f.stem.upper()
            try:
                name = base64.b32decode(s + '=' * (-len(s) % 8)).decode()
            except (ValueError, UnicodeDecodeError):
                continue
            suffix = next((x for x in suffixes if x not in out and name.endswith(x)), None)
            if suffix and '.account.' in name:
                try:
                    out[suffix] = (json.loads(f.read_text()), f.stat().st_mtime)
                except (OSError, ValueError):
                    out[suffix] = (None, 0)
        return {x: out.get(x, (None, 0)) for x in suffixes}

    def scan_grok(self):
        if not GROK_DIR.exists():
            return
        baseline = 'grok' not in self.baseline_done
        blobs = self.grok_blobs('.weekly-usage.cache', '.roster.last-roster')
        usage, _ = blobs['.weekly-usage.cache']
        reading = ((usage or {}).get('value') or {}).get('reading') or {}
        u = reading.get('usage') or {}
        if u.get('percentUsed') is not None:
            extra = {}
            if u.get('prepaidBalanceCents') is not None:
                extra['balance'] = f'预付余额 ${u["prepaidBalanceCents"] / 100:.2f}'
            if u.get('unifiedPlanName'):
                extra['plan'] = u['unifiedPlanName']
            self.set_quota('grok', [{'name': 'weekly', 'label': '本周', 'minutes': 10080,
                                     'used': round(float(u['percentUsed']), 1),
                                     'resets': parse_time(u.get('nextResetMs'))}],
                           parse_time(reading.get('readAtMs')) or 0, 'Grok Bot 本地缓存',
                           extra, baseline=baseline)
        roster, _ = blobs['.roster.last-roster']
        for r in ((roster or {}).get('value') or {}).get('rows') or []:
            if r.get('isHiddenFromSidebar') or r.get('isRemovedFromSidebar'):
                continue
            stamp = parse_time(r.get('lastActivityAt') or r.get('updatedAt')) or 0
            st = ('waiting' if r.get('awaitingUserResponse') else
                  'completed' if r.get('hasUnread') or r.get('unreadCount') else 'idle')
            last = r.get('lastEntry') or {}
            doing = short(last.get('text'), 40) if last.get('kind') == 'text' else None
            self.transition('grok', r.get('id', ''), st, r.get('name') or 'Grok bot', stamp, baseline,
                            doing=doing, source='Grok Bot 本地缓存')
        running = False
        for f in (GROK_DIR / 'dune-reliability/sessions').glob('*.running.json'):
            try:
                running = time.time() - json.loads(f.read_text()).get('heartbeatAtMs', 0) / 1000 < 600
            except (OSError, ValueError):
                pass
        self.health['grok'] = 'ok' if running else 'Grok Bot 没开，数据是上次打开时的'
        self.baseline_done.add('grok')
