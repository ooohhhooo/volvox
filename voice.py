"""Volvox 语音：选声音 / 试听 / 念给你听 / 说话转文字（本机 whisper，按需启动，闲置自动关）。

设置存在 ~/Library/Application Support/Volvox/voice.json：
  voice（say 的声音全名）、name / lang（菜单栏 AVSpeech 用）、rate（0.7～1.6 倍）、
  readout_replies（做完时念结论第一句）、readout_dispatch（派活做完时念回执）、model（whisper 模型路径；留空 = 按常见位置自动找）
"""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import threading
import time
import urllib.request
import uuid

from fsutil import atomic_write   # 原子写（临时文件 + os.replace），各模块共用一份

ROOT = Path(os.environ.get('VOLVOX_RUNTIME') or Path.home() / 'Library/Application Support/Volvox')
CFG = ROOT / 'voice.json'
WS_PORT = 8792
# whisper 模型没在设置里指定时，按这些常见位置自动找（都没有 = 没配置，不再默认指向某台机器上的私人路径）
MODEL_DIRS = [ROOT / 'models', Path.home() / 'Library/Application Support/Volvox/models',
              Path('/opt/homebrew/share/whisper-cpp'), Path('/opt/homebrew/share/whisper-cpp/models'),      # Homebrew（Apple 芯片）
              Path('/usr/local/share/whisper-cpp'), Path('/usr/local/share/whisper-cpp/models'),            # Homebrew（Intel）
              Path.home() / 'whisper.cpp/models', Path.home() / '.cache/whisper.cpp', Path.home() / '.cache/whisper']
MODEL_PREFER = ['large-v3-turbo', 'large-v3', 'large', 'medium', 'small', 'base', 'tiny']   # 同一处有好几个时先挑准的
GUESS = {'t': 0.0, 'path': ''}
LOCK = threading.Lock()

# 四个角色的声音（豆包语音合成 3.0；Gemini 按人设选、用户 12-04 定的主选）
ROLES = {
    'claude': {'name': 'Claude', 'label': '知性温婉', 'voice_id': 'ICL_uranus_female_zh_zhixingwenwan_tob_v3',
               'instruction': '语气温润从容，节奏舒缓，吐字柔和', 'sample': 'Claude 这轮做完了：首页改好了，要我接着做手机版吗？'},
    'codex': {'name': 'Codex', 'label': '理性圆子', 'voice_id': 'ICL_uranus_female_zh_lixingyuanzi_tob_v3',
              'instruction': '语调冷静克制，语速干脆，不拖泥带水', 'sample': 'Codex 派活做完了：脚本写好了，十二个测试全部通过。'},
    'gemini': {'name': 'Gemini', 'label': '俏皮女声', 'voice_id': 'multi_female_qiaopinv_v3_uranus_bigtts',
               'instruction': '语气轻快灵动，带点好奇与分享的雀跃', 'sample': 'Gemini 看完视频啦：开头三秒有点慢，我标了两处可以剪的地方！'},
    'grok': {'name': 'Grok', 'label': '活泼刁蛮', 'voice_id': 'ICL_uranus_female_zh_huopodiaoman_tob_v3',
             'instruction': '语气自信张扬，略带傲气，句尾利落上扬', 'sample': 'Grok 搞定了：今天的热点本小姐都翻过了，最值得做的就这三条。'},
}
ALIAS = {'fable': 'claude', 'google': 'gemini', 'antigravity': 'gemini', 'agy': 'gemini', 'grokbuild': 'grok'}
CACHE = ROOT / 'tts-cache'
KEYFILE = ROOT / '.volc_key'
TTS_LOCK = threading.Lock()


def role(agent):
    a = ALIAS.get(str(agent or '').lower(), str(agent or '').lower())
    return a if a in ROLES else 'claude'


def _speech_cli():
    p = _which('speech-cli')
    if p:
        return p
    p = Path.home() / '.npm-global/bin/speech-cli'
    return str(p) if p.exists() else ''


