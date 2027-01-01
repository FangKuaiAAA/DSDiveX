#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""DSDiveX Windows helper (protocol v1, see docs/helper-protocol.md).

Long-lived stdin/stdout JSON-lines helper for the Windows port:
  capture (GDI BitBlt + 0-1000 rulers + magnified pointer + JPEG q=0.68),
  SendInput mouse/keyboard, clipboard paste, window management, UI Automation
  control tree (comtypes -> UIAutomationCore), event-driven wait_ui (frame diff +
  WinEvent hooks), global double-Esc hook, Start-Menu app discovery.

Kept dependency-light: Python 3.11+ with pillow + comtypes. The Electron main
process resolves this script through lib/platform.js (`helperCommand`).
"""
import base64
from concurrent.futures import ThreadPoolExecutor
import ctypes
import ctypes.wintypes as wt
import functools
import io
import json
import math
import os
import re
import subprocess
import sys
import threading
import time

# ---------------------------------------------------------------------------
# 进程/线程健壮性（2026-12-28 BUG 修复）
# ---------------------------------------------------------------------------
# 1) Pillow 的 FreeType 字体对象不是线程安全的。此前每个 capture 都在自己的命令线程里调用
#    _font(px)，像素尺寸随显示器/缩放变化时缓存未命中 → ImageFont.truetype() 会新建/重载字体；
#    两个 capture 线程并发这样做会把 libraqm/freetype 的全局状态冲坏 → 进程访问冲突
#    （exit code 0xC0000005 = 3221225477），上层看到「屏幕抓取失败（helper exited…）」。
#    现在：字体在进程启动时一次性预加载（只读共享的不可变字体对象在 Pillow 下可安全并发用于
#    getbbox/text），其余尺寸按需创建的入口统一加 _font_lock 串行化。
# 2) _emit / 响应去重：每个 id 只应答一次，绝不对同一请求发两条响应（重复响应会打乱上层
#    id 匹配，表现为「上一个请求一直等不到」→ 8s 超时 → 屏幕抓取失败）。
# 3) faulthandler：进程若仍异常终止，会把所有线程的 Python 栈写进 userData\helper_fault.log。
# ---------------------------------------------------------------------------
_font_lock = threading.RLock()
_responded_lock = threading.Lock()
_responded = set()


def _mark_responded(rid):
    if rid is None:
        return True
    with _responded_lock:
        if rid in _responded:
            return False
        _responded.add(rid)
        if len(_responded) > 4096:
            _responded.clear()
        return True

# 崩溃诊断：进程若因访问冲突（0xC0000005 等）被系统终止，faulthandler 会把 Python 侧栈
# 写进 userData（APPDATA\dsdivex-mac\helper_fault.log，与主进程 userData 同处）；同时把 stderr
# 也重定向到该日志（lib/native.js 只保留最后 2KB stderr 尾部，崩溃瞬间的 traceback 常常来不及被 Node 读到）。
try:
    import faulthandler
    _LOG_DIR = os.path.join(os.environ.get("APPDATA") or os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "dsdivex-mac")
    _FAULT_LOG_PATH = os.path.join(_LOG_DIR, "helper_fault.log")
    try:
        os.makedirs(_LOG_DIR, exist_ok=True)
    except Exception:
        _FAULT_LOG_PATH = os.path.join(os.environ.get("TEMP") or os.path.expanduser("~"), "dsd_helper_fault.log")
    _FAULT_FILE = open(_FAULT_LOG_PATH, "a", buffering=1, encoding="utf-8", errors="replace")
    _FAULT_FILE.write("\n==== helper start pid=%d %s ====\n" % (os.getpid(), time.strftime("%Y-%m-%d %H:%M:%S")))
    faulthandler.enable(file=_FAULT_FILE, all_threads=True)
    _FAULT_OK = True
except Exception:
    _FAULT_OK = False
    _FAULT_FILE = None
    _FAULT_LOG_PATH = ""

# stderr 同时留一份到 fault log（lib/native.js 只截最后 2048 字节，崩溃 traceback 可能被挤掉）
_orig_stderr = sys.stderr


def _fault_tee(text):
    if _FAULT_FILE is not None:
        try:
            _FAULT_FILE.write(text)
        except Exception:
            pass


class _Tee:
    def __init__(self, inner):
        self._inner = inner

    def write(self, s):
        _fault_tee(s)
        try:
            return self._inner.write(s)
        except Exception:
            return 0

    def flush(self):
        try:
            self._inner.flush()
        except Exception:
            pass

    def __getattr__(self, name):
        return getattr(self._inner, name)


try:
    sys.stderr = _Tee(_orig_stderr)
except Exception:
    pass

# ---------------------------------------------------------------------------
# DPI awareness: work in physical pixels everywhere (logical == physical).
# ---------------------------------------------------------------------------
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)  # PER_MONITOR_AWARE
except Exception:
    try:
        ctypes.windll.user32.SetProcessDPIAware()
    except Exception:
        pass

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
except Exception:
    pass

from PIL import Image, ImageDraw, ImageFont, ImageFilter  # noqa: E402

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
shell32 = ctypes.WinDLL("shell32", use_last_error=True)
dwmapi = ctypes.WinDLL("dwmapi", use_last_error=True)
ole32 = ctypes.WinDLL("ole32", use_last_error=True)

LRESULT = ctypes.c_ssize_t
ULONG_PTR = ctypes.c_size_t
WNDENUMPROC = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)

# ---- user32 signatures (64-bit safe) ----
user32.GetForegroundWindow.restype = wt.HWND
user32.GetForegroundWindow.argtypes = []
user32.GetWindowThreadProcessId.argtypes = [wt.HWND, ctypes.POINTER(wt.DWORD)]
user32.GetWindowThreadProcessId.restype = wt.DWORD
user32.GetWindowTextLengthW.argtypes = [wt.HWND]
user32.GetWindowTextLengthW.restype = ctypes.c_int
user32.GetWindowTextW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
user32.GetWindowTextW.restype = ctypes.c_int
user32.GetClassNameW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
user32.GetClassNameW.restype = ctypes.c_int
user32.IsWindowVisible.argtypes = [wt.HWND]
user32.IsWindow.argtypes = [wt.HWND]
user32.IsIconic.argtypes = [wt.HWND]
user32.IsZoomed.argtypes = [wt.HWND]
user32.ShowWindow.argtypes = [wt.HWND, ctypes.c_int]
user32.SetForegroundWindow.argtypes = [wt.HWND]
user32.BringWindowToTop.argtypes = [wt.HWND]
user32.SetFocus.argtypes = [wt.HWND]
user32.PostMessageW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]
user32.SendMessageTimeoutW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM, wt.UINT, wt.UINT, ctypes.POINTER(ctypes.c_size_t)]
user32.GetWindowLongW.argtypes = [wt.HWND, ctypes.c_int]
user32.GetWindowLongW.restype = ctypes.c_long
user32.GetWindowRect.argtypes = [wt.HWND, ctypes.POINTER(wt.RECT)]
user32.SetWindowPos.argtypes = [wt.HWND, wt.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.UINT]
user32.GetCursorPos.argtypes = [ctypes.POINTER(wt.POINT)]
user32.SetCursorPos.argtypes = [ctypes.c_int, ctypes.c_int]
user32.GetSystemMetrics.argtypes = [ctypes.c_int]
user32.SystemParametersInfoW.argtypes = [wt.UINT, wt.UINT, ctypes.c_void_p, wt.UINT]
user32.WindowFromPoint.restype = wt.HWND
user32.WindowFromPoint.argtypes = [wt.POINT]
user32.FindWindowExW.argtypes = [wt.HWND, wt.HWND, wt.LPCWSTR, wt.LPCWSTR]
user32.FindWindowExW.restype = wt.HWND
user32.GetWindow.argtypes = [wt.HWND, wt.UINT]
user32.GetWindow.restype = wt.HWND
gdi32.SetStretchBltMode.argtypes = [wt.HDC, ctypes.c_int]
user32.GetAncestor.argtypes = [wt.HWND, wt.UINT]
user32.GetAncestor.restype = wt.HWND
user32.AttachThreadInput.argtypes = [wt.DWORD, wt.DWORD, wt.BOOL]
user32.GetWindowThreadProcessId.restype = wt.DWORD
user32.OpenClipboard.argtypes = [wt.HWND]
user32.CloseClipboard.argtypes = []
user32.EmptyClipboard.argtypes = []
user32.GetClipboardSequenceNumber.argtypes = []
user32.GetClipboardSequenceNumber.restype = wt.DWORD
user32.CountClipboardFormats.argtypes = []
user32.GetClipboardData.argtypes = [wt.UINT]
user32.GetClipboardData.restype = wt.HANDLE
user32.SetClipboardData.argtypes = [wt.UINT, wt.HANDLE]
user32.SetClipboardData.restype = wt.HANDLE
user32.IsClipboardFormatAvailable.argtypes = [wt.UINT]
user32.GetDC.argtypes = [wt.HWND]
user32.GetDC.restype = wt.HDC
user32.ReleaseDC.argtypes = [wt.HWND, wt.HDC]
user32.GetWindowDC.argtypes = [wt.HWND]
user32.GetWindowDC.restype = wt.HDC
user32.PrintWindow.argtypes = [wt.HWND, wt.HDC, wt.UINT]
user32.keybd_event.argtypes = [wt.BYTE, wt.BYTE, wt.DWORD, ULONG_PTR]
user32.MapVirtualKeyW.argtypes = [wt.UINT, wt.UINT]
user32.MapVirtualKeyW.restype = wt.UINT
user32.VkKeyScanW.argtypes = [wt.WCHAR]
user32.VkKeyScanW.restype = ctypes.c_short

kernel32.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
kernel32.OpenProcess.restype = wt.HANDLE
kernel32.CloseHandle.argtypes = [wt.HANDLE]
kernel32.QueryFullProcessImageNameW.argtypes = [wt.HANDLE, wt.DWORD, wt.LPWSTR, ctypes.POINTER(wt.DWORD)]
kernel32.GlobalAlloc.argtypes = [wt.UINT, ctypes.c_size_t]
kernel32.GlobalAlloc.restype = wt.HGLOBAL
kernel32.GlobalLock.argtypes = [wt.HGLOBAL]
kernel32.GlobalLock.restype = ctypes.c_void_p
kernel32.GlobalUnlock.argtypes = [wt.HGLOBAL]
kernel32.GlobalFree.argtypes = [wt.HGLOBAL]
kernel32.GlobalFree.restype = wt.HGLOBAL
kernel32.GlobalSize.argtypes = [wt.HGLOBAL]
kernel32.GlobalSize.restype = ctypes.c_size_t
kernel32.GetModuleHandleW.argtypes = [wt.LPCWSTR]
kernel32.GetModuleHandleW.restype = wt.HMODULE
kernel32.GetCurrentThreadId.restype = wt.DWORD
kernel32.GetTickCount.restype = wt.DWORD

gdi32.CreateCompatibleDC.argtypes = [wt.HDC]
gdi32.CreateCompatibleDC.restype = wt.HDC
gdi32.CreateCompatibleBitmap.argtypes = [wt.HDC, ctypes.c_int, ctypes.c_int]
gdi32.CreateCompatibleBitmap.restype = wt.HBITMAP
gdi32.SelectObject.argtypes = [wt.HDC, wt.HGDIOBJ]
gdi32.SelectObject.restype = wt.HGDIOBJ
gdi32.BitBlt.argtypes = [wt.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.HDC, ctypes.c_int, ctypes.c_int, wt.DWORD]
gdi32.StretchBlt.argtypes = [wt.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.DWORD]
gdi32.GetDIBits.argtypes = [wt.HDC, wt.HBITMAP, wt.UINT, wt.UINT, ctypes.c_void_p, ctypes.c_void_p, wt.UINT]
gdi32.DeleteObject.argtypes = [wt.HGDIOBJ]
gdi32.DeleteDC.argtypes = [wt.HDC]

shell32.ShellExecuteW.argtypes = [wt.HWND, wt.LPCWSTR, wt.LPCWSTR, wt.LPCWSTR, wt.LPCWSTR, ctypes.c_int]
shell32.ShellExecuteW.restype = wt.HINSTANCE

dwmapi.DwmGetWindowAttribute.argtypes = [wt.HWND, wt.DWORD, ctypes.c_void_p, wt.DWORD]
dwmapi.DwmGetWindowAttribute.restype = ctypes.c_long

SRCCOPY = 0x00CC0020
SRCCOPY_CAPTURE = 0x00CC0020 | 0x40000000  # CAPTUREBLT
DIB_RGB_COLORS = 0

# ---------------------------------------------------------------------------
# Output / events
# ---------------------------------------------------------------------------
_out_lock = threading.Lock()


def _write(obj):
    line = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    with _out_lock:
        try:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()
        except Exception:
            pass


def emit_response(rid, obj):
    if rid is not None:
        # 同一 id 只应答一次：重复响应会让上层「请求-应答」错位（后续请求永远收不到自己 id 的回复）
        if not _mark_responded(rid):
            return
        obj = dict(obj)
        obj["id"] = rid
    _write(obj)


def emit_event(obj):
    _write(obj)


def log_err(msg):
    try:
        sys.stderr.write(str(msg) + "\n")
        sys.stderr.flush()
    except Exception:
        pass


def now_ms():
    return int(time.time() * 1000)


# ---------------------------------------------------------------------------
# Process / app name helpers
# ---------------------------------------------------------------------------
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

EXE_NAME_CN = {
    "explorer": "文件资源管理器",
    "notepad": "记事本",
    "notepad++": "Notepad++",
    "calc": "计算器",
    "calculatorapp": "计算器",
    "calculator": "计算器",
    "systemsettings": "设置",
    "msedge": "Microsoft Edge",
    "chrome": "Google Chrome",
    "firefox": "Mozilla Firefox",
    "cmd": "命令提示符",
    "windowsterminal": "终端",
    "wt": "终端",
    "powershell": "Windows PowerShell",
    "pwsh": "PowerShell",
    "mspaint": "画图",
    "taskmgr": "任务管理器",
    "control": "控制面板",
    "snippingtool": "截图工具",
    "code": "Visual Studio Code",
    "wechat": "微信",
    "weixin": "微信",
    "qq": "QQ",
    "dingtalk": "钉钉",
    "feishu": "飞书",
    "lark": "飞书",
    "wps": "WPS Office",
    "winword": "Microsoft Word",
    "excel": "Microsoft Excel",
    "powerpnt": "Microsoft PowerPoint",
    "vlc": "VLC media player",
    "electron": "Electron",
}

ALIASES = {
    "记事本": "notepad", "便签": "notepad", "notepad": "notepad",
    "计算器": "calc", "calculator": "calc", "calc": "calc",
    "设置": "systemsettings", "系统设置": "systemsettings", "settings": "systemsettings",
    "文件资源管理器": "explorer", "资源管理器": "explorer", "此电脑": "explorer", "explorer": "explorer",
    "浏览器": "msedge", "edge": "msedge", "microsoft edge": "msedge", "msedge": "msedge",
    "chrome": "chrome", "谷歌浏览器": "chrome", "google chrome": "chrome",
    "firefox": "firefox", "火狐": "firefox",
    "终端": "wt", "terminal": "wt", "windows terminal": "wt",
    "命令提示符": "cmd", "cmd": "cmd", "命令提示符窗口": "cmd",
    "powershell": "powershell",
    "画图": "mspaint", "mspaint": "mspaint", "paint": "mspaint",
    "任务管理器": "taskmgr", "task manager": "taskmgr",
    "控制面板": "control", "control panel": "control",
    "截图工具": "snippingtool", "snipping tool": "snippingtool",
    "记事本应用": "notepad",
    "微信": "wechat", "weixin": "wechat", "wechat": "wechat",
    "qq": "qq", "钉钉": "dingtalk", "飞书": "feishu",
    "vscode": "code", "vs code": "code", "visual studio code": "code", "code": "code",
}
for _cn, _en in list(ALIASES.items()):
    if _en in EXE_NAME_CN:
        ALIASES.setdefault(_en, _en)

_proc_cache = {}
_proc_cache_lock = threading.Lock()


def _file_description(path, base):
    """Best-effort localized FileDescription via version.dll (cached)."""
    key = path.lower()
    with _proc_cache_lock:
        hit = _proc_cache.get(key)
        if hit is not None:
            return hit
    desc = ""
    try:
        ver = ctypes.WinDLL("version", use_last_error=True)
        ver.GetFileVersionInfoSizeW.argtypes = [wt.LPCWSTR, ctypes.POINTER(wt.DWORD)]
        ver.GetFileVersionInfoSizeW.restype = wt.DWORD
        ver.GetFileVersionInfoW.argtypes = [wt.LPCWSTR, wt.DWORD, wt.DWORD, ctypes.c_void_p]
        ver.GetFileVersionInfoW.restype = wt.BOOL
        ver.VerQueryValueW.argtypes = [ctypes.c_void_p, wt.LPCWSTR, ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(wt.UINT)]
        ver.VerQueryValueW.restype = wt.BOOL
        dummy = wt.DWORD(0)
        size = ver.GetFileVersionInfoSizeW(path, ctypes.byref(dummy))
        if size:
            buf = ctypes.create_string_buffer(size)
            if ver.GetFileVersionInfoW(path, 0, size, buf):
                langs = []
                # try common translations first, then let VerQueryValue resolve
                for lang in (0x0804, 0x0409, 0x0000):
                    ptr = ctypes.c_void_p()
                    n = wt.UINT(0)
                    sub = r"\StringFileInfo\%04x04b0\FileDescription" % lang
                    if ver.VerQueryValueW(buf, sub, ctypes.byref(ptr), ctypes.byref(n)) and n.value and ptr.value:
                        s = ctypes.wstring_at(ptr.value)
                        if s.strip():
                            desc = s.strip()
                            break
    except Exception:
        desc = ""
    with _proc_cache_lock:
        _proc_cache[key] = desc
    return desc


def proc_bundle(pid):
    """Return (exe_base_lower, exe_path, display_name) for pid."""
    h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
    if not h:
        return ("", "", "")
    try:
        buf = ctypes.create_unicode_buffer(1024)
        n = wt.DWORD(1024)
        if not kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(n)):
            return ("", "", "")
        path = buf.value
        base = os.path.splitext(os.path.basename(path))[0]
        low = base.lower()
        desc = _file_description(path, base)
        name = EXE_NAME_CN.get(low) or desc or base
        return (low, path, name)
    finally:
        kernel32.CloseHandle(h)


def front_info():
    hwnd = user32.GetForegroundWindow()
    if not hwnd:
        return {"pid": -1, "name": "", "bundle": ""}, 0
    pid = wt.DWORD(0)
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    bundle, _p, name = proc_bundle(pid.value)
    if bundle == "applicationframehost":
        # UWP 窗口宿主：前台实际是 ApplicationFrameHost，真正的应用进程是子 CoreWindow
        try:
            child = user32.FindWindowExW(hwnd, None, "Windows.UI.Core.CoreWindow", None)
            if child:
                cpid = wt.DWORD(0)
                user32.GetWindowThreadProcessId(child, ctypes.byref(cpid))
                cb2, _p2, cn = proc_bundle(cpid.value)
                if cb2:
                    bundle, name = cb2, cn
        except Exception:
            pass
    return {"pid": int(pid.value), "name": name, "bundle": bundle}, hwnd


# ---------------------------------------------------------------------------
# Window enumeration
# ---------------------------------------------------------------------------
def _win_title(hwnd):
    n = user32.GetWindowTextLengthW(hwnd)
    if n <= 0:
        return ""
    buf = ctypes.create_unicode_buffer(n + 2)
    user32.GetWindowTextW(hwnd, buf, n + 1)
    return buf.value or ""


def _win_class(hwnd):
    buf = ctypes.create_unicode_buffer(256)
    user32.GetClassNameW(hwnd, buf, 255)
    return buf.value or ""


def _is_cloaked(hwnd):
    try:
        cloaked = wt.DWORD(0)
        hr = dwmapi.DwmGetWindowAttribute(hwnd, 14, ctypes.byref(cloaked), ctypes.sizeof(cloaked))
        return hr == 0 and cloaked.value != 0
    except Exception:
        return False


def _win_rect(hwnd):
    r = wt.RECT()
    hr = dwmapi.DwmGetWindowAttribute(hwnd, 9, ctypes.byref(r), ctypes.sizeof(r))  # EXTENDED_FRAME_BOUNDS
    if hr != 0:
        if not user32.GetWindowRect(hwnd, ctypes.byref(r)):
            return (0, 0, 0, 0)
    return (r.left, r.top, r.right - r.left, r.bottom - r.top)


def primary_size():
    return (max(1, user32.GetSystemMetrics(0)), max(1, user32.GetSystemMetrics(1)))


SHELL_CLASSES = {
    "progman", "workerw", "shell_traywnd", "shell_secondarytraywnd", "windows.ui.core.corewindow",
    "applicationmanager_desktopwindow", "foregroundstaging", "multitaskingviewframe",
    "xamlexplorer", "startmenuexperiencehost", "searchhost", "searchapp", "usernamelesswindow",
    "tasklistthumbnailwnd", "windows.internal.shell.inputapp", "notifyiconoverflowwindow",
}
SKIP_BASES = {"textinputhost", "searchhost", "searchapp", "startmenuexperiencehost", "shellexperiencehost", "lockapp", "dwminit"}


def _own_pid_set():
    s = {os.getpid(), os.getppid()}
    return s


def _collect_windows(include_minimized=False, exclude_pid=-1, exclude_owners=None, limit=64):
    """Normal top-level windows (visible, not cloaked, reasonable size), excluding own Electron windows."""
    own = _own_pid_set()
    if exclude_pid and exclude_pid > 0:
        own.add(int(exclude_pid))
    ex_owners = set((o or "").strip().lower() for o in (exclude_owners or []) if o)
    out = []
    processes = {}

    def lookup(pid):
        # Reuse process metadata only for this enumeration. PIDs can be recycled.
        if pid not in processes:
            processes[pid] = proc_bundle(pid)
        return processes[pid]

    def cb(hwnd, lparam):
        if len(out) >= limit:
            return False
        try:
            if not user32.IsWindowVisible(hwnd):
                return True
            if _is_cloaked(hwnd):
                return True
            style = user32.GetWindowLongW(hwnd, -16) & 0xFFFFFFFF
            exstyle = user32.GetWindowLongW(hwnd, -20) & 0xFFFFFFFF
            if (style & 0x40000000):  # WS_CHILD
                return True
            if exstyle & 0x00000080:  # WS_EX_TOOLWINDOW
                return True
            cls = _win_class(hwnd).lower()
            if cls in SHELL_CLASSES:
                return True
            pid = wt.DWORD(0)
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            if pid.value in own:
                return True
            bundle, _path, name = lookup(pid.value)
            if not bundle or bundle in SKIP_BASES:
                return True
            if bundle in ex_owners or name.lower() in ex_owners:
                return True
            if bundle == "applicationframehost":
                # UWP window host: attribute to the hosted CoreWindow process when possible
                try:
                    child = user32.FindWindowExW(hwnd, None, "Windows.UI.Core.CoreWindow", None)
                    if child:
                        cpid = wt.DWORD(0)
                        user32.GetWindowThreadProcessId(child, ctypes.byref(cpid))
                        cb2, _p2, cn = lookup(cpid.value)
                        if cb2:
                            bundle, name = cb2, cn
                except Exception:
                    pass
            title = _win_title(hwnd)
            if cls == "applicationframewindow" and not title:
                return True
            minimized = bool(user32.IsIconic(hwnd))
            if minimized and not include_minimized:
                return True
            x, y, w, h = _win_rect_full(hwnd, minimized)
            if w < 60 or h < 40:
                return True
            out.append({
                "id": int(hwnd), "pid": int(pid.value), "app": name, "bundle": bundle,
                "title": title, "x": x, "y": y, "w": w, "h": h, "minimized": minimized,
            })
        except Exception:
            pass
        return True

    user32.EnumWindows(WNDENUMPROC(cb), 0)
    return out


def _norm_rect(x, y, w, h, sw=None, sh=None):
    if sw is None:
        sw, sh = primary_size()
    return {
        "x": int(round(x / sw * 1000)), "y": int(round(y / sh * 1000)),
        "w": int(round(w / sw * 1000)), "h": int(round(h / sh * 1000)),
    }


class WINDOWPLACEMENT(ctypes.Structure):
    _fields_ = [("length", wt.UINT), ("flags", wt.UINT), ("showCmd", wt.UINT),
                ("ptMinPosition", wt.POINT), ("ptMaxPosition", wt.POINT), ("rcNormalPosition", wt.RECT)]


user32.GetWindowPlacement.argtypes = [wt.HWND, ctypes.POINTER(WINDOWPLACEMENT)]
user32.GetWindowPlacement.restype = wt.BOOL


def _win_rect_full(hwnd, minimized=False):
    x, y, w, h = _win_rect(hwnd)
    if minimized:
        try:
            wp = WINDOWPLACEMENT()
            wp.length = ctypes.sizeof(WINDOWPLACEMENT)
            if user32.GetWindowPlacement(hwnd, ctypes.byref(wp)):
                r = wp.rcNormalPosition
                rw, rh = r.right - r.left, r.bottom - r.top
                if rw > 60 and rh > 40:
                    return (r.left, r.top, rw, rh)
        except Exception:
            pass
    return (x, y, w, h)


def _norm_frame_rect(x, y, w, h):
    """Normalized rect relative to primary screen (like mac CGWindow/display bounds)."""
    return _norm_rect(x, y, w, h)


def _is_uwp_hosted(hwnd):
    try:
        return (_win_class(hwnd) or "").lower() == "applicationframewindow"
    except Exception:
        return False


def _win_group_key(w):
    """同一 App 的窗口分组键。UWP 应用（计算器/设置/照片…）的顶层窗口都寄宿在同一个
    ApplicationFrameHost 进程里（同一个 pid），按 pid 分组会把它们当成同一个 App
    （dock quit 计算器 会误匹配成设置并连带关掉设置，还 taskkill 宿主进程）；
    _collect_windows 已把 UWP 窗口按子 CoreWindow 归因到真实应用（bundle），按 bundle 分组即可。"""
    b = (w.get("bundle") or "").strip().lower()
    if b and b != "applicationframehost":
        return ("b", b)
    return ("p", w.get("pid"))


def _running_from_windows(wins, front_pid, limit=60, front_bundle=""):
    running = []
    groups = {}
    order = []
    fb = (front_bundle or "").strip().lower()
    for w in wins:
        k = _win_group_key(w)
        if k not in groups:
            groups[k] = []
            order.append(k)
        groups[k].append(w)
    for k in order:
        ws = groups[k]
        w0 = ws[0]
        if fb:
            active = (w0.get("bundle") or "").strip().lower() == fb
        else:
            active = w0["pid"] == front_pid
        has_win = any((not ww["minimized"]) for ww in ws)
        running.append({
            "pid": w0["pid"], "name": w0["app"], "bundle": w0["bundle"],
            "active": active, "hidden": False, "hasWin": has_win,
        })
        if len(running) >= limit:
            break
    return running


# ---------------------------------------------------------------------------
# App discovery (Start Menu .lnk) + launching
# ---------------------------------------------------------------------------
_installed_cache = None
_installed_lock = threading.Lock()
BUILTIN_INSTALLED = [
    ("文件资源管理器", "explorer", "explorer.exe"),
    ("记事本", "notepad", "notepad.exe"),
    ("计算器", "calc", "calc.exe"),
    ("设置", "settings", "ms-settings:"),
    ("Microsoft Edge", "msedge", "msedge.exe"),
    ("命令提示符", "cmd", "cmd.exe"),
    ("任务管理器", "taskmgr", "taskmgr.exe"),
    ("控制面板", "control", "control.exe"),
    ("画图", "paint", "mspaint.exe"),
    ("截图工具", "snip", "snippingtool.exe"),
    ("终端", "wt", "wt.exe"),
]
_SKIP_LNK_WORDS = ("uninstall", "卸载", "readme", "帮助", "help", "website", "manual", "license", "许可", "release notes", "更新日志")


def _shell_create_shortcut():
    try:
        import comtypes.client
        shell = comtypes.client.CreateObject("WScript.Shell")
        return shell
    except Exception:
        return None


def _scan_lnk_dir(root, shell, out, seen):
    try:
        for dirpath, _dirs, files in os.walk(root):
            for f in files:
                if not f.lower().endswith(".lnk"):
                    continue
                name = os.path.splitext(f)[0].strip()
                low = name.lower()
                if not name or any(k in low for k in _SKIP_LNK_WORDS):
                    continue
                full = os.path.join(dirpath, f)
                target = ""
                desc = ""
                if shell is not None:
                    try:
                        sc = shell.CreateShortcut(full)
                        try:
                            target = (sc.TargetPath or "").strip()
                            desc = (sc.Description or "").strip()
                        except Exception:
                            # comtypes 没有 WshShortcut 类型库时返回裸 IDispatch，用动态分发读属性
                            import comtypes.client.dynamic as _cdyn
                            dsc = _cdyn.Dispatch(sc)
                            target = (dsc.TargetPath or "").strip()
                            desc = (dsc.Description or "").strip()
                    except Exception:
                        target = ""
                tl = target.lower()
                if tl.endswith((".chm", ".txt", ".pdf", ".html", ".htm", ".url", ".msc")):
                    continue
                if "uninstall" in tl or "unins" in os.path.basename(tl):
                    continue
                key = name.lower()
                if key in seen:
                    continue
                seen.add(key)
                bundle = os.path.splitext(os.path.basename(target))[0].lower() if target else ""
                out.append({"name": name, "alias": os.path.splitext(os.path.basename(f))[0], "bundle": bundle, "path": full, "target": target})
    except Exception:
        pass


def installed_apps():
    global _installed_cache
    with _installed_lock:
        if _installed_cache is not None:
            return _installed_cache
        out = []
        seen = set()
        shell = _shell_create_shortcut()
        roots = []
        for env in ("ProgramData", "APPDATA"):
            base = os.environ.get(env)
            if base:
                roots.append(os.path.join(base, "Microsoft", "Windows", "Start Menu", "Programs"))
        for r in roots:
            if os.path.isdir(r):
                _scan_lnk_dir(r, shell, out, seen)
        # built-in essentials (always present at the front of the list for hotwords / agent)
        front = []
        for name, alias, target in BUILTIN_INSTALLED:
            low = name.lower()
            if low in seen or alias in seen:
                continue
            seen.add(low)
            seen.add(alias)
            front.append({"name": name, "alias": alias, "bundle": alias, "path": "", "target": target})
        out.sort(key=lambda a: a["name"].lower())
        _installed_cache = front + out
        return _installed_cache


_ALIAS_PATTERNS = tuple(
    (k, v, None if re.search(r"[\u4e00-\u9fff]", k) else
     re.compile(r"(?<![a-z0-9])" + re.escape(k) + r"(?![a-z0-9])"))
    for k, v in ALIASES.items()
)


def _query_variants(q):
    """把用户/模型写的 App 名归一成候选查询词（原词 + 别名）。

    注意：别名表里很多是短英文词（如 code / qq / wt），只能在查询里作为「完整单词」出现时
    才扩展，否则 "OpenCode" 里含 "code" 会命中别名 code，进而匹配到
    "Flash 8 Video Encoder"（encoder 里也有 code 子串）。中文别名按子串扩展（中文没有空格分词）。
    """
    q = (q or "").strip().strip('"“”\'')
    if not q:
        return []
    low = q.lower().strip()
    # 容忍模型把动词带进 App 名里（如 "打开微信" / "启动 记事本"）
    for verb in ("打开", "启动", "运行", "切换至", "切换到", "切到", "open "):
        if low.startswith(verb) and len(low) > len(verb):
            low = low[len(verb):].strip()
            break
    vs = [low]
    if low in ALIASES:
        a = ALIASES[low]
        if a not in vs:
            vs.append(a)
    for k, v, pattern in _ALIAS_PATTERNS:
        if k == low or v in vs:
            continue
        matches = k in low if pattern is None else pattern.search(low)
        if matches:
            vs.append(v)
    return vs


def _tokens(s):
    return re.findall(r"[a-z0-9]+|[\u4e00-\u9fff]+", (s or "").lower())


def _score_one(q, text):
    """查询词与一个名字的匹配分（0 不匹配，100 完全相等）。ASCII 按整词/词元比较，
    避免 "code" 命中 "encoder" 这类子串误配；中文按子串匹配。"""
    if not q or not text:
        return 0
    q = q.strip().lower()
    t = str(text).strip().lower()
    if not q or not t:
        return 0
    qc, tc = q.replace(" ", ""), t.replace(" ", "")
    if q == t or qc == tc:
        return 100
    if re.search(r"[\u4e00-\u9fff]", q):
        if q in t:
            return 75 if t.startswith(q) else 65
        return 0
    qt, tt = _tokens(q), _tokens(t)
    if not qt or not tt:
        return 0
    if set(qt) <= set(tt):
        return 88 if len(qt) > 1 else 82
    if set(tt) <= set(qt):
        return 76
    return 0


def _score_names(qs, names):
    best = 0
    for q in qs:
        for nm in names:
            s = _score_one(q, nm)
            if s > best:
                best = s
    return best


def _app_names(a):
    names = []
    for k in ("name", "alias", "bundle"):
        v = (a.get(k) or "").strip().lower()
        if v and v not in names:
            names.append(v)
    tgt = (a.get("target") or "").strip()
    if tgt:
        base = os.path.splitext(os.path.basename(tgt.replace("\\", "/")))[0].lower()
        if base and base not in names:
            names.append(base)
    return names


_installed_index = None


def _indexed_apps():
    """Index the same immutable snapshot that installed_apps() uses for sysinfo."""
    global _installed_index
    apps = installed_apps()
    with _installed_lock:
        if _installed_index is None or _installed_index[0] is not apps:
            names = [_app_names(a) for a in apps]
            exact = {}
            for i, variants in enumerate(names):
                rank = (len(apps[i].get("name") or ""), i)
                for value in variants:
                    key = value.strip().replace(" ", "")
                    if key and (key not in exact or rank < exact[key]):
                        exact[key] = rank
            _installed_index = apps, names, exact
        return _installed_index


def _resolve_installed(name, qs=None):
    """Preserve the original score, shortest-name and stable-order tie breakers."""
    qs = _query_variants(name) if qs is None else qs
    if not qs:
        return None, 0
    apps, names, exact = _indexed_apps()
    hits = [exact.get(q.strip().replace(" ", "")) for q in qs]
    match = min((rank for rank in hits if rank is not None), default=None)
    if match is not None:
        return apps[match[1]], 100
    best = None
    best_key = None
    for idx, a in enumerate(apps):
        sc = _score_names(qs, names[idx])
        if not sc:
            continue
        key = (-sc, len(a.get("name") or ""), idx)
        if best_key is None or key < best_key:
            best, best_key = a, key
    return best, (-best_key[0] if best_key else 0)


def _match_running_app(query, wins=None):
    qs = _query_variants(query)
    if not qs:
        return None
    if wins is None:
        wins = _collect_windows(include_minimized=True, exclude_pid=-1, exclude_owners=["Electron", "DSDiveX"])
    by_pid = {}
    for w in wins:
        by_pid.setdefault(_win_group_key(w), []).append(w)
    # exact / contains on app name, bundle, title
    best = None
    for _key, ws in by_pid.items():
        if _key[0] == "b" and _key[1] == "applicationframehost":
            continue  # 未归因的 UWP 宿主框（CoreWindow 尚未就绪），不当作可匹配的 App
        app = ws[0]["app"]
        bundle = ws[0]["bundle"]
        title = " ".join(w["title"] for w in ws)
        ac = (app or "").strip().lower()
        bc = (bundle or "").strip().lower()
        tc = title.strip().lower()
        sc = _score_names(qs, [ac, bc])
        if not sc and tc:
            # 标题兜底：中文子串 / 英文整词
            for q in qs:
                if _score_one(q, tc):
                    sc = 40
                    break
        if sc and (best is None or sc > best[0]):
            best = (sc, ws[0]["pid"], ws)
    if best:
        return {"pid": best[1], "windows": best[2], "name": best[2][0]["app"], "bundle": best[2][0]["bundle"]}
    return None


def _launch_target(target):
    if not target:
        return False
    try:
        if target.lower().startswith(("ms-settings:", "shell:")):
            os.startfile(target)  # noqa
            return True
        if os.path.exists(target):
            os.startfile(target)  # noqa
            return True
        # bare exe name / command on PATH
        subprocess.Popen([target], close_fds=True,
                         creationflags=getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0))
        return True
    except Exception:
        try:
            r = shell32.ShellExecuteW(None, "open", target, None, None, 1)
            return int(r) > 32
        except Exception:
            return False


def _wait_for_new_window(query, pid_hint=None, timeout=4.0):
    qs = _query_variants(query)
    t0 = time.time()
    while time.time() - t0 < timeout:
        wins = _collect_windows(include_minimized=True, exclude_pid=-1, exclude_owners=["Electron", "DSDiveX"])
        if pid_hint:
            for w in wins:
                if w["pid"] == pid_hint:
                    return w
        for w in wins:
            # UWP 刚启动时先出现 ApplicationFrameHost 的宿主框，CoreWindow 子窗口稍后才就绪：
            # 此时窗口还没归因到真实应用（bundle=applicationframehost），先跳过、等下一轮再匹配
            if (w.get("bundle") or "").lower() == "applicationframehost":
                continue
            if _score_names(qs, [w["app"], w["bundle"], w["title"] or ""]):
                return w
        time.sleep(0.12)
    return None


def force_foreground(hwnd, pid=None):
    try:
        if user32.IsIconic(hwnd):
            user32.ShowWindow(hwnd, 9)  # SW_RESTORE
        fg = user32.GetForegroundWindow()
        if fg == hwnd:
            return True
        # alt-key tap unlocks SetForegroundWindow for background processes
        user32.keybd_event(0x12, 0, 0, 0)
        user32.keybd_event(0x12, 0, 2, 0)
        cur_tid = kernel32.GetCurrentThreadId()
        fg_tid = user32.GetWindowThreadProcessId(fg, None) if fg else 0
        tgt_tid = user32.GetWindowThreadProcessId(hwnd, None)
        attached = []
        for tid in (fg_tid, tgt_tid):
            if tid and tid != cur_tid and tid not in attached:
                if user32.AttachThreadInput(cur_tid, tid, True):
                    attached.append(tid)
        try:
            user32.BringWindowToTop(hwnd)
            user32.ShowWindow(hwnd, 5)  # SW_SHOW
            user32.SetForegroundWindow(hwnd)
            user32.SetFocus(hwnd)
        finally:
            for tid in attached:
                user32.AttachThreadInput(cur_tid, tid, False)
        time.sleep(0.08)
        fg2 = user32.GetForegroundWindow()
        if fg2 == hwnd:
            return True
        if pid:
            fpid = wt.DWORD(0)
            user32.GetWindowThreadProcessId(fg2, ctypes.byref(fpid))
            if fpid.value == pid:
                return True
        return False
    except Exception:
        return False


# ---------------------------------------------------------------------------
# Mouse / keyboard input (SendInput)
# ---------------------------------------------------------------------------
class MOUSEINPUT(ctypes.Structure):
    _fields_ = [("dx", wt.LONG), ("dy", wt.LONG), ("mouseData", wt.DWORD), ("dwFlags", wt.DWORD),
                ("time", wt.DWORD), ("dwExtraInfo", ULONG_PTR)]


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [("wVk", wt.WORD), ("wScan", wt.WORD), ("dwFlags", wt.DWORD), ("time", wt.DWORD),
                ("dwExtraInfo", ULONG_PTR)]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [("uMsg", wt.DWORD), ("wParamL", wt.WORD), ("wParamH", wt.WORD)]


class INPUTUNION(ctypes.Union):
    _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT), ("hi", HARDWAREINPUT)]


class INPUT(ctypes.Structure):
    _fields_ = [("type", wt.DWORD), ("u", INPUTUNION)]


user32.SendInput.argtypes = [wt.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
user32.SendInput.restype = wt.UINT

INPUT_MOUSE = 0
INPUT_KEYBOARD = 1
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_UNICODE = 0x0004
KEYEVENTF_EXTENDEDKEY = 0x0001
MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_WHEEL = 0x0800
MOUSEEVENTF_ABSOLUTE = 0x8000


def _send_inputs(arr):
    if not arr:
        return 0
    n = len(arr)
    buf = (INPUT * n)(*arr)
    return int(user32.SendInput(n, buf, ctypes.sizeof(INPUT)))


def _mouse_input(flags, dx=0, dy=0, data=0):
    inp = INPUT()
    inp.type = INPUT_MOUSE
    inp.u.mi = MOUSEINPUT(dx, dy, data & 0xFFFFFFFF, flags, 0, 0)
    return inp


def _key_input(vk=0, scan=0, flags=0):
    inp = INPUT()
    inp.type = INPUT_KEYBOARD
    inp.u.ki = KEYBDINPUT(vk, scan, flags, 0, 0)
    return inp


def _is_vmware_info(front, hwnd):
    """Whether a foreground snapshot belongs to the host VMware console."""
    base = str((front or {}).get("bundle") or "").lower()
    cls = (_win_class(hwnd) or "").lower() if hwnd else ""
    return base in ("vmware", "vmware-vmx") or cls in ("vmuiframe", "mksembedded")


def _is_vmware_foreground():
    front, hwnd = front_info()
    return _is_vmware_info(front, hwnd)


def _is_vmware_console_point(x, y):
    """True only when the host point lies inside VMware's guest-console child."""
    try:
        hwnd = user32.WindowFromPoint(wt.POINT(int(round(x)), int(round(y))))
        seen = set()
        for _ in range(10):
            if not hwnd or hwnd in seen:
                break
            cls = (_win_class(hwnd) or "").lower()
            if cls == "mksembedded":
                return True
            if cls == "vmuiframe":
                return False
            seen.add(hwnd)
            hwnd = user32.GetAncestor(hwnd, 1)  # GA_PARENT
    except Exception:
        pass
    return False


