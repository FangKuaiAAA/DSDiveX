# DSDiveX · Windows 适配准备（Windows Port Prep）

> 目标：把 macOS 版（Electron + Swift helper + Python voice worker）移植到 Windows 11 x64/arm64，
> **保持 `lib/agent.js` 的提示词、工具 DSL、截图/坐标约定完全不变**，只替换平台层。
> 本文档是开工前的接口清单与里程碑，不是最终设计。

## 1. 结论先行：换哪几层，不换哪几层

| 层 | 文件 | Windows 处理 |
|---|---|---|
| Agent 核心 | `lib/agent.js` | **基本不动**（仅把 "macOS/Dock/聚焦" 等文案做成平台表；坐标映射沿用 0–1000 归一化） |
| UI 页面 | `src/*.html` | **不动**（Chromium 渲染一致） |
| 语音管线协议 | `lib/voice.js` + `voice/voice_worker.py` | 保留 `final` / `dropped` 事件与 `--hotwords` / `--max-context` 参数；**推理后端换掉 MLX** |
| 原生 helper | `native/helper.swift` | **重写为 Windows helper（C# .NET 8 或 C++/WinRT）**，stdin/stdout JSON 行协议保持不变 |
| Electron 主进程 | `main.js` | 拆出 `platform/mac.js` / `platform/win.js`（TCC 权限、Dock、系统偏好设置链接、置顶级别、托盘） |
| 打包 | `scripts/package_mac.sh` | 新增 `scripts/package_win.ps1`（electron-builder → NSIS 安装包 + 便携 zip） |

## 2. helper 命令 → Windows 实现对照

helper 协议（`lib/native.js` 现有的 cmd 列表，**字段与回执格式保持兼容**）：

| cmd / 能力 | macOS 现状 | Windows 实现 |
|---|---|---|
| `capture` | ScreenCaptureKit `SCScreenshotManager`（13.x 走 `SCStream` 单帧） | **Windows.Graphics.Capture**（`GraphicsCaptureItem` + `Direct3D11CaptureFramePool` 抓主显示器，可 `IsCursorCaptureEnabled=false` 自己画指针）；v0 可先用 GDI `BitBlt` 兜底 |
| 截图排除自身窗口 | `SCContentFilter(excludingWindows:)` | 捕获整个显示器后，把指示窗/光边/标注设为 `setContentProtection(true)`（Win10 2004+ 生效）；或抓屏时隐藏覆盖层 |
| 鼠标/键盘注入 `click/drag/scroll/key/type` | CGEvent | `SendInput`（`INPUT_MOUSE` / `INPUT_KEYBOARD`，Unicode 文本用 `KEYEVENTF_UNICODE`；滚轮 `MOUSEEVENTF_WHEEL`） |
| `axtree` / `axact`（`press/set/focus`） | AXUIElement | **UI Automation**：`IUIAutomation` + `ControlViewWalker` 遍历（限深度/节点数，与现 75 行等价）；动作 `InvokePattern` / `ValuePattern.SetValue` / `SetFocus`；ref 用运行时 Id 映射 |
| `info` / `quickstate`（App/窗口/前台） | NSWorkspace + CGWindowList | `EnumWindows` + `GetWindowThreadProcessId` + `GetForegroundWindow` + `GetWindowTextW`；进程名即 App 名；已安装 App 读开始菜单 `*.lnk` |
| `open_app` | `NSWorkspace.open` | `ShellExecuteExW`（或 `explorer.exe shell:AppsFolder\...`） |
| `dock`（list/activate/quit） | Dock / 菜单栏 | 映射为：任务栏/运行中窗口列表（`list`）、`SetForegroundWindow`/`ShowWindow(SW_RESTORE)`（`activate`）、`PostMessage(WM_CLOSE)` 或 `taskkill`（`quit`）；提示词里 Dock 文案改成"任务栏/运行中程序" |
| `win close/minimize/fill/tile/arrange` | AX 关闭按钮 + AX 窗口属性 | `WM_CLOSE`（或 `SC_CLOSE`）/ `ShowWindow(SW_MINIMIZE)` / `SetWindowPos` 填满 `SystemParametersInfo(SPI_GETWORKAREA)` 工作区 / 半屏四角按工作区切分 |
| `spotlight` | 聚焦搜索（AX 写值，绝不回车） | v1：`Win+S` 打开搜索后 `SendInput`  Unicode 写入（同样不回车）；或直接用 `search-ms:` 协议拉起资源管理器搜索 |
| `control_center` | 控制中心 | `Win+A` 快速设置（`SendInput` 组合键） |
| 双击 Esc 停止 | CGEventTap | `SetWindowsHookExW(WH_KEYBOARD_LL)` 低级键盘钩子，检测 300ms 内两次 VK_ESCAPE |
| `waitForChange` 事件驱动等待 | 画面帧序号 + AX 通知序号 + NSWorkspace 序号 | 三路等价物：① 小缩略图帧差（`GraphicsCapture` 低分辨率帧，30fps）；② `IUIAutomation` 结构变更事件 / `AutomationElementIdentifiers` 属性变更；③ `SetWinEventHook(EVENT_SYSTEM_FOREGROUND / EVENT_OBJECT_LOCATIONCHANGE / EVENT_SYSTEM_MINIMIZESTART…)`。参数沿用 `WAIT_SPEC`（最长 400ms / 稳定 70ms / 无变化 200ms），回执仍为 `confirmed / changing / no_change` |
| `perms` / `request_perms` | TCC（AX / 输入监控 / 录屏 / 麦克风） | Windows 无等价授权：helper 自检返回 `{ok:true, ax:true, screen:true, listen:true}`；真实限制是 **UIPI**（目标窗口以管理员运行时 `SendInput` 与 UIA 会被拒）→ helper 检测前台窗口是否 elevated 并在 `info` 中标注，UI 引导"以管理员身份运行"；麦克风隐私设置（设置→隐私→麦克风）由 Electron `systemPreferences.getMediaAccessStatus('microphone')` 返回 |

