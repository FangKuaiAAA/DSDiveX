# DSDiveX · Native Helper 协议（Helper Protocol v1）

> 适用：`lib/native.js` ↔ `native/helper`（macOS Swift 参考实现，`native/helper.swift`）。
> Windows helper（`native/win/helper.py`，Python 实现；或同名同协议的 `native/helper.exe`）实现本文档的协议即可接入，**不需要改 `lib/agent.js` 与提示词**；Windows 差异见 §6。
> 协议总原则：**一行一个 JSON**，stdin 发请求、stdout 回响应；macOS 行为是参考实现，字段名与取值必须保持兼容。

## 1. 传输与调用约定

- 启动：`spawn(helperBin, [], { stdio: ['pipe','pipe','pipe'], windowsHide: true })`，长驻进程。
- 请求：向 stdin 写一行 JSON：`{"id": <number>, "cmd": "<命令>", ...参数}`。
- 响应：stdout 输出一行 JSON，**原样带回请求的 `id`**；允许乱序返回（客户端按 id 多路复用，可并发在途）。
- 事件：无 `id`、带 `event` 字段的 JSON，可随时主动推送（如双击 Esc）。
- 出错：响应带 `"ok": false, "error": "<错误码/原因>"`（速度类错误可附 `hint`）。
- 超时（`lib/native.js` 客户端侧，helper 自身无需计时）：`info/axact/click/...` 默认 7s；`capture/sysinfo/axtree` 8s；`wait_ui/quickstate/status` 2.5s；`open_app/open_finder/spotlight` 9s；`quit` 由客户端 300ms 后强杀。
- 文本编码：UTF-8，不转义中文（`ensure_ascii=False` 等价）。
- 致命错误写 stderr；客户端会保留最后 2KB 附到退出错误里。

### 事件（stdout，无 id）

| 事件 | 含义 |
|---|---|
| `{"event":"double_esc","ts":<sec>}` | 全局双击 Esc（两次按下间隔 ≤300ms），主进程据此 `agent.stop()` |
| `{"event":"esc_tap_unavailable"}` | 全局键盘监听不可用（macOS 缺输入监控权限 / Windows 钩子安装失败） |

## 2. 命令清单

> 所有响应都包含 `"ok": true|false`（下文只列额外字段）。
> 带 `wait` 参数的动作命令（`click/drag/scroll/key/type/axact`）在成功后会把 `wait_ui` 的回执挂在响应 `"wait"` 字段里（见 §4）。

### 2.1 屏幕与画面

| 命令 | 请求参数 | 响应字段 |
|---|---|---|
| `capture` | 无 | 见 §3 |
| `status` | 无 | `frame_seq`,`ax_seq`,`ws_seq`（三个变更序号）,`frame_ready`（画面帧监视是否就绪） |
| `wait_ui` | `wait: {max_ms, stable_ms, nochange_ms}`（可省略，默认 400/70/200），Windows 可另传 `after_id`（见 §6） | 见 §4 |

### 2.2 环境与 App