def _ensure_vm_input_grab(x=None, y=None):
    """Send VMware's Ctrl+G grab chord when the cursor is over the guest console."""
    if x is None or y is None:
        cur = wt.POINT()
        if not user32.GetCursorPos(ctypes.byref(cur)):
            return False
        x, y = cur.x, cur.y
    if not _is_vmware_console_point(x, y):
        return False
    return bool(_tap_key(ord("G"), [0x11]))


def _mouse_move_to(x, y, steps=4, step_ms=18):
    """Move with real SendInput events so VMware forwards motion into the guest.

    SetCursorPos alone teleports the host pointer without generating the motion
    stream that a grabbed VMware console consumes. Absolute SendInput events
    work for ordinary host windows and also wake VMware's pointer integration.
    """
    sw, sh = primary_size()
    x = max(0.0, min(float(sw - 1), float(x)))
    y = max(0.0, min(float(sh - 1), float(y)))
    cur = wt.POINT()
    if user32.GetCursorPos(ctypes.byref(cur)):
        start_x, start_y = float(cur.x), float(cur.y)
    else:
        start_x, start_y = x, y
    n = max(1, min(12, int(steps or 4)))
    sent = 0
    for i in range(1, n + 1):
        t = i / float(n)
        tx = start_x + (x - start_x) * t
        ty = start_y + (y - start_y) * t
        nx = int(round(tx * 65535.0 / max(1, sw - 1)))
        ny = int(round(ty * 65535.0 / max(1, sh - 1)))
        sent += _send_inputs([_mouse_input(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, nx, ny)])
        if i < n and step_ms > 0:
            time.sleep(float(step_ms) / 1000.0)
    return sent == n


