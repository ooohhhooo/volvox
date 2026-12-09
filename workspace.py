"""Agent 面板 · 工作台的文件部分

- 项目：PROJECT_ROOTS 下的每个文件夹就是一个项目包。
- 文件索引：所有项目文件的名字、大小、修改时间存进 sqlite（在内置盘），⌘P 搜索和「最近产出」都查它，
  不常驻内存。外置盘的 Spotlight 没建索引，所以自己建。
- 原文件：带 Range，大视频能直接拖进度条。
- 缩略图：交给系统 QuickLook（qlmanage），视频、PDF、图片都有；缓存在内置盘。
- 只允许读项目根目录和家目录里常用的几个文件夹。
"""
import hashlib, json, mimetypes, os, re, sqlite3, stat, subprocess, threading, time
from pathlib import Path

from fsutil import atomic_write   # 原子写（临时文件 + os.replace），各模块共用一份

HOME = Path.home()
BASE = Path(os.environ['VOLVOX_RUNTIME']) if os.environ.get('VOLVOX_RUNTIME') else HOME / 'Library/Application Support/Volvox'
DB_PATH = BASE / 'files.db'
THUMBS = BASE / 'thumbs'
CONFIG = BASE / 'workspace.json'
IGNORE_DIRS = {'node_modules', '.git', '__pycache__', '.cache', '.next', 'dist', 'build', '.venv', 'venv',
               '.turbo', '.parcel-cache', '.DS_Store', '.Trash', '.Spotlight-V100', '.fseventsd', '.impeccable'}
BIG_DIR = 3000          # 一个文件夹里超过这么多文件（多半是渲染出来的逐帧图），只记数量不逐个索引
EXTRA_READ = [HOME / d for d in ('Desktop', 'Downloads', 'Documents', 'Movies', 'Pictures', 'obsidian')]
AGENT_MEDIA = [HOME / '.codex/generated_images', HOME / 'Library/Application Support/Volvox/chats']   # 再加上直接聊的文件夹：Agent 在那里产出的文件要能点开   # Agent 自己生成的图放的地方：对话里要能显示、点开预览（不进项目列表和搜索）
KIND = {
    'video': {'.mp4', '.mov', '.webm', '.m4v', '.mkv'},
    'image': {'.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.heic', '.avif', '.bmp'},
    'audio': {'.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg'},
    'doc': {'.md', '.markdown', '.txt', '.pdf', '.docx', '.pptx', '.xlsx', '.csv', '.srt', '.vtt', '.rtf'},
    'code': {'.ts', '.tsx', '.js', '.jsx', '.mjs', '.py', '.json', '.css', '.html', '.sh', '.swift', '.toml',
             '.yaml', '.yml', '.xml', '.sql'},
}
EXT_KIND = {e: k for k, es in KIND.items() for e in es}
mimetypes.add_type('text/markdown', '.md')
mimetypes.add_type('video/mp4', '.m4v')
mimetypes.add_type('image/webp', '.webp')
mimetypes.add_type('audio/mp4', '.m4a')


def kind_of(path):
    return EXT_KIND.get(os.path.splitext(str(path))[1].lower(), 'other')


def load_config():
    cfg = {'roots': [], 'pinned': [], 'hidden': [], 'extra_projects': []}   # 项目文件夹由首次引导选（或设置里改）
    try:
        cfg.update(json.loads(CONFIG.read_text()))
    except (OSError, ValueError):
        pass
    return cfg


def save_config(cfg):
    _LP['cfg'] = None
    atomic_write(CONFIG, json.dumps(cfg, ensure_ascii=False, indent=1))


def roots():
    return [r for r in load_config()['roots'] if os.path.isdir(r)]


def allowed(path):
    """真实路径必须在项目根或常用文件夹里；不跟随指到外面的软链接。"""
    try:
        real = os.path.realpath(path)
    except (OSError, ValueError):
        return False
    bases = [os.path.realpath(r) for r in load_config()['roots']] + [str(p) for p in EXTRA_READ]
    bases += [os.path.realpath(p) for p in load_config().get('extra_projects', [])]
    bases += [os.path.realpath(p) for p in AGENT_MEDIA]   # ~/.codex 可能是指向外接盘的链接，按真实位置比
    bases.append(os.path.realpath(str(BASE / 'review')))   # 审图画布：发意见前的原图快照、编号标注图（只读显示用）
    return any(real == b or real.startswith(b.rstrip('/') + '/') for b in bases)


# ---------- 项目 ----------
_PROGRESS_CACHE = {}


def read_progress(folder):
    """读 进度.md 的标题、状态行和待办数，给项目卡片用（文件没变就用上次读的结果）。"""
    f = Path(folder) / '进度.md'
    try:
        st = f.stat()
    except OSError:
        return None
    key = (str(f), st.st_mtime, st.st_size)
    hit = _PROGRESS_CACHE.get(str(f))
    if hit and hit[0] == key:
        return hit[1]
    res = _read_progress(f)
    if len(_PROGRESS_CACHE) > 500:
        _PROGRESS_CACHE.clear()
    _PROGRESS_CACHE[str(f)] = (key, res)
    return res


def _read_progress(f):
    try:
        with open(f, 'rb') as fh:
            text = fh.read(60000).decode('utf-8', errors='replace')[:20000]   # 只读开头，不整个读大文件
    except OSError:
        return None
    title = next((ln.lstrip('# ').strip() for ln in text.splitlines() if ln.startswith('# ')), '')
    todo = len(re.findall(r'^\s*[-*] \[ \]', text, re.M))
    done = len(re.findall(r'^\s*[-*] \[[xX]\]', text, re.M))
    status = ''
    # 只认行首的「状态：xxx」（可带 > - ** 前缀），不再把正文里带「状态」两字的句子当状态
    head = '\n'.join(text.splitlines()[:30])   # 状态行一般写在开头；后面的「状态：」多半是功能说明
    m = re.search(r'^[>\-*\s]*\**(?:当前)?(?:状态|阶段)\**\s*[:：]\s*\**(.+)', head, re.M)
    if m:
        status = re.sub(r'\*\*', '', m.group(1)).strip()[:80]
    # 一句话简介：标题下面第一段引用 / 正文
    intro = ''
    for ln in text.splitlines()[1:12]:
        t = ln.strip().lstrip('>').strip()
        if t and not t.startswith(('#', '|', '-', '*', '```')):
            intro = re.sub(r'\*\*|`', '', t)[:90]
            break
    # 最近一次进展：带日期的小标题里最靠后的那个（新内容通常加在后面）
    latest = ''
    for h in re.findall(r'^#{2,4}\s+(.+)$', text, re.M):
        if re.match(r'(\d{4}[-./年])?\d{1,2}[-./月]\d{1,2}', h.strip()):
            latest = re.sub(r'\*\*|`', '', h).strip()[:80]
    return {'title': title, 'todo': todo, 'done': done, 'status': status, 'intro': intro, 'latest': latest,
            'mtime': f.stat().st_mtime}


_LP = {'t': 0, 'v': None, 'cfg': None}
_LP_LOCK = threading.Lock()


def list_projects():
    """项目列表。要逐个扫项目文件夹（在移动硬盘上），硬盘忙时一次要十几秒：
    有上次的结果就先给上次的、后台另起一个线程去重扫（5 秒内不重扫）；设置改了（置顶 / 隐藏 / 新建项目）当场重扫。"""
    cfg = load_config()
    key = json.dumps(cfg, sort_keys=True, default=str)
    v = _LP['v']
    if v is not None and _LP['cfg'] == key:
        if time.time() - _LP['t'] > 5 and _LP_LOCK.acquire(blocking=False):
            def bg():
                try:
                    _LP.update(t=time.time(), v=_list_projects(cfg), cfg=key)
                finally:
                    _LP_LOCK.release()
            threading.Thread(target=bg, daemon=True).start()
        return [dict(x) for x in v]
    with _LP_LOCK:
        out = _list_projects(cfg)
        _LP.update(t=time.time(), v=out, cfg=key)
    return [dict(x) for x in out]


