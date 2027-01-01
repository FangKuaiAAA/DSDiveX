#!/bin/bash
# Build the standalone ASR-only model package (Qwen3-ASR-0.6B-bf16 MLX).
# Archive layout: DSDiveXModel/Qwen3-ASR-0.6B-bf16/...
# VAD (silero_vad.onnx) and speaker-embedding.onnx are bundled inside DSDiveX.app, NOT in this package.
# Users extract it into their Documents folder (~/Documents) so it becomes ~/Documents/DSDiveXModel/...
# GitHub Release limits each asset to 2 GiB; this script fails if the archive is too large.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)
VERSION="0.5.0"
SRC="${DSD_MODELS_DIR:-$HOME/Documents/DSDiveXModel}"
OUT_DIR="$ROOT/dist"
OUT="$OUT_DIR/DSDiveX-models-v${VERSION}-macos-arm64.zip"
STAGE="$ROOT/build/models-stage"
STAGE_MODELS="$STAGE/DSDiveXModel"
MODEL_DIR="Qwen3-ASR-0.6B-bf16"
LIMIT=2147483648  # 2 GiB GitHub asset limit

need() { [ -f "$1" ] || { echo "missing required file: $1" >&2; exit 1; }; }
need "$SRC/$MODEL_DIR/model.safetensors"

rm -rf "$STAGE"
mkdir -p "$STAGE_MODELS/$MODEL_DIR" "$OUT_DIR"

for f in config.json generation_config.json preprocessor_config.json tokenizer_config.json chat_template.json vocab.json merges.txt model.safetensors; do
  need "$SRC/$MODEL_DIR/$f"
  cp -c "$SRC/$MODEL_DIR/$f" "$STAGE_MODELS/$MODEL_DIR/$f" 2>/dev/null || cp "$SRC/$MODEL_DIR/$f" "$STAGE_MODELS/$MODEL_DIR/$f"
done

cat > "$STAGE_MODELS/README.txt" <<'EOF'
DSDiveX ASR 模型包（macOS Apple Silicon）

包含：
  Qwen3-ASR-0.6B-bf16/         本地语音识别模型（MLX，仅此一项）

说明：语音活动检测（silero_vad.onnx）与说话人声纹模型（speaker-embedding.onnx）已随 DSDiveX.app 内置，无需下载。

使用方法：
  1. 将压缩包解压到用户“文稿”文件夹（~/Documents）。
     （解压后应为：~/Documents/DSDiveXModel/Qwen3-ASR-0.6B-bf16/）
  2. 打开 DSDiveX.app；服务启动前会自动检测该位置，检测到后加载本地语音模型。
  3. 也可在终端执行：
     unzip -q DSDiveX-models-v0.5.0-macos-arm64.zip -d "$HOME/Documents"
EOF

rm -f "$OUT"
ditto -c -k --norsrc --keepParent "$STAGE_MODELS" "$OUT"
rm -rf "$STAGE"

SIZE=$(stat -f%z "$OUT")
HUMAN=$(du -h "$OUT" | awk '{print $1}')
if [ "$SIZE" -ge "$LIMIT" ]; then
  echo "ERROR: $OUT is $HUMAN ($SIZE bytes) >= 2 GiB GitHub asset limit" >&2
  exit 1
fi
shasum -a 256 "$OUT" > "$OUT.sha256"
echo "[ok] model package: $OUT ($HUMAN, $SIZE bytes < 2 GiB)"
cat "$OUT.sha256"
