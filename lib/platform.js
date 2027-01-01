'use strict';
// 平台适配层（Windows 适配准备）：
// 把 macOS 专属行为集中在这里；Windows / Linux 上安全降级，不阻塞启动，便于后续接入 Windows helper。
// 约定：macOS 行为与之前完全一致；Windows 侧只做「可启动 + 不报错」，原生能力由 native/win helper 提供（见 docs/WINDOWS-PORT.md）。
const path = require('path');
const fs = require('fs');

const platform = process.platform;
const isMac = platform === 'darwin';
const isWin = platform === 'win32';
const isLinux = platform === 'linux';

function label() {
  return isMac ? 'macOS' : (isWin ? 'Windows' : 'Linux');
}
function archLabel() {
  if (process.arch === 'arm64') return isMac ? 'Apple Silicon（arm64）' : 'ARM64';
  if (process.arch === 'x64') return 'x64';
  return process.arch;
}
function platformInfo() {
  return { os: platform, arch: process.arch, label: label(), archLabel: archLabel(), isMac, isWin };
}

// 原生 helper 可执行文件：mac → native/helper；Windows → native/helper.exe（若已打包）
// 否则 Windows 用 Python 运行 native/win/helper.py（.venv/Scripts/python.exe 优先）
// 可用 DSD_HELPER 覆盖（测试 / 便携部署用）
function helperBin(rootDir) {
  const override = String(process.env.DSD_HELPER || '').trim();
  if (override) return override;
  const root = rootDir || path.join(__dirname, '..');
  return path.join(root, 'native', isWin ? 'helper.exe' : 'helper');
}
// helper 的启动命令 {cmd, args}：mac 直接执行 native/helper；Windows 优先 native/helper.exe，
// 其次用 Python 运行 native/win/helper.py（依赖 .venv 里的 pillow + comtypes）
function helperCommand(rootDir) {
  const override = String(process.env.DSD_HELPER || '').trim();
  const root = rootDir || path.join(__dirname, '..');
  if (override) return { cmd: override, args: [] };
  if (isWin) {
    const exe = path.join(root, 'native', 'helper.exe');
    if (fs.existsSync(exe)) return { cmd: exe, args: [] };
    const script = path.join(root, 'native', 'win', 'helper.py');
    const py = process.env.DSD_HELPER_PYTHON || firstExisting(pythonCandidates(root, process.resourcesPath)) || 'python';
    return { cmd: py, args: [script] };
  }
  return { cmd: path.join(root, 'native', 'helper'), args: [] };
}
function firstExisting(list) {
  for (const p of list || []) {
    try { if (p && fs.existsSync(p)) return p; } catch (_) {}
  }
  return null;
}
// llama.cpp Vulkan 运行时（Windows 语音后端）：llama-server.exe 所在目录/路径
function llamaServerCandidates(root) {
  const list = [process.env.DSD_LLAMA_SERVER];
  if (root) {
    list.push(path.join(root, 'native', 'llama-vulkan', 'llama-server.exe'));
    list.push(path.join(root, 'native', 'llama-vulkan', 'bin', 'llama-server.exe'));
  }
  if (process.resourcesPath) {
    list.push(path.join(process.resourcesPath, 'app', 'native', 'llama-vulkan', 'llama-server.exe'));
    list.push(path.join(process.resourcesPath, 'native', 'llama-vulkan', 'llama-server.exe'));
  }
  return list.filter(Boolean);
}
function helperMissingHint(bin) {
  if (isMac) return 'native helper missing (' + (bin || 'native/helper') + '), run: swiftc -O native/helper.swift -o native/helper';
  return 'native helper missing (' + (bin || 'native/helper.exe') + '); see docs/WINDOWS-PORT.md for the Windows helper';
}
// helper 子进程统一选项：Windows 不弹控制台窗口，管道协议保持一致
function helperSpawnOptions() {
  return { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true };
}

