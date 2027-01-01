# Build dist\DSDiveX-win-<arch> from the locally installed Electron distribution.
# Layout:
#   dist\DSDiveX-win-x64\DSDiveX.exe
#   dist\DSDiveX-win-x64\resources\app\{main.js,preload.js,package.json,lib,src,assets,voice}
#   dist\DSDiveX-win-x64\resources\app\native\{win\helper.py, llama-vulkan\*}
#   dist\DSDiveX-win-x64\resources\python\python.exe (+ Lib/site-packages deps)   [-NoPython to skip]
# Usage (from the repo root, after `npm install` and `pip install -r requirements-win.txt`):
#   powershell -ExecutionPolicy Bypass -File scripts\package_win.ps1
param(
  [string]$Name = "DSDiveX",
  [string]$Version = "0.5.0",
  [switch]$WithLlamaVulkan = $true,
  [switch]$WithPython = $true,
  [string]$PythonHome = "",
  [string]$OutDir = ""
)
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$Arch = if ([Environment]::Is64BitOperatingSystem) { "x64" } else { "ia32" }
$ElectronDist = Join-Path $Root "node_modules\electron\dist"
if (-not (Test-Path (Join-Path $ElectronDist "electron.exe"))) {
  throw "Electron not installed. Run: npm install (inside $Root)"
}
if (-not $OutDir) { $OutDir = Join-Path $Root "dist" }
# If the output dir is locked (Explorer / other process), fall back to "<name>-new" (skip when -OutDir is given)
$Out = Join-Path $OutDir "$Name-win-$Arch"
Write-Host "[pkg] $Out"
$removed = $true
if (Test-Path $Out) {
  try { Remove-Item -Recurse -Force $Out -ErrorAction Stop } catch { $removed = $false }
}
if (-not $removed) {
  $alt = Join-Path $OutDir "$Name-win-$Arch-new"
  Write-Warning "cannot clear $Out (locked) -> packaging into $alt instead"
  if (Test-Path $alt) { Remove-Item -Recurse -Force $alt }
  $Out = $alt
}
New-Item -ItemType Directory -Force -Path $Out | Out-Null
Copy-Item -Recurse -Force (Join-Path $ElectronDist "*") $Out

# 1) rename electron.exe -> DSDiveX.exe (keep the rest of the Electron runtime untouched)
Rename-Item (Join-Path $Out "electron.exe") "$Name.exe"
$exe = Join-Path $Out "$Name.exe"
try {
  $vi = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($exe)
  Write-Host "[pkg] host exe: $($vi.FileDescription) $($vi.FileVersion)"
} catch {}

