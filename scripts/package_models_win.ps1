# Build the standalone Windows ASR model package (Qwen3-ASR-0.6B GGUF + mmproj + Silero VAD).
# Archive layout: models/qwen3-asr/Qwen3-ASR-0.6B-<Quant>.gguf, models/qwen3-asr/mmproj-...gguf, models/silero_vad.onnx
# Users extract it to: %USERPROFILE%\Documents\DSDiveXMODLE\  ->  ...\DSDiveXMODLE\models\...
# Prepare the files first with scripts\get_models_win.ps1 (or pass -ModelsDir pointing at an existing models folder).
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\package_models_win.ps1
param(
  [string]$ModelsDir = (Join-Path $env:USERPROFILE "Documents\DSDiveXMODLE\models"),
  [string]$Quant = "Q8_0",
  [string]$Version = "0.1.0",
  [string]$Arch = "x64"
)
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$OutDir = Join-Path $Root "dist"
$Stage = Join-Path $Root "build\models-stage-win"
$Out = Join-Path $OutDir "DSDiveX-models-v$Version-windows-$Arch.zip"
$Limit = 2147483648  # 2 GiB GitHub release asset limit

$mainName = "Qwen3-ASR-0.6B-$Quant.gguf"
$mmName = "mmproj-Qwen3-ASR-0.6B-$Quant.gguf"
foreach ($rel in @("qwen3-asr\$mainName", "qwen3-asr\$mmName", "silero_vad.onnx")) {
  $p = Join-Path $ModelsDir $rel
  if (-not (Test-Path $p)) { throw "missing required file: $p (run scripts\get_models_win.ps1 first)" }
}

if (Test-Path $Stage) { Remove-Item -Recurse -Force $Stage }
New-Item -ItemType Directory -Force -Path (Join-Path $Stage "models\qwen3-asr") | Out-Null
Copy-Item (Join-Path $ModelsDir "silero_vad.onnx") (Join-Path $Stage "models\silero_vad.onnx")
Copy-Item (Join-Path $ModelsDir "qwen3-asr\$mainName") (Join-Path $Stage "models\qwen3-asr\$mainName")
Copy-Item (Join-Path $ModelsDir "qwen3-asr\$mmName") (Join-Path $Stage "models\qwen3-asr\$mmName")

$readme = @"
DSDiveX standalone model package (Windows x64, Vulkan / llama.cpp)

Contents:
  models\qwen3-asr\Qwen3-ASR-0.6B-$Quant.gguf          local speech recognition model (GGUF)
  models\qwen3-asr\mmproj-Qwen3-ASR-0.6B-$Quant.gguf   audio projector (mmproj) for the model
  models\silero_vad.onnx                               voice activity detection (VAD)

How to use:
  1. Extract this zip to %USERPROFILE%\Documents\DSDiveXMODLE\
     (you should end up with ...\DSDiveXMODLE\models\qwen3-asr\*.gguf and ...\models\silero_vad.onnx)
  2. Start DSDiveX and click "Start Service"; the app detects these files automatically.
  3. PowerShell equivalent:
     Expand-Archive -Path DSDiveX-models-v$Version-windows-$Arch.zip -DestinationPath "$env:USERPROFILE\Documents\DSDiveXMODLE"
"@
Set-Content -Path (Join-Path $Stage "README.txt") -Value $readme -Encoding UTF8

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
if (Test-Path $Out) { Remove-Item -Force $Out }
$tar = Get-Command tar.exe -ErrorAction SilentlyContinue
if ($tar) {
  # bsdtar (bundled with Windows 10 1803+): fast, handles >4 GiB archives
  & tar.exe -a -c -f $Out -C $Stage "models" "README.txt"
  if ($LASTEXITCODE -ne 0) { throw "tar.exe failed ($LASTEXITCODE)" }
} else {
  Compress-Archive -Path (Join-Path $Stage "*") -DestinationPath $Out -CompressionLevel Optimal
}
Remove-Item -Recurse -Force $Stage

$size = (Get-Item $Out).Length
if ($size -ge $Limit) { throw "ERROR: $Out is $size bytes >= 2 GiB GitHub release asset limit" }
$hash = (Get-FileHash -Algorithm SHA256 $Out).Hash.ToLower()
"$hash  $(Split-Path -Leaf $Out)" | Set-Content -Path "$Out.sha256" -Encoding ASCII
Write-Host ("[ok] model package: {0} ({1:N1} MB, {2} bytes)" -f $Out, ($size / 1MB), $size)
Write-Host $hash
