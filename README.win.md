# DSDiveX · Windows 版

> 鼠标/语音操控桌面 GUI Agent 的 Windows 移植版：Electron 壳 + Python 原生 helper（Win32 / GDI / UIAutomation）
> + Python 语音 worker（Silero VAD + llama.cpp Vulkan 跑 Qwen3-ASR-0.6B GGUF）。
> macOS 原版说明见 [`README.md`](README.md)；平台差异与移植细节见 [`docs/WINDOWS-PORT.md`](docs/WINDOWS-PORT.md) §10；
> helper 协议见 [`docs/helper-protocol.md`](docs/helper-protocol.md)。
> 当前版本：`0.5.0`（Electron 45）。

## 快速开始

```powershell
# 1) Python 依赖（helper + 语音 worker 共用；Python 3.11+）
py -3 -m venv .venv
.venv\Scripts\python -m pip install -r requirements-win.txt

# 2) Node 依赖（Electron 45）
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
#   <程序目录>\DSDiveXModel\qwen3-asr\
#   silero_vad.onnx 放到 <程序目录>\DSDiveXModel\
```

> 注意：macOS 模型包里的 `Qwen3-ASR-0.6B-bf16\`（MLX safetensors）在 Windows 上**不能用**，Vulkan 后端只认 GGUF；
> `silero_vad.onnx` 两边通用。

目录结构（启动服务时自动检测）：

```
<程序目录>\DSDiveXModel\
├─ silero_vad.onnx
├─ speaker-embedding.onnx（可选）
└─ qwen3-asr\
   ├─ Qwen3-ASR-0.6B-Q8_0.gguf
   └─ mmproj-Qwen3-ASR-0.6B-Q8_0.gguf
```

### 说话人过滤（可选）

设置页「语音与热词 → 说话人过滤」可用 `sherpa-onnx` 的说话人嵌入模型只接受当前用户的声音：

```powershell
pip install "sherpa-onnx>=1.12"
powershell -ExecutionPolicy Bypass -File scripts\get_models_win.ps1 -WithSpeakerModel
```

模型保存为 `<程序目录>\DSDiveXModel\speaker-embedding.onnx`。首次通过 VAD 的有效语音会自动建立当前用户声纹，之后相似度低于阈值的
其他人声不会送入 ASR；在设置页点「清除并重新录入」可重置声纹。没有模型或 `sherpa-onnx` 时会自动降级为普通识别。

连续语音结果会按停顿时间自动合并为同一句话并流式显示拼合文本，避免短暂停顿或背景声把一条指令拆成多条。
托盘右键菜单在启用语音识别时会显示「监听」复选框，可随时暂停/恢复麦克风监听。

### 内置 CLI、npm 与文档工具

复杂的桌面任务可以直接交给内置工具执行，无需先打开终端窗口逐字输入：

- `cli "命令"`：后台运行非交互式 PowerShell 命令，限制输出大小并返回退出码、stdout、stderr 与耗时；超时自动终止进程树。
- `npm <参数>`：`cli "npm ..."` 的快捷写法；`cd "目录"` 切换后续 CLI 的工作目录。
- `docx "文件名.docx" "完整正文..."`：直接生成标准 WordprocessingML `.docx`，支持多行正文；新建总结、报告类文档时无需操作 Word 起始页或反复复制粘贴。
- 只读查询（如 `npm --version`、`git status`、`Get-ChildItem`）直接执行；安装依赖、网络下载、提交、推送和修改项目文件会进入授权策略；删除与系统级操作按高风险命令处理。

### MCP 扩展

在「开发者选项 → MCP 服务器」中填写 JSON，即可接入 Model Context Protocol 工具服务器：

```json
{
  "filesystem": {
    "transport": "stdio",
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-filesystem", "D:\\Documents"]
  },
  "remote": {
    "transport": "http",
    "url": "https://example.com/mcp",
    "headers": { "Authorization": "Bearer ..." }
  }
}
```

- 支持 stdio（command / args / cwd / env）与 Streamable HTTP（url / headers 及 `Mcp-Session-Id`），无额外 Node 依赖。
- Agent 使用 `mcp servers` 查看服务器，`mcp tools <server>` 获取工具及参数 schema，`mcp call <server> <tool> '{...}'` 调用工具。
- 服务声明 `readOnlyHint: true` 的只读工具可直接执行；其他工具进入现有敏感操作授权策略。MCP 返回文本、结构化内容与工具错误，调用结果会进入 Agent 历史。
- MCP 处理程序异常退出或超时会被清理并报告错误，不会留下挂起的请求。

### 授权、通知与桌面可靠性

- 设置页提供独立的「授权与通知」页面：保存位置和敏感操作均支持「通知 / 询问授权 / 自动授权」三档，另有需二次风险确认的全权自动授权开关。
- 等待确认的内容会通过带「允许 / 打开软件 / 拒绝」按钮的吐司通知呈现；点击吐司或“打开软件”会将主窗口恢复到前台。用户拒绝删除等受保护操作后，当前任务立即停止，同批次与后续步骤不会再继续执行。
- 浏览器导航会等待页面稳定，加载期间阻止重复输入同一搜索词；长文本粘贴、保存对话框和启动 App 使用更长的稳定等待。
- `max_tokens` 默认 2048（开发者选项可调至 8192），并支持跨真实多行的 `type` 正文；失败输入和重复操作会被拦截，避免 Word 页面未就绪时陷入全选、退格、复制粘贴循环。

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

模型统一从 `<程序目录>\DSDiveXModel\` 读取；打包脚本会在 `DSDiveX-win-x64\DSDiveXModel` 存在时一并复制到程序目录。

### 独立模型包安装（`dist\DSDiveX-models-v0.1.0-windows-x64.zip`）

模型包 zip **已自带顶层 `DSDiveXModel\` 文件夹**（`DSDiveXModel\qwen3-asr\*.gguf`、`DSDiveXModel\silero_vad.onnx`、`DSDiveXModel\README.txt` / `安装说明.txt`），
直接解压到 `DSDiveX.exe` 所在目录：

```powershell
# 1) 解压到 DSDiveX.exe 所在目录（得到 <程序目录>\DSDiveXModel\...）
Expand-Archive -Path .\DSDiveX-models-v0.1.0-windows-x64.zip -DestinationPath "<DSDiveX.exe 所在目录>" -Force
# 2) （可选）校验 SHA256，应等于随包的 .zip.sha256
(Get-FileHash -Algorithm SHA256 .\DSDiveX-models-v0.1.0-windows-x64.zip).Hash.ToLower()
# 3) 启动 DSDiveX.exe → 点「启动服务」，程序会自动检测并加载语音模型
```

- 解压后应正好得到 `<程序目录>\DSDiveXModel\{qwen3-asr\*.gguf, silero_vad.onnx}`。
- 所有检测路径固定为 `<程序目录>\DSDiveXModel`，不会再读取「文档」或其它 models 目录。
- 没有模型也能启动：设置页「语音识别（ASR）」切到「云端 DeepSeek ASR」或「无语音模式（键入）」即可。

## 常用环境变量

| 变量 | 作用 |
|---|---|
| `DSD_HELPER` | 直接指定 helper 可执行文件（跳过 Python 发现） |
| `DSD_HELPER_PYTHON` / `DSD_VOICE_PYTHON` | helper / 语音 worker 使用的 `python.exe` |
| `DSD_LLAMA_SERVER` | `llama-server.exe` 路径 |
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
