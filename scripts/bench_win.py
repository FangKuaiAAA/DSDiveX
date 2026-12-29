"""Compare a trusted baseline native/win/helper.py with this checkout, on Windows.

The default uses a deterministic synthetic screen. --live also samples the
primary display in memory. No images, titles or control values are printed.
"""
import argparse
import importlib.util
import json
import math
import os
from pathlib import Path
import statistics
import tempfile
import threading
import time
from unittest.mock import patch

from PIL import Image, ImageDraw


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def compare(label, pair, run, n):
    samples = [[], []]
    for i in range(-2, n):
        # Alternate order to reduce drift. Setup and equivalence checks are not timed.
        for j in (i % 2, 1 - i % 2):
            elapsed = run(pair[j], i)
            if i >= 0:
                samples[j].append(elapsed * 1000)
    a, b = map(statistics.median, samples)
    p95 = [sorted(s)[math.ceil(n * 0.95) - 1] for s in samples]
    print(f"{label}: median {a:.3f} -> {b:.3f} ms ({a / b:.2f}x), p95 {p95[0]:.3f} -> {p95[1]:.3f} ms")


def frame(size):
    img = Image.linear_gradient("L").resize(size).convert("RGB")
    draw = ImageDraw.Draw(img)
    for x in range(0, size[0], 43):
        draw.line((x, 0, size[0] - x, size[1] - 1), (x % 256, 100, 42), 2)
    return img


def draw(mod, image, k, pos):
    return mod._draw_mouse_marker(mod._draw_rulers(image, k), *pos, k)


def render(mod, raw, size):
    with patch.object(mod, "_grab_primary_rgb", return_value=(*size, raw)), \
         patch.object(mod, "quick_app_state", return_value={}), \
         patch.object(mod.user32, "GetCursorPos", return_value=1):
        return capture(mod)


def capture(mod):
    start = time.perf_counter()
    res = mod._do_capture_serialized({"force": True})
    seconds = time.perf_counter() - start
    if not res["ok"] or res.get("share") or res.get("stale"):
        raise RuntimeError(res.get("error", "expected a fresh frame"))
    return seconds, res


def lookup_batch(pair, n):
    apps = [{"name": f"Example Editor {i}", "alias": f"工具 {i}", "target": f"C:/Apps/Editor{i}.exe"}
            for i in range(200)]
    queries = ["Editor37", "启动 工具 77", "ExampleEditor153", "editor199"]
    with patch.object(pair[0], "_installed_cache", apps), patch.object(pair[1], "_installed_cache", apps):
        for q in queries + ["Editor", "工具", "open Editor", "Unknown"]:
            if pair[0]._resolve_installed(q) != pair[1]._resolve_installed(q):
                raise AssertionError(f"different lookup result for {q}")

        def lookup(mod, i):
            start = time.perf_counter()
            for q in queries:
                mod._resolve_installed(q)
            return (time.perf_counter() - start) / len(queries)

        compare("exact lookup, 200 apps, ms/query", pair, lookup, n)


def early_change(mod, i):
    """One synthetic visual event during input, no later events or real keyboard calls."""
    def simulated_key(_):
        mod._bump("visual")
        return {"ok": True}

    def request(cmd, rid, **kwargs):
        ready = threading.Event()
        def response(_, result):
            assert result["ok"]
            ready.set()

        with patch.object(mod, "emit_response", response):
            mod.handle_line(json.dumps(dict(cmd=cmd, id=rid, **kwargs)))
            if not ready.wait(3):
                raise RuntimeError("helper did not respond")

    with patch.object(mod, "do_key", simulated_key):
        rid = 100 + i * 2
        request("key", rid)
        start = time.perf_counter()
        request("wait_ui", rid + 1, after_id=rid, wait={"stable_ms": 70, "nochange_ms": 200, "max_ms": 400})
        return time.perf_counter() - start


def main(pair, args):
    lookup_batch(pair, args.n)
    for size, k in [((640, 360), 1.0), ((1152, 720), 1.125), ((1749, 984), 1749/1536),
                    ((1920, 1200), 1.25), ((900, 1435), 1.121)]:
        w, h = size
        image = frame(size)
        positions = [(0, 0), (w-1, 0), (0, h-1), (w-1, h-1), (w//2, h//2), (w-34, h-30)]
        for point in positions:
            a, b = [draw(m, image.copy(), k, point) for m in pair]
            if a.tobytes() != b.tobytes():
                raise AssertionError(f"different pixels at {size}, {point}")

        def annotate(mod, i):
            fresh = image.copy()
            start = time.perf_counter()
            result = draw(mod, fresh, k, positions[i % len(positions)])
            elapsed = time.perf_counter() - start
            assert result.size == size
            return elapsed

        if w >= 1152:
            compare(f"rulers + pointer {w}x{h}", pair, annotate, args.n)
    print("All 30 overlay comparisons are byte-identical.")

    for size in [(1920, 1080), (3200, 2000), (3840, 2160)]:
        raw = frame(size).tobytes("raw", "BGRX")
        a, b = [render(m, raw, size)[1] for m in pair]
        for key in ("desktop_dim", "canvas_dim", "mouse_px", "full_px", "mime", "desktop_b64"):
            if a[key] != b[key]:
                raise AssertionError(f"different {key} at {size}")
        compare(f"BGRX through JPEG/base64 {size}", pair, lambda m, i: render(m, raw, size)[0], args.n)

    compare("wait_ui after a simulated change during input", pair, early_change, args.n)
    if args.live:
        compare(f"live GDI through base64 {pair[1].primary_size()}", pair,
                lambda m, i: capture(m)[0], args.n)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path, help="path to the baseline helper.py")
    parser.add_argument("--live", action="store_true")
    parser.add_argument("-n", type=int, default=25)
    options = parser.parse_args()
    if options.n < 1:
        parser.error("n must be positive")
    os.environ.pop("DSD_CAPTURE_RAW", None)
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
        os.environ["APPDATA"] = tmp
        modules = (load(options.before, "before"),
                   load(Path(__file__).resolve().parents[1] / "native/win/helper.py", "after"))
        try:
            main(modules, options)
        finally:
            for module in modules:
                if module._FAULT_FILE:
                    module._FAULT_FILE.close()