def _list_projects(cfg):
    out = []
    folders = []
    for r in roots():
        try:
            for e in os.scandir(r):
                if e.is_dir(follow_symlinks=False) and not e.name.startswith('.'):
                    folders.append(e.path)
        except OSError:
            continue
    folders += [p for p in cfg.get('extra_projects', []) if os.path.isdir(p)]
    for p in folders:
        if p in cfg.get('hidden', []):
            continue
        try:
            import itertools
            with os.scandir(p) as it:   # 先限量再取时间（以前是全部 stat 完再截前 400 个）
                mtime = max([os.stat(p).st_mtime] + [e.stat(follow_symlinks=False).st_mtime
                                                      for e in itertools.islice((x for x in it if not x.name.startswith('.')), 400)])
        except OSError:
            mtime = 0
        out.append({'path': p, 'name': os.path.basename(p), 'mtime': mtime,
                    'progress': read_progress(p), 'pinned': p in cfg.get('pinned', [])})
    out.sort(key=lambda x: (not x['pinned'], -x['mtime']))
    return out


def list_dir(path):
    if not allowed(path) or not os.path.isdir(path):
        return None
    items = []
    try:
        for e in os.scandir(path):
            if e.name.startswith('.') or e.name in IGNORE_DIRS:
                continue
            try:
                st = e.stat(follow_symlinks=False)
            except OSError:
                continue
            d = e.is_dir(follow_symlinks=False)
            items.append({'name': e.name, 'path': e.path, 'dir': d, 'size': 0 if d else st.st_size,
                          'mtime': st.st_mtime, 'kind': 'dir' if d else kind_of(e.name)})
    except OSError:
        return None
    items.sort(key=lambda x: (not x['dir'], x['name'].lower()))
    return items


# ---------- 文件索引 ----------
_NICED = False   # 本进程已经降过一次优先级（见 Index.full_scan）


class Index:
    def __init__(self):
        BASE.mkdir(parents=True, exist_ok=True)
        self.lock = threading.Lock()
        self._q_lock = threading.Lock()   # 管下面两个：等着重扫的文件夹、是否已经有线程在扫
        self._pending, self._q_busy = {}, False
        self.state = {'files': 0, 'last_full': None, 'running': False, 'missing': []}
        with self.db() as c:
            c.execute('CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, name TEXT, dir TEXT, project TEXT,'
                      ' ext TEXT, kind TEXT, size INTEGER, mtime REAL, seen REAL)')
            c.execute('CREATE INDEX IF NOT EXISTS files_mtime ON files(project, mtime)')
            c.execute('CREATE INDEX IF NOT EXISTS files_dir ON files(dir)')
            c.execute('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)')
            row = c.execute("SELECT v FROM meta WHERE k='last_full'").fetchone()
            self.state['last_full'] = float(row[0]) if row else None
            self.state['files'] = c.execute('SELECT COUNT(*) FROM files').fetchone()[0]

    def db(self):
        c = sqlite3.connect(DB_PATH, timeout=30)
        c.execute('PRAGMA journal_mode=WAL')
        return c

    @staticmethod
    def project_for(path, extra=None, rts=None):
        # extra / rts：扫描时由调用方先算好传进来（以前每个文件读两遍 workspace.json，几万个文件就是十几万次读盘）
        for e in (load_config().get('extra_projects', []) if extra is None else extra):
            if path.startswith(e.rstrip('/') + '/'):
                return e
        for r in (roots() if rts is None else rts):
            r = r.rstrip('/')
            if path.startswith(r + '/'):
                return r + '/' + path[len(r) + 1:].split('/', 1)[0]
        return None

    def scan_dir(self, c, d, now, recursive=True, visited=None, failed=None):
        """扫一个文件夹（可递归）写进索引；返回文件数。visited：传一个集合进来，记下扫过（或想扫但读不了）的文件夹。
        failed：传一个集合进来，记下读不了的文件夹（它下面的子文件夹这次没扫到，调用方别把它们当成已删除）。
        只写有变化的：新文件、所属项目 / 大小 / 修改时间变了的才写，已经没了的删掉，没变的一行都不碰
        （以前每个文件都 INSERT OR REPLACE，全量扫描时几万行整行重写一遍）。"""
        n = 0
        stack = [d]
        cfg = load_config()
        extra = cfg.get('extra_projects', [])
        rts = [r for r in cfg['roots'] if os.path.isdir(r)]
        while stack:
            cur = stack.pop()
            if visited is not None:
                visited.add(cur)   # 读不了的也算：一时读不了（权限、盘忙）不该把它下面的记录当成已删除
            try:
                entries = list(os.scandir(cur))
            except OSError:
                if failed is not None:
                    failed.add(cur)
                continue
            files = [e for e in entries if not e.name.startswith('.') and e.is_file(follow_symlinks=False)]
            if len(files) > BIG_DIR:
                files = []      # 逐帧图之类，不索引
            old = {p: (proj, size, mt) for p, proj, size, mt in
                   c.execute('SELECT path, project, size, mtime FROM files WHERE dir=?', (cur,))}
            rows, keep = [], set()
            for e in files:
                try:
                    st = e.stat()
                except OSError:
                    continue
                proj = self.project_for(e.path, extra, rts)
                keep.add(e.path)
                if old.get(e.path) == (proj, st.st_size, st.st_mtime):
                    continue    # 没变
                ext = os.path.splitext(e.name)[1].lower()
                rows.append((e.path, e.name, cur, proj, ext, EXT_KIND.get(ext, 'other'),
                             st.st_size, st.st_mtime, now))
            if rows:
                c.executemany('INSERT OR REPLACE INTO files VALUES (?,?,?,?,?,?,?,?,?)', rows)
            gone = [(p,) for p in old if p not in keep]
            if gone:
                c.executemany('DELETE FROM files WHERE path=?', gone)
            n += len(keep)
            if recursive:
                stack += [e.path for e in entries if e.is_dir(follow_symlinks=False)
                          and not e.name.startswith('.') and e.name not in IGNORE_DIRS]
        return n

    def full_scan(self):
        global _NICED
        if self.state['running']:
            return
        self.state['running'] = True
        try:
            # os.nice 改的是整个后台进程、而且是累加的：以前每次全量扫描都 +10，几次之后整个后台被压到最低优先级。
            # 只在第一次扫描时降一次（和以前第一次扫描之后的状态一样）
            if not _NICED:
                _NICED = True
                try:
                    os.nice(10)
                except OSError:
                    pass
            configured = list(load_config()['roots'])
            rts = [r for r in configured if os.path.isdir(r)]
            # 没挂上的根目录记下来：后台（monitor.index_loop）看到它出现了就马上补扫，不用等 6 小时
            self.state['missing'] = [r for r in configured if r not in rts]
            if not rts:
                return   # 一个根目录都不在（外接盘还没挂好）：不扫，也不记「扫过了」，10 分钟后再试
            now = time.time()
            n = 0
            with self.lock, self.db() as c:
                for r in rts:
                    visited, failed = set(), set()
                    n += self.scan_dir(c, r, now, visited=visited, failed=failed)
                    c.commit()
                    # 删掉已经不存在的文件夹里的记录（这次没扫到的文件夹）；扫完时根目录不在了（盘被拔了）就不删。
                    # 读不了的文件夹（一时 I/O 错误 / 权限）整棵子树都不删：它下面的子文件夹这次根本没机会扫到
                    if not os.path.isdir(r):
                        continue
                    skip = tuple(f.rstrip('/') + '/' for f in failed)
                    dirs = [x for (x,) in c.execute('SELECT DISTINCT dir FROM files WHERE path LIKE ?', (r.rstrip('/') + '/%',))]
                    c.executemany('DELETE FROM files WHERE dir=?', [(x,) for x in dirs if x not in visited
                                                                    and not (skip and x.startswith(skip))])
                    c.commit()
                c.execute("INSERT OR REPLACE INTO meta VALUES ('last_full', ?)", (str(now),))
            self.state.update(files=n, last_full=now)
        finally:
            self.state['running'] = False

    def rescan(self, dirs):
        """文件夹有变动（应用里的 FSEvents 通知过来），只重扫这几个文件夹本层。
        全量扫描时索引锁要被占很久：以前每来一次通知就新开一个线程排队等锁，线程数没有上限。
        现在先把文件夹放进待扫表；已经有一个线程在等 / 在扫，就交给它顺手扫，自己马上返回。"""
        with self._q_lock:
            for d in dirs[:200]:
                if len(self._pending) < 5000:     # 积太多就不再收（下次全量扫描会补上）
                    self._pending[d] = None       # dict 当成有顺序、不重复的集合用
            if self._q_busy:
                return
            self._q_busy = True
        try:
            while True:
                with self._q_lock:
                    todo = list(self._pending)[:200]
                    for d in todo:
                        del self._pending[d]
                    if not todo:
                        self._q_busy = False
                        return
                self._rescan(todo)
        except BaseException:
            with self._q_lock:
                self._q_busy = False
            raise

    def _rescan(self, dirs):
        now = time.time()
        with self.lock, self.db() as c:
            for d in dirs[:200]:
                if allowed(d) and os.path.isdir(d):
                    self.scan_dir(c, d, now, recursive=False)
                    # 新建的子文件夹也扫进来
                    for e in os.scandir(d):
                        if e.is_dir(follow_symlinks=False) and not e.name.startswith('.') and e.name not in IGNORE_DIRS:
                            if not c.execute('SELECT 1 FROM files WHERE dir=? LIMIT 1', (e.path,)).fetchone():
                                self.scan_dir(c, e.path, now)
                elif not os.path.exists(d):
                    c.execute('DELETE FROM files WHERE dir=? OR dir LIKE ?', (d, d.rstrip('/') + '/%'))

    def scan_dir_safe(self, d):
        """新加进来的项目文件夹：整个扫一遍进索引"""
        now = time.time()
        with self.lock, self.db() as c:
            self.scan_dir(c, d, now)

    def search(self, q, project=None, limit=60):
        q = q.strip()
        if not q:
            return []
        words = q.lower().split()
        sql = 'SELECT path, name, project, kind, size, mtime FROM files WHERE ' + ' AND '.join(
            ['(lower(name) LIKE ? OR lower(dir) LIKE ?)'] * len(words))
        args = []
        for w in words:
            args += ['%' + w + '%', '%' + w + '%']
        if project:
            kids = [c for c, p in (load_config().get('parents') or {}).items() if p == project]
            sql += ' AND project IN (' + ','.join(['?'] * (1 + len(kids))) + ')'
            args += [project] + kids
        sql += ' ORDER BY mtime DESC LIMIT 400'
        with self.db() as c:
            rows = c.execute(sql, args).fetchall()

        def score(r):
            name = r[1].lower()
            s = 0
            for w in words:
                if name.startswith(w):
                    s += 30
                elif w in name:
                    s += 15
            s += max(0, 20 - (time.time() - r[5]) / 86400)   # 最近改过的往前
            return -s
        rows.sort(key=score)
        return [{'path': r[0], 'name': r[1], 'project': r[2], 'kind': r[3], 'size': r[4], 'mtime': r[5]}
                for r in rows[:limit]]

    def recent(self, project, kinds=None, limit=200):
        sql = 'SELECT path, name, kind, size, mtime, dir FROM files WHERE project=?'
        args = [project]
        if kinds:
            sql += ' AND kind IN (%s)' % ','.join('?' * len(kinds))
            args += list(kinds)
        sql += ' ORDER BY mtime DESC LIMIT ?'
        args.append(limit)
        with self.db() as c:
            rows = c.execute(sql, args).fetchall()
        return [{'path': r[0], 'name': r[1], 'kind': r[2], 'size': r[3], 'mtime': r[4], 'dir': r[5]} for r in rows]

    def counts(self, project):
        with self.db() as c:
            rows = c.execute('SELECT kind, COUNT(*), SUM(size) FROM files WHERE project=? GROUP BY kind',
                             (project,)).fetchall()
        return {k: {'n': n, 'bytes': b or 0} for k, n, b in rows}


