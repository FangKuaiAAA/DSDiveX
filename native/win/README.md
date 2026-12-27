# Windows Helper（筹备中）

> 协议契约见 [`docs/helper-protocol.md`](../../docs/helper-protocol.md)；移植策略见 [`docs/WINDOWS-PORT.md`](../../docs/WINDOWS-PORT.md)。
> 本目录目前只有说明，代码需要在 Windows 机器上创建与编译（macOS 上无法编译验证）。

## 目标

产出 `native/helper.exe`，与 `lib/native.js` 通过 **stdin/stdout 一行一个 JSON** 通信，命令与响应字段与 macOS `native/helper` 完全一致。
Electron 侧已通过 `lib/platform.js` 自动按平台寻找 `native/helper.exe`（也可用环境变量 `DSD_HELPER` 指向任意路径做联调）。

## 建议工程

```
native/win/
  DSDiveX.Helper.csproj   # net8.0-windows10.0.19041.0, PublishSingleFile, SelfContained
  Program.cs              # 读 stdin 行 → 解析 JSON → 分发 → 写 stdout 行（带 id）
  Capture.cs              # Windows.Graphics.Capture / GDI BitBlt 兜底 + 刻度尺 + 鼠标箭头 + JPEG q=0.68
  Input.cs                # SendInput 鼠标/键盘；type 走剪贴板粘贴
  WindowsApi.cs           # EnumWindows / ShowWindow / SetWindowPos / ShellExecuteExW
  Uia.cs                  # IUIAutomation 控件树（≤75 节点/深度 9/0.15s 超时）+ Invoke/Value/SetFocus
  Watchers.cs             # 画面帧差 / UIA 变更事件 / WinEventHook → wait_ui 三路序号
  Hook.cs                 # WH_KEYBOARD_LL 双击 Esc（300ms 内两次）
```

## 构建（在 Windows 上）

```powershell
cd native\win
dotnet publish -c Release -r win-x64 --self-contained true `
  -p:PublishSingleFile=true -p:PublishReadyToRun=true
copy bin\Release\net8.0-windows10.0.19041.0\win-x64\publish\DSDiveX.Helper.exe ..\helper.exe
```

## 验收顺序（对应 WINDOWS-PORT §9）

1. 启动后 `{"id":1,"cmd":"perms"}` → `{"id":1,"ok":true,"ax":true,"screen":true,"listen":true}`；
2. `capture` 回执字段齐全且带 0–1000 刻度与鼠标箭头（与 mac 同尺寸对比，尖端误差 ≤1px）；
3. `click/key/type/scroll/drag` 生效；`wait_ui` 三路序号能返回 `confirmed/animating/no_change`；
4. `quickstate/sysinfo/open_app/win */dock/axtree/axact/spotlight/control_center` 接入；
5. 用 `DSD_HELPER=native\helper.exe`（或默认路径）在 Electron 里跑通「启动服务 → 说话/键入 → 执行」。