def _mouse_click(x, y, button=1, clicks=1):
    if not _mouse_move_to(x, y):
        return False
    time.sleep(0.025)
    grabbed = _ensure_vm_input_grab(x, y)
    if grabbed:
        time.sleep(0.055)
    down = MOUSEEVENTF_RIGHTDOWN if button == 2 else MOUSEEVENTF_LEFTDOWN
    up = MOUSEEVENTF_RIGHTUP if button == 2 else MOUSEEVENTF_LEFTUP
    n = max(1, min(3, int(clicks or 1)))
    for i in range(n):
        if _send_inputs([_mouse_input(down)]) != 1:
            return False
        time.sleep(0.02)
        if _send_inputs([_mouse_input(up)]) != 1:
            return False
        if i < n - 1:
            time.sleep(0.06)
    return True


def _mouse_drag(x1, y1, x2, y2, steps=5, ms=40):
    steps = max(1, min(30, int(steps or 5)))
    total_ms = max(10, min(1000, int(ms or 40)))
    if not _mouse_move_to(x1, y1):
        return False
    time.sleep(0.025)
    grabbed = _ensure_vm_input_grab(x1, y1)
    if grabbed:
        time.sleep(0.055)
    if _send_inputs([_mouse_input(MOUSEEVENTF_LEFTDOWN)]) != 1:
        return False
    per = total_ms / float(steps) / 1000.0
    for i in range(1, steps + 1):
        t = i / float(steps)
        tx = x1 + (x2 - x1) * t
        ty = y1 + (y2 - y1) * t
        if not _mouse_move_to(tx, ty, steps=1, step_ms=0):
            try:
                _send_inputs([_mouse_input(MOUSEEVENTF_LEFTUP)])
            except Exception:
                pass
            return False
        time.sleep(per)
    time.sleep(0.02)
    return _send_inputs([_mouse_input(MOUSEEVENTF_LEFTUP)]) == 1


def _mouse_scroll(x, y, direction="down", count=3, px_per_notch=32):
    if not _mouse_move_to(x, y):
        return False
    time.sleep(0.025)
    grabbed = _ensure_vm_input_grab(x, y)
    if grabbed:
        time.sleep(0.055)
    raw_n = max(1, min(10, int(count or 3)))
    # 稍减缓滚动幅度：按每格像素比例折算实际滚轮格数（保持 120 整数倍，兼容所有应用）；默认 32/45 ≈ 0.71
    scale = max(0.3, min(1.0, float(px_per_notch or 32) / 45.0))
    n = max(1, int(raw_n * scale + 0.5))
    # 禁止超过 5 行的滑动：每格滚轮约 3 行，最多 1 格（3 行，delta 120）
    n = min(1, n)
    # one count == one wheel notch (120); direction down => negative delta
    delta = -120 * n if direction != "up" else 120 * n
    return _send_inputs([_mouse_input(MOUSEEVENTF_WHEEL, data=ctypes.c_int(delta).value)]) == 1


