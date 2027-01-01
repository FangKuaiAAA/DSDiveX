"""Windows helper regression tests. Set DSD_TEST_WIN_LIVE=1 for isolated Win32 checks."""
import ctypes
import json
import os
from pathlib import Path
import random
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

if sys.platform != "win32":
    raise unittest.SkipTest("requires Win32")

from PIL import Image

_tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "native/win"))
with patch.dict(os.environ, APPDATA=_tmp.name):
    import helper as h


def tearDownModule():
    if h._FAULT_FILE:
        h._FAULT_FILE.close()
    sys.stderr = h._orig_stderr
    _tmp.cleanup()


class CaptureTests(unittest.TestCase):
    def setUp(self):
        h._cap_last_result = None

    def test_resize_matches_full_frame_across_band_boundaries(self):
        for size, target in [((1920, 1080), (1750, 984)), ((3200, 2000), (1920, 1200)),
                             ((3840, 2160), (1920, 1080)), ((2560, 1600), (1920, 1200))]:
            with self.subTest(size=size), patch.object(h, "_RESIZE_THREADS", 6):
                img = Image.frombytes("RGB", size, random.Random(42).randbytes(3 * size[0] * size[1]))
                expected = img.resize(target, Image.LANCZOS)
                self.assertEqual(h._resize_desktop(img, target).tobytes(), expected.tobytes())

    def test_resize_fallbacks(self):
        img = Image.new("RGB", (1920, 1080), "green")
        for n, height in [(2, 720), (6, 719)]:
            with patch.object(h, "_RESIZE_THREADS", n), patch.object(h, "_resize_pool") as pool:
                self.assertEqual(h._resize_desktop(img, (1280, height)).size, (1280, height))
                pool.assert_not_called()
        with patch.object(h, "_RESIZE_THREADS", 6), patch.object(h, "_resize_pool", side_effect=RuntimeError):
            self.assertEqual(h._resize_desktop(img, (1280, 720)).getpixel((3, 3)), (0, 128, 0))

    def test_sequential_captures_are_fresh_and_sample_windows_once(self):
        size = (800, 450)
        images = [Image.new("RGB", size, color).tobytes("raw", "BGRX") for color in ("blue", "red")]
        with patch.dict(os.environ, DSD_CAPTURE_RAW="0"), \
             patch.object(h, "_grab_primary_rgb", side_effect=[(*size, raw) for raw in images]), \
             patch.object(h.user32, "GetCursorPos", return_value=1), \
             patch.object(h, "quick_app_state", side_effect=[{"ts_ms": 1}, {"ts_ms": 2}]) as state:
            a, b = [h._do_capture_serialized({}) for _ in range(2)]
        self.assertEqual(state.call_count, 2)
        self.assertEqual([v["app_snapshot"]["ts_ms"] for v in (a, b)], [1, 2])
        self.assertNotEqual(a["desktop_b64"], b["desktop_b64"])
        self.assertFalse(b.get("share"))

    def test_overlap_shares_only_a_success_and_force_bypasses_it(self):
        for force in (False, True):
            h._cap_last_result = None
            in_flight = {"ok": True, "frame": 1}
            # Another capture finishes just as the waiting caller obtains the lock.
            lock = Mock()

            def acquire(timeout):
                h._cap_last_result = (time.monotonic(), in_flight)
                return True

            lock.acquire.side_effect = acquire
            with patch.object(h, "_cap_serial_lock", lock), \
                 patch.object(h, "do_capture", return_value={"ok": True, "frame": 2}) as grab:
                result = h._do_capture_serialized({"force": force})
            self.assertEqual(result["frame"], 2 if force else 1)
            self.assertEqual(bool(result.get("share")), not force)
            self.assertEqual(grab.call_count, int(force))
            self.assertNotIn("share", in_flight)
            lock.release.assert_called_once()

    def test_busy_and_failure_do_not_corrupt_last_success(self):
        last = {"ok": True, "desktop_b64": "previous"}
        h._cap_last_result = (time.monotonic(), last)
        with patch.object(h, "_cap_serial_lock") as lock:
            lock.acquire.return_value = False
            self.assertEqual(h._do_capture_serialized({})["error"], "capture_busy")
            lock.release.assert_not_called()
        with patch.object(h, "do_capture", return_value={"ok": False}), \
             patch.object(h, "quick_app_state", return_value={}):
            self.assertFalse(h._do_capture_serialized({})["ok"])
            self.assertTrue(h._capture_done_fallback()["stale"])
        self.assertNotIn("stale", last)
        h._cap_last_result = (time.monotonic() - 6, last)
        self.assertIsNone(h._capture_done_fallback())

    def test_raw_png_and_pointer_clamping(self):
        def cursor(ptr):
            ptr._obj.x, ptr._obj.y = -5, 77
            return 1

        with patch.dict(os.environ, DSD_CAPTURE_RAW="1"), \
             patch.object(h, "_grab_primary_rgb", return_value=(32, 24, bytes(32*24*4))), \
             patch.object(h.user32, "GetCursorPos", side_effect=cursor), \
             patch.object(h, "quick_app_state", return_value={}):
            res = h.do_capture({})
        self.assertEqual(res["mime"], "image/png")
        self.assertEqual(res["mouse_px"], [0, 23])
        self.assertEqual(res["desktop_dim"], [32, 24])

    def test_deselect_and_release_even_if_blit_fails(self):
        with patch.object(h, "user32") as user, patch.object(h, "gdi32") as gdi, \
             patch.object(h, "primary_size", return_value=(800, 600)):
            user.GetDC.return_value = 1
            gdi.CreateCompatibleDC.return_value = 2
            gdi.CreateDIBSection.return_value = 3
            gdi.SelectObject.return_value = 4
            gdi.BitBlt.return_value = 0
            with self.assertRaisesRegex(RuntimeError, "BitBlt"):
                h._grab_primary_rgb()
            gdi.SelectObject.assert_called_with(2, 4)
            gdi.DeleteDC.assert_called_once_with(2)
            gdi.DeleteObject.assert_called_once_with(3)
            user.ReleaseDC.assert_called_once_with(None, 1)


