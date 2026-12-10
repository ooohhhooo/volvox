"""打包时用内置 Python 检查后台：每个后台文件都能编译，用到的标准库模块这份 Python 里都有（精简时没删错、换 Python 版本时没缺模块）。
用法：<内置 python3> -I check-backend.py <后台目录（含 backend-files.txt 和 pylib/）>
"""
import ast
import importlib.util
import pathlib
import sys

src = pathlib.Path(sys.argv[1])
sys.path.insert(0, str(src / 'pylib'))
files = [l.strip() for l in (src / 'backend-files.txt').read_text(encoding='utf-8').splitlines() if l.strip() and not l.startswith('#')]
local = {pathlib.Path(f).stem for f in files} | {p.stem for p in src.glob('[!.]*.py')} | {'pyte', 'wcwidth'}
mods = set()
for f in files:
    if not f.endswith('.py'):
        continue
    tree = ast.parse((src / f).read_text(encoding='utf-8'), f)
    compile(tree, f, 'exec')
    for n in ast.walk(tree):
        if isinstance(n, ast.Import):
            names = [a.name for a in n.names]
        elif isinstance(n, ast.ImportFrom) and n.module and n.level == 0:
            names = [n.module]
        else:
            continue
        mods.update(m for m in names if m.split('.')[0] not in local)
missing = []
for m in sorted(mods):
    try:
        if importlib.util.find_spec(m) is None:
            missing.append(m)
    except (ImportError, ValueError) as e:
        missing.append(f'{m}（{e}）')
import pyte, wcwidth  # noqa: E401,F401  终端守护进程用的屏幕模拟库
if missing:
    sys.exit('内置 Python 缺这些模块：' + '、'.join(missing))
print(f'  后台检查通过：{len(files)} 个文件、{len(mods)} 个标准库模块（Python {sys.version.split()[0]}）')