def tts(text, agent=''):
    """用角色的声音合成一句，返回 mp3 字节；合成不了返回 None（调用方退回系统声音）。同一句话有缓存，不重复花字数。"""
    text = re.sub(r'\s+', ' ', str(text or '')).strip()[:400]
    if not text:
        return None
    d = load()
    v = ROLES[role(agent)]
    rate = max(-50, min(100, int(round((float(d.get('rate') or 1) - 1) * 100))))
    h = hashlib.sha1(f"{v['voice_id']}|{v['instruction']}|{rate}|{text}".encode()).hexdigest()[:24]
    CACHE.mkdir(parents=True, exist_ok=True)
    f = CACHE / f'{h}.mp3'
    if f.exists() and f.stat().st_size > 500:
        os.utime(f)
        return f.read_bytes()
    cli = _speech_cli()
    key = d.get('volc_key') or ''
    if not cli or not key:
        return None
    with TTS_LOCK:   # 密钥写成只有你能读的文件交给命令行（不放进命令参数）
        if not KEYFILE.exists() or KEYFILE.read_text() != key:
            atomic_write(KEYFILE, key, mode=0o600)
    out = CACHE / f'{h}.{uuid.uuid4().hex[:6]}.part.mp3'
    args = [cli, 'tts', '--auth', 'api-key', '--api-key-file', str(KEYFILE), '--model', 'seed-tts-3.0',
            '--voice-id', v['voice_id'], '--instruction', v['instruction'], '--text', text,
            '--output', str(out), '--force', '--timeout', '20s']
    if rate:
        args += ['--speech-rate', str(rate)]
    env = dict(os.environ, PATH=os.pathsep.join([str(Path.home() / '.npm-global/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', os.environ.get('PATH', '')]))
    try:
        subprocess.run(args, capture_output=True, timeout=30, env=env)
        if out.exists() and out.stat().st_size > 500:
            out.replace(f)
            _prune()
            add_usage(len(text) + len(v['instruction']))
            return f.read_bytes()
    except (OSError, subprocess.SubprocessError):
        pass
    finally:
        try:
            out.unlink()
        except OSError:
            pass
    return None


USAGE = ROOT / 'tts-usage.json'


def add_usage(n):
    with TTS_LOCK:
        try:
            u = json.loads(USAGE.read_text())
        except (OSError, ValueError):
            u = {}
        u['since'] = int(u.get('since', 0)) + int(n)   # 上次查到真实余量之后合成的字数
        USAGE.write_text(json.dumps(u))


def usage_since(reset=False):
    with TTS_LOCK:
        try:
            n = int(json.loads(USAGE.read_text()).get('since', 0))
        except (OSError, ValueError):
            n = 0
        if reset:
            USAGE.write_text(json.dumps({'since': 0}))
        return n


def _prune(keep=400):
    try:
        fs = sorted(CACHE.glob('*.mp3'), key=lambda p: p.stat().st_mtime)
        for p in fs[:-keep]:
            p.unlink()
    except OSError:
        pass


def _which(n):
    return shutil.which(n, path=os.pathsep.join(['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', os.environ.get('PATH', '')]))


def guess_model():
    """按常见位置找一个 whisper 模型（ggml-*.bin），找不到返回 ''。结果记 30 秒：load() 调得很勤，不用每次都翻目录。"""
    now = time.time()
    if now - GUESS['t'] < 30 and (not GUESS['path'] or os.path.exists(GUESS['path'])):
        return GUESS['path']
    found = []
    for d in MODEL_DIRS:
        try:
            # for-tests-*：Homebrew 装 whisper-cpp 时自带的测试用假模型，识别不出字，不算
            found += [p for p in sorted(d.glob('ggml-*.bin')) if p.is_file() and p.stat().st_size > 10_000_000]
        except OSError:
            continue
        if found:
            break   # 排在前面的位置优先（Volvox 自己的 models 文件夹最先）

    def rank(p):
        return next((i for i, k in enumerate(MODEL_PREFER) if k in p.name), len(MODEL_PREFER))
    GUESS.update(t=now, path=str(min(found, key=rank)) if found else '')
    return GUESS['path']


def _stored():
    """设置文件里存的原样（没存的用默认值），不含自动找到的模型路径。"""
    d = {'voice': 'Tingting', 'name': 'Tingting', 'lang': 'zh-CN', 'rate': 1.0, 'readout_replies': True, 'readout_dispatch': True, 'model': ''}
    try:
        d.update(json.loads(CFG.read_text()))
    except (OSError, ValueError):
        pass
    return d


def load():
    d = _stored()
    if not d.get('model'):   # 设置里填过的原样用；没填才自动找
        d['model'] = guess_model()
    return d


def save(patch):
    d = _stored()   # 自动找到的模型路径不写进设置：留空就一直是「自动找」，模型挪了地方也跟得上
    for k in ('voice', 'name', 'lang', 'model', 'volc_appid', 'volc_token', 'volc_key'):
        if k in patch and (k not in ('volc_token', 'volc_key') or patch[k]):   # 密钥留空 = 不改
            d[k] = str(patch[k]).strip()[:300]
    if 'rate' in patch:
        d['rate'] = max(0.6, min(1.8, float(patch['rate'] or 1)))
    for k in ('readout_replies', 'readout_dispatch'):
        if k in patch:
            d[k] = bool(patch[k])
    atomic_write(CFG, json.dumps(d, ensure_ascii=False, indent=1), mode=0o600)   # 里面有火山的密钥：只有你自己能读
    GUESS['t'] = 0   # 刚改过设置：下次重新找一遍模型
    return public()


def public(d=None):
    """给页面看的设置：密钥只说填没填，不给原文。"""
    d = dict(d or load())
    d['volc_token_set'] = bool(d.pop('volc_token', ''))
    d['volc_key_set'] = bool(d.pop('volc_key', ''))
    d['roles'] = [{'agent': k, **{x: v[x] for x in ('name', 'label', 'instruction', 'sample')}} for k, v in ROLES.items()]
    return d


def voices():
    """系统里能用的中文声音（含以后下载的增强版 / 高级版）。"""
    out = []
    try:
        txt = subprocess.run(['say', '-v', '?'], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError):
        return out
    for ln in txt.splitlines():
        m = re.match(r'^(.+?)\s{2,}([a-z]{2,3}_[A-Z]{2})\s+#\s*(.*)$', ln)
        if not m or not re.match(r'^(zh|yue)_', m.group(2)):
            continue
        full, lang, sample = m.group(1).strip(), m.group(2), m.group(3)
        name = re.sub(r'\s*\(.*\)$', '', full).strip()
        quality = '高级' if re.search(r'premium|高级', full, re.I) else '增强' if re.search(r'enhanced|增强', full, re.I) else ''
        region = {'zh_CN': '普通话', 'zh_TW': '台湾国语', 'zh_HK': '粤语', 'yue_CN': '粤语'}.get(lang, lang)
        out.append({'voice': full, 'name': name, 'lang': lang.replace('_', '-'), 'region': region, 'quality': quality, 'sample': sample})
    out.sort(key=lambda v: (v['lang'] != 'zh-CN', v['quality'] == '', v['name']))
    return out


# ---------------------------------------------------------------- 念给你听
SAY = {'proc': None}


def speakable(text, limit=90):
    """回复 → 能念的一两句：去掉代码、链接、Markdown 符号和路径。"""
    t = re.sub(r'```[\s\S]*?```', '', str(text or ''))
    t = re.sub(r'`[^`]*`', '', t)
    t = re.sub(r'!\[[^\]]*\]\([^)]*\)', '', t)
    t = re.sub(r'\[([^\]]+)\]\([^)]*\)', r'\1', t)
    t = re.sub(r'^\s*\|.*\|\s*$', '', t, flags=re.M)          # 表格
    t = re.sub(r'(?m)^\s*([#>*\-+]|\d+\.)\s*', '', t)
    t = re.sub(r'[*_~#]+', '', t)
    t = re.sub(r'(/[\w.\-一-鿿 ]+)+', '', t)            # 路径
    t = re.sub(r'\s+', ' ', t).strip()
    if len(t) <= limit:
        return t
    cut = max(t.rfind(c, 0, limit) for c in '。！？；!?')
    return (t[:cut + 1] if cut > 20 else t[:limit] + '…')


def speak(text, wait=False, voice=None, rate=None):
    stop()
    d = load()
    text = str(text or '').strip()
    if not text:
        return
    # '--'：后面的都当要念的字（以「-」开头的文字不会被 say 当成 -o / -f 这类参数）
    cmd = ['say', '-v', voice or d['voice'], '-r', str(int(185 * float(rate or d['rate']))), '--', text]
    try:
        p = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError:
        return
    SAY['proc'] = p
    if wait:
        try:
            p.wait(timeout=120)
        except subprocess.TimeoutExpired:
            p.kill()


def stop():
    p = SAY.get('proc')
    if p and p.poll() is None:
        try:
            p.terminate()
        except OSError:
            pass
    SAY['proc'] = None


# ---------------------------------------------------------------- 说话转文字（本机 whisper-server，按需启动）
WS = {'proc': None, 'last': 0}


def whisper_status():
    d = load()
    return {'bin': bool(_which('whisper-server')), 'ffmpeg': bool(_which('ffmpeg')), 'model': d['model'],
            'model_ok': bool(d['model'] and os.path.exists(d['model'])), 'running': bool(WS['proc'] and WS['proc'].poll() is None)}


def _alive():
    try:
        urllib.request.urlopen(f'http://127.0.0.1:{WS_PORT}/', timeout=1)
        return True
    except Exception:
        return False


def ensure_server():
    with LOCK:
        if _alive():
            # 已经有在跑的（包括后台重启前留下来的那个）：直接用，不再另开一个（以前每重启一次后台就多一个 600MB 的孤儿进程）
            WS['last'] = time.time()
            return
        st = whisper_status()
        if not st['bin']:
            raise ValueError('没装 whisper（brew install whisper-cpp）')
        if not st['model_ok']:
            raise ValueError('找不到 whisper 模型文件，在设置 → 语音里指定一下')
        # with：子进程拿到自己的一份日志句柄，后台这边用完就关（以前每启动一次漏一个文件句柄）
        with open(ROOT / 'whisper.log', 'a') as log:
            p = WS['proc'] = subprocess.Popen([_which('whisper-server'), '-m', load()['model'], '--host', '127.0.0.1', '--port', str(WS_PORT), '-l', 'zh', '--convert'],
                                              stdout=log, stderr=log, start_new_session=True,
                                              env={**os.environ, 'PATH': '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin'})
        for _ in range(240):   # 模型文件大（放在外接盘上更慢），第一次加载可能要半分钟以上
            time.sleep(0.5)
            if _alive():
                break
            if p.poll() is not None:   # 进程已经退出（模型文件坏了、端口被占……）：不用再干等到 120 秒
                WS['proc'] = None
                raise ValueError(f'语音转文字服务没起来（退出码 {p.returncode}），详情看运行目录里的 whisper.log')
        else:
            _kill(p)   # 等太久：把这个占着 600MB 的半成品进程关掉，不留孤儿
            WS['proc'] = None
            raise ValueError('语音模型加载太久了，再试一次')
        WS['last'] = time.time()


def _kill(p):
    """先礼后兵：SIGTERM 等 3 秒，不走就 SIGKILL，最后收尸（不留僵尸进程）。"""
    if not p or p.poll() is not None:
        return
    for sig, wait in ((signal.SIGTERM, 3), (signal.SIGKILL, 2)):
        try:
            os.killpg(p.pid, sig)
        except OSError:
            pass
        try:
            p.wait(timeout=wait)
            return
        except subprocess.TimeoutExpired:
            continue


def _stop_all():
    """关掉这个端口上所有 whisper-server（自己开的 + 后台重启前留下的孤儿）。"""
    _kill(WS.get('proc'))
    WS['proc'] = None
    try:
        subprocess.run(['pkill', '-f', rf'^[^ ]*whisper-server -m .* --port {WS_PORT}( |$)'], timeout=5, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        pass


def idle_loop():
    """5 分钟没人说话就关掉（模型常驻要占 600MB 内存）。后台刚启动时 last=0：之前留下的会在半分钟后被关掉。"""
    while True:
        time.sleep(30)
        if time.time() - WS['last'] > 300 and (WS.get('proc') or _alive()):
            with LOCK:
                if time.time() - WS['last'] > 300:
                    _stop_all()


def transcribe(b64, mime=''):
    raw = base64.b64decode(b64 or '')
    if len(raw) < 1000:
        return ''
    ensure_server()
    ext = 'webm' if 'webm' in mime else 'm4a' if ('mp4' in mime or 'aac' in mime) else 'ogg' if 'ogg' in mime else 'wav'
    f = ROOT / 'voice-tmp' / f'{uuid.uuid4().hex}.{ext}'
    f.parent.mkdir(exist_ok=True)
    f.write_bytes(raw)
    try:
        bnd = uuid.uuid4().hex
        body = (f'--{bnd}\r\nContent-Disposition: form-data; name="file"; filename="{f.name}"\r\nContent-Type: application/octet-stream\r\n\r\n').encode() + raw + \
               (f'\r\n--{bnd}\r\nContent-Disposition: form-data; name="response_format"\r\n\r\njson\r\n--{bnd}--\r\n').encode()
        req = urllib.request.Request(f'http://127.0.0.1:{WS_PORT}/inference', data=body, headers={'Content-Type': f'multipart/form-data; boundary={bnd}'}, method='POST')
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                text = json.loads(r.read()).get('text', '')
        except (OSError, ValueError) as e:
            raise ValueError('转文字没成功：' + str(e)[:120])
    finally:
        try:
            f.unlink()
        except OSError:
            pass
    WS['last'] = time.time()
    text = re.sub(r'\s*\n\s*', '', text).strip()
    text = text.replace(',', '，').replace('?', '？').replace('!', '！').replace(':', '：').replace(';', '；')
    if re.fullmatch(r'[\s，。？！…]*|(字幕由.*|谢谢观看|謝謝觀看|谢谢收看|请不吝点赞.*|.*订阅.*频道.*)[。！]?', text):   # 没说话时 whisper 会编一句「谢谢观看」
        return ''
    return text