class AppLookupTests(unittest.TestCase):
    def test_exact_aliases_and_stable_tie_breaks(self):
        apps = [{"name": "Visual Studio Code"}, {"name": "短名", "target": "C:/apps/code.exe"},
                {"name": "同长", "alias": "code"}, {"name": "Video Encoder"}]
        with patch.object(h, "_installed_cache", apps):
            self.assertEqual(h._resolve_installed("打开 VS Code"), (apps[1], 100))
            self.assertEqual(h._resolve_installed("VisualStudioCode"), (apps[0], 100))
            self.assertEqual(h._resolve_installed("opencode"), (None, 0))
            self.assertEqual(h._resolve_installed("Encoder"), (apps[3], 82))
        with patch.object(h, "_installed_cache", [apps[3]]):
            self.assertEqual(h._resolve_installed("code"), (None, 0))


class InputSafetyTests(unittest.TestCase):
    def setUp(self):
        # Mock the entire clipboard and input boundary, including delayed timers.
        def install(target, key, **kwargs):
            patcher = patch.object(target, key, **kwargs)
            self.addCleanup(patcher.stop)
            return patcher.start()

        self.seq, self.content = 1, "original"
        self.u = install(h, "user32")
        self.u.GetForegroundWindow.return_value = 15
        self.u.GetClipboardSequenceNumber.side_effect = lambda: self.seq
        self.u.CountClipboardFormats.return_value = 1
        install(h, "_clip_pending", new=None)
        install(h, "_read_open_clipboard", side_effect=lambda: self.content)
        self.writer = h._write_open_clipboard
        self.write = install(h, "_write_open_clipboard", side_effect=self.copy)
        self.tap = install(h, "_tap_key", return_value=True)
        self.unicode = install(h, "_send_unicode_text", return_value=True)
        install(h.threading, "Timer")
        install(h.time, "sleep")

    def copy(self, text):
        self.content, self.seq = text, self.seq + 1
        return True

    def test_restore_never_overwrites_a_new_copy(self):
        self.assertTrue(h._paste_text("first"))
        self.copy("user copy")
        h._restore_clipboard(h._clip_pending)
        self.assertEqual(self.content, "user copy")

    def test_consecutive_pastes_restore_only_the_original(self):
        self.assertTrue(h._paste_text("first"))
        previous = h._clip_pending
        self.assertTrue(h._paste_text("second"))
        h._restore_clipboard(previous)
        self.assertEqual(self.content, "second")
        h._restore_clipboard(h._clip_pending)
        self.assertEqual(self.content, "original")

    def test_nontext_clipboard_is_untouched(self):
        self.content = None
        self.assertEqual(h.do_type({"text": "你好"}, ())["method"], "unicode")
        self.assertFalse(h._paste_text("one\ntwo"))
        self.unicode.assert_called_once_with("你好")
        self.write.assert_not_called()
        self.tap.assert_not_called()

    def test_clipboard_failure_falls_back_to_unicode(self):
        with patch.object(h, "_ensure_vm_input_grab", return_value=False), \
             patch.object(h, "_paste_text", return_value=False):
            result = h.do_type({"text": "No. 1"}, ())
        self.assertTrue(result["ok"])
        self.assertEqual(result["method"], "unicode")
        self.unicode.assert_called_once_with("No. 1")

    def test_focus_or_clipboard_changed_before_paste(self):
        self.u.GetForegroundWindow.side_effect = [15, 16]
        self.assertFalse(h._paste_text("test"))
        self.u.GetForegroundWindow.side_effect = None
        h.time.sleep.side_effect = lambda _: self.copy("new")
        self.assertFalse(h._paste_text("test"))
        self.tap.assert_not_called()

    def test_failed_shortcuts_and_lost_search_focus_are_reported(self):
        self.tap.return_value = False
        self.assertFalse(h.do_key({"key": "enter"})["ok"])
        self.assertFalse(h._paste_text("test"))
        self.tap.return_value = True
        with patch.object(h, "_search_ui_focused", side_effect=[True, False]):
            self.assertFalse(h.do_spotlight({"query": "example"})["ok"])
        self.unicode.assert_not_called()

    def test_clipboard_allocation_is_freed_on_failure(self):
        with patch.object(h, "kernel32") as k, patch.object(h.ctypes, "memmove"):
            k.GlobalAlloc.return_value = 88
            self.u.SetClipboardData.return_value = None
            self.assertFalse(self.writer("abc"))
            k.GlobalFree.assert_called_once_with(88)

    def test_ax_action_rejects_a_different_foreground_window_or_process(self):
        el = Mock()
        with patch.object(h, "_ax_store", {"e1": (15, 20, el)}):
            for pid, hwnd in [(20, 16), (21, 15)]:
                with patch.object(h, "front_info", return_value=({"pid": pid}, hwnd)):
                    self.assertEqual(h.do_axact({"ref": "e1", "act": "focus"})["error"], "stale_ref")
        el.SetFocus.assert_not_called()