# ---------- 缩略图 / 媒体信息 ----------
_thumb_lock = threading.Semaphore(2)


def _cache_hit(p):
    """缩略图缓存命中：隔几天碰一下修改时间。prune_cache 按「最后用到」清理，
    但最后读取时间（atime）在 noatime 的卷上不更新，常用的缩略图也会按生成后 30 天被清掉"""
    try:
        if time.time() - p.stat().st_mtime > 7 * 86400:
            os.utime(p)
    except OSError:
        pass


def thumbnail(path, size=480):
    if not allowed(path) or not os.path.isfile(path):
        return None
    st = os.stat(path)
    key = hashlib.sha1(f'{path}|{st.st_mtime}|{st.st_size}|{size}'.encode()).hexdigest()
    THUMBS.mkdir(parents=True, exist_ok=True)
    out = THUMBS / (key + '.png')
    if out.exists():
        _cache_hit(out)
        return out
    if kind_of(path) == 'video':
        # 视频：取 1/4 处的一帧（第一帧多半是黑的），比系统缩略图好看
        info = media_info(path) or {}
        t = max(0.5, (info.get('duration') or 4) * 0.25)
        with _thumb_lock:
            try:
                subprocess.run(['/opt/homebrew/bin/ffmpeg', '-loglevel', 'error', '-y', '-ss', f'{t:.2f}', '-i', path,
                                '-frames:v', '1', '-vf', f'scale={size}:-2', str(out)], capture_output=True, timeout=30)
            except (subprocess.TimeoutExpired, OSError):
                pass
        if out.exists():
            return out
    tmpdir = THUMBS / ('tmp-' + key)
    tmpdir.mkdir(exist_ok=True)
    with _thumb_lock:
        try:
            subprocess.run(['/usr/bin/qlmanage', '-t', '-s', str(size), '-o', str(tmpdir), path],
                           capture_output=True, timeout=30)
        except (subprocess.TimeoutExpired, OSError):
            pass
    made = list(tmpdir.glob('*.png'))
    if made:
        os.replace(made[0], out)
    for f in tmpdir.glob('*'):
        f.unlink(missing_ok=True)
    tmpdir.rmdir()
    return out if out.exists() else None


def media_info(path):
    if not allowed(path) or not os.path.isfile(path):
        return None
    try:
        r = subprocess.run(['/opt/homebrew/bin/ffprobe', '-v', 'quiet', '-print_format', 'json', '-show_format',
                            '-show_streams', path], capture_output=True, timeout=20)
        d = json.loads(r.stdout or b'{}')
    except (subprocess.TimeoutExpired, OSError, ValueError):
        return {}
    v = next((s for s in d.get('streams', []) if s.get('codec_type') == 'video'), {})
    a = next((s for s in d.get('streams', []) if s.get('codec_type') == 'audio'), {})
    fps = v.get('avg_frame_rate') or v.get('r_frame_rate') or '0/1'
    try:
        n, dd = fps.split('/')
        fps = round(float(n) / float(dd), 3) if float(dd) else 0
    except (ValueError, ZeroDivisionError):
        fps = 0
    return {'duration': float(d.get('format', {}).get('duration') or 0), 'width': v.get('width'),
            'height': v.get('height'), 'fps': fps, 'vcodec': v.get('codec_name'), 'acodec': a.get('codec_name'),
            'bitrate': int(d.get('format', {}).get('bit_rate') or 0)}


