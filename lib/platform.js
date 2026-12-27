'use strict';
// 平台适配层（Windows 适配准备）：
// 把 macOS 专属行为集中在这里；Windows / Linux 上安全降级，不阻塞启动，便于后续接入 Windows helper。
// 约定：macOS 行为与之前完全一致；Windows 侧只做「可启动 + 不报错」，原生能力由 native/win helper 提供（见 docs/WINDOWS-PORT.md）。
const path = require('path');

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

// 原生 helper 可执行文件：mac → native/helper；Windows → native/helper.exe；Linux 预留同名 helper
// 可用 DSD_HELPER 覆盖（测试 / 便携部署用）
function helperBin(rootDir) {
  const override = String(process.env.DSD_HELPER || '').trim();
  if (override) return override;
  const root = rootDir || path.join(__dirname, '..');
  return path.join(root, 'native', isWin ? 'helper.exe' : 'helper');
}
function helperMissingHint(bin) {
  if (isMac) return 'native helper missing (' + (bin || 'native/helper') + '), run: swiftc -O native/helper.swift -o native/helper';
  return 'native helper missing (' + (bin || 'native/helper.exe') + '); see docs/WINDOWS-PORT.md for the Windows helper';
}
// helper 子进程统一选项：Windows 不弹控制台窗口，管道协议保持一致
function helperSpawnOptions() {
  return { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true };
}

// 独立模型包命名（与分发文件一致；Windows 包名先按约定占位，打包脚本见 docs/WINDOWS-PORT.md）
function modelPackageName() {
  if (isWin) return 'DSDiveX-models-v0.1.0-windows-' + (process.arch === 'arm64' ? 'arm64' : 'x64') + '.zip';
  return 'DSDiveX-models-v0.1.0-macos-arm64.zip';
}

// 覆盖层窗口（顶部指示窗 / 光边 / 标注）统一置顶 + 跨空间：
//  · macOS：alwaysOnTop('screen-saver') + visibleOnAllWorkspaces({visibleOnFullScreen:true})
//  · Windows：只设置顶（无「桌面空间」概念；全屏应用之上需后续用 SetWindowPos TOPMOST 复核）
function applyOverlay(win, opts) {
  if (!win || win.isDestroyed()) return;
  try {
    if (isMac) win.setAlwaysOnTop(true, (opts && opts.level) || 'screen-saver');
    else win.setAlwaysOnTop(true);
  } catch (_) {}
  if (isMac) {
    try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (_) {}
  }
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
  helperBin, helperMissingHint, helperSpawnOptions,
  modelPackageName,
  applyOverlay,
  mediaStatus, askMediaAccess, openPermissionSettings,
  pythonCandidates,
};
