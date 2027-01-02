# Build the standalone Windows ASR-only model package (Qwen3-ASR-0.6B GGUF + mmproj).
# Archive layout (top-level DSDiveXModel\ folder; extract directly into the user's Documents folder):
#   DSDiveXModel/qwen3-asr/Qwen3-ASR-0.6B-<Quant>.gguf
#   DSDiveXModel/qwen3-asr/mmproj-Qwen3-ASR-0.6B-<Quant>.gguf
#   DSDiveXModel/README.txt  (UTF-8 with BOM, 中文安装说明)
# Result: <用户文稿>\DSDiveXModel\...
# VAD (silero_vad.onnx) and speaker-embedding.onnx are bundled inside the packaged app (resources\DSDiveXModel), NOT in this zip.
# Prepare the files first with scripts\get_models_win.ps1 or place the GGUF files in Documents\DSDiveXModel\qwen3-asr.
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\package_models_win.ps1
param(
  [string]$ModelsDir = "",
  [string]$Quant = "Q8_0",
  [string]$Version = "0.5.0",
  [string]$Arch = "x64"
)
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
if (-not $ModelsDir) { $ModelsDir = Join-Path ([Environment]::GetFolderPath("MyDocuments")) "DSDiveXModel" }
$OutDir = Join-Path $Root "dist"
$Stage = Join-Path $Root "build\models-stage-win"
$Top = "DSDiveXModel"
$Out = Join-Path $OutDir "DSDiveX-models-v$Version-windows-$Arch.zip"
$Limit = 2147483648  # 2 GiB GitHub release asset limit

$mainName = "Qwen3-ASR-0.6B-$Quant.gguf"
$mmName = "mmproj-Qwen3-ASR-0.6B-$Quant.gguf"
foreach ($rel in @("qwen3-asr\$mainName", "qwen3-asr\$mmName")) {
  $p = Join-Path $ModelsDir $rel
  if (-not (Test-Path $p)) { throw "missing required file: $p (run scripts\get_models_win.ps1 first)" }
}

if (Test-Path $Stage) { Remove-Item -Recurse -Force $Stage }
New-Item -ItemType Directory -Force -Path (Join-Path $Stage "$Top\qwen3-asr") | Out-Null
Copy-Item (Join-Path $ModelsDir "qwen3-asr\$mainName") (Join-Path $Stage "$Top\qwen3-asr\$mainName")
Copy-Item (Join-Path $ModelsDir "qwen3-asr\$mmName") (Join-Path $Stage "$Top\qwen3-asr\$mmName")

$readme = @"
DSDiveX 独立语音模型包（Windows x64 / Vulkan llama.cpp）

压缩包内已带顶层 DSDiveXModel 文件夹，直接解压到用户“文档”文件夹即可：

  DSDiveXModel\qwen3-asr\Qwen3-ASR-0.6B-$Quant.gguf          语音识别主模型（GGUF）
  DSDiveXModel\qwen3-asr\mmproj-Qwen3-ASR-0.6B-$Quant.gguf   音频投影（mmproj）
  DSDiveXModel\README.txt                                   本说明（中文安装说明）

说明：语音活动检测（silero_vad.onnx）与说话人声纹模型（speaker-embedding.onnx）已随 DSDiveX 程序内置（resources\DSDiveXModel），无需下载。

安装步骤：
  1. 把本 zip 解压到用户“文档”文件夹（Documents）。
     解压后应为：文档\DSDiveXModel\qwen3-asr\*.gguf
  2. 启动 DSDiveX.exe，点击「启动服务」；程序只检测用户“文档”文件夹下的 DSDiveXModel 并加载 ASR 模型。
  3. PowerShell 等价命令：
     Expand-Archive -Path .\DSDiveX-models-v$Version-windows-$Arch.zip -DestinationPath ([Environment]::GetFolderPath("MyDocuments")) -Force
  4. 校验（可选）：(Get-FileHash -Algorithm SHA256 .\DSDiveX-models-v$Version-windows-$Arch.zip).Hash.ToLower()
     应与 .zip.sha256 文件里的值一致。

说明：
  - ASR 模型固定放在用户“文档”文件夹\DSDiveXModel，不随程序或安装包分发；VAD 与声纹模型随程序内置。
  - 没有模型也可以先跑：设置页识别引擎选「云端 DeepSeek ASR」，或选「无语音模式（键入）」。
"@
# 使用带 BOM 的 UTF-8，确保 Windows 记事本正确识别中文；
# 压缩包内文件名保持 ASCII，避免 tar.exe 写入 GBK 文件名导致解压后文件名乱码。
[System.IO.File]::WriteAllText(
  (Join-Path $Stage "$Top\README.txt"), $readme,
  (New-Object System.Text.UTF8Encoding($true))
)

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
if (Test-Path $Out) { Remove-Item -Force $Out }
$tar = Get-Command tar.exe -ErrorAction SilentlyContinue
if ($tar) {
  # bsdtar (bundled with Windows 10 1803+): fast, handles >4 GiB archives
  & tar.exe -a -c -f $Out -C $Stage $Top
  if ($LASTEXITCODE -ne 0) { throw "tar.exe failed ($LASTEXITCODE)" }
} else {
  Compress-Archive -Path (Join-Path $Stage "$Top") -DestinationPath $Out -CompressionLevel Optimal
}
Remove-Item -Recurse -Force $Stage

$size = (Get-Item $Out).Length
if ($size -ge $Limit) { throw "ERROR: $Out is $size bytes >= 2 GiB GitHub release asset limit" }
$hash = (Get-FileHash -Algorithm SHA256 $Out).Hash.ToLower()
"$hash  $(Split-Path -Leaf $Out)" | Set-Content -Path "$Out.sha256" -Encoding ASCII
Write-Host ("[ok] model package: {0} ({1:N1} MB, {2} bytes)" -f $Out, ($size / 1MB), $size)
Write-Host $hash