def send_file(handler, path, cors=False):
    """带 Range 的原文件输出。cors=True：本机网页预览（签名前缀）里的字体 / 样式允许跨源读（沙箱 iframe 的来源是 null）。"""
    if not allowed(path) or not os.path.isfile(path):
        return handler.reply(404, {'error': '没有这个文件或不允许读'})
    size = os.path.getsize(path)
    ctype = mimetypes.guess_type(path)[0] or 'application/octet-stream'
    if ctype.startswith('text/') or ctype in ('application/json', 'application/javascript'):
        ctype += '; charset=utf-8'
    rng = handler.headers.get('Range')
    start, end = 0, size - 1
    code = 200
    if rng:
        m = re.fullmatch(r'bytes=(\d*)-(\d*)', rng.strip())
        if m:
            if m.group(1):
                start = int(m.group(1))
                end = int(m.group(2)) if m.group(2) else size - 1
            elif m.group(2):
                start = max(0, size - int(m.group(2)))
            end = min(end, size - 1)
            if start > end:
                handler.send_response(416)
                handler.send_header('Content-Range', f'bytes */{size}')
                handler.send_header('Content-Length', '0')
                handler.end_headers()
                return
            code = 206
    handler.send_response(code)
    handler.send_header('Content-Type', ctype)
    handler.send_header('Accept-Ranges', 'bytes')
    handler.send_header('Cache-Control', 'no-cache')
    handler.send_header('X-Content-Type-Options', 'nosniff')
    if cors and (ctype.startswith('font/') or ctype.startswith('text/css') or path.lower().endswith(('.woff', '.woff2', '.ttf', '.otf'))):
        handler.send_header('Access-Control-Allow-Origin', '*')
    # 网页类文件在查看器里用沙箱 iframe 打开；这里再加一道 CSP，防止它调本机接口
    if ctype.startswith('text/html') or ctype.startswith('image/svg'):
        handler.send_header('Content-Security-Policy', "sandbox allow-scripts; default-src * data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src 'none'")
    elif ctype != 'application/pdf':
        # 其他类型（XHTML、XML 之类浏览器也会当网页执行脚本的）：直接打开时一律是不能跑脚本、不能连接口的沙箱文档。
        # 作为图片 / 视频 / 样式 / fetch 这些子资源加载时，浏览器不看这条，不影响预览
        handler.send_header('Content-Security-Policy', "sandbox; script-src 'none'; connect-src 'none'")
    if code == 206:
        handler.send_header('Content-Range', f'bytes {start}-{end}/{size}')
    handler.send_header('Content-Length', str(end - start + 1))
    handler.end_headers()
    if handler.command == 'HEAD':
        return
    with open(path, 'rb') as f:
        f.seek(start)
        left = end - start + 1
        try:
            while left > 0:
                chunk = f.read(min(1 << 20, left))
                if not chunk:
                    break
                handler.wfile.write(chunk)
                left -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass


def read_text(path, limit=2_000_000):
    if not allowed(path) or not os.path.isfile(path):
        return None
    with open(path, 'rb') as f:
        data = f.read(limit + 1)
    return {'text': data[:limit].decode('utf-8', errors='replace'), 'truncated': len(data) > limit,
            'size': os.path.getsize(path), 'mtime': os.path.getmtime(path)}


def write_text(path, text, expect_mtime=None):
    """只允许改项目根里已存在的文本文件（勾进度、改错字）；文件在别处被改过就拒绝，免得覆盖 Agent 的改动。"""
    real = os.path.realpath(path)
    bases = [os.path.realpath(r) for r in roots()] + [os.path.realpath(p) for p in load_config().get('extra_projects', [])] + [str(p) for p in EXTRA_READ]
    if not any(real.startswith(b.rstrip('/') + '/') for b in bases):
        return {'ok': False, 'error': '只能改项目里、桌面 / 下载 / 文稿 / Obsidian 里的文件'}
    if not os.path.isfile(real) or kind_of(real) not in ('doc', 'code'):
        return {'ok': False, 'error': '只能改已有的文本文件'}
    if os.path.getsize(real) > 2_000_000:
        return {'ok': False, 'error': '文件超过 2 MB，Volvox 只读了前一部分，不能在这里保存（会丢掉后半截）'}
    if expect_mtime and abs(os.path.getmtime(real) - float(expect_mtime)) > 0.001:
        return {'ok': False, 'error': '文件刚被别人改过，先重新打开', 'conflict': True}
    # 临时文件用独占创建 + 随机名（不跟着已有的同名软链接写到别处）；保留原文件权限
    atomic_write(real, text, keep_mode=True, encoding='utf-8')
    return {'ok': True, 'mtime': os.path.getmtime(real)}


# ---------- 项目类型 ----------
TYPE_NAMES = {'video': '视频', 'post': '图文', 'software': '软件', 'data': '数据', 'research': '调研', 'library': '资料'}


def detect_type(path, counts):
    """按项目里的文件猜类型；workspace.json 里 types 手动指定的优先。"""
    manual = load_config().get('types', {}).get(path)
    if manual in TYPE_NAMES:
        return manual
    n = {k: v['n'] for k, v in (counts or {}).items()}
    top = set()
    try:
        top = {e.name.lower() for e in os.scandir(path)}
    except OSError:
        pass
    video, image, doc, code = n.get('video', 0), n.get('image', 0), n.get('doc', 0), n.get('code', 0)
    if any(f.endswith(('.xlsx', '.csv', '.xls')) for f in top) and video == 0:
        return 'data'
    if video >= 3 and ('remotion.config.ts' in top or 'remotion.config.js' in top):
        return 'video'
    if (top & {'package.json', 'pyproject.toml', 'cargo.toml', 'install.sh', 'go.mod', '.git', 'build.gradle', 'src'}
            and code >= 20 and (video < 3 or code >= 100)) or code > 3 * (doc + image + 1):
        return 'software'
    if video >= 10 and doc < 100:
        return 'video'
    if image > 2000 or (doc > 200 and image > 200):
        return 'library'
    if video >= 1 and image < 80 and code < 40:
        return 'video'
    if any('调研' in f or 'research' in f for f in top) and doc >= 3:
        return 'research'
    if 8 <= image <= 400 and doc >= 1 and video == 0:
        return 'post'
    if video >= 3:
        return 'video'
    return 'library'


# ---------- 本机正在监听的端口（软件项目的运行预览） ----------
def listening_ports(project=None):
    try:
        out = subprocess.run(['/usr/sbin/lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn'], capture_output=True,
                             text=True, timeout=5).stdout
    except (subprocess.TimeoutExpired, OSError):
        return []
    res, pid, cmd = [], None, None
    for line in out.splitlines():
        if line.startswith('p'):
            pid = int(line[1:])
        elif line.startswith('c'):
            cmd = line[1:]
        elif line.startswith('n'):
            m = re.search(r'(127\.0\.0\.1|\*|localhost|\[::1\]|\[::\]):(\d+)$', line[1:])
            if m and pid:
                res.append({'pid': pid, 'command': cmd, 'port': int(m.group(2))})
    seen, out2 = set(), []
    for r in res:
        if r['port'] in seen or r['port'] in (8790, 8791):
            continue
        seen.add(r['port'])
        try:
            cwd = subprocess.run(['/usr/sbin/lsof', '-a', '-p', str(r['pid']), '-d', 'cwd', '-Fn'], capture_output=True,
                                 text=True, timeout=3).stdout
            r['cwd'] = next((ln[1:] for ln in cwd.splitlines() if ln.startswith('n')), '')
        except (subprocess.TimeoutExpired, OSError):
            r['cwd'] = ''
        if project and not (r['cwd'] or '').startswith(project):
            continue
        out2.append(r)
    return out2


# ---------- 审片截帧：给终端里的 Agent 看「这一帧」 ----------
def snapshot(path, t, rect=None):
    """从视频（或图片）截一帧存成 png，可选画上框选区域；返回截图路径。存在项目的 .agentbar/截帧/ 里。"""
    if not allowed(path) or not os.path.isfile(path):
        return None
    proj = next((r.rstrip('/') + '/' + path[len(r.rstrip('/')) + 1:].split('/', 1)[0]
                 for r in roots() if path.startswith(r.rstrip('/') + '/')), None)
    out_dir = Path(proj) / '.agentbar' / '截帧' if proj else BASE / 'snaps'
    out_dir.mkdir(parents=True, exist_ok=True)
    t = max(0.0, float(t or 0))
    name = f"{Path(path).stem}-{int(t // 60):02d}m{t % 60:05.2f}s".replace('.', '_') + '.png'
    out = out_dir / name
    vf = []
    if rect and len(rect) == 4:
        x, y, w, h = [max(0.0, min(1.0, float(v))) for v in rect]
        vf.append(f"drawbox=x=iw*{x:.4f}:y=ih*{y:.4f}:w=iw*{w:.4f}:h=ih*{h:.4f}:color=yellow@0.95:t=6")
    cmd = ['/opt/homebrew/bin/ffmpeg', '-loglevel', 'error', '-y']
    if kind_of(path) == 'video':
        cmd += ['-ss', f'{t:.3f}']
    cmd += ['-i', path, '-frames:v', '1']
    if vf:
        cmd += ['-vf', ','.join(vf)]
    cmd.append(str(out))
    try:
        subprocess.run(cmd, capture_output=True, timeout=30)
    except (subprocess.TimeoutExpired, OSError):
        return None
    return str(out) if out.exists() else None