# 1b) brand the exe: replace the default Electron icon + version info
#     (CompanyName = FangKuaiAAA; rcedit is vendored at scripts\bin\rcedit-x64.exe, MIT licensed)
$Company = "FangKuaiAAA"
$Ico = Join-Path $Root "assets\icons\app.ico"
$Rcedit = Join-Path $Root "scripts\bin\rcedit-x64.exe"
if ((Test-Path $Ico) -and (Test-Path $Rcedit)) {
  try {
    & $Rcedit $exe `
      --set-icon $Ico `
      --set-version-string "CompanyName" $Company `
      --set-version-string "ProductName" $Name `
      --set-version-string "FileDescription" "$Name - AI desktop agent" `
      --set-version-string "InternalName" $Name `
      --set-version-string "OriginalFilename" "$Name.exe" `
      --set-version-string "LegalCopyright" "Copyright (c) $Company" `
      --set-file-version $Version `
      --set-product-version $Version | Out-Null
    $vi2 = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($exe)
    Write-Host "[pkg] branded exe: Company=$($vi2.CompanyName) Product=$($vi2.ProductName) Desc=$($vi2.FileDescription) Ver=$($vi2.FileVersion)"
  } catch {
    Write-Warning "rcedit branding failed: $_"
  }
} else {
  Write-Warning "icon ($Ico) or rcedit ($Rcedit) missing - exe keeps the default Electron icon/version info"
}

# 2) app resources: plain directory (so native/win/helper.py and native/llama-vulkan stay visible)
$Res = Join-Path $Out "resources"
$AppRes = Join-Path $Res "app"
if (Test-Path $AppRes) { Remove-Item -Recurse -Force $AppRes }
New-Item -ItemType Directory -Force -Path $AppRes | Out-Null
foreach ($f in @("package.json", "main.js", "preload.js", "tray-preload.js", "developer-preload.js", "confirm-toast-preload.js", "LICENSE")) {
  $src = Join-Path $Root $f
  if (Test-Path $src) { Copy-Item $src $AppRes }
}
foreach ($d in @("lib", "src", "assets", "voice", "docs")) {
  Copy-Item -Recurse (Join-Path $Root $d) (Join-Path $AppRes $d)
}
New-Item -ItemType Directory -Force -Path (Join-Path $AppRes "native\win") | Out-Null
Copy-Item -Recurse (Join-Path $Root "native\win\*") (Join-Path $AppRes "native\win")
if ($WithLlamaVulkan) {
  $lvSrc = Join-Path $Root "native\llama-vulkan"
  if (Test-Path (Join-Path $lvSrc "llama-server.exe")) {
    New-Item -ItemType Directory -Force -Path (Join-Path $AppRes "native\llama-vulkan") | Out-Null
    Copy-Item -Recurse (Join-Path $lvSrc "*") (Join-Path $AppRes "native\llama-vulkan")
    Write-Host "[pkg] bundled llama.cpp Vulkan runtime (llama-server.exe + ggml Vulkan DLLs)"
  } else {
    Write-Warning "native\llama-vulkan\llama-server.exe not found - voice (Vulkan) will need DSD_LLAMA_SERVER"
  }
}
# 3) bundle a standalone Python runtime for the helper + voice worker (resources\python\python.exe)
#    platform.pythonCandidates() looks for <resources>\python\python.exe first, so DSDiveX.exe runs
#    without any Python installed on the machine.
if ($WithPython) {
  $pyHome = $PythonHome
  if (-not $pyHome) {
    $cfg = Join-Path $Root ".venv\pyvenv.cfg"
    if (Test-Path $cfg) {
      $m = Select-String -Path $cfg -Pattern '^home\s*=\s*(.+)$' | Select-Object -First 1
      if ($m) {
        $h = $m.Matches[0].Groups[1].Value.Trim()
        if (Test-Path (Join-Path $h "python.exe")) { $pyHome = $h }
      }
    }
  }
  if (-not $pyHome) {
    foreach ($c in @("$env:LOCALAPPDATA\Programs\Python\Python313", "$env:LOCALAPPDATA\Programs\Python\Python312", "$env:LOCALAPPDATA\Programs\Python\Python311")) {
      if (Test-Path (Join-Path $c "python.exe")) { $pyHome = $c; break }
    }
  }
  if ($pyHome -and (Test-Path (Join-Path $pyHome "python.exe"))) {
    Write-Host "[pkg] bundling Python runtime from $pyHome"
    $Py = Join-Path $Res "python"
    New-Item -ItemType Directory -Force -Path $Py | Out-Null
    foreach ($item in Get-ChildItem $pyHome -Force) {
      if (@("Doc", "tcl", "Tools", "include", "libs", "Scripts") -contains $item.Name) { continue }
      Copy-Item -Recurse -Force $item.FullName $Py
    }
    foreach ($drop in @("test", "idlelib", "tkinter", "turtledemo", "ensurepip", "lib2to3", "site-packages")) {
      $d = Join-Path $Py "Lib\$drop"
      if (Test-Path $d) { Remove-Item -Recurse -Force $d }
    }
    New-Item -ItemType Directory -Force -Path (Join-Path $Py "Lib\site-packages") | Out-Null
    $venvSp = Join-Path $Root ".venv\Lib\site-packages"
    if (Test-Path $venvSp) {
      foreach ($item in Get-ChildItem $venvSp -Force) {
        if ($item.Name -match '^(pip|setuptools|wheel|__pycache__)(-|\.|$)') { continue }
        Copy-Item -Recurse -Force $item.FullName (Join-Path $Py "Lib\site-packages")
      }
    } else {
      & (Join-Path $Py "python.exe") -m pip install --no-warn-script-location -r (Join-Path $Root "requirements-win.txt")
    }
    & (Join-Path $Py "python.exe") -c "import numpy, PIL, comtypes, onnxruntime, sounddevice, sherpa_onnx"
    if ($LASTEXITCODE -ne 0) {
      Write-Warning "bundled Python is missing runtime deps (run pip install -r requirements-win.txt in .venv and re-package, or set DSD_VOICE_PYTHON)"
    } else {
      Write-Host "[pkg] bundled Python runtime -> resources\python (numpy/PIL/comtypes/onnxruntime/sounddevice/sherpa_onnx OK)"
    }
  } else {
    Write-Warning "No base Python found for bundling; pass -PythonHome <dir> or set DSD_VOICE_PYTHON at runtime"
  }
}

# drop Electron default app / unused pieces that are not needed by a plain-dir app
foreach ($dead in @("resources\default_app.asar", "resources\electron.icns")) {
  $p = Join-Path $Out $dead
  if (Test-Path $p) { Remove-Item -Force $p }
}

# 4) bundle small models (VAD + speaker) into resources\DSDiveXModel; ASR large models stay in Documents\DSDiveXModel
$ExtraSrc = Join-Path ([Environment]::GetFolderPath("MyDocuments")) "DSDiveXModel"
if (-not (Test-Path (Join-Path $ExtraSrc "silero_vad.onnx"))) { $ExtraSrc = Join-Path $Root "models" }
$BundledDir = Join-Path $Res "DSDiveXModel"
New-Item -ItemType Directory -Force -Path $BundledDir | Out-Null
foreach ($extra in @("silero_vad.onnx", "speaker-embedding.onnx")) {
  $extraSrc = Join-Path $ExtraSrc $extra
  if (Test-Path $extraSrc) {
    Copy-Item $extraSrc (Join-Path $BundledDir $extra) -Force
    Write-Host "[pkg] bundled $extra -> $BundledDir"
  } elseif ($extra -eq "silero_vad.onnx") {
    throw "missing $extra (run scripts\get_models_win.ps1 or put it in $ExtraSrc)"
  }
}

Write-Host "[pkg] done. Run: $exe"
Write-Host "[pkg] ASR models stay in user Documents\DSDiveXModel (qwen3-asr\*.gguf), NOT bundled with the app"
Write-Host "[pkg] VAD + speaker models are bundled under resources\DSDiveXModel"
Write-Host "      optional overrides: DSD_HELPER_PYTHON / DSD_VOICE_PYTHON / DSD_LLAMA_SERVER"
