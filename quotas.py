"""Volvox 后台 · 各家额度探测（Gemini / Claude / Codex / 豆包 / Grok Build / ChatCut / Google Flow）。

2026-12-07 结构整理时从 monitor.py 原样搬出来，逻辑一行没改：
- 顶层的常量和函数（GEMINI_EVERY、grokbuild_usage、parse_cn_reset ……）monitor.py 照旧 import 回去；
- Monitor 的探测方法放在 QuotaProbes 里，Monitor 继承它，self.poll_xxx() 的用法不变。
方法里用到的 self.set_quota / self.health / self.baseline_done 等都还在 Monitor 本体上。
"""
from datetime import datetime
import json
import os
import re
import select
import subprocess
import time

import agents as _agents
import connect
import taskgraph
import voice

# 界面上标成「默认」的，就是 Volvox 没选时真正会用的那个（agents.py 写明的；不是官方推荐的那个）
_PIN_CODEX = _agents.AGENTS['codex'].get('default_model') if _agents.AGENTS['codex'].get('pin_defaults') else ''
from monbase import HOME, ROOT, LOCK, short, parse_time

GEMINI_EVERY = 600           # agy /usage 每 10 分钟查一次
CODEX_EVERY = 600            # Codex 账号接口（额度 + 重置卡）每 10 分钟查一次
CLAUDE_EVERY = 600           # Claude 用量接口（含 Fable 等按模型的周额度）每 10 分钟查一次
CHATCUT_EVERY = 900          # ChatCut 积分每 15 分钟查一次
FLOW_MONTHLY = 1000          # Google AI Pro：Flow 每月 1000 积分（另每天送 50，不累积）
GOOGLE_FILE = ROOT / 'google.json'
GOOGLE_DEBUG = ROOT / 'google-debug.json'
GROK_BUILD_SESSIONS = HOME / '.grok/sessions'   # Grok Build（xAI 命令行）每段对话的 usage.json


def grokbuild_usage():
    """Grok Build 今天 / 近 7 天用了多少 token、名义成本多少（它的订阅剩余额度命令行读不到）"""
    out = {'today': 0, 'week': 0, 'cost_week': 0.0, 'sessions_week': 0}
    if not GROK_BUILD_SESSIONS.is_dir():
        return None
    now = time.time(); day0 = datetime.now().replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
    for f in list(GROK_BUILD_SESSIONS.glob('*/*/usage.json'))[:3000]:
        try:
            if now - f.stat().st_mtime > 8 * 86400:
                continue
            u = json.loads(f.read_text())
        except (OSError, ValueError):
            continue
        for tr in u.get('turns') or []:
            try:
                t = datetime.fromisoformat(str(tr.get('endedAt')).replace('Z', '+00:00')).timestamp()
            except ValueError:
                continue
            if now - t > 7 * 86400:
                continue
            n = int(tr.get('totalTokens') or (tr.get('inputTokens') or 0) + (tr.get('outputTokens') or 0))
            out['week'] += n
            out['cost_week'] += (tr.get('costUsdTicks') or 0) / 1e10
            if t >= day0:
                out['today'] += n
        out['sessions_week'] += 1
    out['cost_week'] = round(out['cost_week'], 2)
    return out


def parse_cn_reset(text):
    """「22:11」→ 下一个 22:11；「12月2日12:11」→ 那一刻（已过就算明年）。"""
    text = str(text or '')
    now = datetime.now()
    m = re.search(r'(\d{1,2})月(\d{1,2})日\s*(\d{1,2}):(\d{2})', text)
    try:
        if m:
            t = datetime(now.year, *map(int, m.groups()))
            if t.timestamp() < time.time() - 86400:
                t = t.replace(year=now.year + 1)
            return t.timestamp()
        m = re.search(r'(\d{1,2}):(\d{2})', text)
        if m:
            t = now.replace(hour=int(m.group(1)), minute=int(m.group(2)), second=0, microsecond=0)
            return t.timestamp() + (86400 if t < now else 0)
    except ValueError:
        pass
    return None


def gemini_blocks_from_snippets(snippets):
    """把「上一行 ¦ 本行 ¦ 下一行」样本按顺序摊平，再按标题分块读「已使用 N%」和「重置时间」。
    重复出现的行不影响：每块只取第一次读到的值，同名标题不重复开块。"""
    blocks, cur = [], None
    for s in snippets:
        for line in str(s).split(' ¦ '):
            line = line.strip()
            if re.match(r'^(当前用量|Current usage)', line, re.I):
                label = '5 小时'
            elif re.match(r'^(每周限额|Weekly limit)', line, re.I):
                label = '本周'
            else:
                label = None
            if label:
                if not cur or cur['label'] != label:
                    cur = next((b for b in blocks if b['label'] == label), None)
                    if not cur:
                        cur = {'label': label, 'used': None, 'resets': None}
                        blocks.append(cur)
                continue
            if not cur:
                continue
            m = re.search(r'已使用\s*(\d{1,3}(?:\.\d+)?)\s*%|(\d{1,3}(?:\.\d+)?)\s*%\s*used', line, re.I)
            if m and cur['used'] is None:
                cur['used'] = float(m.group(1) or m.group(2))
            m = re.search(r'重置时间[：:]\s*(.+)$', line)
            if m and cur['resets'] is None:
                cur['resets'] = parse_cn_reset(m.group(1))
    return [b for b in blocks if b['used'] is not None and 0 <= b['used'] <= 100]