class VmInputTests(unittest.TestCase):
    def test_mouse_move_uses_absolute_sendinput_events(self):
        with patch.object(h, "primary_size", return_value=(1920, 1080)), \
             patch.object(h.user32, "GetCursorPos", return_value=1), \
             patch.object(h, "_send_inputs", return_value=1) as send, \
             patch.object(h.time, "sleep"):
            self.assertTrue(h._mouse_move_to(1919, 1079, steps=4, step_ms=0))
        self.assertEqual(send.call_count, 4)
        inp = send.call_args_list[-1].args[0][0]
        self.assertEqual(inp.u.mi.dwFlags, h.MOUSEEVENTF_MOVE | h.MOUSEEVENTF_ABSOLUTE)
        self.assertEqual((inp.u.mi.dx, inp.u.mi.dy), (65535, 65535))

    def test_click_moves_grabs_vm_and_sends_button_events(self):
        flags = []

        def send(arr):
            flags.extend(x.u.mi.dwFlags for x in arr)
            return len(arr)

        with patch.object(h, "_mouse_move_to", return_value=True) as move, \
             patch.object(h, "_ensure_vm_input_grab", return_value=True) as grab, \
             patch.object(h, "_send_inputs", side_effect=send), \
             patch.object(h.time, "sleep"):
            self.assertTrue(h._mouse_click(320, 480))
        move.assert_called_once_with(320, 480)
        grab.assert_called_once_with(320, 480)
        self.assertEqual(flags, [h.MOUSEEVENTF_LEFTDOWN, h.MOUSEEVENTF_LEFTUP])

    def test_vmware_console_grab_uses_ctrl_g(self):
        with patch.object(h, "_is_vmware_console_point", return_value=True), \
             patch.object(h, "_tap_key", return_value=True) as tap:
            self.assertTrue(h._ensure_vm_input_grab(320, 480))
        tap.assert_called_once_with(ord("G"), [0x11])

    def test_vmware_axtree_does_not_expose_host_shell_controls(self):
        with patch.object(h, "front_info", return_value=({"name": "VMware Workstation", "bundle": "vmware", "pid": 7}, 123)), \
             patch.object(h, "_win_title", return_value="Windows 10 x64 - VMware Workstation"):
            result = h.do_axtree({})
        self.assertTrue(result["vm"])
        self.assertIn("guest 内部控件树不可用", result["lines"][0])


