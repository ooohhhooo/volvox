"""各家 Agent 的命令行知识：一家一条记录。

派活（dispatch.py）、终端守护（agentterm.py）、接入向导（connect.py）都从这里取数据；
这里只放「数据」（命令怎么写、参数叫什么、文件在哪），怎么拼、什么时候用留在各自的文件里。
以后加一家：主要是在 AGENTS 里加一条（字段说明见 .volvox/reviews/修复记录-Agent目录表.md）。

只用 3.9 就有的写法（打包版跑在 /usr/bin/python3 上）；不 import 项目里别的模块（终端守护也要单独 import 它）。
"""
import json

PERMS = ('read', 'ask', 'edits', 'auto', 'full')   # 只看不改 / 每步问我 / 改文件不问 / 自动判断 / 全部放行

# 找可执行文件时额外看的目录（按这个顺序；从 App 里启动时 PATH 很短）。前四个也加进派活子进程的 PATH
BIN_DIRS = ['~/.local/bin', '~/.grok/bin', '/opt/homebrew/bin', '/usr/local/bin']
APP_BIN_DIRS = ['/Applications/cmux.app/Contents/Resources/bin', '/Applications/Antigravity.app/Contents/Resources/app/bin']   # 只用来找命令


def _shq(s):
    return "'" + s.replace("'", "'\\''") + "'"


def _allow(kind, names):
    return [x for n in names for x in ('--allow', f'{kind}({n})')]


# 删文件先问：Claude 的「ask」规则在自动档、改文件不问档里也会弹出来问
CLAUDE_ASK_DELETE = json.dumps({'permissions': {'ask': ['Bash(rm:*)', 'Bash(rmdir:*)', 'Bash(unlink:*)', 'Bash(/bin/rm:*)', 'Bash(/bin/rmdir:*)', 'Bash(xargs rm:*)', 'Bash(git rm:*)', 'Bash(git clean:*)', 'Bash(find:* -delete*)']}})
CLAUDE_FULL = json.dumps({'permissions': {'ask': json.loads(CLAUDE_ASK_DELETE)['permissions']['ask']}, 'skipDangerousModePermissionPrompt': True})
GEMINI_ASK_DELETE = json.dumps({'permissions': {'ask': ['command(rm)', 'command(rmdir)', 'command(unlink)', 'command(/bin/rm)', 'command(/bin/rmdir)', 'command(xargs rm)', 'command(git rm)', 'command(git clean)']}})

# 派活只读时放行的工具：无界面时遇到要批准的会整个停掉，所以把只读的几样先放行（删除、推送照样禁止）
_CLAUDE_READ_TOOLS = ('Read,Grep,Glob,WebSearch,WebFetch,mcp__taskmem__task_read,mcp__taskmem__project_memory_read,'
                      'Bash(ls:*),Bash(cat:*),Bash(head:*),Bash(tail:*),Bash(wc:*),Bash(git log:*),Bash(git diff:*),Bash(git status:*),Bash(git show:*)')
_GROK_READ_BASH = _allow('Bash', [c + '*' for c in ('ls', 'cat', 'head', 'tail', 'wc', 'pwd', 'git log', 'git diff', 'git status', 'git show')])

# Claude 和 Fable 是同一个命令行，派活写法一样（只是默认模型不同）
_CLAUDE_DISPATCH = {
    # {model} = 选的模型，没选就用这家的 default_model（Claude 总是带上 --model，免得跟着全局默认走）
    'args': ['-p', '--output-format', 'stream-json', '--verbose', '--model', '{model}'],   # 边做边报（派活日志能看进度）；--verbose 是 stream-json 必须的
    'write': ['--permission-mode', 'auto'],
    'read': ['--permission-mode', 'dontAsk', '--allowedTools', _CLAUDE_READ_TOOLS],
    'add_dir': ['--add-dir'], 'add_dir_worktree': True,   # 有输出目录或独立工作区时，把它加进可写目录
    'prompt': 'stdin',      # --allowedTools 是可变参数，提示词放后面会被吞掉：走标准输入
    'output': 'claude-stream',
}

