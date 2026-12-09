#!/bin/bash
# Agent 面板安装：后台 + 网页面板装到本机内置盘（外接盘开机挂载晚，运行文件不能放外接盘），
# 菜单栏 Volvox 编译到 ~/Applications，并设为登录自启。
set -euo pipefail
SRC="$(cd "$(dirname "$0")" && pwd)"
RT="$HOME/Library/Application Support/Volvox"
APP="$HOME/Applications/Volvox.app"
UIDN=$(id -u)
AGENT_PLIST="$HOME/Library/LaunchAgents/local.volvox.app.plist"
mkdir -p "$HOME/Library/LaunchAgents"   # 新电脑上可能还没有这个目录
TMPDIR="${TMPDIR:-/tmp}"
# launchctl bootout 是异步的：命令返回时旧进程可能还在退，这时 bootstrap 会报「5: Input/output error」。
# wait_gone：等服务真正从 launchd 里消失（最多约 5 秒）；bootstrap_retry：先等消失再登记，失败隔 1 秒重试，最后一次把报错显示出来
wait_gone() { local i; for i in $(seq 1 25); do launchctl print "$1" >/dev/null 2>&1 || return 0; sleep 0.2; done; return 1; }
bootstrap_retry() {   # $1 服务名（gui/<uid>/<label>） $2 服务描述文件
  local i
  for i in 1 2 3; do
    wait_gone "$1" || true
    launchctl bootstrap "gui/$UIDN" "$2" 2>/dev/null && return 0
    sleep 1
  done
  wait_gone "$1" || true
  launchctl bootstrap "gui/$UIDN" "$2"
}
# 两个常驻服务用的 Python：当前的 python3；但它若在外接盘上或在虚拟环境里（开机时可能还没挂上 / 之后被删），换成系统里固定的那个（D7）
PY3=$(command -v python3 || echo /usr/bin/python3)
case "$PY3" in
  /Volumes/*|"${VIRTUAL_ENV:-/nonexistent}"/*)
    for p in /opt/homebrew/bin/python3 /usr/local/bin/python3 /usr/bin/python3; do [ -x "$p" ] && { PY3="$p"; break; }; done ;;
esac

# 面板的脚本共用一个全局空间：两个文件里有同名的 const / function，页面会整个加载失败（语法检查查不出来）
python3 - "$SRC/panel" <<'PYCHK'
import re, sys, pathlib
root = pathlib.Path(sys.argv[1])
order = re.findall(r'<script src="/app/([^"]+)"', (root / 'app.html').read_text(encoding='utf-8'))
seen, bad = {}, []
for f in order:
    p = root / 'app' / f
    if not p.exists():
        continue
    for m in re.finditer(r'^(?:const|let|class|function|async function) ([A-Za-z_$][\w$]*)', p.read_text(encoding='utf-8'), re.M):
        n = m.group(1)
        if n in seen and seen[n] != f:
            bad.append(f'{n}（{seen[n]} 和 {f}）')
        seen.setdefault(n, f)
if bad:
    sys.exit('面板脚本里有重名，装上会打不开：' + '、'.join(bad))
PYCHK
echo "1/3 安装后台和面板 → $RT"
mkdir -p "$RT/panel/assets"
if [ -f "$RT/monitor.py" ] && [ ! -f "$RT/monitor.py.t10-backup" ]; then
  cp "$RT/monitor.py" "$RT/monitor.py.t10-backup"   # 保留小度版，方便回退
fi
# 后台模块（清单在 backend-files.txt；终端守护和任务解析下面单独处理）
TERM_CHANGED=0
# 终端守护进程也 import 的模块（目录表、Codex 程序模式）：在拷过去之前比，变了也要重启它
for f in agentterm.py agents.py codexchat.py progchat.py fsutil.py; do
  cmp -s "$SRC/$f" "$RT/$f" || TERM_CHANGED=1
done
for f in $(grep -v '^#' "$SRC/backend-files.txt"); do
  case "$f" in agentterm.py|taskgraph.py) ;; *) cp "$SRC/$f" "$RT/$f" ;; esac
done
cp "$SRC/agentterm.py" "$RT/agentterm.py"     # 工作台：终端守护进程
# 终端守护进程用的屏幕模拟库（pyte + wcwidth，纯 Python）：认审批选项、当前权限档
# 热榜抓取服务的代码（xuanti/，开源版不带）：有的话才装；这台电脑上只用来跑 AI 代跑（ai-worker.js，xuanti.py 起它）
[ -d "$SRC/xuanti" ] && mkdir -p "$RT/xuanti" && rsync -a --delete --exclude 'data/' --exclude '.chrome-profile/' --exclude 'node_modules/' --exclude '._*' --exclude '.DS_Store' "$SRC/xuanti/" "$RT/xuanti/"
mkdir -p "$RT/pylib" && rsync -a --delete --exclude '__pycache__' --exclude '._*' --exclude '.DS_Store' --exclude '.claude' "$SRC/pylib/" "$RT/pylib/"   # 外置盘（exFAT）的 ._ 文件不带过去
# 任务面板的解析规则变了，就清掉旧的解析缓存（下次启动重新整理，约半分钟）
if ! cmp -s "$SRC/taskgraph.py" "$RT/taskgraph.py"; then
  cp "$SRC/taskgraph.py" "$RT/taskgraph.py"; rm -f "$RT/taskgraph.pickle" "$RT/taskgraph.pickle.cold"
fi
# 旧页 index.html / tasks.html 已移到 归档/旧页-2026-12-07/（后台把 /、/tasks 302 到 /app），不再安装
cp "$SRC/panel/popover.html" "$RT/panel/popover.html"   # 菜单栏弹出面板
cp "$SRC/panel/mobile.html" "$SRC/panel/mobile.js" "$RT/panel/"   # 手机页（mobile.py 只在设置里打开时才对局域网提供）
for f in "$SRC"/panel/assets/[!.]*; do cp "$f" "$RT/panel/assets/"; done
mkdir -p "$RT/panel/vendor" "$RT/panel/app"
for f in "$SRC"/panel/vendor/[!.]*; do [ -f "$f" ] && cp "$f" "$RT/panel/vendor/"; done
# Monaco（VS Code 编辑器）整个目录同步；去掉外置盘的 ._ 文件
rsync -a --delete --exclude '._*' --exclude '.DS_Store' --exclude '.claude' "$SRC/panel/vendor/monaco/" "$RT/panel/vendor/monaco/"
rsync -a --delete --exclude '._*' --exclude '.DS_Store' --exclude '.claude' "$SRC/panel/vendor/vditor/" "$RT/panel/vendor/vditor/"
for f in "$SRC"/panel/app/[!.]*; do case "$f" in *.bak*) ;; *) [ -f "$f" ] && cp "$f" "$RT/panel/app/" ;; esac; done   # 不装 .bak 备份
[ -f "$SRC/panel/app.html" ] && cp "$SRC/panel/app.html" "$RT/panel/app.html"
# 游戏风「全部任务」调度大屏（Three.js 人脑 + 实时数据）
rsync -a --delete --exclude '._*' --exclude '.DS_Store' --exclude '.claude' "$SRC/panel/bigscreen/" "$RT/panel/bigscreen/"
# 开机动画（每次重新启动后第一次打开窗口时播；BootOverlay.swift 从这里读。由 设计评审/开机动画样稿/装进应用.py 生成）
rsync -a --delete --exclude '._*' --exclude '.DS_Store' --exclude '.claude' "$SRC/panel/boot/" "$RT/panel/boot/"
# 主题（壁纸 + 配色）：只增不删，自定义主题也存在这个目录
[ -d "$SRC/themes" ] && rsync -a --exclude '._*' --exclude '.DS_Store' --exclude '.claude' --exclude '*.py' "$SRC/themes/" "$RT/themes/"
# Chrome 扩展：放内置盘，令牌只在本机（扩展 ↔ 后台之间校验用）
[ -s "$RT/ext-token" ] || { python3 -c "import secrets;print(secrets.token_urlsafe(32))" > "$RT/ext-token"; chmod 600 "$RT/ext-token"; }
mkdir -p "$RT/chrome-extension"
for f in "$SRC"/chrome-extension/[!.]*; do cp "$f" "$RT/chrome-extension/"; done
printf 'const AGENT_PANEL_TOKEN = %s;\n' "\"$(cat "$RT/ext-token")\"" > "$RT/chrome-extension/config.js"
chmod 600 "$RT/chrome-extension/config.js"
# 终端守护进程：常驻，开机自启。外面包一层「Volvox 终端.app」，系统权限（屏幕录制、辅助功能）算在它头上而不是 Python。
# 只在需要时重启（重启会结束正在跑的终端，内容和对话不丢）：AGENTTERM_RESTART=1 bash install.sh
TAPP="$HOME/Applications/Volvox 终端.app"
TBIN="$TAPP/Contents/MacOS/VolvoxTerm"
mkdir -p "$TAPP/Contents/MacOS" "$TAPP/Contents/Resources"
TSRC_HASH=$(shasum "$SRC/AgentTerm/main.swift" | cut -c1-12)
if [ ! -x "$TBIN" ] || [ "$(cat "$TAPP/Contents/Resources/src-hash" 2>/dev/null)" != "$TSRC_HASH" ]; then
  # 启动器很少改；不改就不重新编译，免得签名变了系统权限要重新给
  swiftc -O "$SRC/AgentTerm/main.swift" -o "$TBIN"
  echo "$TSRC_HASH" > "$TAPP/Contents/Resources/src-hash"
  [ -f "$SRC/AgentBar/AppIcon.icns" ] && cp "$SRC/AgentBar/AppIcon.icns" "$TAPP/Contents/Resources/AppIcon.icns"
  cat > "$TAPP/Contents/Info.plist" <<'TIEOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>local.volvox.term</string>
  <key>CFBundleName</key><string>Volvox 终端</string>
  <key>CFBundleDisplayName</key><string>Volvox 终端</string>
  <key>CFBundleExecutable</key><string>VolvoxTerm</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSBackgroundOnly</key><true/>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
</dict>
</plist>
TIEOF
  codesign --force --sign - --identifier local.volvox.term "$TAPP"
  TERM_CHANGED=1
fi
TERM_PLIST="$HOME/Library/LaunchAgents/local.volvox.term.plist"
cat > "$TMPDIR/agentterm.plist" <<TEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>local.volvox.term</string>
  <key>ProgramArguments</key><array><string>$TBIN</string></array>
  <key>WorkingDirectory</key><string>$HOME</string>
  <key>EnvironmentVariables</key><dict><key>LANG</key><string>zh_CN.UTF-8</string><key>HOME</key><string>$HOME</string><key>SHELL</key><string>/bin/zsh</string><key>USER</key><string>$(id -un)</string><key>AGENTTERM_PYTHON</key><string>$PY3</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardErrorPath</key><string>$RT/agentterm-error.log</string>
</dict>
</plist>
TEOF
cmp -s "$TMPDIR/agentterm.plist" "$TERM_PLIST" || TERM_CHANGED=1
[ "${AGENTTERM_RESTART:-}" = 1 ] && TERM_CHANGED=1   # 明确要求重启：就算文件之前已经装过（没变化）也重启
if ! launchctl print "gui/$UIDN/local.volvox.term" >/dev/null 2>&1; then
  cp "$TMPDIR/agentterm.plist" "$TERM_PLIST"
  bootstrap_retry "gui/$UIDN/local.volvox.term" "$TERM_PLIST"
elif [ "$TERM_CHANGED" = 1 ]; then
  if [ "${AGENTTERM_RESTART:-}" = 1 ]; then
    cp "$TMPDIR/agentterm.plist" "$TERM_PLIST"
    launchctl bootout "gui/$UIDN/local.volvox.term" 2>/dev/null || true
    bootstrap_retry "gui/$UIDN/local.volvox.term" "$TERM_PLIST"   # 里面先等旧的真正退掉
    echo "  终端守护进程已重启（终端已结束，打开工作台会自动接回）"
  else
    # 服务描述（比如 Python 路径）变了也先写进去：不重启，下次重启守护进程 / 重新登录时生效（D7）
    cmp -s "$TMPDIR/agentterm.plist" "$TERM_PLIST" || cp "$TMPDIR/agentterm.plist" "$TERM_PLIST"
    echo "  终端守护进程有更新，但为了不打断正在跑的终端没有重启；需要时用 AGENTTERM_RESTART=1 bash install.sh"
  fi
fi
# 后台服务：每次按当前的 python3 生成服务描述；和已装的不一样（换了 Python、内容改过）就替换并重新登记（D7）
MON_PLIST="$HOME/Library/LaunchAgents/local.volvox.backend.plist"
# MallocLargeCache=0：macOS 默认把释放掉的大块内存留着备用、不还给系统；后台读 Gemini 的大对话（一步几十 MB）后会一直多占几百 MB 到 1GB。
# 关掉后读完就还（实测读完 6 个最大的 Gemini 对话，占用 760MB → 12MB）。monitor.py 启动时会把它从环境里拿掉，不传给它开的子进程。
cat > "$TMPDIR/backend.plist" <<MEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>local.volvox.backend</string>
  <key>ProgramArguments</key><array><string>$PY3</string><string>$RT/monitor.py</string></array>
  <key>WorkingDirectory</key><string>$RT</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$HOME/.local/bin</string><key>LANG</key><string>zh_CN.UTF-8</string><key>MallocLargeCache</key><string>0</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$RT/service.log</string>
  <key>StandardErrorPath</key><string>$RT/service-error.log</string>
</dict>
</plist>
MEOF
if ! cmp -s "$TMPDIR/backend.plist" "$MON_PLIST"; then
  # ${PY3} 要带花括号：中文环境下 bash 3.2 会把紧跟的全角「）」的头一个字节也当成变量名，set -u 下整个安装直接报错退出
  [ -f "$MON_PLIST" ] && echo "  后台服务描述有变化（Python：${PY3}），替换并重新登记"
  cp "$TMPDIR/backend.plist" "$MON_PLIST"
  # launchd 只在登记时读服务描述：旧的先撤掉（kickstart 不会重读文件）
  launchctl bootout "gui/$UIDN/local.volvox.backend" 2>/dev/null || true
  MON_RELOAD=1   # 下面一定重新登记（bootstrap_retry 里会先等旧的真正退掉；不等的话 print 还能看到它，会误去 kickstart）
fi
# 刚撤掉 / 没登记过（新电脑 / 文件在但没加载）就登记（RunAtLoad 会顺带启动，不要再 kickstart -k 把它刚起来就杀掉重来）；
# 登记过且描述没变就直接重启让新代码生效
if [ "${MON_RELOAD:-0}" = 1 ] || ! launchctl print "gui/$UIDN/local.volvox.backend" >/dev/null 2>&1; then
  bootstrap_retry "gui/$UIDN/local.volvox.backend" "$MON_PLIST"
else
  launchctl kickstart -k "gui/$UIDN/local.volvox.backend"
fi

echo "2/3 编译菜单栏 Volvox → $APP"
mkdir -p "$APP/Contents/MacOS"
swiftc -O "$SRC/AgentBar/main.swift" "$SRC/AgentBar/Workbench.swift" "$SRC/AgentBar/Bootstrap.swift" "$SRC/AgentBar/BootOverlay.swift" -o "$APP/Contents/MacOS/Volvox"
mkdir -p "$APP/Contents/Resources"
[ -f "$SRC/AgentBar/AppIcon.icns" ] && cp "$SRC/AgentBar/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"
# 菜单栏单色图标、深色模式下 Dock 用的夜蓝图标
for f in MenuIcon.png AppIcon-dark.png; do [ -f "$SRC/AgentBar/$f" ] && cp "$SRC/AgentBar/$f" "$APP/Contents/Resources/$f"; done
cat > "$APP/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>NSMicrophoneUsageDescription</key><string>把你说的话转成文字。录音会发送到豆包（字节跳动火山引擎）的语音识别服务转写；用本机 whisper 转写时不上传。</string>
  <key>CFBundleIdentifier</key><string>local.volvox</string>
  <key>CFBundleName</key><string>Volvox</string>
  <key>CFBundleDisplayName</key><string>Volvox</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleExecutable</key><string>Volvox</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>CFBundleDocumentTypes</key>
  <array>
    <dict>
      <key>CFBundleTypeName</key><string>Markdown 文档</string>
      <key>CFBundleTypeRole</key><string>Editor</string>
      <key>LSHandlerRank</key><string>Default</string>
      <key>LSItemContentTypes</key><array><string>net.daringfireball.markdown</string></array>
      <key>CFBundleTypeExtensions</key><array><string>md</string><string>markdown</string></array>
    </dict>
  </array>
</dict>
</plist>
EOF
codesign --force --sign - "$APP"

echo "3/3 设为登录自启并启动"
cat > "$AGENT_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>local.volvox.app</string>
  <key>ProgramArguments</key><array><string>$APP/Contents/MacOS/Volvox</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key><string>Interactive</string>
</dict>
</plist>
EOF
launchctl bootout "gui/$UIDN/local.volvox.app" 2>/dev/null || true
bootstrap_retry "gui/$UIDN/local.volvox.app" "$AGENT_PLIST"   # 里面先等旧进程退干净，否则 bootstrap 会报 5: Input/output error

sleep 3
curl -s --max-time 3 http://127.0.0.1:8790/health && echo "  ← 后台正常" || echo "后台没响应，看 $RT/service-error.log"
echo "装好了：菜单栏右上角应出现三道弧绕一个圆点的图标。要在普通浏览器里用工作台：点菜单栏图标 →「在浏览器打开工作台」（直接输 http://127.0.0.1:8790/app 会要令牌）"