# ---------- 代码改动（git 仓库里：和上次提交比） ----------
def git_diff(path):
    if not allowed(path) or not os.path.isfile(path):
        return None
    d = os.path.dirname(path)
    try:
        top = subprocess.run(['git', '-C', d, 'rev-parse', '--show-toplevel'], capture_output=True, text=True, timeout=5)
        if top.returncode != 0:
            return None
        r = subprocess.run(['git', '-C', d, 'diff', '--no-color', '-U3', 'HEAD', '--', path], capture_output=True,
                           text=True, timeout=10)
        return r.stdout[:400_000] or None
    except (subprocess.TimeoutExpired, OSError):
        return None


# ---------- 外部查看器插件 ----------
PLUGINS = BASE / 'plugins'


def list_plugins():
    out = []
    if not PLUGINS.is_dir():
        return out
    for d in PLUGINS.iterdir():
        try:
            m = json.loads((d / 'plugin.json').read_text())
        except (OSError, ValueError):
            continue
        if not re.fullmatch(r'[\w-]{1,40}', d.name):
            continue
        out.append({'id': d.name, 'name': str(m.get('name') or d.name)[:30], 'icon': str(m.get('icon') or '◇')[:4],
                    'ext': [str(e).lower().lstrip('.') for e in (m.get('ext') or [])][:30],
                    'priority': int(m.get('priority') or 20), 'entry': str(m.get('entry') or 'index.html')})
    return out


def plugin_file(pid, rel):
    if not re.fullmatch(r'[\w-]{1,40}', pid) or '..' in rel:
        return None
    f = (PLUGINS / pid / rel).resolve()
    return f if str(f).startswith(str((PLUGINS / pid).resolve()) + '/') and f.is_file() else None


def git_original(path):
    """git 仓库里这个文件上次提交时的内容（给左右对比用）；不在仓库里返回 None"""
    if not allowed(path) or not os.path.isfile(path):
        return None
    d = os.path.dirname(path)
    try:
        top = subprocess.run(['git', '-C', d, 'rev-parse', '--show-toplevel'], capture_output=True, text=True, timeout=5)
        if top.returncode != 0:
            return None
        rel = os.path.relpath(os.path.realpath(path), os.path.realpath(top.stdout.strip()))
        r = subprocess.run(['git', '-C', top.stdout.strip(), 'show', 'HEAD:' + rel], capture_output=True, timeout=10)
        return r.stdout.decode('utf-8', 'replace')[:2_000_000] if r.returncode == 0 else None
    except (subprocess.TimeoutExpired, OSError):
        return None


def sprite(path, n=12, w=192):
    """视频抽 n 帧横着拼成一张图，鼠标在缩略图上左右划就能扫一遍内容"""
    if not allowed(path) or not os.path.isfile(path) or kind_of(path) != 'video':
        return None
    st = os.stat(path)
    key = hashlib.sha1(f'sprite|{path}|{st.st_mtime}|{st.st_size}|{n}|{w}'.encode()).hexdigest()
    THUMBS.mkdir(parents=True, exist_ok=True)
    out = THUMBS / (key + '.jpg')
    if out.exists():
        _cache_hit(out)
        return out
    dur = (media_info(path) or {}).get('duration') or 0
    if dur <= 0:
        return None
    with _thumb_lock:
        try:
            subprocess.run(['/opt/homebrew/bin/ffmpeg', '-loglevel', 'error', '-y', '-i', path, '-vf',
                            f'fps={n / dur:.5f},scale={w}:-2,tile={n}x1', '-frames:v', '1', '-q:v', '5', str(out)],
                           capture_output=True, timeout=90)
        except (subprocess.TimeoutExpired, OSError):
            pass
    return out if out.exists() else None


# ---------- 新建项目 / 添加已有文件夹 ----------
def new_project(name, ptype='', goal='', parent=''):
    _LP['cfg'] = None   # 项目列表缓存作废，新项目马上出现
    name = (name or '').strip()
    if not name or len(name) > 60 or re.search(r'[/\\:*?"<>|]', name) or name.startswith('.'):
        return {'ok': False, 'error': '项目名不能为空，也不能有 / \\ : * ? " < > | 这些符号'}
    if parent:
        # 放在已有项目下面：建成它的子文件夹，要做的事记进它的 进度.md，不另起一个项目
        if not allowed(parent) or not os.path.isdir(parent):
            return {'ok': False, 'error': '选的项目不存在'}
        sub = os.path.join(parent, name)
        if os.path.exists(sub):
            return {'ok': False, 'error': f'{os.path.basename(parent)} 里已经有叫「{name}」的文件夹了'}
        os.makedirs(sub)
        prog = os.path.join(parent, '进度.md')
        add = f"\n\n## {name}\n\n" + (f"> {goal.strip()}\n\n" if goal else '') + f"- [ ] {name}：把要做的事拆成具体步骤（文件放在 {name}/ 里）\n"
        with open(prog, 'a', encoding='utf-8') as f:
            if not os.path.getsize(prog) if os.path.exists(prog) else True:
                f.write(f"# {os.path.basename(parent)} · 进度\n")
            f.write(add)
        return {'ok': True, 'path': parent, 'sub': sub, 'parent': True}
    rs = roots()
    if not rs:
        return {'ok': False, 'error': '外置盘没挂上，找不到 Claude 文件夹'}
    path = os.path.join(rs[0], name)
    if os.path.exists(path):
        return {'ok': False, 'error': '已经有同名的项目了：' + name}
    os.makedirs(path)
    tname = TYPE_NAMES.get(ptype, '')
    body = f"# {name} · 进度\n\n"
    if goal:
        body += f"> {goal.strip()}\n\n"
    body += "状态：刚开始\n\n## 待办\n\n- [ ] 把要做的事拆成具体步骤\n\n## 已完成\n\n## 文件\n"
    with open(os.path.join(path, '进度.md'), 'w', encoding='utf-8') as f:
        f.write(body)
    if ptype in TYPE_NAMES:
        cfg = load_config()
        cfg.setdefault('types', {})[path] = ptype
        save_config(cfg)
    _LP['cfg'] = None
    return {'ok': True, 'path': path, 'type': tname}


def add_project(path):
    path = os.path.realpath(os.path.expanduser((path or '').strip()))
    if not os.path.isdir(path):
        return {'ok': False, 'error': '这个文件夹不存在'}
    home = str(HOME)
    if path in ('/', home) or not (path.startswith(home + '/') or path.startswith('/Volumes/')):
        return {'ok': False, 'error': '只能添加家目录或外置盘里的文件夹（不能是整个家目录）'}
    cfg = load_config()
    if any(path == os.path.realpath(r) or path.startswith(os.path.realpath(r).rstrip('/') + '/') and path.count('/') == os.path.realpath(r).count('/') + 1 for r in cfg['roots']):
        return {'ok': True, 'path': path, 'already': True}
    extra = cfg.setdefault('extra_projects', [])
    if path not in extra:
        extra.append(path)
    save_config(cfg)
    return {'ok': True, 'path': path}