AGENTS = {
    'claude': {
        'name': 'Claude',
        'bin': 'claude',
        'default_model': 'claude-opus-5-5',
        'chat': 'claude-stream',   # 程序模式（直接聊，progchat.ClaudeSession）：claude -p 的 stream-json 双向协议
        'dispatch': _CLAUDE_DISPATCH,
        'term': {
            'new': 'claude', 'resume': 'claude --resume {sid}',
            'with_sid': 'claude --session-id {sid}',   # 自己给 Claude 定会话 ID，以后能准确接回去、对上任务
            'transcript': '.claude/projects/*/{sid}.jsonl', 'transcript_nonempty': True,   # 空文件 --resume 也会失败
            'model': '--model',
            'effort': '--effort {effort}',
            'perm': {'read': '--permission-mode dontAsk', 'ask': '--permission-mode manual', 'edits': '--permission-mode acceptEdits',
                     'auto': '--permission-mode auto', 'full': '--permission-mode bypassPermissions'},
            'perm_settings': {'ask': CLAUDE_ASK_DELETE, 'edits': CLAUDE_ASK_DELETE, 'auto': CLAUDE_ASK_DELETE, 'full': CLAUDE_FULL},
            # computer-use 要先在 Claude 的 /mcp 里打开一次（全局），这里只能按会话关掉
            'pc_off': '--disallowedTools ' + _shq('mcp__computer-use'),
            'status': {
                'mode_re': r'(auto mode|manual mode|accept edits|plan mode|bypass permissions|don.t ask) on',
                'modes': {'auto mode': 'auto', 'manual mode': 'ask', 'accept edits': 'edits', 'plan mode': 'plan', 'bypass permissions': 'full'},
                'mode_else': 'read',
                # 干活时底部是「✻ 发芽中… (2s · ↓ 105 tokens)」这种计时行（新版不一定写 esc to interrupt）
                'busy_re': r'…\s*\((?:\d+[hm]\s*)*\d+s\b',
                'idle_re': r'(mode|accept edits|don.t ask|bypass permissions) on',
            },
        },
        'connect': {
            'install': 'curl -fsSL https://claude.ai/install.sh | bash', 'login': 'claude',
            'hooks_file': '.claude/settings.json', 'mcp_file': '.claude.json',
            'hook_events': [('Notification', 'permission_prompt'), ('SessionStart', None), ('PermissionRequest', None), ('UserPromptSubmit', None),
                            ('PostToolUse', None), ('SessionEnd', None), ('StopFailure', None)],
        },
    },
    'fable': {
        'name': 'Fable 5.2',
        'base': 'claude',          # 就是 Claude 换个模型：额度算在 Claude 头上，没有自己的终端和钩子
        'bin': 'claude',
        'default_model': 'claude-fable-5-2',
        'dispatch': _CLAUDE_DISPATCH,
    },
    'codex': {
        'name': 'Codex',
        'bin': 'codex',
        'chat': 'codex-app-server',   # 程序模式（直接聊试点，codexchat.py）：不开终端，和 `codex app-server` 直接对话
        # 界面上选「默认」时真的用这两个（工作台写的「默认（GPT-6.2-Sol）」「默认（高）」就是它们）。
        # 不写的话 Codex 会跟着 ~/.codex/config.toml——在 Codex 桌面版里切一下模型就会改掉它（12-07 发现一直在跑 Astra + Ultra）
        'default_model': 'gpt-6.2-sol',
        'default_effort': 'high',
        'pin_defaults': True,
        'dispatch': {
            'args': ['exec', '--json', '--skip-git-repo-check'],
            'write': ['-s', 'workspace-write'],
            'read': ['-s', 'read-only'],
            'after': ['-C', '{cwd}', '-o', '{last_file}'],   # 最后一条回复写进这个文件
            'add_dir': ['--add-dir'],
            'model': ['-m', '{model}'],
            'effort': ['-c', 'model_reasoning_effort={effort}'],
            'prompt': 'last',
            'output': 'codex-jsonl',
        },
        'term': {
            'new': 'codex', 'resume': 'codex resume {sid}',
            'transcript': '.codex/sessions/**/*{sid}*.jsonl',
            'model': '-m',
            'effort': '-c model_reasoning_effort={effort}', 'effort_ultra': True,
            # 删除保护：-c 只对这次会话生效（不写全局配置），见 agentterm.codex_delguard
            'delguard': 'per-session',
            'perm': {'read': '-s read-only -a never', 'ask': '-s read-only -a on-request', 'edits': '-s workspace-write -a on-request',
                     'auto': '--approve-for-me', 'full': '-s danger-full-access -a never'},
            # 操作电脑：打开它装好的 computer-use / 这段对话不许
            'pc_on': '-c mcp_servers.computer-use.enabled=true', 'pc_off': '-c mcp_servers.computer-use.enabled=false',
            # 快速档：服务档 priority，快约 1.5 倍、额度用得快（只有 Codex 能按会话开）
            'fast': '-c service_tier=' + _shq('"priority"'),
            'status': {'mode_re': r'(Plan mode) \(', 'modes': {'Plan mode': 'plan'}},
        },
        'connect': {
            'install': 'npm install -g @openai/codex', 'login': 'codex login',
            'hooks_file': '.codex/hooks.json', 'mcp_file': '.codex/config.toml', 'auth_file': '.codex/auth.json',
            'hook_events': ['PostToolUse', 'PermissionRequest', 'UserPromptSubmit', 'SessionEnd', 'SessionStart', 'Interrupt'],
            'hook_timeout': 3,
        },
    },
    'gemini': {
        'name': 'Gemini',
        'bin': 'agy',
        'chat': 'acp',   # 程序模式（直接聊，progchat.AcpSession）：agy acp
        'default_model': '',
        'dispatch': {
            # stream-json：边跑边出事件（一行一个），派活日志里能看到进度；最后一行 result 和以前 json 的内容一样
            'args': ['-p', '{prompt}', '--sandbox', '--dangerously-skip-permissions', '--output-format', 'stream-json'],
            'write': [],
            'read': ['--mode', 'plan'],        # 只读派活：plan 模式不改文件（实测照常回答）
            'model': ['--model', '{model}'],
            'prompt': 'args',
            'output': 'gemini-stream',
        },
        'term': {
            'new': 'agy', 'resume': 'agy --conversation {sid}',
            'model': '--model',
            'effort': '--effort {effort}',
            # Gemini 没有「只看不改」和「每步问我」：就近用「改文件不问」；删文件先问（实测自动档不加这条会直接 rm）
            'perm': {'read': '--mode accept-edits', 'ask': '--mode accept-edits', 'edits': '--mode accept-edits', 'auto': '--mode auto',
                     'full': '--dangerously-skip-permissions'},
            'perm_settings': {p: GEMINI_ASK_DELETE for p in PERMS},
            'status': {'mode_re': r'(accept-edits|auto|plan) · \S', 'modes': {'accept-edits': 'edits', 'auto': 'auto', 'plan': 'plan'}},
        },
        'connect': {
            'install': '安装 Google Antigravity，在它的设置里装上命令行工具 agy', 'login': 'agy',
            'mcp_file': '.gemini/config/mcp_config.json',
        },
    },
    'grokbuild': {
        'name': 'Grok Build',      # xAI 的 Grok Build 命令行
        'bin': 'grok',
        'chat': 'acp',   # 程序模式（直接聊，progchat.AcpSession）：grok agent stdio
        'default_model': '',
        'dispatch': {
            'args': ['-p', '{prompt}', '--trust', '--permission-mode', 'dontAsk', '--output-format', 'stream-json',
                     '--deny', 'Bash(rm*)', '--deny', 'Bash(git push*)'],
            # 共享记忆：能写的活全放行；只读的活只给「读」的那几个（不能写记忆、不能再派活）
            'write': _allow('MCPTool', ['taskmem__*']) + _GROK_READ_BASH + ['--allow', 'Write', '--allow', 'Edit'],
            'read': _allow('MCPTool', ['taskmem__project_memory_read', 'taskmem__task_read', 'taskmem__task_list', 'taskmem__agents_status',
                                       'taskmem__dispatch_status']) + _GROK_READ_BASH,
            'model': ['-m', '{model}'],     # 带 -m 会改掉 ~/.grok/config.toml 的默认模型：派活结束改回去（dispatch._grok_cfg_guard）
            'prompt': 'args',
            'output': 'claude-stream',   # 和 Claude 的 stream-json 一个样子（一行一个事件，最后一行 type=result）
        },
        'term': {
            'new': 'grok', 'resume': 'grok --resume {sid}',
            'with_sid': 'grok --session-id {sid}',   # Grok Build 也能指定会话 ID
            'transcript': '.grok/sessions/*/{sid}/chat_history.jsonl', 'transcript_nonempty': True,
            'model': '-m',
            'effort': '--effort {effort}',
            # 删除保护：钩子文件是 Volvox 自己的，钩子在 Volvox 以外直接放行（见 agentterm.delguard_hook_file）
            'delguard': 'hook-file', 'delguard_file': '~/.grok/hooks/volvox-delguard.json',
            # Grok 的 --permission-mode 只认 default / auto / bypassPermissions（实测 dontAsk、acceptEdits 不生效）：
            # 只看不改 = 禁掉写文件、改文件、跑命令三样工具 + 只读沙箱；没有「改文件不问」，就近用「自动判断」
            'perm': {'read': '--deny Write --deny Edit --deny Bash --sandbox read-only', 'ask': '--permission-mode default',
                     'edits': '--permission-mode auto', 'auto': '--permission-mode auto', 'full': '--permission-mode bypassPermissions'},
            'status': {'mode_re': r'· (plan|auto-review|always-approve)\s*─', 'modes': {'plan': 'plan', 'auto-review': 'auto', 'always-approve': 'full'}},
        },
        'connect': {
            'install': 'curl -fsSL https://x.ai/cli/install.sh | bash', 'login': 'grok login',
            'hooks_file': '.grok/hooks/volvox.json', 'mcp_file': '.grok/config.toml', 'auth_file': '.grok/auth.json',
            'hook_events': ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Notification', 'Stop', 'StopCancelled', 'StopFailure', 'SessionEnd'],
            'hook_timeout': 3,
            'not_bin': 'cmux.app',     # cmux 自带的转接壳，不是真的 Grok Build
        },
    },
}


