# DSDiveX · Windows 版

> 鼠标/语音操控桌面 GUI Agent 的 Windows 移植版：Electron 壳 + Python 原生 helper（Win32 / GDI / UIAutomation）
> + Python 语音 worker（Silero VAD + llama.cpp Vulkan 跑 Qwen3-ASR-0.6B GGUF）。
> macOS 原版说明见 [`README.md`](README.md)；平台差异与移植细节见 [`docs/WINDOWS-PORT.md`](docs/WINDOWS-PORT.md) §10；
> helper 协议见 [`docs/helper-protocol.md`](docs/helper-protocol.md)。

## 快速开始

```powershell
# 1) Python 依赖（helper + 语音 worker 共用；Python 3.11+）
py -3 -m venv .venv
.venv\Scripts\python -m pip install -r requirements-win.txt

# 2) Node 依赖（Electron 38）
npm install        # 国内可先设 $env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"

# 3) 启动（只开设置窗口；点「启动服务」后才加载语音模型与 Agent）
npm start
```

不装任何模型也能用：设置页「语音识别（ASR）」可选 **云端 DeepSeek ASR**（只需 DeepSeek API Key）或
**无语音模式（键入）**（在主窗口输入框键入指令）。

## 本地语音（可选，默认引擎）

Windows 用 llama.cpp 的 Vulkan 后端跑 Qwen3-ASR-0.6B GGUF，替代 macOS 上的 MLX。

```powershell
# 2.5) llama.cpp Vulkan 运行时 -> native\llama-vulkan\llama-server.exe（约 78MB 解压后）
curl.exe -L -o llama-vulkan.zip https://github.com/ggml-org/llama.cpp/releases/download/b13733/llama-b13733-bin-win-vulkan-x64.zip
Expand-Archive llama-vulkan.zip -DestinationPath native\llama-vulkan
native\llama-vulkan\llama-server.exe --list-devices     # 应看到 Vulkan0: <你的显卡>

# 2.6) 模型（Q8_0：主模型 ~805MB + mmproj ~214MB + silero_vad.onnx 2MB）
powershell -ExecutionPolicy Bypass -File scripts\get_models_win.ps1
#   默认从 hf-mirror.com 下载；走本地代理（如 Clash 7890）：
powershell -ExecutionPolicy Bypass -File scripts\get_models_win.ps1 -Proxy http://127.0.0.1:7890
#   或在 ModelScope 手动下 ggml-org/Qwen3-ASR-0.6B-GGUF 里的
#   Qwen3-ASR-0.6B-Q8_0.gguf 与 mmproj-Qwen3-ASR-0.6B-Q8_0.gguf，放到：
#   %USERPROFILE%\Documents\DSDiveXMODLE\models\qwen3-asr\
#   silero_vad.onnx 放到 %USERPROFILE%\Documents\DSDiveXMODLE\models\
```

> 注意：macOS 模型包里的 `Qwen3-ASR-0.6B-bf16\`（MLX safetensors）在 Windows 上**不能用**，Vulkan 后端只认 GGUF；
> `silero_vad.onnx` 两边通用。

目录结构（启动服务时自动检测）：

```
%USERPROFILE%\Documents\DSDiveXMODLE\
└─ models\
   ├─ silero_vad.onnx
   └─ qwen3-asr\
      ├─ Qwen3-ASR-0.6B-Q8_0.gguf
      └─ mmproj-Qwen3-ASR-0.6B-Q8_0.gguf
