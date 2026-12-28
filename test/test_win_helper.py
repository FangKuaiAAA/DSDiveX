"""Windows helper regression tests. Set DSD_TEST_WIN_LIVE=1 for isolated Win32 checks."""
import ctypes
import os
from pathlib import Path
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


class ActivityTests(unittest.TestCase):
    def test_wait_deadlines_and_sources(self):
        base = h._snapshot_seqs()
        self.assertEqual(h.wait_for_change({"nochange_ms": 20}, base)["status"], "no_change")
        for source in ("ax", "visual", "app"):
            base = h._snapshot_seqs()
            h._bump(source)
            result = h.wait_for_change({"stable_ms": 0}, base)
            self.assertEqual((result["status"], result["source"]), ("confirmed", source))
        self.assertEqual(h.wait_for_change({"stable_ms": 900, "max_ms": 30}, base)["status"], "animating")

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