def term(agent):
    """终端那部分（没有的返回空 dict：Fable、shell、不认识的）"""
    return (AGENTS.get(agent) or {}).get('term') or {}


def conn(agent):
    return (AGENTS.get(agent) or {}).get('connect') or {}


# ---- Codex 的 computer-use：配置里写的是相对路径 ----
# Codex 桌面版装的 computer-use 插件，在 ~/.codex/config.toml 里写成 command = "./Codex Computer Use.app/…"、cwd = "."：
# 桌面版从 ~/.codex/computer-use 里起它，能用；命令行起的 Codex（Volvox 开的都是）在项目文件夹里起，找不到，工具一个都没有。
# 这里算出完整路径，Volvox 开 Codex 时用 -c 按会话补上（不改全局配置；桌面版更新插件时会重写那一项，补的这个不受影响）。
def codex_mcp_abs(cfg, codex_home=None):
    """cfg 是 config.toml 里一项 MCP（dict）。命令是相对路径、而且在 <CODEX_HOME>/computer-use 下找得到：返回 (完整路径, 运行目录)；否则 None"""
    import os
    cmd, cwd = str((cfg or {}).get('command') or ''), str((cfg or {}).get('cwd') or '.')
    if not cmd or os.path.isabs(cmd) or '/' not in cmd or os.path.isabs(cwd):
        return None   # 绝对路径 / 按 PATH 找的命令名 / 自己写了绝对运行目录：不用管
    home = codex_home or os.environ.get('CODEX_HOME') or os.path.expanduser('~/.codex')
    base = os.path.join(home, 'computer-use', cwd)
    full = os.path.normpath(os.path.join(base, cmd))
    return (full, os.path.normpath(base)) if os.path.isfile(full) and os.access(full, os.X_OK) else None