```

也可以在 `native\llama-vulkan\` 换成 CPU 版 llama.cpp 的 `llama-server.exe`（同协议），或用 `DSD_LLAMA_SERVER`
指定任意路径的 `llama-server.exe`。

## 打包

```powershell
powershell -ExecutionPolicy Bypass -File scripts\package_win.ps1          # -> dist\DSDiveX-win-x64\DSDiveX.exe
powershell -ExecutionPolicy Bypass -File scripts\package_models_win.ps1   # -> dist\DSDiveX-models-v0.1.0-windows-x64.zip
```

打包产物是明文目录（`resources\app\`），并自动内嵌：
- `resources\python\python.exe` + 依赖（numpy / pillow / comtypes / onnxruntime / sounddevice）——目标机器**无需安装 Python**；
  基础 Python 取自仓库 `.venv\pyvenv.cfg` 的 `home`，也可 `-PythonHome <dir>` 指定；`-WithPython:$false` 可跳过（此时运行时需 `DSD_HELPER_PYTHON` / `DSD_VOICE_PYTHON`）。
- `resources\app\native\llama-vulkan\`（llama-server.exe + Vulkan DLL，约 78MB）与 `native\win\helper.py`。

模型不打进安装目录，仍从 `%USERPROFILE%\Documents\DSDiveXMODLE\models\` 读取（或独立模型 zip + `DSD_VOICE_MODELS`）。

### 独立模型包安装（`dist\DSDiveX-models-v0.1.0-windows-x64.zip`）

模型包 zip **已自带顶层 `DSDiveXMODLE\` 文件夹**（`DSDiveXMODLE\models\qwen3-asr\*.gguf`、`DSDiveXMODLE\models\silero_vad.onnx`、`DSDiveXMODLE\README.txt` / `安装说明.txt`），
直接解压到「文档」即可，不要解压到桌面、下载或程序目录再手工改名：

```powershell
# 1) 解压到「文档」（得到 %USERPROFILE%\Documents\DSDiveXMODLE\models\...）
Expand-Archive -Path .\DSDiveX-models-v0.1.0-windows-x64.zip -DestinationPath "$env:USERPROFILE\Documents" -Force
# 2) （可选）校验 SHA256，应等于随包的 .zip.sha256
(Get-FileHash -Algorithm SHA256 .\DSDiveX-models-v0.1.0-windows-x64.zip).Hash.ToLower()
# 3) 启动 DSDiveX.exe → 点「启动服务」，程序会自动检测并加载语音模型
```

- 解压后根目录应正好是 `Documents\DSDiveXMODLE\models\{qwen3-asr\*.gguf, silero_vad.onnx}`；如果多出一层（`Documents\DSDiveXMODLE\DSDiveXMODLE\...`），把里面那层挪出来。
- 模型包与程序目录 `DSDiveX-win-x64\` 分开；`DSDiveX-win-x64` 内**不含**模型。
- 没有模型也能启动：设置页「语音识别（ASR）」切到「云端 DeepSeek ASR」或「无语音模式（键入）」即可。
- 想放到别处：设环境变量 `DSD_VOICE_MODELS` 指向新的 `models` 目录。

## 常用环境变量

| 变量 | 作用 |
|---|---|
| `DSD_HELPER` | 直接指定 helper 可执行文件（跳过 Python 发现） |
| `DSD_HELPER_PYTHON` / `DSD_VOICE_PYTHON` | helper / 语音 worker 使用的 `python.exe` |
| `DSD_LLAMA_SERVER` | `llama-server.exe` 路径 |
| `DSD_VOICE_MODELS` | 额外的模型搜索目录 |
| `DSD_VOICE_MAX_CONTEXT` | 语音上下文预算（默认 2048） |
| `DSD_VK_SAFE=1` | 强制对 Vulkan 关闭 coopmat / integer-dot 扩展（AMD/Intel 默认已开） |
| `DSD_NO_VOICE=1` | 不启动语音 |
| `DSD_DIAG=1` / `DSD_AUTOSTART=mock` | 启动诊断 / 冒烟 |

## 权限与限制

- 无需 macOS 的「辅助功能 / 输入监控 / 屏幕录制」授权；Windows 只由系统控制**麦克风**隐私（设置 → 隐私和安全性 → 麦克风）。
- 目标窗口若以管理员身份运行（如任务管理器、部分安装器），受 UIPI 限制无法操控 → 以管理员身份运行 DSDiveX。
- 覆盖层（指示窗/光边/标注）用 `setContentProtection(true)` 从抓屏中排除（Win10 2004+）。
- 已知限制与后续项见 `docs/WINDOWS-PORT.md` §10.4。

## 目录速览（Windows 相关）

| 路径 | 说明 |
|---|---|
| `lib/platform.js` | 平台适配层（helper 启动命令、llama-server 定位、本地引擎、覆盖层、权限） |
| `lib/agent.js` | Agent 核心 + Windows 静态/动态提示词（`winRulesBody` / `execRulesWin`） |
| `native/win/helper.py` | Windows helper（协议全实现，见 `native/win/README.md`） |
| `native/llama-vulkan/` | llama.cpp Vulkan 运行时（不入库，按上面步骤下载） |
| `voice/voice_worker.py` | 语音 worker：Silero VAD + `--engine qwen3vulkan`（`VulkanASR`） |
| `scripts/*_win.ps1` | 取模型 / 打包应用 / 打包模型 |
| `requirements-win.txt` | Python 依赖（numpy / pillow / onnxruntime / sounddevice / comtypes） |