| 命令 | 请求参数 | 响应字段 |
|---|---|---|
| `info` | `exclude_pid`（本应用 pid，过滤自身窗口）,`exclude_owners`（按进程名过滤的数组，如 `["Electron","DSDiveX"]`）,`owner_contains`（可选，优先选中该 owner 的窗口） | `frontmost:{pid,name,bundle}`,`screens:[{x,y,w,h}]`,`cursor:{x,y}`,`window:{x,y,w,h,pid,owner,title,number,alpha,front}` 或 `null`,`trusted`,`screen_recording` |
| `sysinfo` | 无 | `front:{pid,name,bundle}`,`installed:[{name,bundle}]`,`running:[{pid,name,bundle,dock,menubar,active,hidden,hasWin}]`,`windows:[{id,app,title,x,y,w,h,focused}]`（坐标 0–1000 归一化，最多 14 个） |
| `quickstate` | 无 | `front:{pid,name,bundle}`,`running:[{pid,name,bundle,active,hidden,hasWin}]`,`windows:[{id,app,title(≤60),pid}]`,`ts_ms`（轻量快照，`capture` 内也会顺带返回一份） |
| `open_app` | `name`（模糊匹配运行中/已安装 App） | `pid`,`name`,`bundle`,`was_running`,`activated`,`new_window`（无窗口时自动新建）,`restored_window`,`elapsed_ms`,`window:{id,title}` |
| `open_finder` | `path`（支持 `~` 与绝对路径） | 目录：`ok,path,is_dir:true`；文件：`ok:true,path,is_dir:false`（定位并选中）；不存在：`ok:false,error:"not_found"`；空：`error:"path_empty"` |
| `dock` | `action`: `list` / `activate`（默认）/ `quit`，`name` | `list` → `apps:[{pid,name,bundle,active,hidden}]`；`activate` → `name,activated,pid`；`quit` → `name,terminated,forced`；找不到 → `error:"app_not_running"` |
| `activate` | `pid` | `ok`（把该 pid 的应用带到前台并恢复全部窗口） |
| `spotlight` | `query`（可空） | `query,enter:false,input:"ax",backspace,prev_value,after_clear,focused,rect:{x1,y1,x2,y2}?,visible,elapsed_ms`；焦点未就绪 → `ok:false,error:"spotlight_not_focused"`；写值失败 → `error:"spotlight_input_failed"` |
| `control_center` | `action`: `open`/`close`（省略则切换） | `opened`,`elapsed_ms`（已开/已关时附 `already_open`/`already_closed`） |

### 2.3 窗口与控件

| 命令 | 请求参数 | 响应字段 |
|---|---|---|
| `win` `action=list` | 无 | `windows:[{id,app,title(≤50),x,y,w,h}]`（0–1000 归一化） |
| `win` `action=focus` | `wid` 或 `app` | `wid,active` |
| `win` `action=minimize` | `wid` 或 `app` | `wid`（成功即 `ok:true`） |
| `win` `action=restore` | `wid` 或 `app` | `restored`（恢复的窗口数）；找不到 → `error:"window_or_app_not_found"` |
| `win` `action=close` | `wid` 或 `app` | `wid,method:"ax_close_button"|"cmd_w"` |
| `win` `action=fill`（别名 `maximize`） | `wid` 或 `app` | `wid,actual:{x,y,w,h}`（0–1000 归一化） |
| `win` `action=tile` | `wid`/`app` + `layout`: `left|right|top|bottom|full|tl|tr|bl|br`（中英文别名均可） | `wid,layout,actual` |
| `win` `action=move` / `resize` | `wid`/`app` + `x,y` / `w,h`（0–1000） | `wid,actual` |
| 其它 | — | 找不到目标：`error:"window_not_found"`（附 `hint`）；取不到 AX 窗口：`error:"ax_window_not_found"`；不支持的 action：`error:"unknown_action"` |

> `win arrange A B [topbottom]` 是客户端（`lib/agent.js`）组合出来的：先发 `win {action:"tile", app:A, layout:"left"|"top"}`，隔 180ms 再发 `win {action:"tile", app:B, layout:"right"|"bottom"}`，helper 不需要实现 arrange。
| `axtree` | 无 | `app`,`pid`,`title`,`lines:[string]`（仅当前前台 App 的焦点窗口） |
| `axact` | `ref`（来自最近一次 `axtree` 的 `eN`）,`act`: `press`（默认）/`set`/`focus`,`text`（`set` 用）,`wait`（可选） | `code`（AXError）；ref 失效 → `error:"stale_ref"`；无辅助权限 → `ok:false,error:"no_accessibility"` |

**`axtree` 行格式**（Windows UIA 实现必须输出同样风格，模型靠它选控件）：

```
e12 Button "保存" @420,860,80,32 disabled [press]
e13 TextField "搜索" val="github" @100,40,300,28 focused [set,focus]
e14 StaticText "最近使用" @80,120,120,20
```