_PC_FIX = [None, '']


def codex_pc_fix():
    """给 Codex 的启动参数：把 computer-use 的启动命令补成完整路径（按会话，-c）。没装 / 不用补时是空字符串。按配置文件修改时间缓存"""
    import json
    import os
    import re
    import shlex
    home = os.environ.get('CODEX_HOME') or os.path.expanduser('~/.codex')
    f = os.path.join(home, 'config.toml')
    try:
        mt = os.stat(f).st_mtime
    except OSError:
        return ''
    if _PC_FIX[0] == mt:
        return _PC_FIX[1]
    out = ''
    try:
        try:
            import tomllib   # Python 3.11+（终端守护用的是 3.15）
            with open(f, 'rb') as fh:
                cfg = ((tomllib.load(fh).get('mcp_servers') or {}).get('computer-use')) or {}
        except ImportError:   # 3.9：只认最常见的写法（顶格表头、双引号字符串）
            text = open(f, encoding='utf-8').read()
            m = re.search(r'^\s*\[\s*mcp_servers\.(?:computer-use|"computer-use")\s*\]\s*(?:#.*)?$(.*?)(?=^\s*\[|\Z)', text, re.M | re.S)
            sec = m.group(1) if m else ''
            cfg = {}
            for k in ('command', 'cwd'):
                v = re.search(r'^\s*' + k + r'\s*=\s*("(?:[^"\\]|\\.)*")', sec, re.M)
                if v:
                    cfg[k] = json.loads(v.group(1))
        hit = codex_mcp_abs(cfg, home) if isinstance(cfg, dict) else None
        if hit:   # ensure_ascii=False：路径里有 emoji 时 json 的 \ud83d 代理对 TOML 不认
            out = (' -c ' + shlex.quote('mcp_servers.computer-use.command=' + json.dumps(hit[0], ensure_ascii=False))
                   + ' -c ' + shlex.quote('mcp_servers.computer-use.cwd=' + json.dumps(hit[1], ensure_ascii=False)))
    except (OSError, ValueError):
        out = ''
    _PC_FIX[0], _PC_FIX[1] = mt, out
    return out
