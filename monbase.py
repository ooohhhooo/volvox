"""Volvox 后台公共底座：运行目录、全局锁、几个到处用的小工具函数。

2026-12-07 结构整理时从 monitor.py 原样搬出来；monitor.py 照旧 import 回这些名字（别处不用改）。
quotas.py / sessions.py 也从这里拿：保证三处用的是同一把 LOCK、同一个运行目录。
"""
from datetime import datetime
import os
from pathlib import Path
import re
import threading
import time

HOME = Path.home()
ROOT = Path(os.environ['VOLVOX_RUNTIME']) if os.environ.get('VOLVOX_RUNTIME') else HOME / 'Library/Application Support/Volvox'   # 运行目录
LOCK = threading.RLock()


def clean_title(title, cwd='', fallback='任务'):
    if not title or str(title).startswith(('# Files', '<', 'Image attachment')):
        title = Path(cwd).name if cwd else fallback
    return re.sub(r'\s+', ' ', str(title or fallback)).strip()[:70]


def short(text, n=48):
    text = re.sub(r'\s+', ' ', str(text or '')).strip()
    return text if len(text) <= n else text[:n - 1] + '…'


def parse_time(value):
    if isinstance(value, (int, float)):
        return value / 1000 if value > 1e11 else float(value)
    try:
        return datetime.fromisoformat(str(value).replace('Z', '+00:00')).timestamp()
    except (ValueError, TypeError):
        return None


class HealthBook(dict):
    """各数据源的状态：值是一句话（'ok' = 正常）。另记每个来源最后一次尝试 / 最后一次成功的时间、读到几条，
    给「设置 → 数据源」用：各家改了私有格式时，这里会变红（以前出错只写在这里，界面上没地方看）。
    好几个线程在写：改动都在锁里；给外面用的一律拿 copy()（序列化时不会碰上别的线程正在改）。"""

    def __init__(self):
        super().__init__()
        self.meta = {}
        self.lock = threading.Lock()

    def __setitem__(self, k, v):
        with self.lock:
            super().__setitem__(k, v)
            now = time.time()
            m = self.meta.setdefault(k, {})
            m['t'] = now
            if v == 'ok':
                m['ok_t'] = now
                m.pop('err_t', None)
            else:
                m.setdefault('err_t', now)   # 从什么时候开始不正常

    def __delitem__(self, k):
        with self.lock:
            super().__delitem__(k)
            self.meta.pop(k, None)

    def pop(self, k, *default):
        with self.lock:
            self.meta.pop(k, None)
            return super().pop(k, *default)

    def clear(self):
        with self.lock:
            super().clear()
            self.meta.clear()

    def copy(self):
        with self.lock:
            return dict(self)

    def view(self):
        """(状态, 时间记录) 的一份拷贝"""
        with self.lock:
            return dict(self), {k: dict(v) for k, v in self.meta.items()}

    def note(self, k, ok, msg='ok', count=None):
        self[k] = 'ok' if ok else msg
        if count is not None:
            with self.lock:
                self.meta.setdefault(k, {})['n'] = count