## 3. helper 语言与构建选型

- **推荐 C# / .NET 8（`net8.0-windows10.0.19041.0`，`PublishSingleFile=true` + `SelfContained=true`）**：
  WinRT（`Windows.Graphics.Capture`、`Windows.Media.Ocr` 等）与 UIA COM 互操作成熟，JSON 行协议用 `System.Text.Json`。
  产物 `native/helper.exe`，调用方式与 `lib/native.js` 完全一致（`spawn(bin, [], {stdio:['pipe','pipe','pipe']})`）。
- 备选 C++/WinRT：体积更小、启动更快，但开发成本更高。v1 先 C#，性能不足再换热点（抓屏/帧差）到 C++。
- `lib/native.js` 改动：`bin` 按平台取 `helper`（mac）或 `helper.exe`（win）；错误信息已带 stderr 尾部，Windows 崩溃同样能报出原因。

## 4. 语音（最大不确定项）

macOS 版链路：`sounddevice` 采音 → Silero VAD v5（onnxruntime）→ **Qwen3-ASR-0.6B（MLX）** → hotwords（180 条）→ `final`。

Windows 上 MLX 不可用，方案按优先级：

1. **保留 Python worker + ONNX Runtime（DirectML / CUDA EP）**：Silero VAD 的 onnx 模型原样可用；Qwen3-ASR-0.6B 导出 ONNX（或用同量级 Whisper large-v3-turbo / SenseVoice-Small ONNX 先跑通），`voice_worker.py` 只替换 `Qwen3ASR` 后端类，`fit_budget()/热词/队列丢弃/clear_cache` 逻辑保留（ONNX 无 MLX 缓存问题，`mx.*` 调用做平台判断）。
2. **音频采集**：Windows 上 `sounddevice`（PortAudio）可用，无需改动；或换 WASAPI（`soundcard` 库）。
3. **Python 运行时**：打包内嵌 `python-build-standalone`（win-x64）或 PyInstaller 单文件；模型包独立分发（同 `package_models_mac.sh` 思路，新增 `package_models_win.ps1`）。
4. **备选**：worker 全部用 C# 重写（`NAudio` 采音 + `onnxruntime` 推理），彻底去掉 Python 依赖。
5. 需要回归的指标：VAD 300ms 端点、640ms 预卷、2K 上下文预算裁剪顺序（保生成→砍热词→裁音频）、热词 180 条优先级、RSS 不随句子增长。

## 5. Electron 主进程拆分

`main.js` 里与 macOS 强耦合、需要条件化的点（当前行号）：

- 权限：`systemPreferences.getMediaAccessStatus('screen'/'microphone')`、`askForMediaAccess`、`x-apple.systempreferences:` 链接、`System Settings` 文案 → 仅 macOS 执行；Windows 返回固定已授权（+ 麦克风状态）或引导到"设置→隐私"。
- 窗口：`app.dock.show()`、`setAlwaysOnTop(true,'screen-saver')`、`setVisibleOnAllWorkspaces`、`vibrancy`/透明窗口 → Windows 用 `setAlwaysOnTop(true,'screen-saver')` 等价层级 + `setIgnoreMouseEvents(true,{forward:true})`（点击穿透）；全屏透明光边用 `transparent:true, frame:false, skipTaskbar:true`。
- 托盘：`Tray` 在 Windows 正常可用；菜单文案按平台改。
- 截图延迟 `settleMs`、Agent 循环、配置项结构不变。

## 6. 打包与分发（Windows）

- `electron-builder`：`nsis` 安装包（per-user，默认安装到 `%LOCALAPPDATA%\Programs\DSDiveX`）+ `portable` zip；`asar: false`（同 mac 版用 plain dir，方便 helper.exe 可执行）。
- 快捷方式、开始菜单、卸载；未签名的 exe 会触发 SmartScreen → 文档里说明。
- 图标：复用 `assets/icons/app-icon.png` → 生成 `build/icon.ico`（多尺寸 16–256）。
- 模型包：`DSDiveX-models-v0.1.0-windows-x64.zip`（放 `%USERPROFILE%\Documents\DSDiveXMODLE`，与 mac 路径语义一致，代码里改 `os.homedir()/Documents`）。

## 7. 里程碑（建议顺序）

1. **M0 协议文档化**：把 `lib/native.js` 的 25 个命令与返回字段写成 `docs/helper-protocol.md`（mac 现有实现即参考实现），补一个 mock helper（Node 脚本）跑通 agent 冒烟。
2. **M1 helper 骨架（C#）**：`info/quickstate/capture/click/type/key/scroll/drag/open_app` 跑通；截图 0–1000 刻度、放大箭头指针、JPEG q=0.68 与 mac 完全一致，同分辨率实拍对比校验箭头尖端误差 ≤1px。
3. **M2 窗口与控件**：`win *`、`axtree/axact`、`dock`、`spotlight`、`control_center`、双击 Esc、`waitForChange` 三路序号。
4. **M3 语音**：ONNX 后端 + 热词 + 2K 预算，回归识别准确率与内存曲线。
5. **M4 壳与打包**：平台拆分 `main.js`、点击穿透覆盖层、NSIS 打包、模型包、README（`README.win.md`）。
6. **M5 实测**：同口径复测「两次操作间最快延迟」与缓存命中率，对照 mac 版 0.889s / 41%。

