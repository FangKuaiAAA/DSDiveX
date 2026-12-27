# Windows Helper（Python 实现）

> 协议契约见 [`docs/helper-protocol.md`](../../docs/helper-protocol.md)；移植记录见 [`docs/WINDOWS-PORT.md`](../../docs/WINDOWS-PORT.md)。
> 本目录是 Windows 版原生 helper 的完整实现：**`native/win/helper.py`**，与 `lib/native.js` 通过
> **stdin/stdout 一行一个 JSON** 通信，命令与响应字段与 macOS `native/helper` 保持兼容。

## 为什么是 Python 而不是 C#/.NET

计划阶段建议用 C#/.NET 8 单文件发布，但实际落地时发现：搭一套 .NET/C++ 工具链对只想“拉下来就能跑”的
场景成本太高，而语音 worker 本来就要 Python 运行时（numpy / onnxruntime / sounddevice）。
于是 helper 直接用 Python 写成，依赖只有 `pillow`（画刻度 / 指针、JPEG 编码）与 `comtypes`
（调 UI Automation COM 接口），其余全部用 `ctypes` 直接调 Win32 / GDI / DWM API。
`lib/platform.js` 的 `helperCommand()` 会优先找 `native/helper.exe`（如果以后有人用 C# 实现了同名 exe），
找不到就用 Python 运行 `native/win/helper.py`。

## 依赖与运行

```powershell
# 在仓库根目录
py -3 -m venv .venv
.venv\Scripts\python -m pip install -r requirements-win.txt
```

- 自动发现：`lib/platform.js → pythonCandidates()` 依次尝试 内嵌 `resources\python\python.exe`、`..\python\python.exe`、
  `DSDiveX\.venv\Scripts\python.exe`、`DSDiveX\python\python.exe`。
- 环境变量覆盖：`DSD_HELPER_PYTHON`（helper 用的 Python）、`DSD_HELPER`（直接指定可执行文件，跳过 Python）、
  `DSD_VOICE_PYTHON`（语音 worker 用的 Python）。
- 单独调试：

```powershell
# 交互式发一行 JSON，看一行 JSON 回包
'{"id":1,"cmd":"perms"}' | .venv\Scripts\python.exe native\win\helper.py
'{"id":2,"cmd":"info","exclude_pid":-1,"exclude_owners":["electron","dsdivex"]}' | .venv\Scripts\python.exe native\win\helper.py
```

## 已实现的命令（与协议逐项对齐）

| 能力 | 实现要点 |
|---|---|
| `info` | `EnumWindows` + DWM `EXTENDED_FRAME_BOUNDS` / `CLOAKED` 过滤；`proc_bundle()` 取 exe 名；已安装 App 扫开始菜单 `*.lnk`（`WScript.Shell` 解析 TargetPath）+ 内置清单；`EXE_NAME_CN` 把 exe 名映射为中文显示名 |
| `quickstate` | 前景窗口 / 焦点控件 / 运行中窗口列表 / 鼠标位置（物理像素，`SetProcessDpiAwareness(2)`） |
| `status` / `wait_ui` | 三路序号：96×54 缩略图帧差（`StretchBlt`，每 33ms）+ UIA 结构/属性事件（`SetWinEventHook` 0x8000–0x800F）+ 窗口/前台事件（0x0003–0x0017）→ `confirmed / animating / no_change` |
| `capture` | GDI `BitBlt(CAPTUREBLT)` 抓主屏 → 0–1000 刻度（左/下边缘）+ 3 倍放大白色箭头（黑描边+投影，尖端对准鼠标，按 `hw*0.375, hw*0.927` 补偿）→ JPEG q=0.68，输出宽 `clamp(round(sw*1152/1264), 640, min(sw,1920))` |
| `click` / `drag` / `scroll` / `key` / `type` | `SendInput`（`MOUSEEVENTF_*`、`KEYBDINPUT`）；`type` 走剪贴板 + `Ctrl+V`，0.9s 后恢复剪贴板；`cmd`/`command` 自动映射为 `Ctrl` |
| `axtree` / `axact` | `IUIAutomation` + `ControlViewWalker`（深度 ≤9、≤75 节点、1.1s 时限）；行格式 `eN Role "name" val="..." @x,y,w,h flags [acts]`；`press/set/focus` 走 `InvokePattern` / `ValuePattern` / `SetFocus`，`press` 失败兜底点击中心 |
| `open_app` / `open_finder` | `ShellExecuteW`；`open_finder` 映射为 `explorer.exe /select,<path>` |
| `win list/focus/move/resize/minimize/restore/fill/tile/arrange/close` | `SetWindowPos`（工作区来自 `SPI_GETWORKAREA`）、`ShowWindow`、`AttachThreadInput` + Alt 解锁 `SetForegroundWindow`、`PostMessage(WM_CLOSE)`；最小化窗口用 `GetWindowPlacement.rcNormalPosition` 取还原位置 |
| `dock` | 映射为任务栏/运行窗口（`list`）、激活（`activate`）、关闭（`quit`） |
| `spotlight` | `Win+S` 搜索并 `SendInput` 写入（不回车） |
| `control_center` | `Win+A` 快速设置 |
| `double_esc` 事件 | `SetWindowsHookExW(WH_KEYBOARD_LL)` 低级键盘钩子，300ms 内两次 `VK_ESCAPE` → `{"event":"double_esc"}` |
| `perms` / `request_perms` / `trusted` / `activate` / `quit` | Windows 无 TCC，恒返回已授权；真实限制是 UIPI（目标窗口以管理员运行时操作被拒） |

## 覆盖层与抓屏

macOS 用 ScreenCaptureKit 按应用排除自身窗口；Windows 上抓屏是 GDI 全屏截取，helper 无法按窗口排除。
替代方案：`lib/platform.js → applyOverlay()` 在 Windows 给指示窗 / 光边 / 标注窗口设置
`setContentProtection(true)`（`WDA_EXCLUDEFROMCAPTURE`，Win10 2004+），让这些覆盖层不出现在截图里。

## 语音后端：llama.cpp Vulkan

Windows 上 MLX 不可用，`voice/voice_worker.py` 新增 `--engine qwen3vulkan`：
启动 `native/llama-vulkan/llama-server.exe`（llama.cpp b13733，Vulkan 后端）加载
Qwen3-ASR-0.6B GGUF + `mmproj` 音频投影，`/v1/chat/completions` 发送 `input_audio`（16k 单声道 WAV base64）。
`lib/voice.js` 负责定位 `llama-server.exe`（`DSD_LLAMA_SERVER` 或 `native/llama-vulkan/`）与模型文件。
安装与验证见 [`docs/WINDOWS-PORT.md`](../../docs/WINDOWS-PORT.md) §10。

## 冒烟测试

仓库 `test/` 之外，开发时的冒烟脚本在 `build/`（不入库）：`helper_smoke.py`（perms/info/capture/quickstate）、
`helper_ax.py`（UIA 树 / axact）、`helper_io.py`（type / key / 粘贴）、`helper_win.py`（窗口操作）。
最小手工检查：

```powershell
$req = @(
  '{"id":1,"cmd":"perms"}'
  '{"id":2,"cmd":"sysinfo"}'
  '{"id":3,"cmd":"capture"}'
) -join "`n"
$req | .venv\Scripts\python.exe native\win\helper.py | ForEach-Object { $_.Substring(0, [Math]::Min(160, $_.Length)) }
```