# ---------- 声音波形（播放器底下那条） ----------
def waveform(path, n=160):
    """把音轨压成 n 个 0~1 的峰值，缓存到 thumbs/"""
    if not allowed(path) or not os.path.isfile(path) or kind_of(path) not in ('video', 'audio'):
        return None
    st = os.stat(path)
    key = hashlib.sha1(f'wave|{path}|{st.st_mtime}|{st.st_size}|{n}'.encode()).hexdigest()
    THUMBS.mkdir(parents=True, exist_ok=True)
    out = THUMBS / (key + '.json')
    if out.exists():
        _cache_hit(out)
        try:
            return json.loads(out.read_text())
        except ValueError:
            pass
    try:
        r = subprocess.run(['/opt/homebrew/bin/ffmpeg', '-v', 'quiet', '-i', path, '-vn', '-ac', '1', '-ar', '2000',
                            '-f', 's16le', '-'], capture_output=True, timeout=60)
    except (subprocess.TimeoutExpired, OSError):
        return None
    data = r.stdout
    cnt = len(data) // 2
    if cnt < n:
        peaks = []
    else:
        import array
        a = array.array('h')
        a.frombytes(data[:cnt * 2])
        step = cnt // n
        peaks = [max(abs(x) for x in a[i * step:(i + 1) * step:4] or [0]) for i in range(n)]
        top = max(peaks) or 1
        peaks = [round(p / top, 3) for p in peaks]
    res = {'peaks': peaks}
    out.write_text(json.dumps(res))
    return res


# ---------- 软件项目首页：最近改动（git） ----------
def _git_unquote(s):
    """git 对带空格、引号等的路径会加双引号并按 C 字符串转义（"新 文件.txt"、"q\\"x.md"）：还原成真实路径"""
    if len(s) < 2 or s[0] != '"' or s[-1] != '"':
        return s
    body, out, i = s[1:-1].encode('utf-8'), bytearray(), 0
    esc = {ord('n'): 10, ord('t'): 9, ord('r'): 13, ord('a'): 7, ord('b'): 8, ord('f'): 12, ord('v'): 11, ord('"'): 34, ord('\\'): 92}
    while i < len(body):
        c = body[i]
        if c == 92 and i + 1 < len(body):
            oc = body[i + 1:i + 4]
            if len(oc) == 3 and all(48 <= x <= 55 for x in oc):   # \344 这种八进制字节
                out.append(int(oc, 8) & 0xFF)
                i += 4
                continue
            out.append(esc.get(body[i + 1], body[i + 1]))
            i += 2
            continue
        out.append(c)
        i += 1
    return out.decode('utf-8', 'replace')


def git_changes(project):
    if not allowed(project) or not os.path.isdir(project):
        return None
    try:
        top = subprocess.run(['git', '-C', project, 'rev-parse', '--show-toplevel'], capture_output=True, text=True, timeout=5)
        if top.returncode != 0:
            return {'git': False}
        root = top.stdout.strip()
        # core.quotePath=false：中文文件名原样输出（不然变成 "\344\270\255…" 八进制转义，这里大量中文文件名）
        g = ['git', '-c', 'core.quotePath=false', '-C', project]
        kw = dict(capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=10)
        st = subprocess.run(g + ['status', '--porcelain', '-uall', '--', '.'], **kw).stdout
        num = subprocess.run(g + ['diff', '--numstat', 'HEAD', '--', '.'], **kw).stdout
        log = subprocess.run(g + ['log', '-6', '--pretty=%h\t%ct\t%s'], **kw).stdout
    except (subprocess.TimeoutExpired, OSError):
        return None
    stats = {}
    for ln in num.splitlines():
        p = ln.split('\t')
        if len(p) == 3:
            stats[_git_unquote(p[2])] = (p[0], p[1])
    files = []
    for ln in st.splitlines()[:60]:
        # 只有改名 / 复制（R / C）的行是「旧名 -> 新名」：普通文件名里本身带 ' -> ' 的不能拆
        code = ln[:2]
        rel = _git_unquote(ln[3:].split(' -> ')[-1] if ('R' in code or 'C' in code) else ln[3:])
        add, rem = stats.get(rel, ('', ''))
        files.append({'path': os.path.join(root, rel), 'code': code.strip() or '?', 'add': add, 'del': rem})
    commits = [dict(zip(('id', 't', 'msg'), l.split('\t', 2))) for l in log.splitlines() if l.count('\t') >= 2]
    return {'git': True, 'files': files, 'commits': commits}


# ---------- 删除项目前的检查：只允许项目根下面一层的文件夹 ----------
def can_trash(path):
    real = os.path.realpath(path or '')
    rs = [os.path.realpath(r) for r in roots()]
    if not os.path.isdir(real) or real in rs or os.path.dirname(real) not in rs:
        return {'ok': False, 'error': '只能删除项目总文件夹下面的项目文件夹'}
    files, size = 0, 0
    for dp, dns, fns in os.walk(real):
        dns[:] = [d for d in dns if d not in ('node_modules', '.git')]
        for f in fns:
            if f.startswith('._'):
                continue
            files += 1
            try:
                size += os.path.getsize(os.path.join(dp, f))
            except OSError:
                pass
            if files >= 50000:
                break
        if files >= 50000:
            break
    return {'ok': True, 'path': real, 'files': files, 'bytes': size}


# ---------- 成片定稿（标星）：存在项目的 .agentbar/定稿.json ----------
def _proj_root(path):
    real = os.path.realpath(path)
    for r in [os.path.realpath(x) for x in roots()] + [os.path.realpath(x) for x in load_config().get('extra_projects', [])]:
        if real.startswith(r.rstrip('/') + '/'):
            rest = real[len(r.rstrip('/')) + 1:]
            return r if r in [os.path.realpath(x) for x in load_config().get('extra_projects', [])] else os.path.join(r, rest.split('/', 1)[0])
    return None


def marks(project):
    if not allowed(project) or not os.path.isdir(project):
        return {}
    try:
        return json.loads((Path(project) / '.agentbar' / '定稿.json').read_text())
    except (OSError, ValueError):
        return {}


def set_mark(path, star=True, note=''):
    if not allowed(path) or not os.path.isfile(path):
        return {'ok': False, 'error': '找不到这个文件'}
    proj = _proj_root(path)
    if not proj:
        return {'ok': False, 'error': '不在任何项目里'}
    m = marks(proj)
    if star:
        m[path] = {'t': time.time(), 'note': note}
    else:
        m.pop(path, None)
    d = Path(proj) / '.agentbar'
    d.mkdir(exist_ok=True)
    (d / '定稿.json').write_text(json.dumps(m, ensure_ascii=False, indent=1))
    return {'ok': True, 'marks': m}


# ---------- 交付包：把选中的文件复制到 项目/交付包/<名字>/ ----------
def package(project, files, name=''):
    import shutil
    if not allowed(project) or not os.path.isdir(project) or not files:
        return {'ok': False, 'error': '没有要打包的文件'}
    name = re.sub(r'[/\\:*?"<>|]', '-', (name or time.strftime('%Y-%m-%d %H%M')).strip())[:60] or time.strftime('%Y-%m-%d %H%M')
    out = Path(project) / '交付包' / name
    out.mkdir(parents=True, exist_ok=True)
    done = []
    for f in files[:200]:
        if not allowed(f) or not os.path.isfile(f) or not os.path.realpath(f).startswith(os.path.realpath(project) + '/'):
            continue
        dst = out / os.path.basename(f)
        i = 2
        while dst.exists():
            dst = out / f'{Path(f).stem}-{i}{Path(f).suffix}'
            i += 1
        shutil.copy2(f, dst)
        done.append(str(dst))
    return {'ok': bool(done), 'dir': str(out), 'files': done, 'error': '' if done else '一个都没复制成'}


# ---------- 撤销本任务改动：派活前给项目里的文字类文件拍快照，撤销时恢复 ----------
SNAP_DIR = BASE / 'snapshots'
SNAP_EXT = {'.md', '.txt', '.srt', '.ass', '.vtt', '.json', '.csv', '.tsv', '.yaml', '.yml', '.toml', '.html', '.css', '.js', '.mjs', '.ts', '.tsx',
            '.jsx', '.py', '.sh', '.swift', '.go', '.rs', '.java', '.kt', '.rb', '.php', '.vue', '.svelte', '.sql', '.xml', '.ini', '.cfg', '.tex'}
SNAP_SKIP = {'.git', 'node_modules', '.agentbar', '交付包', '__pycache__', '.venv', 'venv', 'dist', 'build', '.next', '撤销时移走'}