class ActivityTests(unittest.TestCase):
    def test_event_during_input_survives_until_the_matching_batch_wait(self):
        replies = []
        def send(obj):
            ready = threading.Event()
            def collect(rid, response):
                replies.append((rid, response))
                ready.set()
            with patch.object(h, "emit_response", side_effect=collect):
                h.handle_line(json.dumps(obj))
                self.assertTrue(ready.wait(2))
            return replies[-1][1]

        with patch.object(h, "_recent_input", None), \
             patch.object(h, "do_key", side_effect=lambda _: h._bump("visual") or {"ok": True}):
            self.assertTrue(send({"cmd": "key", "id": 8})["ok"])
            result = send({"cmd": "wait_ui", "id": 9, "after_id": 8, "wait": {"stable_ms": 10}})
            self.assertEqual(result["status"], "confirmed")
            self.assertEqual(result["source"], "visual")
            self.assertGreaterEqual(result["elapsed_ms"], 10)
            self.assertIsNone(h._recent_input)

    def test_unrelated_or_old_input_does_not_confirm_a_new_wait(self):
        for age, after, rid in [(1.0, 8, 9), (0, 7, 8), (0, 8, 10), (0, None, 9)]:
            recent = (8, time.monotonic() - age, (1, 2, 3))
            with patch.object(h, "_recent_input", recent):
                fallback = (2, 3, 4)
                self.assertEqual(h._wait_ui_base({"id": rid, "after_id": after}, fallback), fallback)

    def test_wait_deadlines_and_sources(self):
        base = h._snapshot_seqs()
        self.assertEqual(h.wait_for_change({"nochange_ms": 20}, base)["status"], "no_change")
        for source in ("ax", "visual", "app"):
            base = h._snapshot_seqs()
            h._bump(source)
            result = h.wait_for_change({"stable_ms": 0}, base)
            self.assertEqual((result["status"], result["source"]), ("confirmed", source))
        self.assertEqual(h.wait_for_change({"stable_ms": 900, "max_ms": 30}, base)["status"], "animating")

    def test_min_duration_prevents_confirming_before_navigation_can_paint(self):
        base = h._snapshot_seqs()
        h._bump("visual")
        result = h.wait_for_change({"min_ms": 45, "stable_ms": 0, "max_ms": 120}, base)
        self.assertEqual(result["status"], "confirmed")
        self.assertGreaterEqual(result["elapsed_ms"], 40)

    def test_vmware_visual_only_wait_ignores_host_ax_noise(self):
        base = h._snapshot_seqs()
        h._bump("ax")
        result = h.wait_for_change({"nochange_ms": 20}, base, visual_only=True)
        self.assertEqual((result["status"], result["source"]), ("no_change", "none"))

    def test_event_wakes_waiter(self):
        base = h._snapshot_seqs()
        timer = threading.Timer(0.02, h._bump, ("visual",))
        timer.start()
        self.addCleanup(timer.join)
        result = h.wait_for_change({"nochange_ms": 400, "stable_ms": 5}, base)
        self.assertEqual(result["source"], "visual")
        self.assertLess(result["elapsed_ms"], 350)

    def test_idle_sampling_wakes_on_demand(self):
        with patch.object(h, "_frame_active_until", 0), patch.object(h, "_frame_activity") as activity:
            h._watch_frames()
            self.assertGreater(h._frame_active_until, time.monotonic())
            activity.notify.assert_called_once()

    def test_cache_navigation_falls_back_to_current_element(self):
        owner = Mock()
        owner.ElementFromHandleBuildCache.side_effect = OSError("provider does not support caching")
        el, cached = h._uia_visit(owner, "ElementFromHandle", 123, object())
        self.assertFalse(cached)
        self.assertIs(el, owner.ElementFromHandle.return_value)
        owner.ElementFromHandle.assert_called_once_with(123)

    def test_ax_rejects_unavailable_and_stale_refs(self):
        with h._ax_busy:
            self.assertEqual(h.do_axact({"ref": "e1"})["error"], "uia_busy")
        self.assertEqual(h.do_axact({"ref": "unknown"})["error"], "stale_ref")


