# Build the standalone Windows ASR model package (Qwen3-ASR-0.6B GGUF + mmproj + Silero VAD).
# Archive layout (the top-level DSDiveXMODLE\ folder is ALREADY inside the zip, so users just
# extract to their Documents folder — no manual rename / new folder):
#   DSDiveXMODLE/models/qwen3-asr/Qwen3-ASR-0.6B-<Quant>.gguf
#   DSDiveXMODLE/models/qwen3-asr/mmproj-Qwen3-ASR-0.6B-<Quant>.gguf
#   DSDiveXMODLE/models/silero_vad.onnx
#   DSDiveXMODLE/README.txt  +  DSDiveXMODLE/安装说明.txt
# Result after extracting to %USERPROFILE%\Documents : %USERPROFILE%\Documents\DSDiveXMODLE\models\...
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
$Top = "DSDiveXMODLE"
$Out = Join-Path $OutDir "DSDiveX-models-v$Version-windows-$Arch.zip"
$Limit = 2147483648  # 2 GiB GitHub release asset limit

$mainName = "Qwen3-ASR-0.6B-$Quant.gguf"
$mmName = "mmproj-Qwen3-ASR-0.6B-$Quant.gguf"
foreach ($rel in @("qwen3-asr\$mainName", "qwen3-asr\$mmName", "silero_vad.onnx")) {
  $p = Join-Path $ModelsDir $rel
  if (-not (Test-Path $p)) { throw "missing required file: $p (run scripts\get_models_win.ps1 first)" }
}

if (Test-Path $Stage) { Remove-Item -Recurse -Force $Stage }
New-Item -ItemType Directory -Force -Path (Join-Path $Stage "$Top\models\qwen3-asr") | Out-Null
Copy-Item (Join-Path $ModelsDir "silero_vad.onnx") (Join-Path $Stage "$Top\models\silero_vad.onnx")
Copy-Item (Join-Path $ModelsDir "qwen3-asr\$mainName") (Join-Path $Stage "$Top\models\qwen3-asr\$mainName")
Copy-Item (Join-Path $ModelsDir "qwen3-asr\$mmName") (Join-Path $Stage "$Top\models\qwen3-asr\$mmName")

$readme = @"
DSDiveX 独立语音模型包（Windows x64 / Vulkan llama.cpp）

压缩包内已带顶层 DSDiveXMODLE 文件夹，解压到「文档」即可（不用再手工新建/改名）：

  DSDiveXMODLE\models\qwen3-asr\Qwen3-ASR-0.6B-$Quant.gguf          语音识别主模型（GGUF）
  DSDiveXMODLE\models\qwen3-asr\mmproj-Qwen3-ASR-0.6B-$Quant.gguf   音频投影（mmproj）
  DSDiveXMODLE\models\silero_vad.onnx                               语音活动检测（VAD）
  DSDiveXMODLE\README.txt / 安装说明.txt                           本说明

安装步骤：
  1. 把本 zip 解压到「文档」文件夹（%USERPROFILE%\Documents）。
     解压后应为：%USERPROFILE%\Documents\DSDiveXMODLE\models\qwen3-asr\*.gguf 与
                 %USERPROFILE%\Documents\DSDiveXMODLE\models\silero_vad.onnx
  2. 启动 DSDiveX.exe，点击「启动服务」；程序会自动检测该目录并加载语音模型。
  3. PowerShell 等价命令：
     Expand-Archive -Path .\DSDiveX-models-v$Version-windows-$Arch.zip -DestinationPath "$env:USERPROFILE\Documents" -Force
  4. 校验（可选）：(Get-FileHash -Algorithm SHA256 .\DSDiveX-models-v$Version-windows-$Arch.zip).Hash.ToLower()
     应与 .zip.sha256 文件里的值一致。

说明：
  - 模型包不放进 DSDiveX-win-x64 程序目录；程序固定读取「文档\DSDiveXMODLE\models」。
  - 若要换位置，可设置环境变量 DSD_VOICE_MODELS 指向某个 models 目录。
  - 没有模型也可以先跑：设置页识别引擎选「云端 DeepSeek ASR」，或选「无语音模式（键入）」。
"@
Set-Content -Path (Join-Path $Stage "$Top\README.txt") -Value $readme -Encoding UTF8
Set-Content -Path (Join-Path $Stage "$Top\安装说明.txt") -Value $readme -Encoding UTF8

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
