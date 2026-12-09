#!/usr/bin/env python3
"""Non-blocking observer: never returns an approval decision or conversation text."""
import json
import os
from pathlib import Path
import sys
import time
import uuid

ROOT = Path.home() / 'Library/Application Support/Volvox'


def main():
    app = sys.argv[1]
    event = sys.argv[2] if len(sys.argv) > 2 else ''
    in_grok = bool(os.environ.get('GROK_HOOK_EVENT') or os.environ.get('GROK_SESSION_ID'))
    if in_grok and app != 'grokbuild':
        return   # Grok 借用的 Claude 钩子：不算，免得把 Grok 的对话记成 Claude 的
    data = json.load(sys.stdin)
    event = event or data.get('hook_event_name', '')
    if app == 'grokbuild':
        data.setdefault('session_id', data.get('sessionId') or os.environ.get('GROK_SESSION_ID', ''))
        data.setdefault('notification_type', data.get('notificationType') or data.get('notification_type'))
        if not data.get('cwd'):
            data['cwd'] = data.get('workspaceRoot', '')
    # Only explicit telemetry fields leave the CLI process. Tool inputs, prompts,
    # responses, environment variables and auth credentials are discarded.
    record = {
        'app': app, 'event': event, 'time': time.time(),
        'session': data.get('session_id', ''), 'turn': data.get('turn_id', ''),
        'cwd': data.get('cwd') or data.get('workspace', {}).get('current_dir', ''),
        'notification_type': data.get('notification_type'),
        'error': data.get('error'),
        'tool': data.get('tool_name') or data.get('toolName'),
        'vrun': os.environ.get('VOLVOX_RUN', ''),   # Volvox 派活开出来的会话：它的「做完了」由派活回执来念
        # 在 Volvox 哪个 Codex 终端里跑的：Codex 开终端时没有会话编号，靠这个准确对上（别家终端里跑的 codex exec 不带）
        'term': os.environ.get('AGENTBAR_TERM', '') if os.environ.get('AGENTBAR_AGENT') == app else '',
    }
    # 唯一的例外：它问你的选择题（AskUserQuestion）——题目和选项本来就是给你看的，Volvox 要画成可点的卡
    if record['tool'] == 'AskUserQuestion' and isinstance(data.get('tool_input'), dict):
        qs = data['tool_input'].get('questions') or []
        record['ask'] = [{'question': str(q.get('question', ''))[:300], 'header': str(q.get('header', ''))[:40],
                          'multiSelect': bool(q.get('multiSelect')),
                          'options': [{'label': str(o.get('label', ''))[:120], 'description': str(o.get('description', ''))[:200]}
                                      for o in (q.get('options') or [])[:8] if isinstance(o, dict)]}
                         for q in qs[:4] if isinstance(q, dict)]
    if event == 'StatusLine':
        record.update(context=data.get('context_window'), exceeds_200k=data.get('exceeds_200k_tokens'))
        record.update(rate_limits=data.get('rate_limits'), cost=data.get('cost'),
                      model=data.get('model', {}).get('display_name'),
                      title=data.get('session_name'))
    spool = ROOT / 'spool'
    spool.mkdir(parents=True, exist_ok=True, mode=0o700)
    target = spool / (str(time.time_ns()) + '-' + uuid.uuid4().hex + '.json')
    fd = os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, 'w') as f:
        json.dump(record, f, ensure_ascii=False)
    if event == 'StatusLine':
        model = data.get('model', {}).get('display_name', 'Claude')
        rates = data.get('rate_limits') or {}
        parts = [model]
        for key, name in [('five_hour', '5h'), ('seven_day', '7d')]:
            rate = rates.get(key) or {}
            if rate.get('used_percentage') is not None:
                parts.append(f"{name} {rate['used_percentage']:.0f}%")
        print(' | '.join(parts))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        # Observability must never block or approve the user's work.
        pass
