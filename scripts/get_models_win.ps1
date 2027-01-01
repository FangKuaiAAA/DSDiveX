# Download the Windows local ASR model package contents (Qwen3-ASR-0.6B GGUF + mmproj + Silero VAD).
# Layout (consumed by lib/voice.js and main.js):
#   <用户文稿>\DSDiveXModel\qwen3-asr\Qwen3-ASR-0.6B-Q8_0.gguf
#   <用户文稿>\DSDiveXModel\qwen3-asr\mmproj-Qwen3-ASR-0.6B-Q8_0.gguf
#   <用户文稿>\DSDiveXModel\silero_vad.onnx
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\get_models_win.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\get_models_win.ps1 -Endpoint https://huggingface.co -Quant BF16
#   powershell -ExecutionPolicy Bypass -File scripts\get_models_win.ps1 -Proxy http://127.0.0.1:7890   # use a local proxy (or set HTTPS_PROXY)
param(
  [string]$Endpoint = "https://hf-mirror.com",
  [string]$Dir = "",
  [ValidateSet("Q8_0", "BF16")]
  [string]$Quant = "Q8_0",
  [string]$VadUrl = "",
  [string]$Proxy = $env:HTTPS_PROXY,
  [switch]$WithSpeakerModel,
  [string]$SpeakerModelUrl = "",
  [switch]$Force
)
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
if (-not $Dir) { $Dir = Join-Path ([Environment]::GetFolderPath("MyDocuments")) "DSDiveXModel" }
if (-not $VadUrl) { $VadUrl = $Endpoint.TrimEnd('/') + "/onnx-community/silero-vad/resolve/main/onnx/model.onnx" }
if ($WithSpeakerModel -and -not $SpeakerModelUrl) {
  $SpeakerModelUrl = "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx"
}
$repo = "ggml-org/Qwen3-ASR-0.6B-GGUF"
$asrDir = Join-Path $Dir "qwen3-asr"
New-Item -ItemType Directory -Force -Path $asrDir | Out-Null

function Get-File([string]$Url, [string]$Out) {
  if ((Test-Path $Out) -and -not $Force) {
    $len = (Get-Item $Out).Length
    if ($len -gt 1048576) { Write-Host "[skip] $Out ($([math]::Round($len/1MB,1)) MB)"; return }
  }
  Write-Host "[get ] $Url"
  $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  $proxyArgs = @()
  if ($Proxy) { $proxyArgs = @("-x", $Proxy) }
  if ($curl) {
    & curl.exe @proxyArgs -L --fail --retry 3 --retry-delay 3 -C - -o $Out $Url
    if ($LASTEXITCODE -ne 0) { throw "curl failed ($LASTEXITCODE) for $Url" }
  } else {
    $old = $ProgressPreference; $ProgressPreference = "SilentlyContinue"
    $iwr = @{ Uri = $Url; OutFile = $Out; UseBasicParsing = $true }
    if ($Proxy) { $iwr.Proxy = $Proxy }
    Invoke-WebRequest @iwr
    $ProgressPreference = $old
  }
  $sz = (Get-Item $Out).Length
  Write-Host ("       -> {0} ({1:N1} MB)" -f $Out, ($sz / 1MB))
}

$main = "Qwen3-ASR-0.6B-$Quant.gguf"
$mm = "mmproj-Qwen3-ASR-0.6B-$Quant.gguf"
Get-File "$Endpoint/$repo/resolve/main/$mm" (Join-Path $asrDir $mm)
Get-File "$Endpoint/$repo/resolve/main/$main" (Join-Path $asrDir $main)

$vadPath = Join-Path $Dir "silero_vad.onnx"
if (-not (Test-Path $vadPath) -or $Force) {
  Get-File $VadUrl $vadPath
} else {
  Write-Host "[skip] $vadPath"
}

if ($WithSpeakerModel) {
  $speakerPath = Join-Path $Dir "speaker-embedding.onnx"
  Get-File $SpeakerModelUrl $speakerPath
}

Write-Host ""
Write-Host "Models ready under: $Dir"
Get-ChildItem -Recurse -File $Dir | ForEach-Object {
  "{0,10:N1} MB  {1}" -f ($_.Length / 1MB), $_.FullName.Substring($Dir.Length + 1)
}
Write-Host ""
Write-Host "Start DSDiveX and click 'Start Service': the app detects these files automatically."
