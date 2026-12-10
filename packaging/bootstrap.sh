#!/bin/bash
# Volvox 打包版：第一次打开（或升级后第一次打开）时由 Volvox.app 调用，把后台装好。
# 用法：bootstrap.sh <payload 目录> <Volvox.app 路径>
# 做的事和开发用的 install.sh 一样，只是不编译（应用包里已经是编译好的）：
#   装内置 Python；复制后台和界面 → ~/Library/Application Support/Volvox；建两个后台服务（后台、终端守护）；写版本号。
# 已有的东西只更新、不删除：你的设置、任务记录、自定义主题都不动；正在跑的终端也不打断。
set -euo pipefail
P="$1"
RT="$HOME/Library/Application Support/Volvox"
UIDN=$(id -u)

# 内置 Python（包里自带，不用装苹果命令行工具）：放到运行目录的固定位置。
# 后台、终端守护、登记到各家 Agent 的钩子和共享记忆都用这个路径，以后 Volvox.app 升级或挪位置也不会断。
# 版本变了才换：先复制到旁边，整个好了再替换，复制到一半出错不会把能用的那份弄坏。
if [ -x "$P/python/bin/python3" ]; then
  if ! cmp -s "$P/python/VERSION" "$RT/python/VERSION" 2>/dev/null; then
    echo "0/4 内置 Python $(cat "$P/python/VERSION")"
    mkdir -p "$RT"
    rm -rf "$RT/python.new" "$RT/python.old"
    ditto "$P/python" "$RT/python.new"
    xattr -dr com.apple.quarantine "$RT/python.new" 2>/dev/null || true
    "$RT/python.new/bin/python3" -c 'import ssl, sqlite3' || { echo "内置 Python 跑不起来"; exit 1; }
    [ -d "$RT/python" ] && mv "$RT/python" "$RT/python.old"
    mv "$RT/python.new" "$RT/python"
    rm -rf "$RT/python.old"
  fi
  PY3="$RT/python/bin/python3"
else
  PY3=/usr/bin/python3   # 老的包（没带 Python）：用苹果命令行工具里的
fi
"$PY3" -c 'import sys; assert sys.version_info >= (3, 9), sys.version' || { echo "需要 Python 3.9 以上"; exit 1; }

echo "1/4 后台和界面 → $RT"
mkdir -p "$RT/panel" "$RT/themes"
for f in $(grep -v '^#' "$P/backend/backend-files.txt"); do
  [ "$f" = taskgraph.py ] || cp "$P/backend/$f" "$RT/$f"
done
[ -d "$P/backend/pylib" ] && mkdir -p "$RT/pylib" && cp -R "$P/backend/pylib/." "$RT/pylib/"   # 屏幕模拟库
# 任务解析规则变了：清掉旧的解析缓存（下次启动重新整理，约半分钟）
if ! cmp -s "$P/backend/taskgraph.py" "$RT/taskgraph.py" 2>/dev/null; then
  cp "$P/backend/taskgraph.py" "$RT/taskgraph.py"; rm -f "$RT/taskgraph.pickle" "$RT/taskgraph.pickle.cold"
fi
rsync -a --exclude '._*' "$P/panel/" "$RT/panel/"
rsync -a --exclude '._*' "$P/themes/" "$RT/themes/"   # 只增不删：自定义主题留着

echo "2/4 Chrome 扩展（可选，用来读 Gemini 生图 / Flow 点数）"
[ -s "$RT/ext-token" ] || { "$PY3" -c "import secrets;print(secrets.token_urlsafe(32))" > "$RT/ext-token"; chmod 600 "$RT/ext-token"; }
mkdir -p "$RT/chrome-extension"
rsync -a --exclude '._*' "$P/chrome-extension/" "$RT/chrome-extension/"
printf 'const AGENT_PANEL_TOKEN = %s;\n' "\"$(cat "$RT/ext-token")\"" > "$RT/chrome-extension/config.js"
chmod 600 "$RT/chrome-extension/config.js"

