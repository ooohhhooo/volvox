#!/bin/bash
# 做一份「Apple 芯片 + Intel 通用」的精简独立 Python，打进 Volvox.app 给后台用——用户不用再装苹果「命令行开发者工具」。
# 来源：astral-sh/python-build-standalone（uv 用的同一套），两种芯片各下一份（有缓存、核对校验值），
# 把里面的程序文件（Mach-O）用 lipo 两两合成通用版，删掉后台用不到的部分（图形界面 Tk、IDLE、pip、头文件……），每个程序文件临时签名。
# 用法：build-python.sh <输出目录>   → <输出目录>/python/bin/python3，<输出目录>/python/VERSION
# 换 Python 版本：改下面四行（校验值在 GitHub 发布页每个文件旁边，或 SHA256SUMS 里）。
set -euo pipefail
PBS_TAG=20261208
PY_VER=3.13.18
SHA_aarch64=84822e190b61355cb221ae0f376a29e386f0017e908876914c6bc0a15886b45a
SHA_x86_64=6680a3d717b40d522eb4b5bc3ee564b12d78e1b9dfb4a04630d8f158640aa1d0
PY_MM=${PY_VER%.*}   # 3.13

OUT="$1"
CACHE="$HOME/Library/Caches/volvox-build/python"
W="$(mktemp -d "${TMPDIR:-/tmp}/volvox-py.XXXXXX")"
mkdir -p "$CACHE"

fetch() {   # fetch <芯片>：下载（有缓存就不下）、核对校验值、解压到 $W/<芯片>/python
  local arch="$1" sha f
  sha=$(eval echo "\$SHA_$arch")
  f="cpython-$PY_VER+$PBS_TAG-$arch-apple-darwin-install_only_stripped.tar.gz"
  if [ ! -f "$CACHE/$f" ]; then
    echo "  下载 $f"
    curl -fL --retry 3 --progress-bar -o "$CACHE/$f.part" "https://github.com/astral-sh/python-build-standalone/releases/download/$PBS_TAG/$f"
    mv "$CACHE/$f.part" "$CACHE/$f"
  fi
  if ! echo "$sha  $CACHE/$f" | shasum -a 256 -c - >/dev/null 2>&1; then
    rm -f "$CACHE/$f"
    echo "校验值不对：${f}（已删掉缓存，重新运行会重下）" >&2
    exit 1
  fi
  mkdir -p "$W/$arch"
  tar -xzf "$CACHE/$f" -C "$W/$arch"
}

trim() {    # 删掉后台用不到的部分（两份都删，合并时才对得上）
  local d="$1" L="$1/lib/python$PY_MM"
  rm -rf "$d/include" "$d/share" "$d/lib/pkgconfig" "$d"/lib/tcl* "$d"/lib/tk* "$d"/lib/itcl* "$d"/lib/thread* "$d"/lib/libtcl*
  rm -rf "$L/tkinter" "$L/idlelib" "$L/turtledemo" "$L/ensurepip" "$L/pydoc_data" "$L/config-$PY_MM-darwin" "$L/turtle.py"
  rm -f "$L"/lib-dynload/_tkinter*
  rm -rf "$L"/site-packages/*
  find "$d/bin" -mindepth 1 ! -name python3 ! -name "python$PY_MM" -exec rm -f {} +
  find "$d" -name __pycache__ -type d -prune -exec rm -rf {} +
}

echo "  Python ${PY_VER}（python-build-standalone ${PBS_TAG}）"
fetch aarch64
fetch x86_64
A="$W/aarch64/python"
X="$W/x86_64/python"
trim "$A"
trim "$X"

# 两边文件清单必须一样（不一样说明上游换了结构，别硬合）
( cd "$A" && find . -type f | sort ) > "$W/a.txt"
( cd "$X" && find . -type f | sort ) > "$W/x.txt"
if ! cmp -s "$W/a.txt" "$W/x.txt"; then
  diff "$W/a.txt" "$W/x.txt" | head -20 >&2
  echo "两种芯片的 Python 文件清单对不上，没法合成通用版" >&2
  exit 1
fi

# 合成：程序文件两份合一并临时签名（lipo 之后原签名失效；Apple 芯片上没签名的程序不让跑）；其余文件用 Apple 芯片那份
N=0
while IFS= read -r f; do
  if file -b "$A/$f" | grep -q '^Mach-O'; then
    lipo -create "$A/$f" "$X/$f" -output "$A/$f.uni"
    mv "$A/$f.uni" "$A/$f"
    codesign --force --sign - "$A/$f" 2>/dev/null
    N=$((N + 1))
  fi
done < "$W/a.txt"

echo "$PY_VER+$PBS_TAG" > "$A/VERSION"
rm -rf "$OUT/python"
mkdir -p "$OUT"
mv "$A" "$OUT/python"
rm -rf "$W"

# 自检：本机芯片跑一次；Apple 芯片的电脑再用 Rosetta 跑一次 Intel 版（没装 Rosetta 就跳过）
PYB="$OUT/python/bin/python3"
CHECK='import sys, ssl, sqlite3, json, hashlib, zlib, ctypes, platform; print(platform.machine(), sys.version.split()[0], ssl.OPENSSL_VERSION.split()[1])'
echo "  自检（本机）：$("$PYB" -c "$CHECK")"
if [ "$(uname -m)" = arm64 ]; then
  if arch -x86_64 /usr/bin/true 2>/dev/null; then
    echo "  自检（Intel）：$(arch -x86_64 "$PYB" -c "$CHECK")"
  else
    echo "  自检（Intel）：本机没装 Rosetta，跳过"
  fi
fi
echo "  通用版 Python：$N 个程序文件，$(du -sh "$OUT/python" | cut -f1)"