class QuotaProbes:
    """Monitor 的额度探测部分（混入类，单独用不了：要靠 Monitor 本体的状态和 set_quota）"""

    def poll_gemini_quota(self, force=False):
        """调用 agy 自带的 /usage（不消耗 token），解析成额度窗口。"""
        if not force and time.time() < self.gemini_next:
            return
        if not self.gemini_lock.acquire(blocking=False):
            return
        try:
            self.gemini_next = time.time() + GEMINI_EVERY
            agy = (connect.which('agy') or None)
            if not agy:
                self.health['gemini'] = '没找到 agy 命令'
                return
            out = subprocess.run([agy, '-p', '/usage', '--output-format', 'json'],
                                 capture_output=True, text=True, timeout=90,
                                 cwd=str(ROOT), stdin=subprocess.DEVNULL)
            data = json.loads(out.stdout)
            groups = (((data.get('command') or {}).get('data') or {}).get('groups')) or []
            windows = []
            for g in groups:
                gname = 'Gemini 模型' if 'gemini' in g.get('name', '').lower() else 'Claude/GPT 模型'
                for b in g.get('buckets') or []:
                    frac = b.get('remaining_fraction')
                    if frac is None:
                        continue
                    weekly = b.get('window') == 'weekly'
                    resets = parse_time(b.get('reset_time'))
                    windows.append({'name': b.get('id', ''), 'label': gname + (' · 本周' if weekly else ' · 5 小时'),
                                    'minutes': 10080 if weekly else 300,
                                    'used': round((1 - float(frac)) * 100, 1),
                                    'resets': resets if resets and resets > 86400 else None})
            baseline = 'gemini-quota' not in self.baseline_done
            self.set_quota('gemini', windows, time.time(), 'agy /usage', baseline=baseline)
            self.baseline_done.add('gemini-quota')
            self.health['gemini'] = 'ok' if windows else 'agy /usage 没返回额度'
            connect.gemini_note(bool(windows), '' if windows else 'agy 能跑，但没返回额度（多半是没登录）')   # 登没登录就看这一问问不问得通
        except (subprocess.SubprocessError, ValueError, OSError) as e:
            self.health['gemini'] = 'agy /usage 调用失败：' + short(str(e), 60)
            connect.gemini_note(False, '没问通 agy：' + short(str(e), 60), unknown=True)
        finally:
            self.gemini_lock.release()

    def models(self):
        """派活时能选的模型：Codex 问 app-server（model/list），Gemini 问 agy models；缓存 1 小时"""
        c = getattr(self, '_models', None)
        if c and time.time() - c['t'] < 3600:
            return c['data']
        data = {'codex': [], 'gemini': []}
        codex = (connect.which('codex') or None)
        if codex:
            p = None
            try:
                p = subprocess.Popen([codex, 'app-server'], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL, text=True, cwd=str(ROOT))
                for m in ({'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'clientInfo': {'name': 'workbench', 'version': '1'}}},
                          {'jsonrpc': '2.0', 'method': 'initialized', 'params': {}},
                          {'jsonrpc': '2.0', 'id': 2, 'method': 'model/list', 'params': {}}):
                    p.stdin.write(json.dumps(m) + '\n')
                p.stdin.flush()
                end = time.time() + 25
                while time.time() < end:
                    r, _, _ = select.select([p.stdout], [], [], 1)
                    if not r:
                        continue
                    line = p.stdout.readline()
                    if not line:
                        break
                    try:
                        m = json.loads(line)
                    except ValueError:
                        continue
                    if m.get('id') == 2:
                        for d in (m.get('result') or {}).get('data') or []:
                            if d.get('hidden'):
                                continue
                            data['codex'].append({'id': d.get('id'), 'name': d.get('displayName') or d.get('id'), 'desc': d.get('description') or '',
                                                  'efforts': [e.get('reasoningEffort') for e in d.get('supportedReasoningEfforts') or [] if e.get('reasoningEffort')],
                                                  'default': d.get('id') == _PIN_CODEX if _PIN_CODEX else bool(d.get('isDefault')), 'legacy': bool(re.search(r'Legacy|Previous', d.get('description') or ''))})
                        break
            except OSError:
                pass
            finally:
                if p:
                    p.kill()
        agy = (connect.which('agy') or None)
        if agy:
            try:
                out = subprocess.run([agy, 'models'], capture_output=True, text=True, timeout=40).stdout
                for ln in out.splitlines():
                    if '\t' in ln:
                        mid, name = ln.split('\t', 1)
                        data['gemini'].append({'id': mid.strip(), 'name': name.strip()})
            except (subprocess.TimeoutExpired, OSError):
                pass
        if data['codex'] or data['gemini']:
            self._models = {'t': time.time(), 'data': data}
        return data

    def poll_claude_account(self, force=False):
        """用本机 Claude Code 的登录凭证（钥匙串）问用量接口：5 小时、本周、按模型的周额度（Fable…）。只读，不花额度。"""
        if not force and time.time() < getattr(self, 'claude_next', 0):
            return
        self.claude_next = time.time() + CLAUDE_EVERY
        import urllib.request, urllib.error
        try:
            raw = subprocess.run(['/usr/bin/security', 'find-generic-password', '-s', 'Claude Code-credentials', '-w'],
                                 capture_output=True, text=True, timeout=10).stdout
            o = (json.loads(raw or '{}').get('claudeAiOauth') or {})
        except (subprocess.TimeoutExpired, OSError, ValueError):
            self.health['claude-account'] = '读不到 Claude Code 的登录凭证'
            return
        if not o.get('accessToken') or (o.get('expiresAt') or 0) / 1000 < time.time() + 30:
            self.health['claude-account'] = 'Claude 登录凭证过期了（开一次 Claude Code 会自动续上）'
            return
        req = urllib.request.Request('https://api.anthropic.com/api/oauth/usage', headers={
            'Authorization': 'Bearer ' + o['accessToken'], 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'claude-code/2.1'})
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                b = json.loads(r.read())
        except (urllib.error.URLError, OSError, ValueError) as e:
            self.health['claude-account'] = 'Claude 用量接口出错：' + short(str(e), 60)
            return
        windows, scoped = [], []
        for lim in b.get('limits') or []:
            kind = lim.get('kind')
            used = lim.get('percent_precise', lim.get('percent'))
            if used is None:
                continue
            if kind == 'session':
                w = {'name': 'five_hour', 'label': '5 小时', 'minutes': 300}
            elif kind == 'weekly_all':
                w = {'name': 'seven_day', 'label': '本周', 'minutes': 10080}
            elif kind == 'weekly_scoped':
                model = (((lim.get('scope') or {}).get('model') or {}).get('display_name') or '某模型')
                w = {'name': 'seven_day_' + re.sub(r'\W+', '_', model.lower()), 'label': model + ' · 本周', 'minutes': 10080, 'model': model}
            else:
                continue
            w.update(used=float(used), resets=parse_time(lim.get('resets_at')))
            windows.append(w)
            if kind == 'weekly_scoped':
                scoped.append(w)
        extra = {'plan': o.get('subscriptionType') or ''}
        for sh in b.get('weekly_scoped_shares') or []:
            i = sh.get('limit_index')
            lims = b.get('limits') or []
            if isinstance(i, int) and i < len(lims) and lims[i].get('kind') == 'weekly_scoped':
                model = (((lims[i].get('scope') or {}).get('model') or {}).get('display_name') or '')
                extra['share'] = f'{model} 已占本周总额度 {sh.get("used_percent_of_weekly")}%（最多 {sh.get("allowance_percent_of_weekly")}%）'
        self.claude_scoped = scoped
        self.health['claude-account'] = 'ok'
        if windows:
            self.set_quota('claude', windows, time.time(), 'Claude 用量接口', extra)

    def poll_codex_account(self, force=False):
        """问 Codex app-server 要实时额度和重置卡（account/rateLimits/read），不消耗额度。"""
        if not force and time.time() < self.codex_next:
            return
        self.codex_next = time.time() + CODEX_EVERY
        codex = (connect.which('codex') or None)
        if not codex:
            return
        p = None
        try:
            p = subprocess.Popen([codex, 'app-server'], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.DEVNULL, text=True, cwd=str(ROOT))
            for msg in ({'id': 1, 'method': 'initialize', 'params': {'clientInfo': {
                            'name': 'agent-panel', 'title': 'Agent 面板', 'version': '1.0'}}},
                        {'method': 'initialized'},
                        {'id': 2, 'method': 'account/rateLimits/read', 'params': {}}):
                p.stdin.write(json.dumps(msg) + '\n')
            p.stdin.flush()
            result, deadline = None, time.time() + 40
            while time.time() < deadline:
                r, _, _ = select.select([p.stdout], [], [], 1)
                if not r:
                    continue
                line = p.stdout.readline()
                if not line:
                    break
                try:
                    m = json.loads(line)
                except ValueError:
                    continue
                if m.get('id') == 2:
                    result = m.get('result')
                    break
            if not result:
                self.health['codex-account'] = 'Codex 账号接口没回应'
                return
            rl, windows = result.get('rateLimits') or {}, []
            for k in ('primary', 'secondary'):
                w = rl.get(k) or {}
                if w.get('usedPercent') is None:
                    continue
                mins = w.get('windowDurationMins')
                label = '本周' if mins and mins >= 10080 else (f'{round(mins / 60)} 小时' if mins else k)
                windows.append({'name': k, 'label': label, 'minutes': mins, 'used': float(w['usedPercent']),
                                'resets': parse_time(w.get('resetsAt'))})
            extra = {}
            rc = result.get('rateLimitResetCredits') or {}
            count = rc.get('availableCount')
            if count is not None:
                avail = [c for c in rc.get('credits') or [] if c.get('status') == 'available']
                exp = sorted(c['expiresAt'] for c in avail if c.get('expiresAt'))
                text = f'重置卡 {count} 张'
                if exp:
                    text += '（最早 ' + datetime.fromtimestamp(exp[0]).strftime('%m月%d日') + ' 到期）'
                extra['reset_cards'] = text
                extra['reset_count'] = str(count)
            if rl.get('planType'):
                extra['plan'] = str(rl['planType']).capitalize()
            baseline = 'codex-account' not in self.baseline_done
            self.set_quota('codex', windows, time.time(), 'Codex 账号接口', extra, baseline=baseline)
            self.baseline_done.add('codex-account')
            self.health['codex-account'] = 'ok'
        except (OSError, ValueError, subprocess.SubprocessError) as e:
            self.health['codex-account'] = 'Codex 账号接口出错：' + short(str(e), 60)
        finally:
            if p:
                p.kill()
                p.wait(timeout=5)

    def poll_doubao(self, force=False):
        """豆包语音（Volvox 的四个角色声音）还剩多少字：用 speech-cli 的登录状态查资源包，半小时一次。
        登录过期查不到时，用「上次查到的余量 − 之后本机合成的字数」估算，并提醒重新登录。"""
        if not force and time.time() < getattr(self, 'doubao_next', 0):
            return
        self.doubao_next = time.time() + 30 * 60
        cfg = voice.load()
        cli = voice._speech_cli()
        if not cfg.get('volc_key') or not cli:
            return
        last_file = ROOT / 'doubao-quota.json'
        try:
            last = json.loads(last_file.read_text())
        except (OSError, ValueError):
            last = {}
        def amount(s):   # 「2 万字数」「0.0881 万字数」「5000 字数」→ 字数
            m = re.search(r'([\d.]+)\s*(万|亿)?', str(s or ''))
            return float(m.group(1)) * {'万': 1e4, '亿': 1e8}.get(m.group(2), 1) if m else 0.0
        env = dict(os.environ, PATH=os.pathsep.join([str(HOME / '.npm-global/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', os.environ.get('PATH', '')]))
        packs, err = None, ''
        try:
            p = subprocess.run([cli, 'saas', 'resource-packs', 'status', '--resource-id', 'volc.seedtts3.default',
                                '--type', 'prepaid', '--state', 'active', '--page-size', '100', '--timeout', '30s'],
                               capture_output=True, text=True, timeout=60, env=env)
            d = json.loads(p.stdout or '{}')
            if d.get('status') == 'ok':
                packs = (d.get('result') or {}).get('Packs') or []
            else:
                err = (p.stdout + p.stderr).strip()[-200:]
        except (OSError, ValueError, subprocess.SubprocessError) as e:
            err = str(e)
        login_hint = ''
        if packs is not None:
            total = sum(amount(x.get('PurchasedAmount')) for x in packs)
            used = sum(amount(x.get('CurrentUsage')) for x in packs)
            exp = [parse_time(x.get('Expires')) for x in packs if x.get('Expires') not in (None, '', '-')]
            names = ['免费试用包' if str(x.get('Code', '')).startswith('Free') else (x.get('ResourceDisplay') or '字数包') for x in packs]
            last = {'total': total, 'used': used, 'expires': min([e for e in exp if e] or [0]) or None,
                    'plan': '、'.join(dict.fromkeys(names)), 't': time.time()}
            voice.usage_since(reset=True)
            try:
                last_file.write_text(json.dumps(last, ensure_ascii=False))
            except OSError:
                pass
            estimate = False
            self.health['doubao'] = 'ok'
        elif last.get('total') is not None:
            last = dict(last, used=min(last['total'], last['used'] + voice.usage_since()))
            estimate = True
            login_hint = '查不到真实余量（登录过期？）：在终端运行 ' + str(cli).replace(str(HOME), '~') + ' auth login'   # 写全路径：它常装在不在 PATH 里的 ~/.npm-global/bin
            self.health['doubao'] = login_hint
        else:
            self.health['doubao'] = '豆包语音余量读不到：' + short(err or '没有资源包', 80)
            return
        total, used = last['total'], last['used']
        left = max(0.0, total - used)
        pct_used = 100.0 if total <= 0 else max(0.0, min(100.0, used / total * 100))
        wan = lambda n: f'{n / 1e4:.2f}'.rstrip('0').rstrip('.') + ' 万字' if n >= 1e4 else f'{int(n)} 字'
        extra = {'balance': f'剩 {wan(left)} / 共 {wan(total)}', 'available_value': str(int(left)), 'total_value': str(int(total)),
                 'plan': last.get('plan') or '字数包'}
        if estimate:
            extra['estimate'] = '1'
            extra['login'] = login_hint
        baseline = 'doubao' not in self.baseline_done
        self.set_quota('doubao', [{'name': 'chars', 'label': '字数', 'minutes': None, 'used': round(pct_used, 1),
                                   'resets': last.get('expires')}],
                       time.time(), '豆包语音资源包' + ('（估算）' if estimate else ''), extra, baseline=baseline)
        self.baseline_done.add('doubao')

    def poll_grokbuild_quota(self, force=False):
        """Grok Build 的订阅额度：命令行没有直接读的办法（grok usage 说要在界面里用 /usage），
        所以在一个虚拟终端里打开 grok、输入 /usage、把弹出的额度框读下来再关掉。不调用模型、不花额度。"""
        if not force and time.time() < getattr(self, 'grokb_next', 0):
            return
        self.grokb_next = time.time() + 20 * 60
        exe = connect.which('grok')
        if not exe or 'cmux.app' in exe or not (HOME / '.grok/auth.json').exists():
            return
        import pty, fcntl, termios, struct, signal as sig
        probe = ROOT / 'grok-probe'   # 固定在这个文件夹里开，读额度留下的空会话都在这一处
        probe.mkdir(exist_ok=True)
        pid, fd = pty.fork()
        if pid == 0:
            # 子进程：不管 chdir / exec 哪步失败都必须在这里直接退出；不然异常往上抛，子进程会回到后台的循环里，
            # 变成第二个一起跑的后台（两个进程同时写数据文件）
            try:
                try:
                    os.setsid()
                except OSError:
                    pass
                os.chdir(str(probe))
                os.environ['TERM'] = 'xterm-256color'
                os.execv(exe, [exe])
            finally:
                os._exit(127)
        buf, early = b'', None
        try:
            fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 120, 0, 0))
            def pump(sec, until=None):
                nonlocal buf
                end = time.time() + sec
                while time.time() < end:
                    r, _, _ = select.select([fd], [], [], 0.3)
                    if r:
                        try:
                            chunk = os.read(fd, 65536)
                        except OSError:
                            return
                        if not chunk:
                            return   # grok 已经退出：macOS 上读到 b'' 而不是报错，不 return 会在这里空转满 sec 秒
                        buf += chunk
                    if until and until in buf:
                        return
            pump(15, b'\xe2\x9d\xaf')   # 等输入框的 ❯ 出来
            os.write(fd, b'/usage'); pump(1.5); os.write(fd, b'\r'); pump(12, b'Resets')
            pump(1.5)
        except OSError as e:
            # grok 启动就崩 / 已经退出时往终端里写会报 Input/output error：记一笔健康提示，下面照常收尾，不让异常打死额度线程
            early = 'Grok Build 读额度时 grok 提前退出了：' + short(str(e), 60)
        finally:
            # 关掉：先请它退出，同时把它最后的输出读掉（不读的话它会卡在往终端里写、退不出去）；3 秒不退就强制结束
            def signal_all(signum):
                for g in (lambda: os.killpg(pid, signum), lambda: os.kill(pid, signum)):
                    try:
                        g(); return
                    except OSError:
                        continue
            signal_all(sig.SIGTERM)
            done, end = False, time.time() + 3
            while time.time() < end and not done:
                try:
                    r, _, _ = select.select([fd], [], [], 0.2)
                    if r:
                        os.read(fd, 65536)
                except OSError:
                    pass
                try:
                    done = os.waitpid(pid, os.WNOHANG)[0] == pid
                except ChildProcessError:
                    done = True
            try:
                os.close(fd)
            except OSError:
                pass
            if not done:
                signal_all(sig.SIGKILL)
                try:
                    os.waitpid(pid, 0)
                except ChildProcessError:
                    pass
        # 每读一次额度 grok 都会在 grok-probe 里留一个空会话（以前攒了 300 多个，任务面板每轮都要 stat 一遍）：
        # 删掉之前几次留下的、确认是空的那些（这次刚开的还在收尾，下次再删）。判断条件见 taskgraph.grokb_prune_probe
        try:
            taskgraph.grokb_prune_probe(probe)
        except Exception:
            pass
        text = re.sub(rb'\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>78]', b' ', buf).decode('utf-8', 'replace')
        m = re.search(r'(Weekly|Daily|Monthly|\d+-hour)\s+limit\s*\(([^)]+)\)[\s\S]{0,400}?(\d+(?:\.\d+)?)%[\s\S]{0,200}?Resets:\s*([A-Z][a-z]+ \d{1,2}, \d{1,2}:\d{2})', text)
        if not m:
            self.health['grokbuild'] = early or 'Grok Build 的 /usage 没读出额度（界面可能改了）'
            return
        kind, plan, pct, when = m.group(1), m.group(2).strip(), float(m.group(3)), m.group(4)
        resets = None
        now = datetime.now()
        try:
            dt = datetime.strptime(f'{when} {now.year}', '%B %d, %H:%M %Y')
            if dt.timestamp() < now.timestamp() - 86400:
                dt = dt.replace(year=now.year + 1)
            resets = dt.timestamp()
        except ValueError:
            pass
        mins = {'Weekly': 10080, 'Daily': 1440, 'Monthly': 43200}.get(kind) or (int(kind.split('-')[0]) * 60 if kind.endswith('-hour') else None)
        label = {'Weekly': '本周', 'Daily': '今天', 'Monthly': '本月'}.get(kind) or kind
        extra = {'plan': plan}
        c = re.search(r'Credits:\s*\$([\d.,]+)', text)
        if c:
            extra['balance'] = f'xAI 储值 ${c.group(1)}'
        self.set_quota('grokbuild', [{'name': kind.lower(), 'label': label, 'minutes': mins, 'used': pct, 'resets': resets}],
                       time.time(), 'grok /usage', extra)
        self.health['grokbuild'] = 'ok'

    def poll_chatcut(self, force=False):
        """通过本机的 ChatCut MCP 调 read_billing，读剩余积分。"""
        if not force and time.time() < self.chatcut_next:
            return
        self.chatcut_next = time.time() + CHATCUT_EVERY
        launcher = HOME / 'Library/Application Support/ChatCut/chatcut-mcp'
        if not launcher.exists():
            return
        p = None
        try:
            p = subprocess.Popen([str(launcher)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.DEVNULL, text=True, cwd=str(ROOT))
            send = lambda o: (p.stdin.write(json.dumps(o) + '\n'), p.stdin.flush())
            send({'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {
                'protocolVersion': '2025-06-18', 'capabilities': {},
                'clientInfo': {'name': 'agent-panel', 'version': '1.0'}}})
            data, deadline = None, time.time() + 60
            while time.time() < deadline:
                r, _, _ = select.select([p.stdout], [], [], 1)
                if not r:
                    continue
                line = p.stdout.readline()
                if not line:
                    break
                try:
                    m = json.loads(line)
                except ValueError:
                    continue
                if m.get('id') == 1:
                    send({'jsonrpc': '2.0', 'method': 'notifications/initialized'})
                    send({'jsonrpc': '2.0', 'id': 2, 'method': 'tools/call',
                          'params': {'name': 'read_billing', 'arguments': {}}})
                elif m.get('id') == 2:
                    for c in (m.get('result') or {}).get('content') or []:
                        if c.get('type') == 'text' and c['text'].lstrip().startswith('{'):
                            data = json.loads(c['text'])
                            break
                    break
            if not data or data.get('availableCredits') is None:
                self.health['chatcut'] = 'ChatCut 没返回积分（要先在 ChatCut 里登录）'
                return
            avail = float(data['availableCredits'])
            ms = data.get('membership') or {}
            m = re.search(r'(\d+)\s*Credits', ms.get('name', ''))
            allowance = float(m.group(1)) if m else None
            used = max(0.0, min(100.0, (allowance - avail) / allowance * 100)) if allowance else 0.0
            extra = {'balance': f'剩余 {avail:g} 积分' + (f' / 每月 {allowance:g}' if allowance else '')}
            plan = re.match(r'\s*([A-Za-z]+)', ms.get('name', ''))
            if plan:
                extra['plan'] = plan.group(1)
            week = ((data.get('spending') or {}).get('last7Days') or {}).get('totalCredits')
            if week is not None:
                extra['week_spend'] = f'近 7 天花了 {week:g} 积分'
                extra['week_spend_value'] = str(week)          # 数字，给「约够几天」用
            extra['available_value'] = str(avail)
            if allowance:
                extra['allowance_value'] = str(allowance)
            baseline = 'chatcut' not in self.baseline_done
            self.set_quota('chatcut', [{'name': 'monthly', 'label': '本月积分', 'minutes': None,
                                        'used': round(used, 1), 'resets': parse_time(ms.get('currentPeriodEnd'))}],
                           time.time(), 'ChatCut 账户', extra, baseline=baseline)
            self.baseline_done.add('chatcut')
            self.health['chatcut'] = 'ok'
        except (OSError, ValueError, subprocess.SubprocessError) as e:
            self.health['chatcut'] = 'ChatCut 读取出错：' + short(str(e), 60)
        finally:
            if p:
                p.kill()
                p.wait(timeout=5)

    # ---- Google（Flow 积分 / Gemini 用量）：由 Chrome 扩展在你打开页面时推过来
    def load_google(self):
        try:
            self.google = json.loads(GOOGLE_FILE.read_text())
        except (OSError, ValueError):
            self.google = {}
        self.rebuild_google(baseline=True)

    def receive_google(self, data):
        site = data.get('site')
        if site not in ('flow', 'gemini'):
            return False
        stamp = float(data.get('time') or time.time())
        snippets = [str(s)[:240] for s in (data.get('snippets') or [])][:30]
        fields = [f for f in (data.get('json') or []) if isinstance(f, list) and len(f) == 2][:30]
        self.google_digits = [str(s)[:60] for s in (data.get('digits') or [])][:40]
        self.google_url = str(data.get('url', ''))[:120]
        entry = {'time': stamp, 'url': self.google_url}
        if site == 'flow':
            credits = data.get('credits')
            if credits is None:   # 页面文字没找到就看页面收到的 JSON 字段
                for path, val in fields:
                    if isinstance(val, (int, float)) and re.search(r'credits?$', str(path), re.I):
                        credits = val
                        break
            if credits is None:   # 再从页面文字里找「820 AI credits / 积分 820」
                for s in snippets:
                    if re.search(r'每天|每月|per (day|month)|/月', s, re.I) or re.search(r'[-+−]\s?\d', s):
                        continue   # 套餐介绍「每天 50 个点数」、扣点记录「-20 点数」都不是余额
                    m = (re.search(r'(\d[\d,]*)\s*(?:个\s*)?(?:Google\s*Flow\s*)?(?:AI\s*)?(?:credits?|积分|点数)', s, re.I)
                         or re.search(r'(?:credits?|积分|点数)[^\d]{0,8}(\d[\d,]*)', s, re.I))
                    if m:
                        credits = float(m.group(1).replace(',', ''))
                        break
            if credits is None:
                return self.save_google_debug(site, snippets, fields, False)
            entry['credits'] = float(credits)
            # 活动记录页还有「今天还剩 N 个」和「AI 点数」；头像菜单没有这两项时沿用上次的（今日赠送只沿用当天的）
            prev = self.google.get('flow') or {}
            for key in ('dailyLeft', 'aiCredits'):
                if isinstance(data.get(key), (int, float)):
                    entry[key] = float(data[key])
                elif key in prev and not (key == 'dailyLeft' and
                                          datetime.fromtimestamp(prev.get('time', 0)).date() != datetime.now().date()):
                    entry[key] = prev[key]
            if 'resets' in prev:
                entry['resets'] = prev['resets']
            for s in snippets:   # 「重置时间：12月25日14:26」
                m = re.search(r'重置时间[：:]\s*(\d{1,2})月(\d{1,2})日\s*(\d{1,2}):(\d{2})', s)
                if m:
                    now = datetime.now()
                    try:
                        t = datetime(now.year, *map(int, m.groups()))
                        if t.timestamp() < time.time() - 86400:
                            t = t.replace(year=now.year + 1)
                        entry['resets'] = t.timestamp()
                    except ValueError:
                        pass
                    break
        elif not data.get('geminiWindows') and gemini_blocks_from_snippets(snippets):
            # 旧版扩展只发原始文字：后台自己按「当前用量 / 每周限额」标题分块读
            entry['windows'] = gemini_blocks_from_snippets(snippets)
        elif isinstance(data.get('geminiWindows'), list) and data['geminiWindows']:
            entry['windows'] = []
            for w in data['geminiWindows'][:4]:
                try:
                    used = float(w.get('used'))
                except (TypeError, ValueError):
                    continue
                if 0 <= used <= 100:
                    entry['windows'].append({'label': '本周' if w.get('label') == '本周' else '5 小时',
                                             'used': used, 'resets': parse_cn_reset(w.get('reset'))})
            if not entry['windows']:
                return self.save_google_debug(site, snippets, fields, False)
        else:
            windows = {}
            for s in snippets:
                for m in re.finditer(r'(\d{1,3}(?:\.\d+)?)\s*%', s):
                    n = float(m.group(1))
                    if n > 100:
                        continue
                    remaining = bool(re.search(r'剩余|remaining|left|可用', s, re.I))
                    label = ('本周' if re.search(r'周|week', s, re.I) else
                             '5 小时' if re.search(r'5\s*(小时|hour|hr)', s, re.I) else
                             '今天' if re.search(r'天|day|daily', s, re.I) else
                             short(re.sub(r'[\d.%¦]+', ' ', s), 20))
                    reset = re.search(r'([^¦]{0,30}(?:重置|刷新|resets?|refresh)[^¦]{0,30})', s, re.I)
                    windows.setdefault(label, {'label': label, 'used': 100 - n if remaining else n,
                                               'note': reset.group(1).strip() if reset else None})
            if not windows:
                return self.save_google_debug(site, snippets, fields, False)
            entry['windows'] = list(windows.values())
        with LOCK:
            self.google[site] = entry
        try:
            GOOGLE_FILE.write_text(json.dumps(self.google, ensure_ascii=False))
        except OSError:
            pass
        self.rebuild_google()
        return self.save_google_debug(site, snippets, fields, True)

    def receive_google_manual(self, data):
        """面板上手动填的：Flow 剩余积分、Gemini 5 小时 / 本周已用百分比（填哪个更新哪个）。"""
        now, changed = time.time(), False

        def num(key, lo, hi):
            try:
                v = float(str(data.get(key, '')).replace(',', '').strip())
                return v if lo <= v <= hi else None
            except ValueError:
                return None
        credits = num('flow_credits', 0, 1_000_000)
        with LOCK:
            if credits is not None:
                self.google['flow'] = {'time': now, 'credits': credits, 'src': 'manual'}
                changed = True
            wins = [{'label': label, 'used': v} for label, v in
                    (('5 小时', num('gemini_5h', 0, 100)), ('本周', num('gemini_week', 0, 100))) if v is not None]
            if wins:
                old = {w['label']: w for w in (self.google.get('gemini') or {}).get('windows', [])}
                old.update({w['label']: w for w in wins})
                self.google['gemini'] = {'time': now, 'windows': list(old.values()), 'src': 'manual'}
                changed = True
        if changed:
            try:
                GOOGLE_FILE.write_text(json.dumps(self.google, ensure_ascii=False))
            except OSError:
                pass
            self.rebuild_google()
            self.health['google'] = 'ok'
        return changed

    def save_google_debug(self, site, snippets, fields, parsed):
        """把页面上额度附近的文字存一份在本机，方便以后调准解析。"""
        try:
            dbg = json.loads(GOOGLE_DEBUG.read_text()) if GOOGLE_DEBUG.exists() else {}
        except (OSError, ValueError):
            dbg = {}
        dbg[site] = {'time': time.time(), 'parsed': parsed, 'url': getattr(self, 'google_url', ''),
                     'snippets': snippets, 'json': fields, 'digits': getattr(self, 'google_digits', [])}
        try:
            GOOGLE_DEBUG.write_text(json.dumps(dbg, ensure_ascii=False, indent=1))
        except OSError:
            pass
        self.health['google'] = 'ok' if parsed else f'{site} 页面读到了，但没认出数字（已存样本待调）'
        return parsed

    def rebuild_google(self, baseline=False):
        g, windows, extra, stamps = self.google, [], {'plan': 'AI Pro'}, []
        if g.get('flow'):
            c = g['flow']['credits']
            windows.append({'name': 'flow', 'label': 'Flow 点数', 'minutes': None, 'resets': g['flow'].get('resets'),
                            'used': round(max(0.0, min(100.0, (FLOW_MONTHLY - c) / FLOW_MONTHLY * 100)), 1)})
            f = g['flow']
            if f.get('dailyLeft') is not None:
                windows.append({'name': 'flow-daily', 'label': '今日赠送点数', 'minutes': 1440, 'resets': None,
                                'used': round(max(0.0, min(100.0, (50 - f['dailyLeft']) / 50 * 100)), 1)})
            parts = [f'Flow 剩余 {c:g} 点数（每月 {FLOW_MONTHLY}）']
            if f.get('dailyLeft') is not None:
                parts.append(f'今日赠送还剩 {f["dailyLeft"]:g}/50')
            if f.get('aiCredits') is not None:
                parts.append(f'AI 点数 {f["aiCredits"]:g}')
            extra['balance'] = ' · '.join(parts)
            stamps.append(g['flow']['time'])
        if g.get('gemini'):
            notes = []
            for w in g['gemini']['windows']:
                windows.append({'name': 'gemini-' + w['label'], 'label': 'Gemini 网页 · ' + w['label'],
                                'minutes': 10080 if w['label'] == '本周' else 300,
                                'resets': w.get('resets'), 'used': round(w['used'], 1)})
                if w.get('note') and not w.get('resets'):
                    notes.append(w['note'])
            if notes:
                extra['week_spend'] = '；'.join(dict.fromkeys(notes))[:80]
            stamps.append(g['gemini']['time'])
        if windows:
            manual = any((g.get(k) or {}).get('src') == 'manual' for k in ('flow', 'gemini'))
            self.set_quota('google', windows, max(stamps), '你手动填的' if manual else 'Chrome 扩展', extra,
                           baseline=baseline)
