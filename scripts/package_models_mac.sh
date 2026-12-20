#!/bin/bash
# Build the standalone ASR model package (Qwen3-ASR-0.6B-bf16 MLX + Silero VAD).
# Archive layout: models/Qwen3-ASR-0.6B-bf16/... and models/silero_vad.onnx
# Users extract it to: ~/Documents/DSDiveXMODLE/
#   -> yields ~/Documents/DSDiveXMODLE/models/...
# GitHub Release limits each asset to 2 GiB; this script fails if the archive is too large.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)
VERSION="0.1.0"
SRC="$ROOT/models"
OUT_DIR="$ROOT/dist"
OUT="$OUT_DIR/DSDiveX-models-v${VERSION}-macos-arm64.zip"
STAGE="$ROOT/build/models-stage"
STAGE_MODELS="$STAGE/models"
MODEL_DIR="Qwen3-ASR-0.6B-bf16"
LIMIT=2147483648  # 2 GiB GitHub asset limit

need() { [ -f "$1" ] || { echo "missing required file: $1" >&2; exit 1; }; }
need "$SRC/silero_vad.onnx"
need "$SRC/$MODEL_DIR/model.safetensors"

rm -rf "$STAGE"
mkdir -p "$STAGE_MODELS/$MODEL_DIR" "$OUT_DIR"

cp -c "$SRC/silero_vad.onnx" "$STAGE_MODELS/silero_vad.onnx" 2>/dev/null || cp "$SRC/silero_vad.onnx" "$STAGE_MODELS/silero_vad.onnx"
for f in config.json generation_config.json preprocessor_config.json tokenizer_config.json chat_template.json vocab.json merges.txt model.safetensors; do
  need "$SRC/$MODEL_DIR/$f"
  cp -c "$SRC/$MODEL_DIR/$f" "$STAGE_MODELS/$MODEL_DIR/$f" 2>/dev/null || cp "$SRC/$MODEL_DIR/$f" "$STAGE_MODELS/$MODEL_DIR/$f"
done

cat > "$STAGE_MODELS/README.txt" <<'EOF'
DSDiveX 独立模型包（macOS Apple Silicon）

包含：
  Qwen3-ASR-0.6B-bf16/  本地语音识别模型（MLX）
  silero_vad.onnx       语音活动检测（VAD）模型

使用方法：
  1. 将压缩包解压到 ~/Documents/DSDiveXMODLE/
     （解压后应为：~/Documents/DSDiveXMODLE/models/Qwen3-ASR-0.6B-bf16/ 与 .../models/silero_vad.onnx）
  2. 重新打开 DSDiveX.app；软件启动前会自动检测该位置，检测到后开始加载本地语音模型。
  3. 也可在终端执行：
     mkdir -p "$HOME/Documents/DSDiveXMODLE"
     unzip -q DSDiveX-models-v0.1.0-macos-arm64.zip -d "$HOME/Documents/DSDiveXMODLE"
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