class DesktopTests(unittest.TestCase):
    def test_known_folders_use_current_shell_locations(self):
        folders = h.known_folders()
        self.assertTrue(folders)
        for name, value in folders.items():
            with self.subTest(name=name):
                self.assertTrue(os.path.isabs(value), value)

    def test_element_at_maps_normalized_point_to_uia_control(self):
        element = Mock()
        element.CurrentName = "保存"
        element.CurrentAutomationId = "saveBtn"
        element.CurrentClassName = "Button"
        element.CurrentControlType = 50000
        uia = Mock()
        uia.ElementFromPoint.return_value = element
        with patch.object(h, "primary_size", return_value=(1920, 1080)), patch.object(h, "_uia", return_value=uia):
            result = h.do_element_at({"x": 500, "y": 500})
        self.assertTrue(result["ok"])
        self.assertEqual(result["name"], "保存")
        self.assertEqual(result["automation_id"], "saveBtn")
        self.assertEqual(result["control_type"], "Button")
        point = uia.ElementFromPoint.call_args.args[0]
        self.assertEqual((point.x, point.y), (960, 540))

    def test_axinfo_exposes_control_name_for_destructive_action_guard(self):
        element = Mock()
        element.CurrentName = "删除"
        element.CurrentAutomationId = "DeleteButton"
        element.CurrentControlType = 50000
        old = h._ax_store
        h._ax_store = {"e1": (0, 0, element)}
        try:
            result = h.do_axinfo({"ref": "e1"})
        finally:
            h._ax_store = old
        self.assertTrue(result["ok"])
        self.assertEqual(result["name"], "删除")

    def test_desktop_actions_use_native_windows_shortcuts(self):
        expected = {
            "show": (ord("D"), [0x5B]),
            "taskview": (0x09, [0x5B]),
            "next": (0x27, [0x5B, 0x11]),
            "prev": (0x25, [0x5B, 0x11]),
            "new": (ord("D"), [0x5B, 0x11]),
            "close": (0x73, [0x5B, 0x11]),
            "maximize": (0x26, [0x5B]),
            "restoredown": (0x28, [0x5B]),
            "snapleft": (0x25, [0x5B]),
            "snapright": (0x27, [0x5B]),
            "minimizeall": (ord("M"), [0x5B]),
            "restoreall": (ord("M"), [0x5B, 0x10]),
        }
        with patch.object(h, "_tap_key", return_value=True) as tap:
            for action, (vk, mods) in expected.items():
                with self.subTest(action=action):
                    tap.reset_mock()
                    result = h.do_desktop({"action": action})
                    self.assertTrue(result["ok"])
                    self.assertEqual(result["action"], action)
                    tap.assert_called_once_with(vk, mods)

    def test_desktop_rejects_unknown_and_reports_input_failure(self):
        self.assertEqual(h.do_desktop({"action": "bogus"})["error"], "unknown_desktop_action")
        with patch.object(h, "_tap_key", return_value=False):
            self.assertEqual(h.do_desktop({"action": "show"})["error"], "input_failed")