// 不属于用户应用、需要从窗口列表里排除的自身进程（mac: Electron.app / dsdivex-mac / DSDiveX；
// win: electron.exe（开发） / dsdivex.exe（打包）），helper 以 exe 名/进程名小写比较
function selfWindowOwners() {
  return isWin ? ['electron', 'dsdivex'] : ['Electron', 'dsdivex-mac', 'DSDiveX'];
}

// 本地语音引擎（MLX 仅在 macOS 可用）：Windows 用 llama.cpp Vulkan 跑 Qwen3-ASR GGUF
function localAsrProvider() {
  return isWin ? 'qwen3vulkan' : 'qwen3mlx';
}
// 独立模型包命名（与分发文件一致；Windows 包内含 Qwen3-ASR GGUF + mmproj + silero_vad）
function modelPackageName() {
  if (isWin) return 'DSDiveX-models-v0.5.0-windows-' + (process.arch === 'arm64' ? 'arm64' : 'x64') + '.zip';
  return 'DSDiveX-models-v0.5.0-macos-arm64.zip';
}

// 覆盖层窗口的边界（传入 display 或 {x,y,width,height}）：
// Windows 上「置顶且完整盖住整块显示器（或超出）」的窗口会被系统当成全屏置顶窗口，
// 此后本进程新建/再显示的窗口调用 setAlwaysOnTop(true) 都会失效（HWND 拿不到 WS_EX_TOPMOST）——
// 顶部指示窗、标注层因此掉进普通窗口层级、被其它窗口挡住看不见。
// 宽高各缩 1px 即可避开该判定（肉眼无差别，光边仍贴屏幕四边）；macOS 保持原始 bounds。
function overlayBounds(display) {
  const b = display && display.bounds ? display.bounds : display;
  if (!b) return b;
  if (!isWin) return { x: b.x, y: b.y, width: b.width, height: b.height };
  return { x: b.x, y: b.y, width: Math.max(1, b.width - 1), height: Math.max(1, b.height - 1) };
}

// 覆盖层窗口（顶部指示窗 / 光边 / 标注）统一置顶 + 跨空间：
//  · macOS：alwaysOnTop('screen-saver') + visibleOnAllWorkspaces({visibleOnFullScreen:true})
//  · Windows：只设置顶（无「桌面空间」概念；全屏应用之上需后续用 SetWindowPos TOPMOST 复核）
function ensureDock() {
  if (!isMac) return;
  try {
    const { app } = require('electron');
    if (!app || !app.dock) return;
    const visible = typeof app.dock.isVisible === 'function' ? app.dock.isVisible() : true;
    if (visible) return;
    if (typeof app.setActivationPolicy === 'function') app.setActivationPolicy('regular');
    app.dock.show();
  } catch (_) {}
}

function applyOverlay(win, opts) {
  if (!win || win.isDestroyed()) return;
  try {
    if (isMac) win.setAlwaysOnTop(true, (opts && opts.level) || 'screen-saver');
    else win.setAlwaysOnTop(true);
  } catch (_) {}
  if (isMac) {
    try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (_) {}
    // 跨空间覆盖窗口可能把进程切成 accessory，导致程序坞图标时有时无；每次设置后立即恢复
    ensureDock();
  }
  if (isWin) {
    // Windows 上抓屏是 GDI 全屏截取，无法像 macOS 那样按应用排除；用 WDA_EXCLUDEFROMCAPTURE
    // 让指示窗 / 光边 / 标注层不出现在截图里（Win10 2004+；旧系统会退化为 WDA_MONITOR）
    // 注意：窗口尚未显示时设了不生效，而且该窗口之后也一直补不上（affinity 恒为 0），
    // 所以只在可见时设置；覆盖层窗口在 showInactive() 之后会再调一次 applyOverlay。
    try { if (win.isVisible()) win.setContentProtection(true); } catch (_) {}
    raiseOverlay(win);
  }
}