- `eN`：本次树内的临时编号，**每次 `axtree` 调用会重建**；`axact` 只能引用最近一次的结果。
- 字段顺序：`eN Role "标题/描述"(≤40) [val="值"(≤28)…] @x,y,w,h（0–1000）[flags] [动作列表]`。
- 限制：最多 75 个节点、深度 ≤9、单次属性读取超时约 0.15s（防止超大控件树卡死）。
- 动作列表只列 `press` / `set` / `focus`。
- 取不到焦点窗口时返回 `ok:true, lines:["（未取到焦点窗口）"]`。

### 2.4 鼠标与键盘

坐标约定：`x,y` 一律为**逻辑桌面坐标（像素点，原点 = 主显示器左上角）**，由客户端把模型的 0–1000 归一化坐标映射而来；`capture` 的 `mouse_px` 与之对应。

| 命令 | 请求参数 | 响应字段 |
|---|---|---|
| `click` | `x,y`,`button`: 1 左/2 右（默认 1）,`clicks`: 1–3（默认 1）,`wait` 可选 | `trusted`,`clicks` |
| `drag` | `x1,y1,x2,y2`,`steps`（默认 5）,`ms`（默认 40，总时长）,`wait` 可选 | `trusted` |
| `scroll` | `x,y`,`dir`: `up/down`（默认 `down`）,`count`（默认 3，客户端上限 10）,`px_per_notch`（默认 45）,`wait` 可选 | `trusted` |
| `key` | `key`: 单键或组合（默认 `enter`；单键如 `enter`/`esc`/`tab`/`space`/`delete`/`up/down/left/right`/`home/end/pageup/pagedown`/`f1..f12`，组合如 `cmd+a`/`cmd+shift+s`；接受 `return`、`escape`、`backspace` 等别名）,`wait` 可选 | `key`；未知键 → `error:"unknown_key"` |
| `type` | `text`（非空）,`wait` 可选 | `ok,chars,method`（mac 走剪贴板粘贴并恢复：`method:"paste"`） |

- 修饰键别名：`cmd`/`command`/`commandorcontrol`/`meta`、`shift`、`alt`/`option`/`opt`、`ctrl`/`control`。
- 动作串行：帮助进程内部有输入锁，并发请求按到达顺序执行。

### 2.5 权限

| 命令 | 请求参数 | 响应字段 |
|---|---|---|
| `perms` | 无 | `ax`,`screen`,`listen`（bool） |
| `request_perms` | 无 | `ok,ax,screen,listen`（弹出/打开系统授权） |
| `trusted` | 无 | `trusted`,`screen_recording` |
| `quit` | 无 | `ok:true` 后 `exit(0)` |

> Windows：没有 TCC。`perms`/`request_perms`/`trusted` 直接返回 `{ok:true, ax:true, screen:true, listen:true}`；若前台窗口是管理员权限（UIPI 会拦截输入/UIA），在 `info` 的可选字段里标注（如 `elevated_foreground:true`），由 UI 提示「以管理员身份运行」。

## 3. `capture` 回执

```jsonc
{
  "ok": true,
  "desktop_b64": "<base64 JPEG q=0.68>",     // 给模型看的屏幕图（带刻度尺 + 鼠标箭头）
  "desktop_dim": [W, H],                     // 输出图尺寸（像素）
  "canvas_dim": [W, H],                      // 画布尺寸（mac 当前与 desktop_dim 相同）
  "desktop_bytes": 123456,
  "full_px": [FW, FH],                       // 原始抓屏尺寸（像素，用于坐标换算）
  "mouse_px": [mx, my],                      // 鼠标在输出图中的像素位置
  "app_snapshot": { ... },                   // 截图瞬间的 quickstate 结果
  "capture_ms": 80,
  "total_ms": 120
}
```