## 8. 已知风险 / 需要提前验证

- **DPI 与多屏**：Windows 常见 125%/150% 缩放，`GetDpiForWindow`/PerMonitorV2 感知；逻辑点与物理像素换算必须统一在 helper 一处，0–1000 归一化坐标映射到虚拟桌面工作区。
- **UIPI**：管理员权限窗口（任务管理器、部分安装器）无法被普通权限 helper 操作；需检测并提示，或提供"以管理员运行"。
- **UAC 安全桌面**：截图/输入在安全桌面不可用（与 mac TCC 的提示框类似）。
- **UIA 慢**：浏览器/Electron 应用 UIA 树巨大，必须限深度/节点数并设超时（mac 版 `AXUIElementSetMessagingTimeout(0.12)` 等价物）。
- **屏幕捕获 API 可用性**：`Windows.Graphics.Capture` 需要 Win10 1903+（推荐 Win11）；旧系统 GDI 兜底。
- **中文输入法**：`SendInput` Unicode 注入会绕过 IME 组词，`type` 走剪贴板+Ctrl+V 或 `WM_SETTEXT`（UIA ValuePattern）更稳，需实测。
- **hdr/宽色域**：截图颜色空间统一转 sRGB，避免模型看到偏色。

---

## 9. 适配准备进度（2026-12-27，0.4.1 基线）

### 已完成（代码层，macOS 行为保持不变）

- **`lib/platform.js`（新增，平台适配层）**：集中所有平台差异——
  - `platformInfo()`：`{os, arch, label, archLabel, isMac, isWin}`，供主进程/界面展示；
  - `helperBin()` / `helperMissingHint()` / `helperSpawnOptions()`：mac 取 `native/helper`、Windows 取 `native/helper.exe`（`DSD_HELPER` 可覆盖），Windows 加 `windowsHide:true`；
  - `applyOverlay(win)`：mac 保持 `alwaysOnTop('screen-saver')` + `visibleOnAllWorkspaces({visibleOnFullScreen:true})`；Windows 只设 `alwaysOnTop(true)`；
  - `mediaStatus()` / `askMediaAccess()` / `openPermissionSettings()`：mac 走 TCC 与 `x-apple.systempreferences:`；Windows 返回 `granted`、不申请，设置页跳 `ms-settings:privacy(-microphone)`；
  - `pythonCandidates()`：mac 为 `Resources/python/bin/python3.12` + `.venv/bin/python`；Windows 为 `python.exe` + `.venv/Scripts/python.exe`；
  - `modelPackageName()`：mac 保持 `DSDiveX-models-v0.1.0-macos-arm64.zip`；Windows 预留 `DSDiveX-models-v0.1.0-windows-{x64|arm64}.zip`。
- **`lib/native.js`**：helper 路径 / 启动参数 / 缺失提示改走 `platform`。
- **`main.js`**：权限查询与申请、权限页打开、托盘模板图、指示窗覆盖层、模型包名改走 `platform`；`runtime:get` 增加 `platform` 与 `version`（供关于页动态显示）。
- **`lib/glowWindow.js` / `lib/annotationWindow.js`**：覆盖层跨空间/置顶统一调 `platform.applyOverlay()`。
- **`lib/voice.js`**：Python 候选路径跨平台，spawn 加 `windowsHide`。
- **`src/settings.html`**：关于页的副标题、平台、运行栈、版本号改为读 `runtime:get` 动态渲染（Windows 上不再写死 macOS / Apple Silicon）。
- **`docs/helper-protocol.md`（新增）**：把 `lib/native.js` ↔ helper 的 JSON 行协议（25 个命令的请求参数、响应字段、事件、`wait_ui`、`capture` 回执与刻度/指针规格）完整文档化，可直接作为 Windows helper 的实现契约。
- **另外 0.4.1 的「无语音模式（通过键入使用）」与「键入对话」不依赖语音/键盘权限**，Windows 首版可先用这两项跑通主流程，再接语音。

### 下一步（需在 Windows 机器上做）

1. `native/win/`：按 `docs/helper-protocol.md` 实现 C# helper（骨架与构建命令见 `native/win/README.md`），先 `info/quickstate/capture/click/type/key/scroll/wait_ui/perms` 跑通。
2. 覆盖层：安装包里给指示窗/光边/标注页面开启 `setContentProtection(true)`（或抓屏时隐藏），保证 Windows 抓屏不拍到自身覆盖层。
3. 语音：ONNX Runtime（DirectML/CUDA）替换 MLX 后端，`voice_worker.py` 充当同一协议 worker；或先用无语音模式 + 云端 ASR。
4. 打包：electron-builder NSIS + `scripts/package_win.ps1` + 模型包 `package_models_win.ps1`。
5. 实测与回归：DPI/多屏、UIPI 提权提示、中文输入法、WaitUI 三路序号、延迟对照 0.889s。

---

## 10. Windows 适配落地记录（2026-12-28）

> 与 §1–§9 的“计划/准备”不同，这一节记录**实际已实现并跑通**的方案。计划里的 C# helper + ONNX Runtime 推理
> 在落地时改为 **Python helper + llama.cpp Vulkan**（原因：本机无 .NET/C++ 工具链，而语音 worker 本来就需要
> Python 运行时；llama.cpp b13733 已原生支持 `input_audio` / `mmproj` / `--jinja`，直接复用官方 Qwen3-ASR GGUF）。

### 10.1 分层与文件清单

