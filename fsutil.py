"""Volvox 后台公共小工具：原子写文件。

以前十几处各写一套「写临时文件再 os.replace」，临时文件名、权限处理各不相同（2026-12-07 结构整理时合并到这里）。
不依赖别的模块：monitor 一系的模块、taskmem_mcp 都能直接 import。
"""
import os
import secrets
import threading


def atomic_write(path, data, mode=None, keep_mode=False, encoding=None, follow_symlinks=False):
    """把 data（str 或 bytes）原子地写进 path：先写同一文件夹里的临时文件，再 os.replace 换过去。
    读的人要么看到旧的、要么看到新的完整内容，不会读到写了一半的。

    - 临时文件名每次不同（进程号 + 线程号 + 随机串），用 O_EXCL 新建：并发写不会撞名，也不会顺着已有的同名链接写到别处；
      失败时把临时文件清掉，异常照常抛给调用方。
    - 权限：mode 给了就用它（例如密钥文件 0o600）；keep_mode=True 时沿用原文件的权限，原文件不存在就 0o600；
      都没给时和普通 write_text 一样（0o666 减去 umask）。
    - encoding：str 时用；None 和 Path.write_text 不带 encoding 时一样（按系统默认编码）。
    - follow_symlinks=True：path 是软链接时写到它指向的真实文件（链接本身保留）；默认直接替换 path。
    """
    path = os.fspath(path)
    if follow_symlinks:
        path = os.path.realpath(path)
    strict = mode is not None and not keep_mode   # 调用方明确要的权限（密钥文件 0o600）：设不上要报错
    if keep_mode:
        try:
            mode = os.stat(path).st_mode & 0o777
        except OSError:
            mode = 0o600
    d, name = os.path.split(path)
    tmp = os.path.join(d, f'.{name}.{os.getpid()}.{threading.get_ident()}.{secrets.token_hex(3)}.volvox-tmp')
    # 新建时就用要的权限（密钥文件从头到尾都不会有别人能读的那一下）；io 自己管文件句柄，出错时由它关
    opener = lambda p, flags: os.open(p, flags, 0o666 if mode is None else mode)
    try:
        f = open(tmp, 'x', encoding=encoding, opener=opener) if isinstance(data, str) else open(tmp, 'xb', opener=opener)
        with f:
            if mode is not None:
                try:
                    os.fchmod(f.fileno(), mode)   # 新建时的权限会被 umask 减掉，这里补成要的那个
                except OSError:
                    # 只是沿用原文件权限（keep_mode）时设不上就算了：有的卷（SMB、NTFS 等）不支持改权限，
                    # 不能因此整个保存失败（合并到这里之前各处都是 except OSError: pass）
                    if strict:
                        raise
            f.write(data)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