def _snap_walk(project):
    """项目里的文字类文件；软链接（文件或目录）一律跳过，免得快照 / 恢复跟着链接跑到项目外。"""
    for dp, dns, fns in os.walk(project):
        dns[:] = [d for d in dns if d not in SNAP_SKIP and not d.startswith('._') and not os.path.islink(os.path.join(dp, d))]
        for f in fns:
            if f.startswith('._') or os.path.splitext(f)[1].lower() not in SNAP_EXT:
                continue
            p = os.path.join(dp, f)
            try:
                st = os.lstat(p)
            except OSError:
                continue
            if stat.S_ISREG(st.st_mode) and st.st_size <= 2_000_000:
                yield p, st


def _inside(project, path, allow_self=False):
    """path 解析掉所有软链接后还在项目里；恢复项目根目录里被删的文件时，其父目录就是项目根目录本身（allow_self=True）。"""
    real, base = os.path.realpath(path), os.path.realpath(project)
    return (allow_self and real == base) or real.startswith(base.rstrip('/') + '/')


def snapshot_task(key, project):
    import shutil
    if not re.fullmatch(r'[\w:.-]{3,80}', key or '') or not allowed(project) or not os.path.isdir(project):
        return {'ok': False, 'error': '参数不对'}
    if os.path.realpath(project) in [os.path.realpath(r) for r in roots()]:
        return {'ok': False, 'error': '总调度在全部项目的总文件夹里，不拍快照'}
    out = SNAP_DIR / key.replace(':', '_')
    if out.exists():
        return {'ok': True, 'existing': True}
    files, total, manifest, known, complete = 0, 0, {}, [], True
    for p, st in _snap_walk(project):
        rel = os.path.relpath(p, project)
        known.append(rel)          # 派活前就有的文件，全部记名字（即使超了上限没拷进快照）
        if not complete:
            continue
        if total + st.st_size > 300_000_000 or files >= 20000:
            complete = False
            continue
        dst = out / 'files' / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        try:
            shutil.copy2(p, dst)
        except OSError:
            complete = False
            continue
        manifest[rel] = [st.st_mtime, st.st_size]
        files += 1
        total += st.st_size
    (out / 'manifest.json').write_text(json.dumps({'project': project, 't': time.time(), 'files': manifest, 'known': known,
                                                   'complete': complete}, ensure_ascii=False))
    return {'ok': True, 'files': files, 'bytes': total, 'complete': complete}


def undo_task(key, project, apply=False, confirm=None):
    """不带 apply：列出要恢复 / 移走的文件。带 apply：只处理用户在预览里看到并确认过的那些（confirm），
    而且预览之后又被改过的文件不动，逐项报告。"""
    import shutil
    out = SNAP_DIR / (key or '').replace(':', '_')
    try:
        man = json.loads((out / 'manifest.json').read_text())
    except (OSError, ValueError):
        return {'ok': False, 'error': '这个任务没有快照（派活时太早、或是总调度 / 别处开的对话）'}
    if man.get('project') != project:
        return {'ok': False, 'error': '快照不是这个项目的'}
    t0, old = man['t'], man['files']
    known = set(man.get('known') or old)       # 旧快照没有 known：退回用拷进去的清单
    changed, deleted, created, unsaved = [], [], [], []
    now = {}
    for p, st in _snap_walk(project):
        rel = os.path.relpath(p, project)
        now[rel] = st
        if rel in old:
            if abs(st.st_mtime - old[rel][0]) > 0.01 or st.st_size != old[rel][1]:
                changed.append(rel)
        elif rel in known:
            if st.st_mtime > t0:
                unsaved.append(rel)            # 派活前就有、但没拷进快照：恢复不了，也绝不当成新建移走
        elif st.st_mtime > t0:
            created.append(rel)
    deleted = [rel for rel in old if rel not in now and not os.path.lexists(os.path.join(project, rel))]
    res = {'ok': True, 'snapshot_t': t0, 'complete': man.get('complete', True), 'now_t': time.time(),
           'changed': changed, 'deleted': deleted, 'created': created, 'unsaved': unsaved[:200]}
    if not apply:
        return res
    confirm = confirm or {}
    since = float(confirm.get('t') or 0)
    ok_set = {k: set(confirm.get(k) or []) for k in ('changed', 'deleted', 'created')}
    skipped = []

    def fresh(rel):
        st = now.get(rel)
        return st is None or not since or st.st_mtime <= since

    moved_dir = Path(project) / '撤销时移走' / time.strftime('%m%d-%H%M%S')
    backed, restored, moved = [], [], []
    for kind, rels in (('changed', changed), ('deleted', deleted)):
        for rel in rels:
            if rel not in ok_set[kind] or not fresh(rel):
                skipped.append(rel)
                continue
            src = out / 'files' / rel
            dst = Path(project) / rel
            if not src.is_file() or not _inside(project, dst.parent if not dst.exists() else dst, allow_self=not dst.exists()) or dst.is_symlink():
                skipped.append(rel)
                continue
            # 盖回去之前，把现在这一版先挪进「撤销时移走」：撤销点错了 / 里面有别人后来改的，都还找得回来
            if dst.exists():
                keep = moved_dir / '撤销前的版本' / rel
                keep.parent.mkdir(parents=True, exist_ok=True)
                try:
                    shutil.copy2(dst, keep)
                    backed.append(rel)
                except OSError:
                    skipped.append(rel)
                    continue   # 备份不成就不动这个文件
            try:
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dst)
                restored.append(rel)
            except OSError:
                skipped.append(rel)
    for rel in created:
        src = Path(project) / rel
        if rel not in ok_set['created'] or not fresh(rel) or src.is_symlink() or not _inside(project, src):
            skipped.append(rel)
            continue
        dst = moved_dir / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        try:
            shutil.move(str(src), str(dst))
            moved.append(rel)
        except OSError:
            skipped.append(rel)
    res.update(moved_to=str(moved_dir) if (moved or backed) else '', backed=len(backed),
               restored=restored, moved=moved, skipped=skipped[:200], skipped_n=len(skipped))
    return res



# ---------- 每句话之前的快照：「退回到这句之前」（12-06） ----------
# 存法：snapshots/msg/<任务>/m-<时间>.json 记每个文字类文件的 mtime / 大小 / 内容编号；内容放 blobs/<sha1>，
# 没变的文件沿用上一份的编号、不重复拷。每个任务最多留 40 份，旧的连同没人用的内容一起清掉。
MSNAP = SNAP_DIR / 'msg'
MSNAP_KEEP = 40


def _msnap_ok(key, project):
    chats = os.path.realpath(str(BASE / 'chats'))
    return (re.fullmatch(r'[\w:.-]{3,80}', key or '') and os.path.isdir(project or '')
            and (allowed(project) or os.path.realpath(project) == chats)
            and os.path.realpath(project) not in [os.path.realpath(r) for r in roots()])


def _msnap_list(d):
    return sorted(d.glob('m-*.json'), key=lambda f: float(f.stem[2:]))


def snapshot_msg(key, project):
    import hashlib
    import shutil
    if not _msnap_ok(key, project):
        return {'ok': False, 'error': '这里不拍快照'}
    d = MSNAP / key.replace(':', '_')
    blobs = d / 'blobs'
    blobs.mkdir(parents=True, exist_ok=True)
    prev = {}
    lst = _msnap_list(d)
    if lst:
        try:
            prev = json.loads(lst[-1].read_text()).get('files', {})
        except (OSError, ValueError):
            prev = {}
    files, total, complete = {}, 0, True
    for p, st in _snap_walk(project):
        rel = os.path.relpath(p, project)
        old = prev.get(rel)
        if old and abs(old[0] - st.st_mtime) < 0.01 and old[1] == st.st_size and (blobs / old[2]).exists():
            files[rel] = old
            continue
        if total + st.st_size > 200_000_000 or len(files) >= 20000:
            complete = False
            continue
        try:
            h = hashlib.sha1(open(p, 'rb').read()).hexdigest()
            if not (blobs / h).exists():
                shutil.copy2(p, blobs / h)
            files[rel] = [st.st_mtime, st.st_size, h]
            total += st.st_size
        except OSError:
            complete = False
    t = time.time()
    (d / f'm-{t:.3f}.json').write_text(json.dumps({'project': project, 't': t, 'files': files, 'complete': complete}, ensure_ascii=False))
    lst = _msnap_list(d)
    if len(lst) > MSNAP_KEEP:
        for f in lst[:-MSNAP_KEEP]:
            f.unlink()
        used = set()
        for f in _msnap_list(d):
            try:
                used |= {v[2] for v in json.loads(f.read_text()).get('files', {}).values()}
            except (OSError, ValueError):
                pass
        for b in blobs.iterdir():
            if b.name not in used:
                b.unlink()
    return {'ok': True, 'id': t, 'complete': complete}


