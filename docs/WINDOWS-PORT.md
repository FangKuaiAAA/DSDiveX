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
