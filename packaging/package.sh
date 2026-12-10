#!/bin/bash
# 打包 Volvox.app（不签开发者证书、不公证；用临时签名）。自带一份通用版 Python（build-python.sh），用户不用装苹果命令行工具。
# 产物：dist/<版本>/Volvox-<版本>.dmg（打开后把 Volvox 拖进「应用程序」；里面还有安装说明.txt）。每次一个新文件夹，不覆盖旧的。
# 第一次打包要联网下载 Python（约 45MB，之后用 ~/Library/Caches/volvox-build 里的缓存）。
set -euo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
VER=$(date +%Y%m%d-%H%M)
DIST="$SRC/dist/$VER"                 # 最后的 dmg 放这里（外接盘）
OUT="$(mktemp -d "${TMPDIR:-/tmp}/volvox-build.XXXXXX")"   # 在内置盘上构建：外接盘（exFAT）会生成 ._ 文件，签名会失败
STAGE="$OUT/Volvox"
APP="$STAGE/Volvox.app"
PL="$APP/Contents/Resources/payload"
mkdir -p "$APP/Contents/MacOS" "$PL/backend" "$PL/panel"

echo "1/6 编译（Apple 芯片 + Intel 通用）"
build() {  # build <输出> <源文件…>：两种芯片各编一份再合成一个
  local out="$1"; shift
  swiftc -O -target arm64-apple-macos13 "$@" -o "$out.arm64"
  swiftc -O -target x86_64-apple-macos13 "$@" -o "$out.x86_64"
  lipo -create "$out.arm64" "$out.x86_64" -output "$out"
  mv "$out.arm64" "$out.x86_64" "$OUT/"
}
build "$APP/Contents/MacOS/Volvox" "$SRC/AgentBar/main.swift" "$SRC/AgentBar/Workbench.swift" "$SRC/AgentBar/Bootstrap.swift" "$SRC/AgentBar/BootOverlay.swift"
TAPP="$PL/VolvoxTerm.app"
mkdir -p "$TAPP/Contents/MacOS" "$TAPP/Contents/Resources"
build "$TAPP/Contents/MacOS/VolvoxTerm" "$SRC/AgentTerm/main.swift"

echo "2/6 应用信息和图标"
cp "$SRC/AgentBar/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"
for f in MenuIcon.png AppIcon-dark.png; do [ -f "$SRC/AgentBar/$f" ] && cp "$SRC/AgentBar/$f" "$APP/Contents/Resources/$f"; done
cp "$SRC/AgentBar/AppIcon.icns" "$TAPP/Contents/Resources/AppIcon.icns"
cat > "$APP/Contents/Info.plist" <<EOF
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
  <key>CFBundleVersion</key><string>$VER</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>CFBundleDocumentTypes</key>
  <array>
    <dict>
      <key>CFBundleTypeName</key><string>Markdown 文档</string>
      <key>CFBundleTypeRole</key><string>Editor</string>
      <key>LSHandlerRank</key><string>Alternate</string>
      <key>LSItemContentTypes</key><array><string>net.daringfireball.markdown</string></array>
      <key>CFBundleTypeExtensions</key><array><string>md</string><string>markdown</string></array>
    </dict>
  </array>
</dict>
</plist>
EOF
cat > "$TAPP/Contents/Info.plist" <<'EOF'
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
EOF

echo "3/6 后台、界面、主题"
for f in $(grep -v '^#' "$SRC/backend-files.txt"); do cp "$SRC/$f" "$PL/backend/$f"; done
cp "$SRC/backend-files.txt" "$PL/backend/backend-files.txt"
# 外置盘（exFAT）的 ._ 文件、.DS_Store、Agent 的 .claude 目录都不进包（D8）
rsync -a --exclude '__pycache__' --exclude '._*' --exclude '.DS_Store' --exclude '.claude' "$SRC/pylib/" "$PL/backend/pylib/"   # 终端守护进程的屏幕模拟库
# 旧页 index.html / tasks.html 已归档（后台把 /、/tasks 跳到 /app），不再打包
for f in app.html popover.html mobile.html mobile.js; do cp "$SRC/panel/$f" "$PL/panel/$f"; done
for d in app assets bigscreen vendor boot; do rsync -a --exclude '._*' --exclude '*.bak*' --exclude '.DS_Store' --exclude '.claude' "$SRC/panel/$d" "$PL/panel/"; done
rsync -a --exclude '._*' --exclude '*.py' --exclude '.DS_Store' --exclude '.claude' "$SRC/themes/" "$PL/themes/"
rsync -a --exclude '._*' --exclude '.DS_Store' --exclude '.claude' --exclude 'config.js' "$SRC/chrome-extension/" "$PL/chrome-extension/"
cp "$SRC/packaging/bootstrap.sh" "$PL/bootstrap.sh"
echo "$VER" > "$PL/VERSION"