// 把覆盖层窗口提到置顶层最前（高于任务栏 Shell_TrayWnd）：
// 任务栏本身也是 WS_EX_TOPMOST，且每当本进程新建/显示另一个置顶窗口（如顶部指示窗）、
// 或任务栏自身刷新时，Shell_TrayWnd 会被排到置顶带最前，把后创建的覆盖层压在下面——
// 光边底部 40px 就会被任务栏遮住。Electron 的 setAlwaysOnTop(true) 只在 Z 序变更时插入
// 置顶带，不会保证在任务栏之上；moveTop() 才会把窗口放到置顶带最前。
// 仅 Windows 需要；窗口不可见时跳过（隐藏窗口移动 Z 序没有意义，且避免无谓调用）。
function raiseOverlay(win) {
  if (!isWin || !win || (win.isDestroyed && win.isDestroyed())) return;
  try {
    if (win.isVisible && !win.isVisible()) return;
    win.moveTop();
  } catch (_) {}
}

// 系统权限：macOS 走 TCC；Windows 无 TCC（限制主要是 UIPI，由 helper 自检并在 info 中标注 elevated）
function mediaStatus(kind) {
  if (!isMac) return 'granted';
  try {
    const { systemPreferences } = require('electron');
    return systemPreferences.getMediaAccessStatus(kind);
  } catch (_) { return 'unknown'; }
}
async function askMediaAccess(kind) {
  if (!isMac) return true;
  try {
    const { systemPreferences } = require('electron');
    return await systemPreferences.askForMediaAccess(kind);
  } catch (_) { return false; }
}
// 打开系统权限设置页：macOS 跳到对应隐私面板；Windows 跳「设置 → 隐私」（麦克风单独打开）
function openPermissionSettings(which) {
  const { shell } = require('electron');
  if (isMac) {
    let pane = 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';
    if (which === 'ax') pane = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';
    if (which === 'mic') pane = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone';
    if (which === 'listen') pane = 'x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent';
    return shell.openExternal(pane);
  }
  if (isWin) {
    const uri = which === 'mic' ? 'ms-settings:privacy-microphone' : 'ms-settings:privacy';
    return shell.openExternal(uri).catch(() => {});
  }
  return Promise.resolve();
}

// 语音 worker 的 Python 运行时候选路径（按平台给出 内嵌运行时 → .venv → 系统 Python 顺序）
function pythonCandidates(root, resourcesPath) {
  const list = [process.env.DSD_VOICE_PYTHON];
  if (isWin) {
    list.push(resourcesPath ? path.join(resourcesPath, 'python', 'python.exe') : null); // 打包内嵌
    list.push(path.join(root, '..', 'python', 'python.exe'));
    list.push(path.join(root, '.venv', 'Scripts', 'python.exe'));
    list.push(path.join(root, 'python', 'python.exe'));
    list.push('py');
    return list.filter(Boolean);
  }
  list.push(path.join(root, '..', 'python', 'bin', 'python3.12')); // packaged: Contents/Resources/python
  list.push(resourcesPath ? path.join(resourcesPath, 'python', 'bin', 'python3.12') : null);
  list.push(path.join(root, '.venv', 'bin', 'python'));
  list.push(path.resolve(root, '..', '..', '..', '..', '..', '.venv', 'bin', 'python')); // 外部 fallback: dist → mac/.venv
  list.push('/opt/homebrew/bin/python3.12');
  list.push('/usr/local/bin/python3');
  return list.filter(Boolean);
}

module.exports = {
  platform, isMac, isWin, isLinux,
  label, archLabel, platformInfo,
  helperBin, helperCommand, helperMissingHint, helperSpawnOptions,
  llamaServerCandidates, localAsrProvider, selfWindowOwners,
  modelPackageName,
  applyOverlay, raiseOverlay, overlayBounds, ensureDock,
  mediaStatus, askMediaAccess, openPermissionSettings,
  pythonCandidates, firstExisting,
};