VK = {
    "backspace": 0x08, "tab": 0x09, "enter": 0x0D, "return": 0x0D, "shift": 0x10, "ctrl": 0x11, "control": 0x11,
    "alt": 0x12, "option": 0x12, "opt": 0x12, "pause": 0x13, "capslock": 0x14, "esc": 0x1B, "escape": 0x1B,
    "space": 0x20, "pageup": 0x21, "pgup": 0x21, "pagedown": 0x22, "pgdn": 0x22, "end": 0x23, "home": 0x24,
    "left": 0x25, "up": 0x26, "right": 0x27, "down": 0x28, "insert": 0x2D, "ins": 0x2D,
    "delete": 0x2E, "del": 0x2E, "forwarddelete": 0x2E,
    "lwin": 0x5B, "win": 0x5B, "cmd": 0x5B, "super": 0x5B,
    "minus": 0xBD, "equal": 0xBB, "comma": 0xBC, "period": 0xBE, "slash": 0xBF, "backslash": 0xDC,
    "semicolon": 0xBA, "quote": 0xDE, "backquote": 0xC0, "lbracket": 0xDB, "rbracket": 0xDD,
}
for _i in range(1, 13):
    VK["f%d" % _i] = 0x6F + _i
for _c in "abcdefghijklmnopqrstuvwxyz":
    VK[_c] = ord(_c.upper())
for _d in "0123456789":
    VK[_d] = ord(_d)
_punct = {"-": 0xBD, "=": 0xBB, ",": 0xBC, ".": 0xBE, "/": 0xBF, "\\": 0xDC, ";": 0xBA, "'": 0xDE,
          "`": 0xC0, "[": 0xDB, "]": 0xDD}
VK.update(_punct)

EXTENDED = {0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B, 0x5C, 0x5D, 0x6F + 1}  # arrows/ins/del/win/f2 etc.
# Extended keys in Windows: Insert/Delete/Home/End/PgUp/PgDn/arrows/NumLock/RightCtrl/RightAlt/Win keys
EXTENDED = {0x2D, 0x2E, 0x24, 0x23, 0x21, 0x22, 0x25, 0x26, 0x27, 0x28, 0x5B, 0x5C, 0x5D, 0x90}


def _vk_down(vk, up=False):
    flags = KEYEVENTF_KEYUP if up else 0
    if vk in EXTENDED:
        flags |= KEYEVENTF_EXTENDEDKEY
    return _key_input(vk=vk, scan=int(user32.MapVirtualKeyW(vk, 0)) & 0xFF, flags=flags)


def _tap_key(vk, mods):
    arr = []
    for m in mods:
        arr.append(_vk_down(m))
    arr.append(_vk_down(vk))
    arr.append(_vk_down(vk, True))
    for m in reversed(mods):
        arr.append(_vk_down(m, True))
    return _send_inputs(arr) == len(arr)


def _parse_key_spec(spec):
    spec = (spec or "enter").strip().lower().replace(" ", "+")
    parts = [p for p in spec.split("+") if p]
    mods = []
    base = ""
    for p in parts:
        if p in ("cmd", "command", "commandorcontrol", "meta"):
            vk = 0x11  # Windows: Cmd maps to Ctrl
        elif p in ("ctrl", "control"):
            vk = 0x11
        elif p == "shift":
            vk = 0x10
        elif p in ("alt", "option", "opt"):
            vk = 0x12
        elif p in ("win", "super", "lwin"):
            vk = 0x5B
        else:
            base = p
            continue
        if vk not in mods:
            mods.append(vk)
    return mods, VK.get(base)


def _send_unicode_text(text):
    data = text.encode("utf-16-le")
    # Keep temporary INPUT arrays bounded, even for long queries.
    for start in range(0, len(data), 64):
        arr = []
        for i in range(start, min(start + 64, len(data)), 2):
            cu = int.from_bytes(data[i:i + 2], "little")
            arr.append(_key_input(scan=cu, flags=KEYEVENTF_UNICODE))
            arr.append(_key_input(scan=cu, flags=KEYEVENTF_UNICODE | KEYEVENTF_KEYUP))
        if _send_inputs(arr) != len(arr):
            return False
    return True


# ---- clipboard helpers ----
CF_UNICODETEXT = 13
GMEM_MOVEABLE = 0x0002


def _clip_open_retry():
    for _ in range(20):
        if user32.OpenClipboard(None):
            return True
        time.sleep(0.02)
    return False


# Protected by _action_lock. Never undo a newer copy made by the user or another app.
_clip_pending = None


def _read_open_clipboard():
    if not user32.IsClipboardFormatAvailable(CF_UNICODETEXT):
        return None
    h = user32.GetClipboardData(CF_UNICODETEXT)
    p = kernel32.GlobalLock(h) if h else None
    if not p:
        raise OSError("clipboard text unavailable")
    try:
        return ctypes.wstring_at(p, kernel32.GlobalSize(h) // 2).partition("\x00")[0]
    finally:
        kernel32.GlobalUnlock(h)


def _write_open_clipboard(text):
    if text is None:
        return bool(user32.EmptyClipboard())
    data = (text + "\x00").encode("utf-16-le")
    h = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(data))
    if not h:
        return False
    try:
        p = kernel32.GlobalLock(h)
        if not p:
            return False
        try:
            ctypes.memmove(p, data, len(data))
        finally:
            kernel32.GlobalUnlock(h)
        if not user32.EmptyClipboard() or not user32.SetClipboardData(CF_UNICODETEXT, h):
            return False
        h = None  # ownership transferred to Windows
        return True
    finally:
        if h:
            kernel32.GlobalFree(h)


def _restore_clipboard(pending):
    global _clip_pending
    with _action_lock:
        if pending is not _clip_pending:
            return
        _clip_pending = None
        if not _clip_open_retry():
            return
        try:
            if user32.GetClipboardSequenceNumber() == pending[0]:
                _write_open_clipboard(pending[1])
        finally:
            user32.CloseClipboard()


def _paste_text(text, restore=True):
    global _clip_pending
    target = user32.GetForegroundWindow()
    if not target or not _clip_open_retry():
        return False
    try:
        seq = user32.GetClipboardSequenceNumber()
        # Consecutive pastes should restore the original, not an intermediate command.
        if not seq:
            return False
        if _clip_pending and _clip_pending[0] == seq:
            old = _clip_pending[1]
            nontext = False
        else:
            old = _read_open_clipboard()
            nontext = old is None and user32.CountClipboardFormats() > 0
        if not nontext:
            if not _write_open_clipboard(text):
                if user32.GetClipboardSequenceNumber() != seq:
                    _write_open_clipboard(old)
                return False
            seq = user32.GetClipboardSequenceNumber()
    except OSError:
        return False
    finally:
        user32.CloseClipboard()

    if nontext:
        # Leave files/images intact. Never turn a newline or tab into an input action.
        if text.isprintable() and target == user32.GetForegroundWindow() and _send_unicode_text(text):
            return "unicode"
        return False
    if restore:
        _clip_pending = (seq, old)
        timer = threading.Timer(1.03, _restore_clipboard, args=(_clip_pending,))
        timer.daemon = True
        timer.start()
    time.sleep(0.04)
    if target != user32.GetForegroundWindow() or user32.GetClipboardSequenceNumber() != seq:
        return False
    if not _tap_key(ord("V"), [0x11]):  # Ctrl+V
        return False
    time.sleep(0.09)
    return "paste"


def _send_backspace_taps(n):
    arr = []
    for _ in range(n):
        arr.append(_vk_down(0x08))
        arr.append(_vk_down(0x08, True))
    if arr:
        _send_inputs(arr)
    return len(arr) // 2


# ---------------------------------------------------------------------------
# Screen capture
# ---------------------------------------------------------------------------
# 抓屏与缩略图共用同一把锁。命令线程是短命的，每次调用都必须释放自己的 DC 和位图。
_capture_lock = threading.Lock()


class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [("biSize", wt.DWORD), ("biWidth", wt.LONG), ("biHeight", wt.LONG), ("biPlanes", wt.WORD),
                ("biBitCount", wt.WORD), ("biCompression", wt.DWORD), ("biSizeImage", wt.DWORD),
                ("biXPelsPerMeter", wt.LONG), ("biYPelsPerMeter", wt.LONG), ("biClrUsed", wt.DWORD),
                ("biClrImportant", wt.DWORD)]


user32.GetDC.argtypes = [wt.HWND]
user32.GetDC.restype = wt.HDC
user32.ReleaseDC.argtypes = [wt.HWND, wt.HDC]
gdi32.CreateCompatibleDC.argtypes = [wt.HDC]
gdi32.CreateCompatibleDC.restype = wt.HDC
gdi32.DeleteDC.argtypes = [wt.HDC]
gdi32.CreateCompatibleBitmap.argtypes = [wt.HDC, ctypes.c_int, ctypes.c_int]
gdi32.CreateCompatibleBitmap.restype = wt.HBITMAP
gdi32.SelectObject.argtypes = [wt.HDC, wt.HGDIOBJ]
gdi32.SelectObject.restype = wt.HGDIOBJ
gdi32.BitBlt.argtypes = [wt.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.HDC, ctypes.c_int, ctypes.c_int, wt.DWORD]
gdi32.BitBlt.restype = wt.BOOL
gdi32.StretchBlt.argtypes = [wt.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.DWORD]
gdi32.StretchBlt.restype = wt.BOOL
gdi32.GetDIBits.argtypes = [wt.HDC, wt.HBITMAP, wt.UINT, wt.UINT, ctypes.c_void_p, ctypes.c_void_p, wt.UINT]
gdi32.GetDIBits.restype = ctypes.c_int
gdi32.SetStretchBltMode.argtypes = [wt.HDC, ctypes.c_int]
gdi32.DeleteObject.argtypes = [wt.HGDIOBJ]
gdi32.DeleteObject.restype = wt.BOOL
gdi32.GetObjectType.argtypes = [wt.HGDIOBJ]
gdi32.GetObjectType.restype = wt.UINT

gdi32.CreateDIBSection.argtypes = [wt.HDC, ctypes.c_void_p, wt.UINT, ctypes.POINTER(ctypes.c_void_p), wt.HANDLE, wt.DWORD]
gdi32.CreateDIBSection.restype = wt.HBITMAP
gdi32.GdiFlush.argtypes = []
gdi32.GdiFlush.restype = wt.BOOL


def _capture_rgb_locked(dst_w=None, dst_h=None):
    """Read a top-down BGRX frame under _capture_lock. Never return borrowed GDI memory."""
    sw, sh = primary_size()
    tw, th = dst_w or sw, dst_h or sh
    bi = BITMAPINFOHEADER(ctypes.sizeof(BITMAPINFOHEADER), tw, -th, 1, 32)
    screen_dc = user32.GetDC(None)
    if not screen_dc:
        raise RuntimeError("GetDC failed")
    mem = bmp = old = None
    try:
        mem = gdi32.CreateCompatibleDC(screen_dc)
        if not mem:
            raise RuntimeError("CreateCompatibleDC failed")
        bits = ctypes.c_void_p()
        bmp = gdi32.CreateDIBSection(screen_dc, ctypes.byref(bi), DIB_RGB_COLORS, ctypes.byref(bits), None, 0)
        if not bmp:
            # Some display drivers only support capture into a compatible bitmap.
            bits = None
            bmp = gdi32.CreateCompatibleBitmap(screen_dc, tw, th)
        if not bmp:
            raise RuntimeError("Cannot allocate capture bitmap")
        old = gdi32.SelectObject(mem, bmp)
        if not old:
            raise RuntimeError("SelectObject failed")
        if (tw, th) == (sw, sh):
            ok = gdi32.BitBlt(mem, 0, 0, tw, th, screen_dc, 0, 0, SRCCOPY_CAPTURE)
        else:
            gdi32.SetStretchBltMode(mem, 3)  # COLORONCOLOR
            ok = gdi32.StretchBlt(mem, 0, 0, tw, th, screen_dc, 0, 0, sw, sh, SRCCOPY_CAPTURE)
        if not ok:
            raise RuntimeError("BitBlt failed (gle=%d)" % ctypes.get_last_error())
        size = tw * th * 4
        if bits:
            # GDI can batch writes. Flush before the CPU reads the section, then own the bytes.
            if not gdi32.GdiFlush():
                raise RuntimeError("GdiFlush failed")
            return tw, th, ctypes.string_at(bits, size)
        if not gdi32.SelectObject(mem, old):
            raise RuntimeError("Cannot deselect capture bitmap")
        old = None
        buf = ctypes.create_string_buffer(size)
        lines = gdi32.GetDIBits(mem, bmp, 0, th, buf, ctypes.byref(bi), DIB_RGB_COLORS)
        if lines != th:
            raise RuntimeError("GetDIBits failed (%d lines, gle=%d)" % (lines, ctypes.get_last_error()))
        return tw, th, buf.raw
    finally:
        if old:
            gdi32.SelectObject(mem, old)
        if mem:
            gdi32.DeleteDC(mem)
        if bmp:
            gdi32.DeleteObject(bmp)
        user32.ReleaseDC(None, screen_dc)


def _grab_primary_rgb():
    """Return (width, height, bytes BGRA) of the primary display via GDI BitBlt."""
    with _capture_lock:
        return _capture_rgb_locked()


_FONT_CACHE = {}