@unittest.skipUnless(os.getenv("DSD_TEST_WIN_LIVE") == "1", "opt-in live Windows checks")
class WindowsIntegrationTests(unittest.TestCase):
    def test_gdi_handles_in_short_lived_threads(self):
        from concurrent.futures import ThreadPoolExecutor
        h.kernel32.GetCurrentProcess.restype = ctypes.c_void_p
        h.user32.GetGuiResources.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        proc = h.kernel32.GetCurrentProcess()
        for fallback in (False, True):
            before = h.user32.GetGuiResources(proc, 0)
            for _ in range(12):
                with ThreadPoolExecutor(max_workers=1) as worker:
                    if fallback:
                        with patch.object(h.gdi32, "CreateDIBSection", return_value=0):
                            data = worker.submit(h._grab_thumb).result()
                    else:
                        data = worker.submit(h._grab_thumb).result()
                    self.assertEqual(len(data), 96 * 54 * 4)
            self.assertEqual(h.user32.GetGuiResources(proc, 0), before)

    def test_value_and_invoke_on_private_controls(self):
        # A private, off-screen, non-activating tool window. Never send physical input.
        from ctypes import wintypes as wt
        from queue import Queue
        import comtypes
        u = h.user32
        u.CreateWindowExW.argtypes = [wt.DWORD, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD, ctypes.c_int,
                                      ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.HWND, wt.HMENU,
                                      wt.HINSTANCE, ctypes.c_void_p]
        u.CreateWindowExW.restype = wt.HWND
        u.DestroyWindow.argtypes = [wt.HWND]
        windows = Queue()

        def owner():
            hwnd = u.CreateWindowExW(0x08000080, "Static", "fixture", 0x80000000,
                                     -32000, -32000, 400, 200, None, None, None, None)
            for i, cls in enumerate(["Edit", "Button"]):
                u.CreateWindowExW(0, cls, "item", 0x50010000, 5, 5 + 40*i, 180, 30, hwnd, i + 1, None, None)
            u.ShowWindow(hwnd, 4)
            windows.put(hwnd)
            msg = wt.MSG()
            while u.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                u.DispatchMessageW(ctypes.byref(msg))
            u.DestroyWindow(hwnd)

        thread = threading.Thread(target=owner, daemon=True)
        thread.start()
        hwnd = windows.get(timeout=3)
        try:
            self.assertTrue(hwnd)
            with patch.object(h, "front_info", return_value=({"name": "fixture"}, hwnd)), \
                 patch.object(h, "_tap_key", side_effect=AssertionError) as keys, \
                 patch.object(h, "_paste_text", side_effect=AssertionError) as paste, \
                 patch.object(h, "_mouse_click", side_effect=AssertionError) as click:
                lines = h.do_axtree({})["lines"]
                edit = next(s for s in lines if " TextField" in s)
                button = next(s for s in lines if " Button" in s)
                self.assertIn("set", edit)
                self.assertIn("press", button)
                self.assertTrue(h.do_axact({"ref": edit.split()[0], "act": "set", "text": "updated"})["ok"])
                self.assertTrue(h.do_axact({"ref": button.split()[0], "act": "press"})["ok"])
                self.assertIn('val="updated"', "\n".join(h.do_axtree({})["lines"]))
                for fallback in (keys, paste, click):
                    fallback.assert_not_called()
        finally:
            u.PostThreadMessageW(thread.native_id, 0x0012, 0, 0)
            thread.join(3)


if __name__ == "__main__":
    unittest.main()
