#!/bin/bash
# Build mac/dist/DSDiveX.app from the locally installed Electron distribution.
# Ad-hoc signed for local use (not notarized; for other machines Gatekeeper will warn).
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)
BUILD="$ROOT/build"
DIST="$ROOT/dist"
APP="$DIST/DSDiveX.app"
NAME="DSDiveX"
VERSION="0.5.0"
ELECTRON_APP="$ROOT/node_modules/electron/dist/Electron.app"
PBS=/usr/libexec/PlistBuddy

[ -d "$ELECTRON_APP" ] || { echo "Electron not installed. Run: npm install"; exit 1; }

# 1) app icon
if [ ! -f "$BUILD/DSDiveX.icns" ] || [ "$ROOT/scripts/make_icon.swift" -nt "$BUILD/DSDiveX.icns" ]; then
  mkdir -p "$BUILD"
  swiftc -O "$ROOT/scripts/make_icon.swift" -o "$BUILD/make_icon"
  rm -rf "$BUILD/DSDiveX.iconset"
  "$BUILD/make_icon" "$BUILD/DSDiveX.iconset" >/dev/null
  iconutil -c icns "$BUILD/DSDiveX.iconset" -o "$BUILD/DSDiveX.icns"
fi

# 2) copy Electron.app -> DSDiveX.app
rm -rf "$APP"
mkdir -p "$DIST"
cp -R "$ELECTRON_APP" "$APP"
PLIST="$APP/Contents/Info.plist"

set_or_add() { $PBS -c "Set :$1 $2" "$PLIST" 2>/dev/null || $PBS -c "Add :$1 string $2" "$PLIST"; }

mv "$APP/Contents/MacOS/Electron" "$APP/Contents/MacOS/$NAME"
set_or_add CFBundleExecutable "$NAME"
set_or_add CFBundleIdentifier "com.dsdivex.mac"
set_or_add CFBundleName "$NAME"
set_or_add CFBundleDisplayName "$NAME"
set_or_add CFBundleShortVersionString "$VERSION"
set_or_add CFBundleVersion "$VERSION"
set_or_add CFBundleIconFile "$NAME.icns"
set_or_add LSApplicationCategoryType "public.app-category.productivity"
set_or_add NSHumanReadableCopyright "DSDiveX — mouse-only GUI agent experiment"
set_or_add NSMicrophoneUsageDescription "DSDiveX 需要麦克风用于持续语音监听与语音指令转写。"
set_or_add NSDocumentsFolderUsageDescription "DSDiveX 从用户“文稿/DSDiveXModel”目录读取本地语音模型。"
set_or_add NSScreenCaptureUsageDescription "DSDiveX 需要截取屏幕画面以定位操作目标，并使用麦克风进行本地语音监听与转写（音频不保存、不上传）。"

# 2.5) compile native helper with min macOS 13.0 so it runs on older systems
# (never ship a helper built for the SDK's newest minos — issue #1)
swiftc -O -target arm64-apple-macos13.0 "$ROOT/native/helper.swift" -o "$ROOT/native/helper" >/dev/null

# 3) resources: our app goes in Resources/app (plain dir so native/helper is executable)
RES="$APP/Contents/Resources"
rm -f "$RES/default_app.asar" "$RES/electron.icns"
cp "$BUILD/DSDiveX.icns" "$RES/$NAME.icns"
APP_RES="$RES/app"
mkdir -p "$APP_RES/native"
cp "$ROOT/package.json" "$ROOT/main.js" "$ROOT/preload.js" "$ROOT/tray-preload.js" "$ROOT/developer-preload.js" "$ROOT/confirm-toast-preload.js" "$APP_RES/"
cp -R "$ROOT/lib" "$ROOT/src" "$ROOT/assets" "$APP_RES/"
cp -R "$ROOT/voice" "$APP_RES/"
cp "$ROOT/native/helper" "$ROOT/native/helper.swift" "$APP_RES/native/"
chmod +x "$APP_RES/native/helper" "$APP/Contents/MacOS/$NAME"

# 小模型（VAD + 说话人声纹）随 App 打包；ASR 大模型放用户“文稿/DSDiveXModel”，单独提供模型包
BUNDLED="$APP/Contents/Resources/DSDiveXModel"
mkdir -p "$BUNDLED"
for f in silero_vad.onnx speaker-embedding.onnx; do
  if [ -f "$ROOT/models/$f" ]; then
    cp -R "$ROOT/models/$f" "$BUNDLED/$f"
  elif [ "$f" = "silero_vad.onnx" ]; then
    echo "[models] WARN: missing $ROOT/models/$f (VAD required for voice)" >&2
  fi
done

# 3.5) embed Python runtime + venv site-packages into Resources/python (self-contained voice runtime)
PY_CFG="$ROOT/.venv/pyvenv.cfg"
if [ -f "$PY_CFG" ] && [ -d "$ROOT/.venv/lib/python3.12/site-packages" ]; then
  PY_HOME=$(grep -E '^home = ' "$PY_CFG" | head -1 | sed 's/^home = //')
  PY_PREFIX=$(cd "$PY_HOME/.." 2>/dev/null && pwd -P || true)
  if [ -n "$PY_PREFIX" ] && [ -x "$PY_PREFIX/bin/python3.12" ]; then
    rm -rf "$RES/python"
    mkdir -p "$RES/python"
    ditto "$PY_PREFIX" "$RES/python"
    SITE_DST="$RES/python/lib/python3.12/site-packages"
    rm -rf "$SITE_DST"
    mkdir -p "$SITE_DST"
    ditto "$ROOT/.venv/lib/python3.12/site-packages" "$SITE_DST"
    echo "[python] embedded Python runtime + site-packages -> $RES/python"
  else
    echo "[python] WARN: embedded Python prefix not found ($PY_PREFIX); app will rely on external mac/.venv" >&2
  fi
else
  echo "[python] WARN: mac/.venv not found; app will rely on external Python" >&2
fi

# trim unused Chromium locale folders (keep zh_CN / zh_TW / en / en_GB)
for d in "$RES"/*.lproj; do
  [ -d "$d" ] || continue
  b=$(basename "$d" .lproj)
  case "$b" in zh_CN|zh_TW|en|en_GB|Base) ;; *) rm -rf "$d" ;; esac
done

# 4) ad-hoc sign (arm64 requires a signature; deep-sign frameworks + helper + app)
xattr -cr "$APP"
codesign --force --deep --sign - "$APP"
# Re-sign the outer bundle with an identifier-based designated requirement so TCC grants
# (screen recording / accessibility) survive future rebuilds of this ad-hoc signed app.
codesign --force --sign - --identifier com.dsdivex.mac --requirements '=designated => identifier "com.dsdivex.mac"' "$APP"

# 5) verify
codesign --verify --deep --strict "$APP" && echo "[ok] codesign verified"
$PBS -c 'Print :CFBundleIdentifier' "$PLIST"
du -sh "$APP"
echo "built: $APP"