def _font(px):
    px = max(9, int(round(px)))
    f = _FONT_CACHE.get(px)
    if f is not None:
        return f
    # 多线程并发创建 FreeType 字体对象不是线程安全的（会冲坏 freelist 全局状态导致崩溃）
    with _font_lock:
        f = _FONT_CACHE.get(px)
        if f is not None:
            return f
        for name in ("arialbd.ttf", "segoeuib.ttf", "msyhbd.ttc"):
            try:
                f = ImageFont.truetype(os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts", name), px)
                break
            except Exception:
                f = None
        if f is None:
            f = ImageFont.load_default()
        _FONT_CACHE[px] = f
        return f


def _prerender_fonts():
    """进程启动时预加载常用字号的标尺字体，避免运行期首次抓屏在多线程里临时创建 FreeType 字体。
    标尺文字尺寸 = 12 * k，k = max(1, outW/kRef)；常见 k：1.0 / 1.25 / 1.5 / 1.75 / 2.0 / 2.25。"""
    try:
        for k in (1.0, 1.25, 1.5, 1.75, 2.0, 2.25, 2.5):
            _font(12.0 * k)
    except Exception:
        pass


@functools.lru_cache(maxsize=1)
def _ruler_strips(w, h, k):
    """Only cache the static artwork, never the desktop under it."""
    L = int(round(42.0 * k))
    T = int(round(24.0 * k))
    overlay = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(overlay)
    d.rectangle([0, h - T, w, h], fill=(51, 56, 66, 107))
    d.rectangle([0, 0, L, h], fill=(51, 56, 66, 107))
    font = _font(12.0 * k)
    lw = max(1, int(round(1.6 * k)))
    white = (255, 255, 255, 255)
    # x axis: ticks from bottom strip upward, labels every 100
    for n in range(0, 1001, 50):
        cx = int(round(n * w / 1000.0))
        long_ = (n % 100 == 0)
        tick = (5.0 if long_ else 2.0) * k
        d.line([(cx, h - T), (cx, int(round(h - T - tick)))], fill=white, width=lw)
        if long_:
            s = str(n)
            bb = d.textbbox((0, 0), s, font=font)
            tw = bb[2] - bb[0]
            tx = min(w - tw - 2, max(2, cx - tw / 2))
            d.text((tx, h - T + 1.0 * k), s, font=font, fill=white)
    # y axis: ticks from left strip rightward; labels at normalized value n (0 top, 1000 bottom)
    for n in range(0, 1001, 50):
        cy = int(round(n * h / 1000.0))
        long_ = (n % 100 == 0)
        tick = (5.0 if long_ else 2.0) * k
        d.line([(L, cy), (int(round(L + tick)), cy)], fill=white, width=lw)
        if long_:
            s = str(n)
            bb = d.textbbox((0, 0), s, font=font)
            tw = bb[2] - bb[0]
            th = bb[3] - bb[1]
            tx = max(1, L - 6.0 * k - tw)
            ty = min(h - th - 1, max(1, cy - th / 2))
            d.text((tx, ty), s, font=font, fill=white)
    # Include ticks outside the strips. Do not blend the bottom left corner twice.
    left = min(w, L + int(round(5 * k)) + lw + 1)
    bottom = max(0, h - T - int(round(5 * k)) - lw - 1)
    boxes = ((0, 0, left, h), (left, bottom, w, h))
    return tuple((box, overlay.crop(box)) for box in boxes if box[2] > box[0])


def _draw_rulers(img, k):
    """Composite in place on the private, resized RGB frame."""
    for box, strip in _ruler_strips(*img.size, k):
        img.paste(strip, box, strip)
    return img


def _draw_mouse_marker(img, px, py, k):
    """Magnified macOS-style arrow pointer; tip (hotspot) exactly at (px, py)."""
    w, h = img.size
    s = 3.0 * max(1.0, k)
    line_w = 1.6 * s
    hw = line_w / 2.0
    tip_x = float(px) + hw * 0.375
    tip_y = float(py) + hw * 0.927
    shape = [(0, 0), (0, 17.0), (4.0, 13.2), (6.9, 19.6), (9.6, 18.4), (6.8, 12.2), (11.8, 12.2)]
    # Limit all RGBA work to the pointer and its blur support. Clip at the real
    # image edge so Pillow applies the same edge extension as on a full canvas.
    radius = 7.0 * s / 3.0
    pad = int(4 * radius + line_w + s + 2)
    left, top = max(0, px - pad), max(0, py - pad)
    box = (left, top, min(w, px + int(11.8 * s) + pad), min(h, py + int(19.6 * s) + pad))
    pts = [(tip_x + x * s - left, tip_y + y * s - top) for x, y in shape]
    base = img.crop(box).convert("RGBA")
    shadow = Image.new("RGBA", base.size, (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    off = (2.0 * s / 3.0, 3.0 * s / 3.0)
    sd.polygon([(x + off[0], y + off[1]) for (x, y) in pts], fill=(0, 0, 0, 160))
    shadow = shadow.filter(ImageFilter.GaussianBlur(radius))
    base = Image.alpha_composite(base, shadow)
    d = ImageDraw.Draw(base)
    d.polygon(pts, fill=(255, 255, 255, 255))
    d.line(pts + [pts[0]], fill=(8, 8, 13, 255), width=max(1, int(round(line_w))), joint="curve")
    img.paste(base, box)
    return img


def _jpeg_b64(img, quality=68):
    bio = io.BytesIO()
    img.save(bio, format="JPEG", quality=quality)
    data = bio.getvalue()
    return base64.b64encode(data).decode("ascii"), len(data)


def quick_app_state():
    front, fhwnd = front_info()
    wins = _collect_windows(include_minimized=True, exclude_pid=-1, exclude_owners=["Electron", "DSDiveX"], limit=80)
    onscreen = [w for w in wins if not w["minimized"]]
    windows = []
    for w in onscreen[:40]:
        windows.append({"id": w["id"], "app": w["app"], "title": (w["title"] or "")[:60], "pid": w["pid"]})
    running = _running_from_windows(wins, front["pid"], limit=60, front_bundle=front.get("bundle", ""))
    return {"front": front, "running": running, "windows": windows, "ts_ms": now_ms()}


_cap_serial_lock = threading.Lock()
_cap_last_result = None  # (monotonic completion time, successful response)
_CAPTURE_FALLBACK_SECONDS = 5.0


def _do_capture_serialized(obj):
    """Only coalesce overlapping requests. A later action can change the screen in <900 ms."""
    global _cap_last_result
    previous = _cap_last_result
    if not _cap_serial_lock.acquire(timeout=1.2):
        return {"ok": False, "error": "capture_busy"}
    try:
        if not obj.get("force") and _cap_last_result is not previous:
            return dict(_cap_last_result[1], share=True)
        res = do_capture(obj)
        if res.get("ok"):
            # do_capture already sampled the foreground and window list beside the grab.
            _cap_last_result = (time.monotonic(), res)
        return res
    finally:
        _cap_serial_lock.release()


def _capture_done_fallback():
    """最近一张成功抓屏（可能略旧）——抓屏失败/超时时的兜底，绝不把 Agent 拖死。"""
    last = _cap_last_result
    if last is None or time.monotonic() - last[0] > _CAPTURE_FALLBACK_SECONDS:
        return None
    # Keep the snapshot paired with its actual screen, including its original timestamp.
    return dict(last[1], stale=True)


_RESIZE_THREADS = min(6, (os.cpu_count() or 1) // 2)


@functools.lru_cache(maxsize=1)
def _resize_pool():
    return ThreadPoolExecutor(max_workers=_RESIZE_THREADS, thread_name_prefix="resize")


def _resize_desktop(src, size):
    """Split only at integral row boundaries in both images, preserving Lanczos sampling."""
    sw, sh = src.size
    w, h = size
    units = math.gcd(sh, h)
    workers = min(_RESIZE_THREADS, units)
    if workers < 3 or sw * sh < 1_500_000 or w >= sw or h >= sh:
        return src.resize(size, Image.LANCZOS)

    def band(i):
        lo, hi = i * units // workers, (i + 1) * units // workers
        # A box on the full RGB frame lets Pillow sample across both seams.
        box = (0, lo * sh // units, sw, hi * sh // units)
        return lo * h // units, src.resize((w, (hi - lo) * h // units), Image.LANCZOS, box=box)

    try:
        result = Image.new("RGB", size)
        for y, strip in _resize_pool().map(band, range(workers)):
            result.paste(strip, (0, y))
        return result
    except RuntimeError:
        # Worker creation can fail on resource-constrained desktops or at shutdown.
        return src.resize(size, Image.LANCZOS)


def do_capture(_obj):
    t0 = time.time()
    steps = []
    def _mark(name):
        steps.append("%s:%.0fms" % (name, (time.time() - t0) * 1000))
    try:
        sw, sh, raw = _grab_primary_rgb()
        _mark("grab")
        full = Image.frombytes("RGB", (sw, sh), raw, "raw", "BGRX", 0, 1)
        del raw
        _mark("frombuf")
        t_cap = time.time()
        app_snap = quick_app_state()
        _mark("qstate")
        cur = wt.POINT()
        user32.GetCursorPos(ctypes.byref(cur))
        # primary origin is (0,0)
        if os.environ.get("DSD_CAPTURE_RAW") == "1":
            mpx = max(0, min(sw - 1, int(cur.x)))
            mpy = max(0, min(sh - 1, int(cur.y)))
            bio = io.BytesIO()
            full.save(bio, format="PNG")
            data = bio.getvalue()
            t_end = time.time()
            return {
                "ok": True, "desktop_b64": base64.b64encode(data).decode("ascii"),
                "desktop_dim": [sw, sh], "canvas_dim": [sw, sh], "desktop_bytes": len(data),
                "full_px": [sw, sh], "mouse_px": [mpx, mpy], "mime": "image/png",
                "app_snapshot": app_snap,
                "capture_ms": int(round((t_cap - t0) * 1000)), "total_ms": int(round((t_end - t0) * 1000)),
            }
        ideal = int(round(sw * 1152.0 / 1264.0))
        outW = max(640, min(sw, min(1920, ideal)))
        outH = int(round(outW * float(sh) / float(sw)))
        kRef = max(640.0, min(float(sw), min(1536.0, float(int(round(sw * 1024.0 / 1264.0))))))
        k = max(1.0, outW / kRef)
        img = _resize_desktop(full, (outW, outH))
        del full
        _mark("resize")
        img = _draw_rulers(img, k)
        _mark("rulers")
        mpx = max(0, min(outW - 1, int(round(cur.x * outW / float(sw)))))
        mpy = max(0, min(outH - 1, int(round(cur.y * outH / float(sh)))))
        img = _draw_mouse_marker(img, mpx, mpy, k)
        _mark("marker")
        b64, nbytes = _jpeg_b64(img, 68)
        _mark("jpeg")
        t_end = time.time()
        return {
            "ok": True, "desktop_b64": b64, "desktop_dim": [outW, outH], "canvas_dim": [outW, outH],
            "desktop_bytes": nbytes, "full_px": [sw, sh], "mouse_px": [mpx, mpy], "mime": "image/jpeg",
            "app_snapshot": app_snap,
            "capture_ms": int(round((t_cap - t0) * 1000)), "total_ms": int(round((t_end - t0) * 1000)),
            "steps": ",".join(steps),
        }
    except Exception as e:
        return {"ok": False, "error": "capture_failed: %s" % e}
# ---------------------------------------------------------------------------
# Watchers: frame diff + WinEvent hooks -> three change counters for wait_ui
# ---------------------------------------------------------------------------
frame_seq = 0
ax_seq = 0
ws_seq = 0
frame_ready = False
_seq_changed = threading.Condition()
_frame_activity = threading.Condition()
_frame_active_until = 0.0


def _bump(kind):
    global frame_seq, ax_seq, ws_seq
    with _seq_changed:
        if kind == "visual":
            frame_seq += 1
        elif kind == "ax":
            ax_seq += 1
        else:
            ws_seq += 1
        _seq_changed.notify_all()


def _snapshot_seqs():
    with _seq_changed:
        return (frame_seq, ax_seq, ws_seq)


def _grab_thumb():
    """96x54 StretchBlt sample, serialized with full-size captures."""
    with _capture_lock:
        _w, _h, raw = _capture_rgb_locked(96, 54)
        return raw


def _watch_frames(seconds=0.5):
    """Wake the slow idle sampler before input and keep it warm through wait_ui."""
    global _frame_active_until
    with _frame_activity:
        now = time.monotonic()
        if now >= _frame_active_until:
            _frame_activity.notify()
        _frame_active_until = max(_frame_active_until, now + seconds)


def _frame_watcher():
    global frame_ready
    prev = None
    while True:
        delay = 0.033
        try:
            cur = _grab_thumb()
            if prev is not None and cur != prev:
                _bump("visual")
            prev = cur
            frame_ready = True
        except Exception:
            delay = 0.1
        with _frame_activity:
            if time.monotonic() < _frame_active_until:
                _frame_activity.wait(delay)
            else:
                # Still maintain status while idle, but don't continuously read the GPU.
                _frame_activity.wait(1.0)


WINEVENTPROC = ctypes.WINFUNCTYPE(None, wt.HANDLE, wt.DWORD, wt.HWND, wt.LONG, wt.LONG, wt.DWORD, wt.DWORD)
user32.SetWinEventHook.argtypes = [wt.DWORD, wt.DWORD, wt.HMODULE, WINEVENTPROC, wt.DWORD, wt.DWORD, wt.DWORD]
user32.SetWinEventHook.restype = wt.HANDLE
user32.GetMessageW.argtypes = [ctypes.POINTER(wt.MSG), wt.HWND, wt.UINT, wt.UINT]
user32.GetMessageW.restype = ctypes.c_int
user32.TranslateMessage.argtypes = [ctypes.POINTER(wt.MSG)]
user32.DispatchMessageW.argtypes = [ctypes.POINTER(wt.MSG)]
user32.PeekMessageW.argtypes = [ctypes.POINTER(wt.MSG), wt.HWND, wt.UINT, wt.UINT, wt.UINT]

_win_event_procs = []  # keep references
_win_hooks = []


def _win_event_thread():
    def cb_ax(hook, event, hwnd, idobj, idchild, tid, t):
        try:
            _bump("ax")
        except Exception:
            pass

    def cb_ws(hook, event, hwnd, idobj, idchild, tid, t):
        try:
            _bump("app")
        except Exception:
            pass

    p_ax = WINEVENTPROC(cb_ax)
    p_ws = WINEVENTPROC(cb_ws)
    _win_event_procs.extend([p_ax, p_ws])
    WINEVENT_OUTOFCONTEXT = 0x0000
    WINEVENT_SKIPOWNPROCESS = 0x0002
    flags = WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS
    try:
        h1 = user32.SetWinEventHook(0x8000, 0x800F, None, p_ax, 0, 0, flags)
        h2 = user32.SetWinEventHook(0x0003, 0x0017, None, p_ws, 0, 0, flags)
        _win_hooks.extend([h1, h2])
    except Exception as e:
        log_err("SetWinEventHook failed: %s" % e)
    msg = wt.MSG()
    while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
        user32.TranslateMessage(ctypes.byref(msg))
        user32.DispatchMessageW(ctypes.byref(msg))


def wait_for_change(spec, base, visual_only=False):
    spec = spec or {}
    try:
        max_ms = max(30, min(3000, int(spec.get("max_ms", 400))))
    except Exception:
        max_ms = 400
    try:
        stable_ms = max(0, min(1000, int(spec.get("stable_ms", 70))))
    except Exception:
        stable_ms = 70
    try:
        nochange_ms = max(20, min(2000, int(spec.get("nochange_ms", 200))))
    except Exception:
        nochange_ms = 200
    try:
        min_ms = max(0, min(max_ms, int(spec.get("min_ms", 0))))
    except Exception:
        min_ms = 0
    nochange_ms = min(nochange_ms, max_ms)
    _watch_frames(max_ms / 1000.0)
    t0 = time.monotonic()
    first_t = None
    last_t = None
    first_src = "none"
    last_src = "none"
    last_seen = base
    while True:
        cur = _snapshot_seqs()
        now = time.monotonic()
        if cur != last_seen:
            src = "none"
            if cur[0] != last_seen[0]:
                src = "visual"
            elif not visual_only:
                src = "ax" if cur[1] != last_seen[1] else "app"
            if src != "none":
                last_src = src
                if first_t is None:
                    first_t = now
                    first_src = src
                last_t = now
            last_seen = cur
        elapsed = (now - t0) * 1000.0
        if first_t is not None:
            since_last = (now - last_t) * 1000.0
            if elapsed >= min_ms and since_last >= stable_ms:
                return {"ok": True, "status": "confirmed", "source": last_src if last_src != "none" else first_src,
                        "elapsed_ms": int(round(elapsed)), "changed": True}
        elif elapsed >= max(nochange_ms, min_ms):
            return {"ok": True, "status": "no_change", "source": "none", "elapsed_ms": int(round(elapsed)), "changed": False}
        if elapsed >= max_ms:
            if first_t is not None:
                return {"ok": True, "status": "animating", "source": last_src, "elapsed_ms": int(round(elapsed)), "changed": True}
            return {"ok": True, "status": "no_change", "source": "none", "elapsed_ms": int(round(elapsed)), "changed": False}
        # Sleep to the next deadline. Recheck under the lock so an event between
        # reading the counters and going to sleep cannot be lost.
        if first_t is not None:
            deadline = max(last_t + stable_ms / 1000.0, t0 + min_ms / 1000.0)
        else:
            deadline = t0 + max(nochange_ms, min_ms) / 1000.0
        with _seq_changed:
            if (frame_seq, ax_seq, ws_seq) == cur:
                _seq_changed.wait(min(deadline, t0 + max_ms / 1000.0) - time.monotonic())


# ---------------------------------------------------------------------------
# UI Automation tree (comtypes -> UIAutomationCore)
# ---------------------------------------------------------------------------
UI_A = None
_uia_lock = threading.Lock()
_ax_store = {}
_ax_busy = threading.Lock()
CTRL_TYPE_NAMES = {
    50000: "Button", 50001: "Calendar", 50002: "CheckBox", 50003: "RadioButton", 50004: "TextField",
    50005: "Link", 50006: "Image", 50007: "ListItem", 50008: "List", 50009: "SplitButton", 50010: "Menu",
    50011: "MenuItem", 50012: "Custom", 50013: "ComboBox", 50014: "ScrollBar", 50015: "Slider", 50016: "Spinner",
    50017: "ToolTip", 50018: "TabGroup", 50019: "TabItem", 50020: "StaticText", 50021: "ToolBar", 50022: "Tree",
    50023: "TreeItem", 50024: "DataGrid", 50025: "Row", 50026: "Group", 50027: "Thumb", 50028: "Document",
    50029: "Outline", 50030: "Document", 50031: "StatusBar", 50032: "Window", 50033: "Pane", 50034: "Header",
    50035: "HeaderItem", 50036: "Table", 50037: "Separator", 50038: "SemanticZoom", 50039: "AppBar",
}
PROP_BOUNDING = 30001
PROP_CONTROL_TYPE = 30003
PROP_NAME = 30005
PROP_HAS_FOCUS = 30008
PROP_FOCUSABLE = 30009
PROP_IS_ENABLED = 30010
PROP_INVOKE_AVAILABLE = 30031
PROP_VALUE_AVAILABLE = 30043
PROP_VALUE_VALUE = 30045
PATTERN_INVOKE = 10000
PATTERN_VALUE = 10002


def _uia():
    global UI_A
    if UI_A is not None:
        return UI_A
    with _uia_lock:
        if UI_A is None:
            import comtypes.client
            mod = comtypes.client.GetModule("UIAutomationCore.dll")
            UI_A = comtypes.client.CreateObject(mod.CUIAutomation, interface=mod.IUIAutomation)
        return UI_A


def _safe(fn, default=None):
    try:
        return fn()
    except Exception:
        return default


def _uia_request(uia):
    # Fetch only the visited element, never an unbounded subtree. Full references
    # let axact use current patterns later, even though the display text is cached.
    req = uia.CreateCacheRequest()
    req.TreeScope = 1  # TreeScope_Element
    req.AutomationElementMode = 1  # AutomationElementMode_Full
    for prop in (PROP_CONTROL_TYPE, PROP_NAME, PROP_IS_ENABLED, PROP_HAS_FOCUS, PROP_FOCUSABLE,
                 PROP_INVOKE_AVAILABLE, PROP_VALUE_AVAILABLE, PROP_VALUE_VALUE, PROP_BOUNDING):
        req.AddProperty(prop)
    return req


def _uia_visit(owner, method, target, request):
    if request is not None:
        try:
            return getattr(owner, method + "BuildCache")(target, request), True
        except Exception:
            pass  # A provider may support regular navigation only.
    return _safe(lambda: getattr(owner, method)(target)), False


def do_axtree(_obj):
    global _ax_store
    if not _ax_busy.acquire(blocking=False):
        return {"ok": False, "error": "uia_busy", "lines": []}
    try:
        _ax_store = {}
        return _do_axtree_inner()
    finally:
        _ax_busy.release()


def _do_axtree_inner():
    lines = []
    front, fhwnd = front_info()
    app = front.get("name", "")
    pid_num = front.get("pid", -1)
    if not fhwnd:
        return {"ok": True, "app": app, "pid": pid_num, "title": "", "lines": ["（未取到焦点窗口）"]}
    title = _win_title(fhwnd)
    if _is_vmware_info(front, fhwnd):
        return {
            "ok": True, "app": app, "pid": pid_num, "title": title, "vm": True,
            "lines": [
                "（前台是 VMware Workstation 虚拟机窗口；宿主机控件树只包含 VMware 外壳，"
                "guest 内部控件树不可用。请只看截图，用 c/dc/r/d/s/key/hotkey/type 操作 guest，"
                "不要使用 press/set/focus 或 open/win/dock/finder/spotlight/control_center。）"
            ],
        }
    sw, sh = primary_size()
    try:
        uia = _uia()
        request = _safe(lambda: _uia_request(uia))
        root, root_cached = _uia_visit(uia, "ElementFromHandle", fhwnd, request)
        if not root:
            return {"ok": True, "app": app, "pid": pid_num, "title": title, "lines": ["（未取到焦点窗口）"]}
        walker = _safe(lambda: uia.ControlViewWalker)
        deadline = time.monotonic() + 1.1
        max_nodes = 75
        count = [0]

        def walk(el, depth, cached):
            if not el or count[0] >= max_nodes or depth > 9 or time.monotonic() >= deadline:
                return
            try:
                prefix = "Cached" if cached else "Current"
                get_prop = el.GetCachedPropertyValue if cached else el.GetCurrentPropertyValue

                def attr(name):
                    return _safe(lambda: getattr(el, prefix + name))

                ct = int(attr("ControlType") or 0)
                if ct == 0:
                    return
                count[0] += 1
                ref = "e%d" % count[0]
                _ax_store[ref] = (fhwnd, pid_num, el)
                role = CTRL_TYPE_NAMES.get(ct, "Custom")
                name = attr("Name") or ""
                if not isinstance(name, str):
                    name = str(name)
                val = _safe(lambda: get_prop(PROP_VALUE_VALUE), "")
                if not isinstance(val, str):
                    val = ""
                if len(val) > 28:
                    val = val[:28] + "…"
                flags = ""
                en = attr("IsEnabled")
                if en is not None and not en:
                    flags += " disabled"
                if attr("HasKeyboardFocus"):
                    flags += " focused"
                acts = []
                if _safe(lambda: get_prop(PROP_INVOKE_AVAILABLE)):
                    acts.append("press")
                if _safe(lambda: get_prop(PROP_VALUE_AVAILABLE)):
                    acts.append("set")
                if attr("IsKeyboardFocusable"):
                    acts.append("focus")
                fr = attr("BoundingRectangle")
                frame = ""
                if fr is not None:
                    try:
                        fx = int(round(fr.left / sw * 1000))
                        fy = int(round(fr.top / sh * 1000))
                        fw = int(round((fr.right - fr.left) / sw * 1000))
                        fh = int(round((fr.bottom - fr.top) / sh * 1000))
                        if fw > 0 and fh > 0:
                            frame = " @%d,%d,%d,%d" % (fx, fy, fw, fh)
                    except Exception:
                        pass
                s = "%s %s" % (ref, role)
                if name:
                    s += ' "%s"' % name[:40].replace('"', "'")
                if ("Text" in role or val) and val:
                    s += ' val="%s"' % val.replace('"', "'")
                s += frame + flags
                if acts:
                    s += " [%s]" % ",".join(acts[:3])
                lines.append(s)
                if depth < 9 and count[0] < max_nodes and time.monotonic() < deadline:
                    child, child_cached = _uia_visit(walker, "GetFirstChildElement", el, request)
                    while child and count[0] < max_nodes and time.monotonic() < deadline:
                        walk(child, depth + 1, child_cached)
                        if count[0] >= max_nodes or time.monotonic() >= deadline:
                            break
                        child, child_cached = _uia_visit(walker, "GetNextSiblingElement", child, request)
            except Exception:
                return

        walk(root, 0, root_cached)
        if not lines:
            lines = ["（未取到焦点窗口）"]
        return {"ok": True, "app": app, "pid": pid_num, "title": title, "lines": lines[:75]}
    except Exception as e:
        return {"ok": False, "error": "no_accessibility: %s" % e, "lines": []}


def do_axact(obj):
    if not _ax_busy.acquire(blocking=False):
        return {"ok": False, "error": "uia_busy"}
    try:
        return _do_axact_inner(obj)
    finally:
        _ax_busy.release()


def do_axinfo(obj):
    ref = str(obj.get("ref") or "").lower()
    entry = _ax_store.get(ref)
    if entry is None:
        return {"ok": False, "error": "stale_ref"}
    _hwnd, _pid, el = entry
    try:
        name = _safe(lambda: el.CurrentName, "") or ""
        aid = _safe(lambda: el.CurrentAutomationId, "") or ""
        ct = int(_safe(lambda: el.CurrentControlType, 0) or 0)
        return {"ok": True, "name": str(name)[:160], "automation_id": str(aid)[:120],
                "control_type": CTRL_TYPE_NAMES.get(ct, "Custom")}
    except Exception as e:
        return {"ok": False, "error": "axinfo_failed: %s" % e}


def _do_axact_inner(obj):
    ref = str(obj.get("ref") or "").lower()
    act = str(obj.get("act") or "press").lower()
    entry = _ax_store.get(ref)
    if entry is None:
        return {"ok": False, "error": "stale_ref"}
    hwnd, pid, el = entry
    front, current = front_info()
    if current != hwnd or front.get("pid", -1) != pid:
        return {"ok": False, "error": "stale_ref"}
    try:
        if act == "set":
            text = str(obj.get("text") or "")
            import comtypes.gen.UIAutomationClient as U
            # comtypes GetCurrentPatternAs expects a GUID pointer, not a Python
            # interface class. QueryInterface returns the typed live pattern.
            pat = _safe(lambda: el.GetCurrentPattern(PATTERN_VALUE).QueryInterface(U.IUIAutomationValuePattern))
            if pat:
                pat.SetValue(text)
            else:
                el.SetFocus()
                if not el.CurrentHasKeyboardFocus:
                    return {"ok": False, "error": "focus_failed"}
                if not _tap_key(ord("A"), [0x11]):
                    return {"ok": False, "error": "select_failed"}
                time.sleep(0.05)
                if not el.CurrentHasKeyboardFocus or not _paste_text(text, restore=True):
                    return {"ok": False, "error": "paste_failed"}
            return {"ok": True, "code": 0}
        if act == "focus":
            el.SetFocus()
            return {"ok": True, "code": 0}
        import comtypes.gen.UIAutomationClient as U
        pat = _safe(lambda: el.GetCurrentPattern(PATTERN_INVOKE).QueryInterface(U.IUIAutomationInvokePattern))
        if pat:
            pat.Invoke()  # Never follow a failed invocation with a possible second click.
        else:
            fr = el.CurrentBoundingRectangle
            if not el.CurrentIsEnabled or el.CurrentIsOffscreen or fr.right <= fr.left or fr.bottom <= fr.top:
                return {"ok": False, "error": "not_clickable"}
            _mouse_click((fr.left + fr.right) / 2.0, (fr.top + fr.bottom) / 2.0, 1, 1)
        return {"ok": True, "code": 0}
    except Exception as e:
        return {"ok": False, "error": "axact_failed: %s" % e}


def do_element_at(obj):
    if not _ax_busy.acquire(timeout=1.5):
        return {"ok": False, "error": "uia_busy"}
    try:
        return _do_element_at_inner(obj)
    finally:
        _ax_busy.release()


def _do_element_at_inner(obj):
    """Resolve the UIA control under a 0-1000 normalized screen point.

    Agent uses this only as a safety preflight for mouse clicks: buttons such as
    Save / Export / Overwrite / Delete can then pause for explicit user approval
    before any input is sent. Custom-drawn canvases may return no element.
    """
    try:
        sw, sh = primary_size()
        nx = max(0.0, min(1000.0, float(obj.get("x") or 0)))
        ny = max(0.0, min(1000.0, float(obj.get("y") or 0)))
        point = wt.POINT(int(round(nx / 1000.0 * sw)), int(round(ny / 1000.0 * sh)))
        uia = _uia()
        el = _safe(lambda: uia.ElementFromPoint(point))
        if el is None:
            return {"ok": False, "error": "element_not_found"}
        name = _safe(lambda: el.CurrentName, "") or ""
        aid = _safe(lambda: el.CurrentAutomationId, "") or ""
        cls = _safe(lambda: el.CurrentClassName, "") or ""
        ct = int(_safe(lambda: el.CurrentControlType, 0) or 0)
        return {
            "ok": True,
            "name": str(name)[:160],
            "automation_id": str(aid)[:120],
            "class_name": str(cls)[:120],
            "control_type": CTRL_TYPE_NAMES.get(ct, "Custom"),
            "pixel": [point.x, point.y],
        }
    except Exception as e:
        return {"ok": False, "error": "element_at_failed: %s" % e}


# ---------------------------------------------------------------------------
# Global double-Esc hook
# ---------------------------------------------------------------------------
WH_KEYBOARD_LL = 13
WM_KEYDOWN = 0x0100
WM_SYSKEYDOWN = 0x0104
VK_ESCAPE = 0x1B
HOOKPROC = ctypes.WINFUNCTYPE(LRESULT, ctypes.c_int, wt.WPARAM, wt.LPARAM)


class KBDLLHOOKSTRUCT(ctypes.Structure):
    _fields_ = [("vkCode", wt.DWORD), ("scanCode", wt.DWORD), ("flags", wt.DWORD), ("time", wt.DWORD),
                ("dwExtraInfo", ULONG_PTR)]


user32.SetWindowsHookExW.argtypes = [ctypes.c_int, HOOKPROC, wt.HMODULE, wt.DWORD]
user32.SetWindowsHookExW.restype = wt.HANDLE
user32.CallNextHookEx.argtypes = [wt.HANDLE, ctypes.c_int, wt.WPARAM, wt.LPARAM]
user32.CallNextHookEx.restype = LRESULT
user32.UnhookWindowsHookEx.argtypes = [wt.HANDLE]
_kb_hook_proc = None
_kb_last_esc = [0.0]


def _kb_thread():
    global _kb_hook_proc

    def proc(ncode, wparam, lparam):
        try:
            if ncode >= 0 and wparam in (WM_KEYDOWN, WM_SYSKEYDOWN):
                kb = ctypes.cast(lparam, ctypes.POINTER(KBDLLHOOKSTRUCT)).contents
                if kb.vkCode == VK_ESCAPE:
                    t = time.time()
                    if t - _kb_last_esc[0] <= 0.30:
                        _kb_last_esc[0] = 0.0
                        emit_event({"event": "double_esc", "ts": t})
                    else:
                        _kb_last_esc[0] = t
        except Exception:
            pass
        return user32.CallNextHookEx(None, ncode, wparam, lparam)

    _kb_hook_proc = HOOKPROC(proc)
    h = user32.SetWindowsHookExW(WH_KEYBOARD_LL, _kb_hook_proc, kernel32.GetModuleHandleW(None), 0)
    if not h:
        emit_event({"event": "esc_tap_unavailable"})
        return
    msg = wt.MSG()
    while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
        user32.TranslateMessage(ctypes.byref(msg))
        user32.DispatchMessageW(ctypes.byref(msg))


# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------
_action_lock = threading.RLock()


def _with_wait(obj, base, res):
    if not isinstance(res, dict) or not res.get("ok", False):
        # still attach wait for failed? protocol: actions attach wait on success
        return res
    w = obj.get("wait")
    if w is None:
        return res
    spec = w if isinstance(w, dict) else {}
    res["wait"] = wait_for_change(spec, base, visual_only=_is_vmware_foreground())
    return res


def do_info(obj):
    front, fhwnd = front_info()
    sw, sh = primary_size()
    cur = wt.POINT()
    user32.GetCursorPos(ctypes.byref(cur))
    win = None
    if fhwnd:
        x, y, w, h = _win_rect(fhwnd)
        pid = wt.DWORD(0)
        user32.GetWindowThreadProcessId(fhwnd, ctypes.byref(pid))
        bundle, _p, name = proc_bundle(pid.value)
        win = {"x": x, "y": y, "w": w, "h": h, "pid": int(pid.value), "owner": name,
               "title": _win_title(fhwnd), "number": int(fhwnd), "alpha": 1, "front": True}
    return {
        "ok": True, "front": front,
        "screens": [{"x": 0, "y": 0, "w": sw, "h": sh}],
        "cursor": {"x": int(cur.x), "y": int(cur.y)},
        "window": win, "trusted": True, "screen_recording": True,
    }


def known_folders():
    """Return current Windows shell folders (honours OneDrive Known Folder Move)."""
    result = {}
    names = {
        "documents": "Personal",
        "desktop": "Desktop",
        "downloads": "{374DE290-123F-4565-9164-39C4925E467B}",
        "pictures": "My Pictures",
        "videos": "My Video",
    }
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                            r"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders") as key:
            for out_name, reg_name in names.items():
                try:
                    raw, _kind = winreg.QueryValueEx(key, reg_name)
                    value = os.path.expandvars(str(raw or "")).strip()
                    if value:
                        result[out_name] = os.path.normpath(value)
                except Exception:
                    pass
    except Exception:
        pass
    # Fallback to Shell CSIDLs for core folders when a registry value is absent.
    for out_name, csidl in (("documents", 5), ("desktop", 0x10), ("pictures", 0x27)):
        if result.get(out_name):
            continue
        try:
            buf = ctypes.create_unicode_buffer(32768)
            hr = ctypes.windll.shell32.SHGetFolderPathW(None, csidl | 0x8000, None, 0, buf)
            if hr == 0 and buf.value:
                result[out_name] = os.path.normpath(buf.value)
        except Exception:
            pass
    for env_name in ("OneDrive", "OneDriveCommercial", "OneDriveConsumer"):
        value = os.environ.get(env_name, "").strip()
        if value:
            result["onedrive"] = os.path.normpath(value)
            break
    return result


def do_sysinfo(_obj):
    front, _fh = front_info()
    sw, sh = primary_size()
    wins = _collect_windows(include_minimized=True, exclude_pid=-1, exclude_owners=["Electron", "DSDiveX"], limit=80)
    onscreen = [w for w in wins if not w["minimized"]]
    windows = []
    for w in onscreen[:14]:
        r = _norm_rect(w["x"], w["y"], w["w"], w["h"], sw, sh)
        windows.append({
            "id": w["id"], "app": w["app"], "title": (w["title"] or "")[:60],
            "x": r["x"], "y": r["y"], "w": r["w"], "h": r["h"], "focused": w["id"] == _fh,
        })
    running = []
    for r in _running_from_windows(wins, front["pid"], limit=20, front_bundle=front.get("bundle", "")):
        item = dict(r)
        item["dock"] = True
        item["menubar"] = False
        running.append(item)
    inst = [{"name": a["name"], "bundle": a.get("alias", a.get("bundle", ""))} for a in installed_apps()]
    return {
        "ok": True, "front": front, "vm_console": _is_vmware_info(front, _fh),
        "installed": inst, "running": running, "windows": windows,
        "known_folders": known_folders(),
    }


def do_open_finder(obj):
    p = str(obj.get("path") or "").strip().strip('"')
    if not p:
        return {"ok": False, "error": "path_empty"}
    if p == "~":
        p = os.path.expanduser("~")
    elif p.startswith("~/"):
        p = os.path.join(os.path.expanduser("~"), p[2:])
    p = os.path.expandvars(p)
    if "/" in p and "\\" not in p:
        p = p.replace("/", "\\")
    if not os.path.exists(p):
        return {"ok": False, "error": "not_found", "path": p}
    is_dir = os.path.isdir(p)
    try:
        if is_dir:
            subprocess.Popen(["explorer.exe", os.path.normpath(p)], close_fds=True)
        else:
            subprocess.Popen('explorer.exe /select,"%s"' % os.path.normpath(p), close_fds=True)
        return {"ok": True, "path": p, "is_dir": is_dir}
    except Exception as e:
        return {"ok": False, "error": "open_failed: %s" % e, "path": p}


def do_open_app(obj):
    name = str(obj.get("name") or "").strip().strip('"')
    t0 = time.time()
    if not name:
        return {"ok": False, "error": "app_not_found"}
    with _action_lock:
        run = _match_running_app(name)
        if run:
            ws = sorted(run["windows"], key=lambda w: (w["minimized"], w["id"]))
            main_w = ws[0]
            activated = force_foreground(main_w["id"], run["pid"])
            restored = 0
            for w in ws:
                if w["minimized"]:
                    user32.ShowWindow(w["id"], 9)
                    restored += 1
            if restored:
                time.sleep(0.1)
                activated = force_foreground(main_w["id"], run["pid"]) or activated
            return {"ok": True, "pid": run["pid"], "name": run["name"], "bundle": run["bundle"],
                    "was_running": True, "activated": bool(activated),
                    "new_window": False, "restored_window": restored,
                    "elapsed_ms": int(round((time.time() - t0) * 1000)),
                    "window": {"id": main_w["id"], "title": main_w["title"]}}
        # not running: resolve from installed apps (scored match: exact > word/token match > CJK substring)
        qs = _query_variants(name)
        target = ""
        disp = ""
        best_app, _best_score = _resolve_installed(name, qs)
        if best_app is not None:
            target = best_app.get("target") or best_app.get("path") or ""
            disp = best_app["name"]
        if not target:
            for q in qs:
                exe = q if q.lower().endswith(".exe") else (q + ".exe")
                if q in ("explorer", "notepad", "calc", "cmd", "mspaint", "taskmgr", "control", "msedge", "wt", "snippingtool", "notepad++"):
                    target = exe
                    disp = q
                    break
        if not target:
            # PATH lookup of "<name>.exe"
            for q in qs:
                exe = q if q.lower().endswith(".exe") else q + ".exe"
                found = None
                for d in os.environ.get("PATH", "").split(os.pathsep):
                    cand = os.path.join(d, exe)
                    if os.path.isfile(cand):
                        found = cand
                        break
                if found:
                    target = found
                    disp = os.path.splitext(os.path.basename(found))[0]
                    break
        if not target:
            return {"ok": False, "error": "app_not_found", "name": name}
        launched = _launch_target(target)
        if not launched:
            return {"ok": False, "error": "launch_failed", "name": name}
        w = _wait_for_new_window(name if not disp else disp, None, timeout=4.5)
        if w is None:
            # try matching the display name too
            w = _wait_for_new_window(disp, None, timeout=1.0)
        activated = False
        if w:
            activated = force_foreground(w["id"], w["pid"])
            time.sleep(0.05)
        return {"ok": True, "pid": w["pid"] if w else -1, "name": (w["app"] if w else (disp or name)),
                "bundle": w["bundle"] if w else "", "was_running": False, "activated": bool(activated),
                "new_window": bool(w), "restored_window": 0,
                "elapsed_ms": int(round((time.time() - t0) * 1000)),
                "window": {"id": w["id"], "title": w["title"]} if w else {}}


def do_dock(obj):
    action = str(obj.get("action") or "list").lower()
    name = str(obj.get("name") or "").strip().strip('"')
    if action == "list":
        front, _h = front_info()
        wins = _collect_windows(include_minimized=True, exclude_pid=-1, exclude_owners=["Electron", "DSDiveX"], limit=80)
        apps = []
        seen = set()
        fb = (front.get("bundle") or "").strip().lower()
        for w in wins:
            key = _win_group_key(w)
            if key in seen:
                continue
            seen.add(key)
            apps.append({"pid": w["pid"], "name": w["app"], "bundle": w["bundle"],
                         "active": ((w.get("bundle") or "").strip().lower() == fb) if fb else (w["pid"] == front["pid"]),
                         "hidden": False})
        return {"ok": True, "apps": apps[:20]}
    if not name:
        return {"ok": False, "error": "app_not_running"}
    if action in ("activate", "open", "run"):
        run = _match_running_app(name)
        if not run:
            return {"ok": False, "error": "app_not_running"}
        w = sorted(run["windows"], key=lambda w: (w["minimized"], w["id"]))[0]
        act = force_foreground(w["id"], run["pid"])
        return {"ok": True, "name": run["name"], "activated": bool(act), "pid": run["pid"]}
    if action == "quit":
        run = _match_running_app(name)
        if not run:
            return {"ok": False, "error": "app_not_running"}
        key = (_win_group_key(run["windows"][0]) if run["windows"] else None)
        forced = False
        for w in run["windows"]:
            user32.PostMessageW(w["id"], 0x0010, 0, 0)  # WM_CLOSE
        deadline = time.time() + 1.0
        alive = []
        while time.time() < deadline:
            alive = [w for w in _collect_windows(include_minimized=True, exclude_pid=-1, exclude_owners=["Electron", "DSDiveX"], limit=80) if _win_group_key(w) == key]
            if not alive:
                break
            time.sleep(0.1)
        if alive:
            # 兜底强制结束：UWP 窗口寄宿在共享的 ApplicationFrameHost 里，按宿主 pid taskkill
            # 会连带杀掉其它 UWP 应用（设置/计算器…），因此只对普通 Win32 应用按 pid 强杀；
            # UWP 再发一次 WM_CLOSE / SC_CLOSE，并以窗口是否真的消失判断结果。
            is_uwp = _is_uwp_hosted(alive[0]["id"])
            if is_uwp:
                for w in alive:
                    user32.PostMessageW(w["id"], 0x0010, 0, 0)
                    user32.PostMessageW(w["id"], 0x0112, 0xF060, 0)
                time.sleep(0.4)
            else:
                try:
                    subprocess.run(["taskkill", "/PID", str(run["pid"]), "/F"], capture_output=True, timeout=3,
                                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                    forced = True
                except Exception:
                    pass
                time.sleep(0.25)
            alive = [w for w in _collect_windows(include_minimized=True, exclude_pid=-1, exclude_owners=["Electron", "DSDiveX"], limit=80) if _win_group_key(w) == key]
        return {"ok": True, "name": run["name"], "terminated": not alive, "forced": forced}
    return {"ok": False, "error": "unknown_action"}


def _find_window_target(entries, obj):
    wid = obj.get("wid")
    if isinstance(wid, (int, float)) and int(wid) > 0:
        for w in entries:
            if w["id"] == int(wid):
                return w
        return None
    app = str(obj.get("app") or "").strip()
    if not app:
        return None
    q = app.lower().strip('"“”')
    for w in entries:
        if q and (q in w["app"].lower() or q in w["bundle"].lower() or (w["title"] or "").lower().find(q) >= 0):
            return w
    return None


def _work_area():
    r = wt.RECT()
    if user32.SystemParametersInfoW(0x0030, 0, ctypes.byref(r), 0):
        return (r.left, r.top, r.right - r.left, r.bottom - r.top)
    sw, sh = primary_size()
    return (0, 0, sw, sh)


def _tile_rect(wa, layout):
    x, y, w, h = wa
    hw, hh = w // 2, h // 2
    layout = (layout or "full").lower()
    table = {
        "left": (x, y, hw, h), "l": (x, y, hw, h), "左": (x, y, hw, h),
        "right": (x + hw, y, w - hw, h), "r": (x + hw, y, w - hw, h), "右": (x + hw, y, w - hw, h),
        "top": (x, y, w, hh), "t": (x, y, w, hh), "上": (x, y, w, hh),
        "bottom": (x, y + hh, w, h - hh), "b": (x, y + hh, w, h - hh), "下": (x, y + hh, w, h - hh),
        "full": (x, y, w, h), "全屏": (x, y, w, h), "铺满": (x, y, w, h),
        "tl": (x, y, hw, hh), "top-left": (x, y, hw, hh), "左上": (x, y, hw, hh),
        "tr": (x + hw, y, w - hw, hh), "top-right": (x + hw, y, w - hw, hh), "右上": (x + hw, y, w - hw, hh),
        "bl": (x, y + hh, hw, h - hh), "bottom-left": (x, y + hh, hw, h - hh), "左下": (x, y + hh, hw, h - hh),
        "br": (x + hw, y + hh, w - hw, h - hh), "bottom-right": (x + hw, y + hh, w - hw, h - hh), "右下": (x + hw, y + hh, w - hw, h - hh),
    }
    return table.get(layout, (x, y, w, h))


def _set_window_rect(hwnd, x, y, w, h, move=True, size=True):
    SWP_NOZORDER = 0x0004
    SWP_NOACTIVATE = 0x0010
    flags = SWP_NOZORDER | SWP_NOACTIVATE
    if not move:
        flags |= 0x0002  # SWP_NOMOVE
    if not size:
        flags |= 0x0001  # SWP_NOSIZE
    return bool(user32.SetWindowPos(hwnd, None, int(round(x)), int(round(y)), int(round(w)), int(round(h)), flags))


def _actual_norm(hwnd):
    x, y, w, h = _win_rect(hwnd)
    return _norm_rect(x, y, w, h)


def do_win(obj):
    action = str(obj.get("action") or "list").lower()
    sw, sh = primary_size()
    entries = _collect_windows(include_minimized=True, exclude_pid=-1, exclude_owners=["Electron", "DSDiveX"], limit=80)
    if action == "list":
        out = []
        for w in entries:
            if w["minimized"]:
                continue
            r = _norm_rect(w["x"], w["y"], w["w"], w["h"], sw, sh)
            out.append({"id": w["id"], "app": w["app"], "title": (w["title"] or "")[:50],
                        "x": r["x"], "y": r["y"], "w": r["w"], "h": r["h"]})
        return {"ok": True, "windows": out[:30]}
    if action == "restore":
        t = _find_window_target(entries, obj)
        targets = []
        if t:
            tk = _win_group_key(t)
            targets = [w for w in entries if _win_group_key(w) == tk]
        elif obj.get("app"):
            run = _match_running_app(str(obj.get("app")), entries)
            if run:
                targets = run["windows"]
        if not targets:
            return {"ok": False, "error": "window_or_app_not_found"}
        n = 0
        for w in targets:
            if w["minimized"]:
                user32.ShowWindow(w["id"], 9)  # SW_RESTORE
                n += 1
        time.sleep(0.12)
        return {"ok": True, "restored": n}
    t = _find_window_target(entries, obj)
    if not t:
        return {"ok": False, "error": "window_not_found", "hint": "先 win list 查看窗口 id"}
    wid = t["id"]
    try:
        if action in ("focus", "activate"):
            if user32.IsIconic(wid):
                user32.ShowWindow(wid, 9)
            active = force_foreground(wid, t["pid"])
            return {"ok": True, "wid": wid, "active": bool(active)}
        if action == "minimize":
            user32.ShowWindow(wid, 6)  # SW_MINIMIZE
            time.sleep(0.1)
            return {"ok": True, "wid": wid}
        if action == "close":
            ok = bool(user32.PostMessageW(wid, 0x0010, 0, 0))  # WM_CLOSE
            if not ok:
                ok = bool(user32.PostMessageW(wid, 0x0112, 0xF060, 0))  # WM_SYSCOMMAND / SC_CLOSE 兜底
            time.sleep(0.15)
            return {"ok": bool(ok), "wid": wid, "method": "wm_close"}
        if action in ("fill", "maximize", "tile"):
            if user32.IsIconic(wid):
                user32.ShowWindow(wid, 9)
            if user32.IsZoomed(wid):
                user32.ShowWindow(wid, 9)  # restore from maximized so SetWindowPos takes effect
                time.sleep(0.08)
            wa = _work_area()
            layout = str(obj.get("layout") or ("full" if action != "tile" else "full")).lower()
            rx, ry, rw, rh = _tile_rect(wa, layout) if action == "tile" else wa
            ok = _set_window_rect(wid, rx, ry, rw, rh)
            time.sleep(0.14)
            res = {"ok": ok, "wid": wid, "actual": _actual_norm(wid)}
            if action == "tile":
                res["layout"] = layout
            return res
        if action == "move":
            nx = max(0.0, min(1000.0, float(obj.get("x", 0))))
            ny = max(0.0, min(1000.0, float(obj.get("y", 0))))
            ok = _set_window_rect(wid, nx / 1000.0 * sw, ny / 1000.0 * sh, 0, 0, move=True, size=False)
            time.sleep(0.1)
            return {"ok": ok, "wid": wid, "actual": _actual_norm(wid)}
        if action == "resize":
            nw = max(50.0, min(1000.0, float(obj.get("w", 50))))
            nh = max(50.0, min(1000.0, float(obj.get("h", 50))))
            ok = _set_window_rect(wid, 0, 0, nw / 1000.0 * sw, nh / 1000.0 * sh, move=False, size=True)
            time.sleep(0.1)
            return {"ok": ok, "wid": wid, "actual": _actual_norm(wid)}
        return {"ok": False, "error": "unknown_action"}
    except Exception as e:
        return {"ok": False, "error": "win_failed: %s" % e}


SEARCH_BUNDLES = {"searchapp", "searchhost", "searchui", "searchwindow", "searchprotocolhost"}
SEARCH_TITLES = ("搜索", "search", "windows search", "搜索框")


def _search_ui_focused():
    """前台窗口是否是 Windows 搜索面板（Win+S 的搜索框所在窗口）。
    不同 Windows 版本进程名不同（SearchApp / SearchHost / SearchUI），标题为「搜索」/「Search」；
    旧版/某些系统上搜索面板由 ShellExperienceHost 承载。"""
    front, hwnd = front_info()
    b = (front.get("bundle") or "").lower()
    if b in SEARCH_BUNDLES:
        return True
    if hwnd:
        title = (_win_title(hwnd) or "").strip().lower()
        if b == "shellexperiencehost" and any(t in title for t in SEARCH_TITLES):
            return True
    return False


def do_spotlight(obj):
    query = str(obj.get("query") or "").strip().strip('"“”')
    t0 = time.time()
    with _action_lock:
        # Win+S opens Windows Search; wait for the search UI to actually take the foreground
        # before typing — otherwise the text would be pasted into whatever app was focused before.
        if not _tap_key(ord("S"), [0x5B]):
            return {"ok": False, "error": "spotlight_not_focused", "query": query}
        deadline = time.time() + 2.5
        focused = False
        while time.time() < deadline:
            if _search_ui_focused():
                focused = True
                break
            time.sleep(0.06)
        if not focused:
            return {"ok": False, "error": "spotlight_not_focused", "query": query,
                    "elapsed_ms": int(round((time.time() - t0) * 1000))}
        if query:
            time.sleep(0.08)
            if not _search_ui_focused() or not _send_unicode_text(query):
                return {"ok": False, "error": "spotlight_input_failed", "query": query}
            time.sleep(0.15)
            if not _search_ui_focused():
                return {"ok": False, "error": "spotlight_input_failed", "query": query,
                        "elapsed_ms": int(round((time.time() - t0) * 1000))}
    return {"ok": True, "query": query, "enter": False, "input": "sendinput", "backspace": 0,
            "prev_value": "", "after_clear": False, "focused": True, "visible": True,
            "elapsed_ms": int(round((time.time() - t0) * 1000))}


def _cc_is_open():
    """操作中心 / 快速设置（Win+A 弹出面板）当前是否打开：
    面板出现时前台通常是 ShellExperienceHost（Windows Shell Experience Host），
    或一个标题为「操作中心/快速设置/通知」的 XAML 宿主窗口。"""
    front, hwnd = front_info()
    b = (front.get("bundle") or "").lower()
    if b == "shellexperiencehost":
        return True
    if hwnd:
        cls = (_win_class(hwnd) or "").lower()
        title = (_win_title(hwnd) or "").strip().lower()
        if any(k in cls for k in ("xamlexplorer", "desktopwindowxamlsource", "corewindow")):
            if any(k in title for k in ("操作中心", "快速设置", "通知", "action center", "quick settings", "notifications")):
                return True
    return False


def do_control_center(obj):
    action = str(obj.get("action") or "open").lower()
    t0 = time.time()
    with _action_lock:
        was_open = _cc_is_open()
        if (action == "open" and was_open) or (action == "close" and not was_open):
            return {"ok": True, "opened": was_open, "already_open": action == "open",
                    "already_closed": action == "close", "elapsed_ms": int(round((time.time() - t0) * 1000))}
        # Win+A toggles Action Center (Win10) / Quick Settings (Win11)
        if not _tap_key(ord("A"), [0x5B]):
            return {"ok": False, "error": "input_failed"}
        deadline = time.time() + 1.2
        now_open = was_open
        while time.time() < deadline:
            time.sleep(0.08)
            now_open = _cc_is_open()
            if now_open != was_open:
                break
    return {"ok": True, "opened": bool(now_open), "already_open": False, "already_closed": False,
            "elapsed_ms": int(round((time.time() - t0) * 1000))}


DESKTOP_ACTIONS = {
    # action: (base virtual key, modifier virtual keys)
    "show": (ord("D"), [0x5B]),             # Win+D: toggle Show Desktop
    "taskview": (0x09, [0x5B]),             # Win+Tab: Task View
    "next": (0x27, [0x5B, 0x11]),           # Win+Ctrl+Right
    "prev": (0x25, [0x5B, 0x11]),           # Win+Ctrl+Left
    "new": (ord("D"), [0x5B, 0x11]),        # Win+Ctrl+D
    "close": (0x73, [0x5B, 0x11]),          # Win+Ctrl+F4
    "maximize": (0x26, [0x5B]),             # Win+Up: maximize active window
    "restoredown": (0x28, [0x5B]),          # Win+Down: restore/minimize active window
    "snapleft": (0x25, [0x5B]),             # Win+Left: snap active window left
    "snapright": (0x27, [0x5B]),            # Win+Right: snap active window right
    "minimizeall": (ord("M"), [0x5B]),      # Win+M: minimize all windows
    "restoreall": (ord("M"), [0x5B, 0x10]), # Win+Shift+M: restore minimized windows
}


def do_desktop(obj):
    """Windows shell / virtual desktop actions via native Win+ shortcuts.

    Keep this semantic layer in the helper instead of asking the model to
    synthesize Win chords: the key set is stable, focus-safe, and preserves
    the native DWM Task View / virtual desktop transitions.
    """
    action = str(obj.get("action") or "").lower()
    spec = DESKTOP_ACTIONS.get(action)
    if not spec:
        return {"ok": False, "error": "unknown_desktop_action", "action": action}
    vk, mods = spec
    t0 = time.time()
    with _action_lock:
        ok = _tap_key(vk, mods)
    if not ok:
        return {"ok": False, "error": "input_failed", "action": action}
    return {"ok": True, "action": action, "elapsed_ms": int(round((time.time() - t0) * 1000))}


def do_type(obj, base):
    text = str(obj.get("text") or "")
    if not text:
        return {"ok": False, "error": "empty"}
    with _action_lock:
        _ensure_vm_input_grab()
        method = _paste_text(text, restore=True)
        if not method and text.isprintable() and _send_unicode_text(text):
            method = "unicode"
    if not method:
        return {"ok": False, "error": "clipboard_failed"}
    return {"ok": True, "chars": len(text), "method": method, "trusted": True}


def do_key(obj):
    spec = str(obj.get("key") or "enter").strip().lower()
    mods, vk = _parse_key_spec(spec)
    if vk is None:
        return {"ok": False, "error": "unknown_key", "key": spec}
    with _action_lock:
        if not _tap_key(vk, mods):
            return {"ok": False, "error": "input_failed", "key": spec}
    return {"ok": True, "key": spec, "trusted": True}


def do_click(obj):
    x = float(obj.get("x", 0))
    y = float(obj.get("y", 0))
    button = int(obj.get("button", 1) or 1)
    clicks = int(obj.get("clicks", 1) or 1)
    with _action_lock:
        ok = _mouse_click(x, y, button, clicks)
    if not ok:
        return {"ok": False, "error": "mouse_input_failed"}
    return {"ok": True, "trusted": True, "clicks": max(1, min(3, clicks))}


def do_drag(obj):
    with _action_lock:
        ok = _mouse_drag(float(obj.get("x1", 0)), float(obj.get("y1", 0)), float(obj.get("x2", 0)), float(obj.get("y2", 0)),
                         int(obj.get("steps", 5) or 5), int(obj.get("ms", 40) or 40))
    if not ok:
        return {"ok": False, "error": "mouse_input_failed"}
    return {"ok": True, "trusted": True}


def do_scroll(obj):
    with _action_lock:
        ok = _mouse_scroll(float(obj.get("x", 0)), float(obj.get("y", 0)), str(obj.get("dir") or "down"),
                           int(obj.get("count", 3) or 3), float(obj.get("px_per_notch", 32) or 32))
    if not ok:
        return {"ok": False, "error": "mouse_input_failed"}
    return {"ok": True, "trusted": True}


# ---------------------------------------------------------------------------
# Dispatch
# ---------------------------------------------------------------------------
_FRAME_COMMANDS = frozenset({
    "click", "drag", "scroll", "key", "type", "axact", "open_app", "open_finder",
    "dock", "win", "spotlight", "control_center", "activate", "status",
})


_recent_input = None


def _wait_ui_base(obj, fallback):
    """Only reuse the immediately preceding input's baseline, once, in the same burst."""
    global _recent_input
    after = obj.get("after_id")
    if not isinstance(after, int) or obj.get("id") != after + 1:
        return fallback
    with _seq_changed:
        recent = _recent_input
        if recent is None or after != recent[0]:
            return fallback
        _recent_input = None
        if time.monotonic() - recent[1] <= 0.5:
            return recent[2]
    return fallback


def handle_line(line):
    try:
        obj = json.loads(line)
    except Exception:
        return
    rid = obj.get("id")
    cmd = str(obj.get("cmd") or "")
    if cmd == "quit":
        emit_response(rid, {"ok": True})
        try:
            sys.stdout.flush()
        except Exception:
            pass
        os._exit(0)

    def run():
        global _recent_input
        uninit = False
        try:
            # UIA references survive across commands in the process MTA. Start Menu
            # shortcut discovery uses a thread-local STA. GDI/input need neither.
            if cmd in ("axtree", "axact", "sysinfo", "open_app"):
                flags = 0 if cmd in ("axtree", "axact") else 2
                uninit = ole32.CoInitializeEx(None, flags) >= 0
            if cmd in _FRAME_COMMANDS:
                _watch_frames()
            base = _snapshot_seqs()
            if cmd == "info":
                res = do_info(obj)
            elif cmd == "capture":
                if os.environ.get("DSD_HELPER_DEBUG") == "1":
                    log_err("[cap] start id=%s" % rid)
                res = _do_capture_serialized(obj)
                if os.environ.get("DSD_HELPER_DEBUG") == "1":
                    log_err("[cap] done id=%s ok=%s bytes=%s err=%s" % (rid, res.get("ok"), res.get("desktop_bytes"), res.get("error")))
                # 抓屏失败/串行忙时，用最近一张成功截图兜底（stale=true），避免整轮 Agent 因一次
                # 抓屏异常直接报错退出；上一张图最多只有几秒旧，模型能看到大致画面继续操作。
                if not res.get("ok") and not obj.get("force"):
                    fb = _capture_done_fallback()
                    if fb is not None:
                        fb["fallback_error"] = res.get("error") or "capture_failed"
                        res = fb
            elif cmd == "quickstate":
                res = quick_app_state()
                res["ok"] = True
            elif cmd == "sysinfo":
                res = do_sysinfo(obj)
            elif cmd == "status":
                res = {"ok": True, "frame_seq": frame_seq, "ax_seq": ax_seq, "ws_seq": ws_seq, "frame_ready": frame_ready}
            elif cmd == "wait_ui":
                res = wait_for_change(obj.get("wait"), _wait_ui_base(obj, base),
                                      visual_only=_is_vmware_foreground())
            elif cmd == "axtree":
                res = do_axtree(obj)
            elif cmd == "element_at":
                res = do_element_at(obj)
            elif cmd == "axinfo":
                res = do_axinfo(obj)
            elif cmd == "axact":
                with _action_lock:
                    res = do_axact(obj)
                res = _with_wait(obj, base, res)
            elif cmd == "type":
                res = do_type(obj, base)
                res = _with_wait(obj, base, res)
            elif cmd == "key":
                res = do_key(obj)
                res = _with_wait(obj, base, res)
            elif cmd == "click":
                res = do_click(obj)
                res = _with_wait(obj, base, res)
            elif cmd == "drag":
                res = do_drag(obj)
                res = _with_wait(obj, base, res)
            elif cmd == "scroll":
                res = do_scroll(obj)
                res = _with_wait(obj, base, res)
            elif cmd == "open_app":
                res = do_open_app(obj)
            elif cmd == "open_finder":
                res = do_open_finder(obj)
            elif cmd == "dock":
                res = do_dock(obj)
            elif cmd == "win":
                with _action_lock:
                    res = do_win(obj)
            elif cmd == "spotlight":
                res = do_spotlight(obj)
            elif cmd == "control_center":
                res = do_control_center(obj)
            elif cmd == "desktop":
                res = do_desktop(obj)
            elif cmd in ("perms", "request_perms"):
                res = {"ok": True, "ax": True, "screen": True, "listen": True}
            elif cmd == "trusted":
                res = {"ok": True, "trusted": True, "screen_recording": True}
            elif cmd == "activate":
                pid = int(obj.get("pid") or -1)
                wins = [w for w in _collect_windows(include_minimized=True, exclude_pid=-1, exclude_owners=["Electron", "DSDiveX"]) if w["pid"] == pid]
                act = False
                for w in wins:
                    act = force_foreground(w["id"], pid) or act
                res = {"ok": True, "active": bool(act)}
            else:
                res = {"ok": False, "error": "unknown_cmd"}
            if (cmd in ("click", "drag", "scroll", "key", "type", "axact")
                    and res.get("ok") and obj.get("wait") is None and isinstance(rid, int)):
                # The follow-up wait still requires a full stable_ms of quiet time.
                with _seq_changed:
                    _recent_input = (rid, time.monotonic(), base)
            emit_response(rid, res)
        except Exception as e:
            try:
                emit_response(rid, {"ok": False, "error": "helper_error: %s" % e})
            except Exception:
                pass
        finally:
            if uninit:
                ole32.CoUninitialize()

    threading.Thread(target=run, daemon=True).start()


def main():
    # Import once on the long-lived main thread. comtypes initializes COM on
    # its importing thread, keeping the MTA alive between axtree and axact.
    sys.coinit_flags = 0
    try:
        import comtypes  # noqa: F401
    except Exception as e:
        log_err("COM initialization unavailable: %s" % e)  # still allow capture and input
    try:
        _prerender_fonts()
    except Exception:
        pass
    threading.Thread(target=_frame_watcher, daemon=True).start()
    threading.Thread(target=_win_event_thread, daemon=True).start()
    threading.Thread(target=_kb_thread, daemon=True).start()
    stdin = sys.stdin.buffer
    while True:
        try:
            raw = stdin.readline()
            if not raw:
                break
            line = raw.decode("utf-8", errors="replace").strip()
            if line:
                handle_line(line)
        except KeyboardInterrupt:
            break
        except Exception as e:
            log_err("read loop error: %s" % e)
            time.sleep(0.05)


if __name__ == "__main__":
    main()