def rewind_msg(key, project, at, apply=False, confirm=None):
    """退回到「at 这一刻发出的那句话」之前：用那句话发出前最近的一份快照。
    不带 apply：列出会恢复 / 移走的文件；带 apply：只处理确认过的，确认之后又被改过的跳过。"""
    import shutil
    if not _msnap_ok(key, project):
        return {'ok': False, 'error': '这里没有快照'}
    d = MSNAP / key.replace(':', '_')
    snap = None
    for f in _msnap_list(d):
        if float(f.stem[2:]) <= float(at) + 3:
            snap = f
    if not snap:
        return {'ok': False, 'error': '这句话发出前没拍到快照（这个功能上线之前的对话，或者发得太早）'}
    man = json.loads(snap.read_text())
    if man.get('project') != project:
        return {'ok': False, 'error': '快照不是这个项目的'}
    t0, old = man['t'], man['files']
    changed, created, now = [], [], {}
    for p, st in _snap_walk(project):
        rel = os.path.relpath(p, project)
        now[rel] = st
        if rel in old:
            if abs(st.st_mtime - old[rel][0]) > 0.01 or st.st_size != old[rel][1]:
                changed.append(rel)
        elif st.st_mtime > t0:
            created.append(rel)
    deleted = [rel for rel in old if rel not in now and not os.path.lexists(os.path.join(project, rel))]
    res = {'ok': True, 'snapshot_t': t0, 'complete': man.get('complete', True), 'now_t': time.time(),
           'changed': changed, 'deleted': deleted, 'created': created}
    if not apply:
        return res
    confirm = confirm or {}
    since = float(confirm.get('t') or 0)
    ok_set = {k: set(confirm.get(k) or []) for k in ('changed', 'deleted', 'created')}
    fresh = lambda rel: rel not in now or not since or now[rel].st_mtime <= since
    moved_dir = Path(project) / '撤销时移走' / time.strftime('%m%d-%H%M%S')
    restored, moved, backed, skipped = [], [], 0, []
    for kind, rels in (('changed', changed), ('deleted', deleted)):
        for rel in rels:
            src, dst = d / 'blobs' / old[rel][2], Path(project) / rel
            if rel not in ok_set[kind] or not fresh(rel) or not src.is_file() or dst.is_symlink() or not _inside(project, dst.parent if not dst.exists() else dst, allow_self=not dst.exists()):
                skipped.append(rel)
                continue
            if dst.exists():   # 盖回去之前，现在这一版先留一份
                keep = moved_dir / '撤销前的版本' / rel
                keep.parent.mkdir(parents=True, exist_ok=True)
                try:
                    shutil.copy2(dst, keep)
                    backed += 1
                except OSError:
                    skipped.append(rel)
                    continue
            try:
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(src, dst)
                restored.append(rel)
            except OSError:
                skipped.append(rel)
    for rel in created:
        src = Path(project) / rel
        if rel not in ok_set['created'] or not fresh(rel) or src.is_symlink() or not _inside(project, src):
            skipped.append(rel)
            continue
        dst = moved_dir / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        try:
            shutil.move(str(src), str(dst))
            moved.append(rel)
        except OSError:
            skipped.append(rel)
    res.update(moved_to=str(moved_dir) if (moved or backed) else '', backed=backed, restored=restored, moved=moved,
               skipped=skipped[:200], skipped_n=len(skipped))
    return res


# ---------- 定期清理 Volvox 自己生成的缓存（12-07） ----------
# 以前 snapshots/（撤销用的快照，内置盘）和 thumbs/（缩略图 / 波形 / 拼图）只增不删，几天就一百多 MB。
# 只清这两个文件夹里、按 Volvox 自己的命名规则生成的东西；名字对不上的、链接、拿不准的一律不动。
_PRUNE = {'t': 0}
_THUMB_NAME = re.compile(r'[0-9a-f]{40}\.(png|jpg|json)')


def prune_cache(days=30, force=False):
    """一天最多跑一次（monitor.index_loop 每 10 分钟叫一次）。清掉：
    - thumbs/<40 位编号>.png|jpg|json：最后修改和最后读取都在 days 天前（要用时会重新生成）；
    - thumbs/tmp-<编号>/：生成缩略图的临时文件夹，没收拾掉又过了 1 天的（只删里面的普通文件再删空文件夹）；
    - snapshots/<任务>/：派活前拍的快照，拍的时间和文件夹最后改动都在 days 天前（这么久的任务不会再撤销）；
    - snapshots/msg/<任务>/：每句话前的快照，这个任务最新一份也在 days 天前的，整个任务的快照一起删。
    返回删了多少项。"""
    import shutil
    now = time.time()
    if not force and now - _PRUNE['t'] < 86400:
        return 0
    _PRUNE['t'] = now
    cutoff, n = now - 86400 * days, 0

    def old_dir(d, extra_times=()):
        st = os.lstat(d)
        return stat.S_ISDIR(st.st_mode) and max([st.st_mtime, *extra_times]) < cutoff

    if THUMBS.is_dir():
        for f in THUMBS.iterdir():
            try:
                st = os.lstat(f)
                if _THUMB_NAME.fullmatch(f.name) and stat.S_ISREG(st.st_mode) and max(st.st_mtime, st.st_atime) < cutoff:
                    f.unlink()
                    n += 1
                elif re.fullmatch(r'tmp-[0-9a-f]{40}', f.name) and stat.S_ISDIR(st.st_mode) and st.st_mtime < now - 86400:
                    for x in f.iterdir():
                        if stat.S_ISREG(os.lstat(x).st_mode):
                            x.unlink()
                    f.rmdir()     # 里面还有别的东西（子文件夹）就删不掉，留着
                    n += 1
            except OSError:
                continue
    if SNAP_DIR.is_dir():
        for d in SNAP_DIR.iterdir():
            if d.name == 'msg' or not re.fullmatch(r'[\w.-]{3,80}', d.name):
                continue
            try:
                times = []
                try:
                    times.append(float(json.loads((d / 'manifest.json').read_text()).get('t') or 0))
                except (OSError, ValueError, TypeError, AttributeError):
                    pass   # 没有清单（拍到一半断了）：只看文件夹的时间
                if old_dir(d, times):
                    shutil.rmtree(d)   # 顶层是链接时 rmtree 会拒绝；里面的链接只删链接本身
                    n += 1
            except OSError:
                continue
    if MSNAP.is_dir():
        for d in MSNAP.iterdir():
            if not re.fullmatch(r'[\w.-]{3,80}', d.name):
                continue
            try:
                times = [os.lstat(f).st_mtime for f in _msnap_list(d)]
                if old_dir(d, times) and old_dir(d / 'blobs' if (d / 'blobs').is_dir() else d):
                    times = [os.lstat(f).st_mtime for f in _msnap_list(d)]   # 删之前再看一眼：刚好又拍了一份就不删
                    if max(times or [0]) < cutoff:
                        shutil.rmtree(d)
                        n += 1
            except (OSError, ValueError):
                continue
    return n


# ---------- 归到某个项目下面：关联文件夹不再单独算项目 ----------
def set_parent(child, parent):
    cfg = load_config()
    par = cfg.setdefault('parents', {})
    if not parent:
        par.pop(child, None)
    else:
        if child == parent or not os.path.isdir(child) or not os.path.isdir(parent):
            return {'ok': False, 'error': '选的项目不对'}
        if par.get(parent) == child:
            return {'ok': False, 'error': '不能互相归到对方下面'}
        par[child] = parent
        for k, v in list(par.items()):   # 原来归到 child 下面的，跟着一起归到 parent
            if v == child:
                par[k] = parent
    save_config(cfg)
    return {'ok': True, 'parents': par}