| 层 | 文件 | Windows 状态 |
|---|---|---|
| 平台适配层 | `lib/platform.js` | `helperCommand()`（win 优先 `native/helper.exe`，否则 Python 跑 `native/win/helper.py`）、`llamaServerCandidates()`、`localAsrProvider()`（win=`qwen3vulkan`）、`selfWindowOwners()`、`applyOverlay()`（win：`alwaysOnTop(true)` + `setContentProtection(true)`）、`pythonCandidates()`（win：内嵌 `resources\python\python.exe` / `.venv\Scripts\python.exe`）、`mediaStatus/askMediaAccess/openPermissionSettings`（win 无 TCC，跳 `ms-settings:privacy`） |
| 原生 helper | `native/win/helper.py` + `native/win/README.md` | **完整实现**协议全部命令（见 `docs/helper-protocol.md` §6）；冒烟：perms / info / status / sysinfo / quickstate / capture（1920×1080→1750×984 JPEG ~103KB，刻度与箭头像素校验通过）/ axtree（记事本 27 行、资源管理器 75 行截断）/ wait_ui 事件驱动 / type+key 替换文本 / double_esc / win list·minimize·restore·focus·fill·tile·move·resize·close / open_app 记事本 |
| helper 接入 | `lib/native.js` | `helperCommand()` 启动 `{cmd,args}` + `helperSpawnOptions()`（`windowsHide:true`） |
| Agent 提示词 | `lib/agent.js` | `winRulesBody(settleLabel)`（Windows 静态规则：右上角最小化/最大化/关闭、Ctrl 快捷键、资源管理器、Edge、Win+S 搜索、Win+A 操作中心、`C:\Users\...` 路径、文件资源管理器打开等）与 `execRulesWin()`；`execRules()` 按平台分发；DSL 完全不变；`geo()` 在 Windows 以 `display.bounds * scaleFactor` 换算物理像素；工具结果文案按平台；`test/agent-batch.test.js` 8/8 通过，静态规则 9033 字符且无 macOS 措辞 |
| 热词 | `lib/hotwords.js` | 按平台取词表：`SYS_TERMS_WIN` / `BUILTIN_APP_TERMS_WIN`（文件资源管理器、记事本、计算器、设置、Microsoft Edge 等） |
| 语音 worker | `voice/voice_worker.py` | 新增 `--engine qwen3vulkan`、`--llama-server`、`--gguf-model`、`--mmproj`；`VulkanASR` 类：启动 `llama-server.exe`（`--jinja -c max_context -ngl 99 -np 1 --no-webui`，AMD/Intel 自动加 `GGML_VK_DISABLE_COOPMAT/COOPMAT2/INTEGER_DOT_PRODUCT=1`，等待 `/health` 180s）、Windows Job Object（`KILL_ON_JOB_CLOSE`，宿主强杀时 llama-server 一并退出）、`transcribe()` 优先发 `/v1/chat/completions` 的 `input_audio`（16k 单声道 WAV base64；system=热词/空），若该构建拒绝 content part 则自动回退 `/v1/audio/transcriptions`（multipart `file`）并记住选择；输出剥离 `<|...|>`、`<asr_text>` 与 `language X` 前缀；`fit_budget_vk()` 无 tokenizer 的保守预算（保生成→砍热词→裁音频尾部）；启动后用 1s 静音请求校准 `overhead`；`model_loaded` 事件带 `engine:"qwen3vulkan"`、`device`（`Vulkan0: ...`） |
| 语音服务 | `lib/voice.js` | 引擎归一化到平台本地引擎；Windows 查找 `qwen3-asr/*.gguf`（主模型优先 Q8_0，`mmproj-*.gguf` 必选）与 `llama-server.exe`，缺失时给出明确日志与 `error` 状态；`--engine qwen3vulkan` 参数组装；`model_loaded` 日志含 Vulkan 设备 |
| 主进程 | `main.js` | `_errLog` 用 `os.tmpdir()`；`asrProvider` 默认 `platform.localAsrProvider()`；`normAsrProvider()` 跨平台迁移；Windows 本地模型检测（GGUF 主模型 + mmproj + `silero_vad.onnx`）与缺失提示；`excludeOwners` 走 `platform.selfWindowOwners()`（win: `electron` / `dsdivex`）；`modelPackageName()` 为 `DSDiveX-models-v0.1.0-windows-x64.zip` |
| 壳层 | `lib/glowWindow.js`、`src/settings.html`、`src/permissions.html` | 启动音：mac 仍 `afplay`，Windows 改播 `assets/glow-start.wav`（若有；没有则静默跳过，不阻塞启动）；设置页识别引擎/模型包/权限文案/关于页运行栈按平台切换；权限页 Windows 文案（只需麦克风授权 + UIPI 提示） |
| 打包 / 取模型 | `scripts/get_models_win.ps1`、`scripts/package_win.ps1`、`scripts/package_models_win.ps1`、`requirements-win.txt` | 一键取模型（默认 hf-mirror，可 `-Endpoint` / `-Proxy http://127.0.0.1:7890` / `-Quant BF16`，或换 ModelScope 手动下）；打包 `dist\DSDiveX-win-x64\`：Electron 运行时改名为 `DSDiveX.exe` + `resources\app\` 明文目录（`native\win`、`native\llama-vulkan`）+ **内嵌 Python 运行时** `resources\python\`（基础解释器 + numpy/pillow/comtypes/onnxruntime/sounddevice，目标机器无需装 Python；`-WithPython:$false` 可关、`-PythonHome <dir>` 可指定基础 Python）；打包独立模型包 zip（`models/qwen3-asr/*.gguf` + `models/silero_vad.onnx`） |
| 推理运行时 | `native/llama-vulkan/`（不入库） | llama.cpp **b13733** Vulkan x64 预编译包（`llama-b13733-bin-win-vulkan-x64.zip` 解压，78MB）；本机 `llama-server.exe --list-devices` 可见 `Vulkan0: AMD Radeon(TM) Graphics` |

### 10.2 本机验证流水账

- **helper**：`build/helper_*.py` 冒烟全部通过（含真实鼠标/键盘事件、Notepad 文本替换、窗口铺满/左右平铺/关闭、双击 Esc 300ms 事件、抓屏刻度/箭头位置目检）。
- **提示词**：`winRulesBody` 全文无 `macOS / Dock / 聚焦 / cmd+` 字面；`node test/agent-batch.test.js` 8/8。
- **Vulkan 运行时**：`native/llama-vulkan/llama-server.exe --version` = `version: 1.2.0-dev (build 13733)`；`--list-devices` 正常枚举 `Vulkan0: AMD Radeon(TM) Graphics`；`llama-server-impl.dll` 内含 `input_audio`、`/v1/audio/transcriptions`（注释串 `Request converted: OpenAI Transcriptions -> OpenAI Chat Completions`）与 `mtmd`（2888 处）——确认该构建支持音频多模态与两条转写路径。
- **VAD**：`silero_vad.onnx`（`onnx-community/silero-vad` 的 `onnx/model.onnx`，2.2MB）在 `Documents\DSDiveXMODLE\models\`；实测输入 `input/state/sr` → 输出 `[1,1]` 概率，与 worker 现有 v5 调用一致。
- **模型与端到端转写（实测通过）**：`Qwen3-ASR-0.6B-Q8_0.gguf`（804,749,536B）+ `mmproj-Qwen3-ASR-0.6B-Q8_0.gguf`（214,392,544B）经本地代理从 `ggml-org/Qwen3-ASR-0.6B-GGUF` 下载完成，放在 `Documents\DSDiveXMODLE\models\qwen3-asr\`。`voice_worker.py --vad <silero_vad.onnx> --engine qwen3vulkan --llama-server native/llama-vulkan/llama-server.exe --gguf-model <主模型> --mmproj <mmproj> --wav <16k 单声道 wav>` 实测输出：
  `model_loaded`（`load_ms≈2.9s`，`device: Vulkan0: AMD Radeon(TM) Graphics`，`prompt_overhead 13`，`audio_tokens_per_sec 12.5`）→ `voice_start` → `voice_end dur_ms=10496` → `final`（`asr_ms=2239`，`prompt_tokens 152`，`completion_tokens 40`，`predicted_per_second 26.05`）：
  `He hoped there would be stew for dinner: turnips and carrots and bruised potatoes and fat mutton pieces to be ladled out in thick peppered flour-fatted sauce.`（测试音频 `Narsil/asr_dummy` 的 `1.flac` 转 16k 单声道 WAV）。
  期间修掉两个问题：① `finally` 里在 `th.join()` 之前就 `recognizer.close()`，会打断仍在识别的请求（`WinError 10054 远程主机强迫关闭了一个现有的连接`）→ 改为 `asr_q.put(None)` → `th.join()` → 再关 llama-server，并用 `closing` 事件屏蔽关停期的错误事件；② 本机存在 `HTTP_PROXY` 时 urllib 会把 `127.0.0.1` 的请求也发给代理 → worker 对本地 llama-server 统一走 `ProxyHandler({})`。
- **worker 错误路径**：缺 `--gguf-model` 时输出 `{"event":"error","error":"gguf_model_missing: ..."}` 并退出；`--help` 列出 `qwen3vulkan` 与三个新参数。
- **Electron 开发态**：`npx electron .` 在 Windows 正常启动（打开设置窗口、创建托盘）；`DSD_DIAG=1` 下 `helper.info` 经 Python helper 返回前景窗口/屏幕/光标；`DSD_AUTOSTART=1` 走完「启动服务」；设置页识别引擎默认 `qwen3vulkan`。
- **打包产物（实测）**：`scripts\package_win.ps1` → `dist\DSDiveX-win-x64\`（约 585MB：Electron 38.8.6 改名 `DSDiveX.exe` + `resources\app\` 明文 + 内嵌 `resources\python\python.exe`（3.13.14，含 numpy / Pillow / comtypes / onnxruntime / sounddevice）+ `native\llama-vulkan` 78MB）。运行 `DSD_AUTOSTART=1 dist\DSDiveX-win-x64\DSDiveX.exe` 实测：`[models] 启动前检测：已在 C://Users//…//Documents//DSDiveXMODLE//models 找到本地语音模型` → 权限全 `granted` → 热词 180 → `语音识别：本地 Qwen3-ASR-0.6B GGUF（llama.cpp Vulkan），热词 180 条` → `Qwen3-ASR-0.6B（Vulkan/llama.cpp）已加载（7584ms，上下文预算 2048 tokens，热词 1383 tokens，Vulkan0: AMD Radeon(TM) Graphics…）` → `语音监听已启动（麦克风 (Realtek(R) Audio)）`。
- **独立模型包（实测）**：`scripts\package_models_win.ps1` → `dist\DSDiveX-models-v0.1.0-windows-x64.zip`（971,389,857B ≈ 926MB，sha256 `09a36f315bbc6cf00f697d8a139f7a3ef61fe6f1ed11883aff4d051a24698757`）；zip 顶层已带 `DSDiveXMODLE\` 目录，内含 `DSDiveXMODLE/models/silero_vad.onnx`、`DSDiveXMODLE/models/qwen3-asr/Qwen3-ASR-0.6B-Q8_0.gguf`、`DSDiveXMODLE/models/qwen3-asr/mmproj-Qwen3-ASR-0.6B-Q8_0.gguf`、`DSDiveXMODLE/README.txt`、`DSDiveXMODLE/安装说明.txt`；用户直接解压到「文档」即可得到 `%USERPROFILE%\Documents\DSDiveXMODLE\models\...`（2026-12-28 重打包，原 zip 顶层直接是 models/，已改为套一层 DSDiveXMODLE，避免多解压出一层 models）。

### 10.3 运行（开发者）

```powershell
# 1) 依赖
py -3 -m venv .venv
.venv\Scripts\python -m pip install -r requirements-win.txt
npm install                      # Electron 38（国内可设 ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/）

# 2) llama.cpp Vulkan 运行时（解压到 native/llama-vulkan/）
curl.exe -L -o llama-vulkan.zip https://github.com/ggml-org/llama.cpp/releases/download/b13733/llama-b13733-bin-win-vulkan-x64.zip
Expand-Archive llama-vulkan.zip -DestinationPath native\llama-vulkan
native\llama-vulkan\llama-server.exe --list-devices

# 3) 模型（也可不下，先用云端 DeepSeek ASR / 无语音模式）
powershell -ExecutionPolicy Bypass -File scripts\get_models_win.ps1     # 或手动放 Documents\DSDiveXMODLE\models\
#    走代理： scripts\get_models_win.ps1 -Proxy http://127.0.0.1:7890
#    注意：macOS 模型包里的 Qwen3-ASR-0.6B-bf16（MLX safetensors）在 Windows 不能用，这里必须是 GGUF + mmproj

# 4) 启动
npm start
```

- 无模型也可以用：设置页把识别引擎切到「云端 DeepSeek ASR」或「无语音模式（键入）」，点「启动服务」即可跑主流程。
- 指定其他 llama-server / Python：`DSD_LLAMA_SERVER`、`DSD_HELPER_PYTHON`、`DSD_VOICE_PYTHON`、`DSD_VOICE_MODELS`。

### 10.4 已知限制 / 后续可做

1. **Python 运行时已内嵌（随 `package_win.ps1`）**：`resources\python\python.exe` + 依赖（取自 `.venv/Lib/site-packages`，无 .venv 时用 `pip install -r requirements-win.txt`），
   `platform.pythonCandidates()` 优先命中它，`dist\DSDiveX-win-x64\DSDiveX.exe` 在未安装 Python 的机器上也能跑 helper 与语音 worker；基础解释器来自 `.venv\pyvenv.cfg` 的 `home`（或 `-PythonHome`）。若需要真正“官方独立发行版”，可把 `python-build-standalone` 的 `install` 目录传给 `-PythonHome`。
2. **启动音**：`assets/glow-start.wav` 已随仓库提供（由 `assets/glow-start.m4a` 解码为 16-bit 单声道 WAV），Windows 用 PowerShell `SoundPlayer` 播放；缺失时静默启动。macOS 仍用 `afplay` 播放 m4a。
3. **抓屏排除覆盖层**依赖 `WDA_EXCLUDEFROMCAPTURE`（Win10 2004+）与 Chromium `setContentProtection(true)`；若干旧显卡/远程桌面下 GDI `BitBlt` 可能仍拍到覆盖层，届时可改用 `PrintWindow`/DXGI 或抓屏瞬间隐藏覆盖层。
4. **UIPI**：以管理员身份运行的窗口（任务管理器等）无法被普通权限的 DSDiveX 操控；此时需以管理员身份运行 DSDiveX。
5. **DPI / 多屏**：helper 入口设为 Per-Monitor V2（物理像素），`agent.js geo()` 已按 `scaleFactor` 换算；多屏负坐标/virtual desktop 仅按主屏验证过，混合 DPI 多屏建议再实测。
6. **中文输入法**：`type` 走剪贴板粘贴，不受 IME 组词影响；但会短暂占用剪贴板（0.9s 后恢复）。
7. **Vulkan 兼容性**：AMD/Intel 核显默认关闭 coopmat/integer-dot 扩展（可用 `DSD_VK_SAFE=1` 强制）；如果驱动过旧导致初始化失败，可在 `native/llama-vulkan/` 换 CPU 版 llama.cpp（同协议），或在设置里切云端 ASR。
8. **模型包命名**：Windows 包 `DSDiveX-models-v0.1.0-windows-x64.zip`（与 mac 模型包同版本号约定），内容为 `models/qwen3-asr/*.gguf` + `models/silero_vad.onnx`，与 mac 包不通用。

### 10.5 运行时覆盖层不可见修复（2026-12-28 追加）

**现象**：点「启动服务」后彩虹光边、顶部指示窗等运行时状态在 Windows 上不显示；同时 Agent 报「错误」。

**Agent「错误」**：`lib/agent.js:1019` 在 `!cfg.mock && !cfg.apiKey` 时直接 `setStatus({ state:'error', message:'缺少 API Key…' })`；当时设置页尚未填 Key。用户在设置页填好 Key（`userData\config.json` 的 `apiKey` 非空）后该错误不再出现，与覆盖层问题无关。

**根因 1：覆盖层窗口盖满整块显示器 → 同进程其它窗口再也置不了顶。** 用 `build/win_probe.py` 探测发现运行中的 `DSDiveX 彩虹光边` / `DSDiveX 运行指示` 窗口 `VIS` 且 `aff=0x11`，但扩展样式里**没有 `WS_EX_TOPMOST`**，`win.isAlwaysOnTop()` 也为 `false`，指示窗掉进普通窗口层级被设置窗口等挡住。
逐项二分（`build/test_size.js` / `test_size2.js`）：
- 置顶窗口边界 = 显示器完整 bounds（1920×1080，含任务栏区域）或超出（`x=-2,w=1924`）时，**此后本进程新建/再显示的窗口 `setAlwaysOnTop(true)` 全部失效**（即使新建 `alwaysOnTop:true` 的窗口也拿不到 TOPMOST，再调 `setAlwaysOnTop(true)` 也无效）；该全屏置顶窗口自身暂时还保持置顶，隐藏后新窗口又能置顶。
- 边界为 workArea（1920×1040）或任意缩 1px（1919×1079）的窗口无此问题。
- 实际启动顺序 `glow.show()`（当时为 1920×1080 全屏置顶，后又在 did-finish-load 等路径反复 `applyOverlay`/`setBounds`）→ `createIndicatorWindow()`（在之后创建）→ 指示窗永远置顶失败；标注层同理。

**修复 1**：`lib/platform.js` 新增 `overlayBounds(display)`——Windows 上把覆盖层边界宽高各缩 1px（`1920×1080 → 1919×1079`，视觉无差别），macOS 原样返回；`lib/glowWindow.js`（构造与 `_showWindows()` 的 `setBounds`）和 `lib/annotationWindow.js` 接入。

**根因 2（顺带发现）：隐藏创建的窗口永远设不上抓屏排除。** `show:false` 创建、之后才 `showInactive()` 的窗口，`setContentProtection(true)`（`WDA_EXCLUDEFROMCAPTURE`）不生效且**之后也补不上**（`GetWindowDisplayAffinity` 恒为 `0x0`，显示后再调 `setContentProtection` 一样），光边/标注层会被 helper 截图拍到；以 `show:true` 创建即显示的窗口调用后正常为 `0x11`。
**修复 2**：Windows 上光边/标注窗口改为创建即显示（`show: platform.isWin`；页面 `.rainbow-edges` 默认 `opacity:0`，且 `create()` 与 `show()` 紧邻调用，无可见差异），`platform.applyOverlay()` 里 `setContentProtection` 只在 `win.isVisible()` 时调用，并在 `showInactive()` 之后再调一次 `applyOverlay`（`glowWindow` 的 `_showWindows` / `did-finish-load` 与 `annotationWindow._ensure`）。macOS 仍为隐藏创建，行为不变。

**验证**：开发态 `DSD_AUTOSTART=1 DSD_START_ONLY=1 DSD_NO_VOICE=1 electron .`（`DSD_START_ONLY` 为新增的 dev/automation 钩子：只 `startService()` 不跑 `agent.run()`），`build/win_probe.py` 连续 10 秒逐个采样均为：
`DSDiveX 彩虹光边 VIS cloaked=0 aff=0x11 rect=(0,0,1919x1079) ex=TOPMOST|LAYERED|TRANSPARENT|NOACTIVATE`；
`DSDiveX 运行指示 VIS cloaked=0 aff=0x11 rect=(805,8,310x180) ex=TOPMOST|LAYERED|TRANSPARENT|NOACTIVATE`。
标注层单独实测：`top=true vis=true aff=0x11`。重新执行 `scripts\package_win.ps1` 后，`dist\DSDiveX-win-x64\DSDiveX.exe`（`env -u ELECTRON_RUN_AS_NODE DSD_AUTOSTART=1 DSD_START_ONLY=1 DSD_NO_VOICE=1`）同样连续 10 秒采样得到上述两条 `TOPMOST … aff=0x11` 结果。对照实验（`build/test_size*.js`、`test_aff*.js`）留档于 `build/`（不入库）。

### 10.6 第二轮修复（2026-12-28 追加）：托盘 / 光边置顶 / 启动音 / 语音乱码 / helper 工具 / exe 图标与公司名

1. **通知区几十个图标**：根因是 `main.js` 没有单实例锁——重复启动（多次双击 / 自启 + 手动）时每个实例都在 `app.whenReady()` 里 `createTray()` 一次，旧实例从不退出。
   修复：`main.js` 顶部加 `app.requestSingleInstanceLock()`（拿不到锁立即 `app.quit()`），`second-instance` 时唤起主窗口；`createTray()` 幂等（`tray` 存在直接返回）；托盘图标 Windows 改用彩色 `assets/icons/tray-win.png`（32px，由 `app-icon-512.png` 生成），不再用 macOS 的 18px 黑白模板箭头图。
   实测：启动第二个实例后立刻退出，窗口列表仍只有一个 `DSDiveX`，通知区只剩一个彩色图标。
2. **光边底部被任务栏遮住**：任务栏 `Shell_TrayWnd` 本身是 `WS_EX_TOPMOST`，每当本进程新建/显示另一个置顶窗口（`createIndicatorWindow()` 之后）或任务栏刷新时，它会被排到置顶带最前，把光边压在下面——`zorder` 实测为 `Shell_TrayWnd(0) → 彩虹光边(1) → 运行指示(2)`，`WindowFromPoint(960,1060)` 命中 `Shell_TrayWnd`。
   修复：`lib/platform.js` 新增 `raiseOverlay(win)`（Windows 上对可见覆盖层调 `moveTop()`，把窗口提到置顶带最前），`applyOverlay` 末尾调用；`main.js` 在 `createIndicatorWindow()` 后立刻 `raiseOverlays()`，并在服务运行期间用 1s 间隔的 `overlayKeeper` 守护（光边/指示窗/标注层都提起，不抢焦点，停止服务时清除）。
   实测：`z` 序变为 `运行指示(12) → 彩虹光边(13) → … → Shell_TrayWnd(18)`，光边下沿压在任务栏之上；打包版同样。
3. **启动服务提示音不播放**：Windows 分支要求 `assets/glow-start.wav`（PowerShell `System.Media.SoundPlayer`），此前只有 `glow-start.m4a`。已用 Electron 的 `OfflineAudioContext.decodeAudioData` 解码 m4a 生成 16-bit 单声道 44.1kHz WAV（3.31s，291KB）放进 `assets/`；实测 `SoundPlayer.PlaySync()` 3.75s 播完，应用日志 `[glow] 播放启动音`。
4. **状态区语音转写文本乱码**：`voice/voice_worker.py` 的 `emit()` 用 `ensure_ascii=False` 写 `sys.stdout`，而 Windows 管道下 Python 默认 stdout 编码是 cp936/GBK，Node 侧按 UTF-8 解码 → 中文乱码（模型返回内容本身正常）。
   修复：worker 顶部 `sys.stdout.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)`（stderr 同理）；`lib/voice.js` spawn 时设 `PYTHONIOENCODING=utf-8`、`PYTHONUTF8=1`，`readline` 加 `crlfDelay: Infinity`。
   实测：清空 `PYTHONIOENCODING/PYTHONUTF8` 后用内嵌 Python 跑 worker（`--wav build/sample16.wav`，qwen3vulkan）得到 `final` 文本按 UTF-8 正确解码；直接 `emit({'text':'打开微信…'})` 原始字节为 UTF-8 三字节序列。
5. **Agent `open OpenCode` 误开 Flash 8 Video Encoder**：`_query_variants("OpenCode")` 因别名 `code` 做子串扩展得到 `["opencode","code"]`，而 `q in al` 子串匹配先命中安装列表里字母序更靠前的 `Flash 8 Video Encoder`；同时 `comtypes` 读 `WshShortcut.TargetPath` 抛异常被吞，所有 `.lnk` 的 target 为空。
   修复：新增 `_score_one/_score_names/_app_names/_resolve_installed`（完全相等 100 > 英文整词/词元 88/82/76 > 中文子串 75/65，不再用英文子串包含）；英文别名只在「完整单词」时才扩展；`_scan_lnk_dir` 回退 `comtypes.client.dynamic.Dispatch(sc)` 读 `TargetPath/Description`。实测 `OpenCode → opencode-desktop.exe` 且成功打开/退出，`code/VS Code/vscode → VS Code`、`记事本`、`微信`、`Microsoft Word`、`不存在` 均正确。
6. **其余 helper 工具检查与修复**（全部经 `build/helper_drive.py` 实测）：
   - `axtree/axact`：命令线程未 `CoInitialize` → `no_accessibility: 尚未调用 CoInitialize`；在 `handle_line` 的 `run()` 开头 `CoInitializeEx(APARTMENTTHREADED)`。实测计算器 `press` 成功（显示 1）、记事本 `set` 写入中文成功。
   - UWP 应用（计算器/设置）同寄宿 `ApplicationFrameHost` 同一 pid：`dock quit 计算器` 会误匹配到「设置」并 `taskkill` 宿主 → 改为按 `bundle` 分组（`_win_group_key`），`dock list/restore/quit`、`_match_running_app` 同步；UWP 不走 pid 强杀，`terminated` 按窗口是否消失返回。`front_info` 对 `ApplicationFrameHost` 归属到子 `CoreWindow` 进程。实测 `dock quit 计算器` 只关计算器、设置保留，`terminated=true`。
   - `spotlight`：改为 Win+S 后等待搜索窗口真正成为前台（`_search_ui_focused`，`searchapp/searchhost/searchui` 或标题「搜索」的 ShellExperienceHost）再输入，否则返回 `spotlight_not_focused`；不再把字打进原 App。实测前台 `Search application`、截图搜索框出现「计算器」。
   - `control_center`：按前景是否 `ShellExperienceHost`（`_cc_is_open`）判断已开/已关，`open` 已开返回 `already_open` 不重复发送，`close` 已关返回 `already_closed`；实测 open/close 各一次及重复调用幂等。
   - `VK["delete"]=0x2E`（原误为 0x08 退格）；`_grab_thumb` 的 `SetStretchBltMode`/`StretchBlt` 合并在一行导致帧差检测几乎失效，已拆行，`status` 的 `frame_seq` 正常增长。
   - `win close` 返回 `method: "wm_close"`（原 `close_button` 文案错误，实际是 `WM_CLOSE`），失败回退 `SC_CLOSE`；`agent.js` 回执文案同步。
   - 其余实测通过：`info/sysinfo/quickstate/type/key/click/dc/right-click/drag/scroll/open_app(记事本/计算器/设置/OpenCode)/dock list/open_finder(目录与文件定位)/win list/focus/minimize/restore/move/resize/fill/tile/arrange(顺序 tile 模拟)/wait_ui`。
7. **exe 图标 + 公司名 `FangKuaiAAA`**：`assets/icons/app.ico`（16–256 多尺寸，由 `app-icon-512.png` 生成）；`scripts/package_win.ps1` 打包时用仓库内 `scripts/bin/rcedit-x64.exe`（rcedit 5.0.1，MIT）写入图标与版本信息：`CompanyName/ProductName/FileDescription/InternalName/OriginalFilename/LegalCopyright` 与 `FileVersion/ProductVersion 0.4.1`；`main.js` 主窗口/权限窗用 `icon: assets/icons/app.ico`，Windows 上 `app.setAppUserModelId('com.fangkuai.dsdivex')`。实测打包后 `Company=FangKuaiAAA Product=DSDiveX Desc=DSDiveX - AI desktop agent Ver=0.4.1`，`ExtractIconEx` 取出的图标为彩虹四向箭头。
8. **Windows 提示词全文**：`docs/SYSTEM_PROMPT_WIN.md` 已重新生成（静态 text = `winRulesBody` 全量，附默认任务提示词、计划提示词与动态文本结构说明）。