echo "4/6 内置 Python（Apple 芯片 + Intel 通用）"
bash "$SRC/packaging/build-python.sh" "$PL"
"$PL/python/bin/python3" -I "$SRC/packaging/check-backend.py" "$PL/backend"
if [ "$(uname -m)" = arm64 ] && arch -x86_64 /usr/bin/true 2>/dev/null; then
  arch -x86_64 "$PL/python/bin/python3" -I "$SRC/packaging/check-backend.py" "$PL/backend" >/dev/null
fi
find "$PL/python" -name __pycache__ -type d -prune -exec rm -rf {} +   # 检查时生成的缓存不进包

echo "5/6 临时签名（没有开发者证书）"
codesign --force --sign - --identifier local.volvox.term "$TAPP"
codesign --force --sign - "$APP"
codesign --verify --verbose=1 "$APP"

echo "6/6 做成 DMG（打开后把 Volvox 拖进「应用程序」）"
cp "$SRC/packaging/安装说明.txt" "$STAGE/安装说明.txt"
chmod 644 "$STAGE/安装说明.txt"   # 外接盘（exFAT）上拷出来是 700
ln -s /Applications "$STAGE/Applications"
DMG="$OUT/Volvox-$VER.dmg"
hdiutil create -quiet -volname Volvox -srcfolder "$STAGE" -fs HFS+ -format UDRW -ov "$OUT/rw.dmg"
# 摆好窗口：大图标，左边 Volvox、右边「应用程序」，下面安装说明。要让「访达」执行脚本，第一次会问「允许控制访达」；
# 不允许或失败也没关系，只是 DMG 窗口里的图标按默认方式排。试打包不想弹这个询问：DMG_PLAIN=1 bash package.sh
MNT=""
[ -z "${DMG_PLAIN:-}" ] && MNT="$(hdiutil attach -readwrite -noverify -noautoopen "$OUT/rw.dmg" | awk -F'\t' '/\/Volumes\//{print $NF; exit}')"
if [ -n "$MNT" ]; then
  cat > "$OUT/layout.applescript" <<OSA
tell application "Finder"
  tell disk "$(basename "$MNT")"
    open
    set current view of container window to icon view
    set toolbar visible of container window to false
    set statusbar visible of container window to false
    set the bounds of container window to {200, 120, 860, 560}
    set opts to the icon view options of container window
    set arrangement of opts to not arranged
    set icon size of opts to 112
    set text size of opts to 13
    set position of item "Volvox.app" of container window to {160, 170}
    set position of item "Applications" of container window to {500, 170}
    set position of item "安装说明.txt" of container window to {330, 340}
    close
  end tell
end tell
OSA
  # 刚挂上的盘，访达要过一会儿才认得（太早会报「找不到 disk」）：最多试 3 次
  LAYOUT_ERR=""
  for i in 1 2 3; do
    sleep 2
    LAYOUT_ERR=$(/usr/bin/osascript "$OUT/layout.applescript" 2>&1 >/dev/null) && { LAYOUT_ERR=""; break; }
  done
  [ -n "$LAYOUT_ERR" ] && echo "  （没能摆放 DMG 窗口里的图标，用默认排列：${LAYOUT_ERR}）"
  sync
  hdiutil detach -quiet "$MNT" || hdiutil detach -quiet -force "$MNT"
fi
hdiutil convert -quiet "$OUT/rw.dmg" -format UDZO -imagekey zlib-level=9 -o "$DMG"
rm -f "$OUT/rw.dmg"
mkdir -p "$DIST"
cp "$DMG" "$DIST/"
echo "构建目录（可检查）：$OUT"
echo "好了：$DIST/Volvox-$VER.dmg（$(du -h "$DIST/Volvox-$VER.dmg" | cut -f1)）"