- 抓取范围：**主显示器整屏**，排除本应用自身所有窗口（mac 用 `SCContentFilter(excludingWindows:)`；Windows 可将指示窗/光边/标注设为 `setContentProtection(true)` 或抓屏时隐藏）。
- 缩放：`outW = clamp(round(sw * 1152 / 1264), 640, min(fw, 1920))`，`outH = round(outW * sh / sw)` —— 例如 1710×1112 屏幕 → 1558×1013。
- 画图：左/上边缘画 0–1000 归一化刻度（白字白短线 + 半透明灰底），鼠标处画 3 倍放大的白色箭头指针（黑描边 + 投影，尖端对准鼠标，误差 ≤1px）；分辨率越大刻度/指针等比放大。
- 诊断模式：环境变量 `DSD_CAPTURE_RAW=1` 时不缩放、不画刻度指针，返回原图无损 PNG（`mime:"image/png"`）。
- Windows Python 实现使用 GDI `BitBlt`，优先用顶向下的 DIB，失败时回退到兼容位图。默认使用 Lanczos 缩放、刻度和指针叠加以及质量 68 的 JPEG 编码。

## 4. `wait_ui` 回执

```jsonc
{ "ok": true, "status": "confirmed" | "animating" | "no_change", "source": "visual"|"ax"|"app"|"none", "elapsed_ms": 142, "changed": true }
```

- 参数默认 `{max_ms:400, stable_ms:70, nochange_ms:200}`，实际值夹在 `max_ms` 内。
- 依据三路变更序号：**屏幕帧序号**（`visual`）、**AX/UIA 通知序号**（`ax`）、**App/窗口/前台序号**（`app`）。
- `confirmed`：观察到变化且稳定 ≥ `stable_ms`；`animating`：到 `max_ms` 还在变；`no_change`：`nochange_ms` 内三路都没变。
- Windows 对应：低分辨率帧差 / `IUIAutomation` 结构+属性变更事件 / `SetWinEventHook(EVENT_SYSTEM_FOREGROUND… )`。

## 5. Windows Helper 实现清单（按协议逐项对齐）

| 能力 | Windows API |
|---|---|
| 传输 | 同协议 stdin/stdout JSON 行（C# `System.Text.Json`；控制台输出 UTF-8） |
| 抓屏 | `Windows.Graphics.Capture` / GDI `BitBlt`；`GetDpiForWindow` 统一逻辑点与物理像素 |
| 鼠标键盘 | `SendInput`（`MOUSEEVENTF_*`、`KEYEVENTF_UNICODE`；滚轮 `MOUSEEVENTF_WHEEL`） |
| 控件树/动作 | UI Automation：`IUIAutomation` + `ControlViewWalker`（限 75 节点/深度 9/0.15s 超时）；`InvokePattern` / `ValuePattern` / `SetFocus` |
| 窗口/应用 | `EnumWindows`、`GetWindowThreadProcessId`、`GetForegroundWindow`、`GetWindowTextW`、`ShowWindow`、`SetWindowPos`、`WM_CLOSE` |
| 打开 App / 文件 | `ShellExecuteExW`、`explorer.exe`（`open_finder` 映射为 `explorer /select,<path>`） |
| 搜索/控制中心 | `Win+S` 搜索（写入不回车）/ `Win+A` 快速设置 |
| 双击 Esc | `SetWindowsHookExW(WH_KEYBOARD_LL)` 低级键盘钩子 |
| 权限 | 恒真返回 + UIPI（前台窗口 elevated）检测 |

> 更完整的移植策略、语音方案、打包与里程碑见 `docs/WINDOWS-PORT.md`。

## 6. Windows 实现补充（`native/win/helper.py`，已落地）

Windows 版 helper 用 Python 实现（`ctypes` 调 Win32 / GDI / DWM，`comtypes` 调 UIAutomation，`pillow` 画刻度/箭头）。
启动方式由 `lib/platform.js → helperCommand()` 决定：优先 `native/helper.exe`，否则用 `.venv/Scripts/python.exe` 运行
`native/win/helper.py`（可用 `DSD_HELPER` 直接覆盖）。协议、字段名、事件与 macOS 完全一致，差异如下：

