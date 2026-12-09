"""把一份补丁 3 方合并回项目：派活（dispatch.merge）和手动并行（parallel.merge）共用。

以前两边各写一份几乎一样的（2026-12-07 结构整理时合并到这里）。合并前先拦下「你自己暂存过的文件」，
有冲突就整份不动项目；合并完把 --3way 放进暂存区的改动撤回暂存（文件内容保留），不打乱你自己的 git 节奏。
"""
import re
import subprocess


def _git(cwd, *args):
    # core.quotePath=false：中文文件名原样输出；按 UTF-8 解码、坏字节替换（非 UTF-8 内容也不抛错）
    return subprocess.run(['git', '-c', 'core.quotePath=false', '-C', str(cwd), *args], capture_output=True,
                          encoding='utf-8', errors='replace', timeout=60)


_ESC = {b'a': b'\a', b'b': b'\b', b't': b'\t', b'n': b'\n', b'v': b'\v', b'f': b'\f', b'r': b'\r', b'"': b'"', b'\\': b'\\'}


def _unquote(p):
    """补丁头里的路径：带特殊字符时 git 会写成 C 风格的 "a\\tb\\346\\226\\207"，还原成原始字节"""
    if not (p.startswith(b'"') and p.endswith(b'"') and len(p) >= 2):
        return p
    return re.sub(rb'\\([0-7]{3}|.)', lambda m: bytes([int(m.group(1), 8)]) if len(m.group(1)) == 3 else _ESC.get(m.group(1), m.group(1)), p[1:-1])


def apply_3way(top, patch):
    """patch：补丁的原始字节（可能含非 UTF-8 内容，按字节交给 git）。
    返回 (补丁改到的文件（相对 top 的路径）, 撤回暂存失败时 git 的报错，成功是空串)。
    你自己暂存过其中的文件、和项目现在的内容冲突、合并失败：抛 ValueError，项目不动。"""
    # 补丁里改到的全部文件（从补丁本身读，不受页面展示条数限制）
    ns = subprocess.run(['git', '-C', top, 'apply', '--numstat', '-z', '-'], input=patch, capture_output=True, timeout=60)
    rel = [x.split(b'\t', 2)[2].decode('utf-8', 'replace') for x in ns.stdout.split(b'\0') if x.count(b'\t') >= 2]
    # 改名的补丁 --numstat 只给新名字：旧名字从补丁头「rename from …」里取，一起参与暂存检查和撤回暂存
    # （不然你暂存过旧文件拦不下来，合并后暂存区还会留一条旧文件的删除）
    old = [_unquote(m.group(1)).decode('utf-8', 'replace') for m in re.finditer(rb'^rename from (.+?)\r?$', patch, re.M)]
    paths = rel + [p for p in old if p not in rel]
    # 你自己已经暂存（git add）过的文件：合并后要撤回暂存时会把你的暂存也一起撤掉，所以先拦下
    if paths:
        staged = [x for x in _git(top, 'diff', '--cached', '--name-only', '-z', '--', *paths).stdout.split('\0') if x]   # 带空格的文件名不能按空格拆
        if staged:
            raise ValueError('这些文件你自己有暂存的改动，先提交或取消暂存再合并：' + '、'.join(staged[:6]))
    chk = subprocess.run(['git', '-C', top, 'apply', '--3way', '--check', '-'], input=patch, capture_output=True, timeout=60)
    if chk.returncode != 0:
        raise ValueError('和项目现在的内容有冲突，没有合并：' + chk.stderr.decode('utf-8', 'replace')[-300:])
    ap = subprocess.run(['git', '-C', top, 'apply', '--3way', '-'], input=patch, capture_output=True, timeout=60)
    if ap.returncode != 0:
        raise ValueError('合并失败：' + ap.stderr.decode('utf-8', 'replace')[-300:])
    # --3way 会把改动放进暂存区：撤回暂存（文件内容保留）
    err = ''
    if paths:
        rs = subprocess.run(['git', '-C', top, 'reset', '-q', '--', *paths], capture_output=True, timeout=60)
        if rs.returncode != 0:
            err = rs.stderr.decode('utf-8', 'replace')[-160:]
    return rel, err