echo "3/4 终端守护进程"
TAPP="$HOME/Applications/Volvox 终端.app"
mkdir -p "$HOME/Applications"
if ! cmp -s "$P/VolvoxTerm.app/Contents/MacOS/VolvoxTerm" "$TAPP/Contents/MacOS/VolvoxTerm" 2>/dev/null; then
  mkdir -p "$TAPP"
  ditto "$P/VolvoxTerm.app" "$TAPP"
fi
xattr -dr com.apple.quarantine "$TAPP" 2>/dev/null || true
xattr -dr com.apple.quarantine "$RT" 2>/dev/null || true
LA="$HOME/Library/LaunchAgents"
mkdir -p "$LA"
# launchctl bootout 是异步的：命令返回时旧进程可能还在退，这时 bootstrap 会报「5: Input/output error」（set -e 下整个安装就中止了）。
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
TERM_PLIST="$LA/local.volvox.term.plist"
TMPP="$(mktemp -d "${TMPDIR:-/tmp}/volvox-plist.XXXXXX")"
# 服务描述每次都按这一版生成；和已装的不一样（Python 路径、内容改过）就替换（D7）
cat > "$TMPP/term.plist" <<TEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>local.volvox.term</string>
  <key>ProgramArguments</key><array><string>$TAPP/Contents/MacOS/VolvoxTerm</string></array>
  <key>WorkingDirectory</key><string>$HOME</string>
  <key>EnvironmentVariables</key><dict><key>LANG</key><string>zh_CN.UTF-8</string><key>HOME</key><string>$HOME</string><key>SHELL</key><string>/bin/zsh</string><key>USER</key><string>$(id -un)</string><key>AGENTTERM_PYTHON</key><string>$PY3</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardErrorPath</key><string>$RT/agentterm-error.log</string>
</dict>
</plist>
TEOF
if ! cmp -s "$TMPP/term.plist" "$TERM_PLIST"; then
  cp "$TMPP/term.plist" "$TERM_PLIST"
  # 已经在跑就不重启（会结束正在跑的终端）：新描述在下次登录 / 守护进程重启时生效
  launchctl print "gui/$UIDN/local.volvox.term" >/dev/null 2>&1 && echo "  终端守护进程的服务描述已更新，下次登录时生效" || true
fi
launchctl print "gui/$UIDN/local.volvox.term" >/dev/null 2>&1 || bootstrap_retry "gui/$UIDN/local.volvox.term" "$TERM_PLIST"

echo "4/4 后台服务"
MON_PLIST="$LA/local.volvox.backend.plist"
cat > "$TMPP/backend.plist" <<MEOF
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
if ! cmp -s "$TMPP/backend.plist" "$MON_PLIST"; then
  cp "$TMPP/backend.plist" "$MON_PLIST"
  # 后台本来就要重启：撤掉旧登记，下面按新描述重新登记（kickstart 不会重读文件）
  launchctl bootout "gui/$UIDN/local.volvox.backend" 2>/dev/null || true
  MON_RELOAD=1   # 下面一定重新登记（bootstrap_retry 里会先等旧的真正退掉；不等的话 print 还能看到它，会误去 kickstart 一个正在退的服务）
fi
rm -rf "$TMPP"
# 描述没变且已登记：重启让新代码生效；刚撤掉 / 没登记：登记（RunAtLoad 会顺带启动，不再 kickstart）
if [ "${MON_RELOAD:-0}" != 1 ] && launchctl print "gui/$UIDN/local.volvox.backend" >/dev/null 2>&1; then
  launchctl kickstart -k "gui/$UIDN/local.volvox.backend"
else
  bootstrap_retry "gui/$UIDN/local.volvox.backend" "$MON_PLIST"
fi
# 两个服务都答应了才记版本号；没起来就报错退出，下次打开会重新安装
for i in $(seq 1 60); do
  if curl -s --max-time 1 http://127.0.0.1:8790/health >/dev/null && curl -s --max-time 1 -o /dev/null http://127.0.0.1:8791/ ; then
    cp "$P/VERSION" "$RT/.payload-version"; echo "后台正常"; exit 0
  fi
  sleep 0.5
done
echo "后台还没起来（日志：$RT/service-error.log、$RT/agentterm-error.log）。下次打开 Volvox 会自动重试安装。"
exit 1