| 项 | macOS 行为 | Windows 实现 / 差异 |
|---|---|---|
| `capture` | ScreenCaptureKit，按应用排除自身窗口 | GDI `BitBlt(CAPTUREBLT)` 抓主屏；**无法按应用排除**，改由覆盖层 `setContentProtection(true)`（`WDA_EXCLUDEFROMCAPTURE`）从截图里隐藏；刻度画在**左/下边缘**（提示词已按平台同步）；输出宽 `clamp(round(sw*1152/1264),640,min(sw,1920))`，JPEG q=0.68；鼠标箭头 3 倍放大，尖端补偿 `hw*0.375, hw*0.927` |
| `type` | CGEvent Unicode | 文本用 `Ctrl+V`，返回 `method:"paste"`。约 1 秒后仅在序列号未变时恢复旧文本，连续粘贴仅恢复最初的文本。只有非文本格式时，单行可打印内容改用 `method:"unicode"`，含控制符的输入返回失败。含多种格式的文本只恢复纯文本。 |
| `key` | CGEvent 键码 | `SendInput` `KEYBDINPUT`（vk + `EXTENDEDKEY`）；`cmd+a` 等组合按 Ctrl 解析 |
| `axtree` | AXUIElement 树 | UIAutomation `ControlViewWalker` 最多 9 层、75 个节点，遍历预算 1.1 秒。`axact` 会核对窗口句柄和 PID，不匹配时返回 `stale_ref`。仅在缺少 Invoke 模式时考虑点击控件中心，调用异常后不会再点击。 |
| `status` / `wait_ui` | 帧序号 + AX 通知 + NSWorkspace 序号 | 96×54 缩略图帧差和 WinEvent 通知。空闲采样间隔约 1 秒，操作时目标间隔 33 毫秒。可传相邻的上一次输入请求编号 `after_id`，在其成功返回后 500 毫秒内一次性计入输入期间的变化，仍需等待完整的 `stable_ms`。其他情况从本次等待开始计数。 |
| `dock` | Dock / 菜单栏 App | 映射为任务栏/运行中窗口：`list` 列运行窗口，`activate` 用 `SetForegroundWindow`（失败时 `AttachThreadInput` + Alt 解锁），`quit` 用 `WM_CLOSE` / 终止进程 |
| `spotlight` | 聚焦搜索 | `Win+S` 打开 Windows 搜索 + `SendInput` 写入（不回车）；`control_center` = `Win+A` 快速设置 |
| `open_app` / `open_finder` | `NSWorkspace.open` / Finder | `ShellExecuteW`；`open_finder` → `explorer.exe /select,<path>`；`win fill/tile/arrange` 以 `SPI_GETWORKAREA` 工作区为边界 |
| `win minimize` 后再 `win list` | 仍可查到最小化窗口 | 最小化窗口没有有效屏幕坐标，helper 用 `GetWindowPlacement.rcNormalPosition` 取还原位置（`include_minimized=True` 一致化） |
| 覆盖层（指示窗 / 光边 / 标注） | `NSWindow` 跨空间 + 排除抓屏 | `platform.applyOverlay()` 设 `alwaysOnTop(true)` + `setContentProtection(true)`；无「桌面空间」概念 |
| `perms` / `request_perms` / `trusted` | TCC 真实检测 | 恒返回 `{ok:true, ax:true, screen:true, listen:true, trusted:true}`；真实限制是 **UIPI**（管理员窗口需以管理员身份运行 DSDiveX） |
| 事件 `double_esc` | CGEventTap | `SetWindowsHookExW(WH_KEYBOARD_LL)` 低级钩子，300ms 内两次 `VK_ESCAPE` → `{"event":"double_esc"}`；钩子安装失败发 `esc_tap_unavailable` |
| DPI / 坐标 | 逻辑点由系统统一 | helper 入口 `SetProcessDpiAwareness(2)`（Per-Monitor V2，物理像素）；`lib/agent.js → geo()` 在 Windows 把 `display.bounds * scaleFactor` 换算成物理像素后再归一化到 0–1000 |

> 语音 worker 不在 helper 协议内：`voice/voice_worker.py` 保持 `--vad/--cloud/--hotwords/--max-context/--wav/--mute-ms`
> 与 `model_loaded/final/empty/segment/dropped/error/agent 事件` 不变，Windows 新增 `--engine qwen3vulkan`
> 以及 `--llama-server / --gguf-model / --mmproj` 三个参数（见 `docs/WINDOWS-PORT.md` §10）。
