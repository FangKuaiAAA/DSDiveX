#!/usr/bin/env python3
# DSDiveX voice worker: continuous 16k mono capture -> Silero VAD state machine
# (pre-roll 640ms, endpoint silence 300ms) -> ASR.
# ASR modes:
#   local sensevoice : SenseVoice-Small (sherpa-onnx) non-streaming ASR
#   local qwen3mlx   : Qwen3-ASR-0.6B on Apple MLX (macOS)
#   local qwen3vulkan: Qwen3-ASR-0.6B GGUF via llama.cpp llama-server (Vulkan / CPU),
#                      Windows port (replaces MLX)
#   --cloud          : skip local ASR; emit {"event":"segment","wav_b64":...} for cloud ASR
# Protocol: one JSON object per stdout line:
#   {"event":"ready"} / {"event":"voice_start"} / {"event":"voice_end"} /
#   {"event":"segment","wav_b64":...} / {"event":"final","text":...}
import argparse
import base64
import collections
import gc
import io
import json
import os
import queue
import re
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import wave

import numpy as np

# Windows 下 stdout 接管道时默认编码是系统 ANSI 代码页（简体中文 Windows 为 cp936/GBK），
# 而 Node 侧按 UTF-8 解码：不强制 UTF-8 的话，转写出的中文文本写到管道就成了乱码
# （模型输出本身正常，界面显示的状态区文本却是乱码）。显式固定 UTF-8。
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
except Exception:
    pass
try:
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def release_mlx():
    """释放 MLX 的 Metal 缓冲区缓存 + 触发 GC。

    MLX 会把用完的 buffer 留在缓存里以便复用；音频长度每句都不同，缓存会
    一路涨到内存上限（实测 16 句就涨到 6.8GB）。每次转写后清一次即可让占用
    保持平稳，实测对单句耗时没有影响。
    """
    try:
        import mlx.core as mx
        mx.clear_cache()
    except Exception:
        pass
    gc.collect()


def mlx_mem_mb():
    try:
        import mlx.core as mx
        return [round(mx.get_active_memory() / 1e6), round(mx.get_cache_memory() / 1e6)]
    except Exception:
        return None


MIN_GEN_TOKENS = 64  # 至少留给生成的 token（"language X<asr_text>" + 少量正文）
AUDIO_SAFETY = 1.03  # 音频 token 估算安全系数


def fit_budget(budget, samples, hotwords):
    """把一次转写压进 max_context 预算。

    预算 = 系统提示固定开销 + 热词 context token + 音频 token + 生成 token。
    顺序：先保生成，再砍热词，最后才裁音频。返回 (samples, context_text, max_tokens, info)。
    """
    max_ctx = int(budget["max_context"])
    overhead = int(budget["overhead"])
    rate = float(budget["rate"]) * AUDIO_SAFETY
    tok = budget.get("tok")

    def n_audio_for(n_samples):
        return int(np.ceil(n_samples / 16000.0 * rate)) + 2

    n_audio = n_audio_for(len(samples))
    ctx_text = (hotwords or "").strip() or None
    ctx_ids = tok.encode(ctx_text) if (ctx_text and tok is not None) else []

    # 1) 热词超预算：从尾部截断（重新编码确认，避免解码后再编码变长）
    guard = 0
    while ctx_ids and overhead + n_audio + len(ctx_ids) + MIN_GEN_TOKENS > max_ctx and guard < 64:
        guard += 1
        keep = max(0, int(len(ctx_ids) * 0.9) - 1)
        ctx_ids = ctx_ids[:keep]
        ctx_text = (tok.decode(ctx_ids).strip() or None) if keep else None
        ctx_ids = tok.encode(ctx_text) if ctx_text else []

    # 2) 音频还是放不下：裁音频尾部，保证生成预算
    trimmed_ms = 0
    gen_budget = max_ctx - overhead - n_audio - len(ctx_ids)
    if gen_budget < MIN_GEN_TOKENS:
        allowed = max_ctx - overhead - len(ctx_ids) - MIN_GEN_TOKENS
        max_samples = int(max(0.0, (allowed - 2) / rate) * 16000)
        if 0 < max_samples < len(samples):
            trimmed_ms = round((len(samples) - max_samples) / 16.0)
            samples = samples[:max_samples]
            n_audio = n_audio_for(len(samples))
        gen_budget = max_ctx - overhead - n_audio - len(ctx_ids)

    dur_s = len(samples) / 16000.0
    auto_max = max(256, int(dur_s * 50))
    max_tokens = max(MIN_GEN_TOKENS, min(auto_max, gen_budget))
    info = {
        "ctx_tokens": len(ctx_ids),
        "audio_tokens_est": n_audio,
        "max_tokens": max_tokens,
        "prompt_total_est": overhead + len(ctx_ids) + n_audio,
        "trimmed_ms": trimmed_ms,
        "over_budget": gen_budget < MIN_GEN_TOKENS,
    }
    return samples, ctx_text, max_tokens, info


# 本地 llama-server 请求绕过系统/环境代理（HTTP_PROXY 存在时 urllib 默认会把 127.0.0.1 也发给代理）
_LOCAL_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _local_open(req, timeout=30):
    if isinstance(req, str):
        req = urllib.request.Request(req)
    return _LOCAL_OPENER.open(req, timeout=timeout)


def fit_budget_vk(budget, samples, hottext):
    """Vulkan (llama-server) 版本上下文预算：没有本地 tokenizer，用保守估算。

    预算 = 固定开销 + 热词 context + 音频 token + 生成 token。顺序同 MLX：先保生成，
    再砍热词，最后才裁音频尾部。返回 (samples, context_text, max_tokens, info)。
    """
    max_ctx = int(budget["max_context"])
    overhead = int(budget["overhead"])
    rate = float(budget["rate"])

    def n_audio_for(n):
        return int(np.ceil(n / 16000.0 * rate)) + 2

    def ctx_tokens(t):
        if not t:
            return 0
        cjk = sum(1 for ch in t if ord(ch) >= 0x2E80)
        other = len(t) - cjk
        return int(cjk + other * 0.5) + 8

    n_audio = n_audio_for(len(samples))
    ctx = (hottext or "").strip() or None
    ct = ctx_tokens(ctx)
    guard = 0
    while ctx and overhead + n_audio + ct + MIN_GEN_TOKENS > max_ctx and guard < 64:
        guard += 1
        keep = max(0, int(len(ctx) * 0.9) - 1)
        ctx = (ctx[:keep].rstrip() or None) if keep else None
        ct = ctx_tokens(ctx)

    trimmed_ms = 0
    gen_budget = max_ctx - overhead - n_audio - ct
    if gen_budget < MIN_GEN_TOKENS:
        allowed = max_ctx - overhead - ct - MIN_GEN_TOKENS
        max_samples = int(max(0.0, allowed / rate) * 16000)
        if 0 < max_samples < len(samples):
            trimmed_ms = round((len(samples) - max_samples) / 16.0)
            samples = samples[:max_samples]
            n_audio = n_audio_for(len(samples))
        gen_budget = max_ctx - overhead - n_audio - ct

    dur_s = len(samples) / 16000.0
    auto_max = max(256, int(dur_s * 50))
    max_tokens = max(MIN_GEN_TOKENS, min(auto_max, gen_budget))
    info = {
        "ctx_tokens": ct,
        "audio_tokens_est": n_audio,
        "max_tokens": max_tokens,
        "prompt_total_est": overhead + ct + n_audio,
        "trimmed_ms": trimmed_ms,
        "over_budget": gen_budget < MIN_GEN_TOKENS,
    }
    return samples, ctx, max_tokens, info


class VulkanASR:
    """Qwen3-ASR-0.6B GGUF through llama.cpp `llama-server` (Vulkan backend).

    Replaces the MLX runtime on Windows: `llama-server` is started once as a child
    process (local model + mmproj audio projector, context = max_context), each
    utterance is posted to `/v1/chat/completions` as an `input_audio` WAV part.
    The server keeps its own KV cache / compute buffers, so there is no per-sentence
    cache growth like MLX; we only gc.collect() after each transcription.
    """

    def __init__(self, server, model, mmproj, max_context):
        self.server = server
        self.model = model
        self.mmproj = mmproj
        self.max_context = int(max_context)
        self.proc = None
        self.port = None
        self._job = None
        self._api = "chat"  # "chat" = /v1/chat/completions(input_audio) ; "transcriptions" = /v1/audio/transcriptions
        self.logs = collections.deque(maxlen=120)
        self._dev_text = None
        self._spawn()

    @staticmethod
    def _free_port():
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            s.bind(("127.0.0.1", 0))
            return int(s.getsockname()[1])
        finally:
            s.close()

    def _device_hint(self):
        if self._dev_text is None:
            try:
                r = subprocess.run([self.server, "--list-devices"], capture_output=True, text=True,
                                   timeout=15, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                self._dev_text = (r.stdout or "") + (r.stderr or "")
            except Exception:
                self._dev_text = ""
        return self._dev_text

    def _env(self):
        env = dict(os.environ)
        low = self._device_hint().lower()
        # AMD / Intel 核显的 Vulkan 驱动常报告支持 coopmat / int-dot 但实际初始化失败
        # （llama.cpp #369 / Vulkan ErrorExtensionNotPresent）：默认关闭这些扩展，可用环境变量覆盖。
        if "amd" in low or "radeon" in low or "intel" in low or env.get("DSD_VK_SAFE") == "1":
            env.setdefault("GGML_VK_DISABLE_COOPMAT", "1")
            env.setdefault("GGML_VK_DISABLE_COOPMAT2", "1")
            env.setdefault("GGML_VK_DISABLE_INTEGER_DOT_PRODUCT", "1")
        return env

    def _reader(self, stream):
        try:
            for line in stream:
                line = line.rstrip()
                if line:
                    self.logs.append(line)
        except Exception:
            pass

    def _assign_job(self):
        """Windows：把 llama-server 放进 KILL_ON_JOB_CLOSE 的 Job，worker 被宿主强杀时子进程一并退出。"""
        if os.name != "nt":
            return
        try:
            import ctypes
            from ctypes import wintypes
            k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            k32.CreateJobObjectW.restype = wintypes.HANDLE
            k32.CreateJobObjectW.argtypes = [wintypes.LPVOID, wintypes.LPCWSTR]

            class _IO_COUNTERS(ctypes.Structure):
                _fields_ = [(n, ctypes.c_ulonglong) for n in (
                    "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                    "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]

            class _BASIC(ctypes.Structure):
                _fields_ = [
                    ("PerProcessUserTimeLimit", ctypes.c_int64),
                    ("PerJobUserTimeLimit", ctypes.c_int64),
                    ("LimitFlags", wintypes.DWORD),
                    ("MinimumWorkingSetSize", ctypes.c_size_t),
                    ("MaximumWorkingSetSize", ctypes.c_size_t),
                    ("ActiveProcessLimit", wintypes.DWORD),
                    ("Affinity", ctypes.c_size_t),
                    ("PriorityClass", wintypes.DWORD),
                    ("SchedulingClass", wintypes.DWORD),
                ]

            class _EXT(ctypes.Structure):
                _fields_ = [
                    ("BasicLimitInformation", _BASIC),
                    ("IoInfo", _IO_COUNTERS),
                    ("ProcessMemoryLimit", ctypes.c_size_t),
                    ("JobMemoryLimit", ctypes.c_size_t),
                    ("PeakProcessMemoryUsed", ctypes.c_size_t),
                    ("PeakJobMemoryUsed", ctypes.c_size_t),
                ]

            job = k32.CreateJobObjectW(None, None)
            if not job:
                return
            info = _EXT()
            info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            k32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD]
            k32.SetInformationJobObject.restype = wintypes.BOOL
            if not k32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)):
                k32.CloseHandle(job)
                return
            k32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
            k32.AssignProcessToJobObject.restype = wintypes.BOOL
            if k32.AssignProcessToJobObject(job, int(self.proc._handle)):
                self._job = job
            else:
                k32.CloseHandle(job)
        except Exception:
            pass

    def _spawn(self):
        self.port = self._free_port()
        cmd = [
            self.server, "-m", self.model, "--mmproj", self.mmproj, "--jinja",
            "--host", "127.0.0.1", "--port", str(self.port),
            "-c", str(self.max_context), "-ngl", "99", "-np", "1", "--no-webui",
        ]
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        self.proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                     stderr=subprocess.STDOUT, text=True, encoding="utf-8",
                                     errors="replace", env=self._env(), creationflags=flags)
        self._assign_job()
        threading.Thread(target=self._reader, args=(self.proc.stdout,), daemon=True).start()
        deadline = time.time() + 180.0
        base = "http://127.0.0.1:%d" % self.port
        while time.time() < deadline:
            rc = self.proc.poll()
            if rc is not None:
                tail = " | ".join(list(self.logs)[-6:])
                self.close()
                raise RuntimeError("llama-server exited code=%s %s" % (rc, tail[:600]))
            try:
                with _local_open(base + "/health", timeout=2) as r:
                    body = r.read().decode("utf-8", "replace")
                    if r.status == 200 and '"ok"' in body:
                        return
            except urllib.error.HTTPError as e:
                if e.code not in (503, 404):
                    pass
            except Exception:
                pass
            time.sleep(0.25)
        tail = " | ".join(list(self.logs)[-6:])
        self.close()
        raise RuntimeError("llama-server not ready within 180s: " + tail[:600])

    @staticmethod
    def _clean_text(content):
        text = re.sub(r"<\|[^|]*\|>", "", str(content)).strip()
        # Parse the boundary before stripping tags. A greedy language-name match
        # otherwise consumes most of a short Chinese or English command.
        _, marker, body = text.partition("<asr_text>")
        if marker:
            return body.strip()
        return re.sub(r"^language[ \t]+[A-Za-z\u4e00-\u9fff\- ]{2,24}\r?\n",
                      "", text, count=1, flags=re.I).strip()

    @staticmethod
    def _wav_bytes(samples):
        pcm = np.clip(samples, -1.0, 1.0)
        pcm16 = (pcm * 32767.0).astype("<i2")
        bio = io.BytesIO()
        with wave.open(bio, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(16000)
            w.writeframes(pcm16.tobytes())
        return bio.getvalue()

    def _transcribe_chat(self, wav_bytes, context, max_tokens):
        b64 = base64.b64encode(wav_bytes).decode("ascii")
        payload = {
            "messages": [
                {"role": "system", "content": context or ""},
                {"role": "user", "content": [
                    {"type": "input_audio", "input_audio": {"data": b64, "format": "wav"}},
                ]},
            ],
            "temperature": 0,
            "max_tokens": int(max_tokens),
            "stream": False,
        }
        req = urllib.request.Request(
            "http://127.0.0.1:%d/v1/chat/completions" % self.port,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with _local_open(req, timeout=90) as r:
                raw = r.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                detail = e.read().decode("utf-8", "replace")[:300]
            except Exception:
                pass
            err = RuntimeError("llama-server HTTP %s %s" % (e.code, detail))
            err.http_status = e.code  # type: ignore[attr-defined]
            raise err
        except Exception as e:
            raise RuntimeError("llama-server request failed: %s" % e)
        j = json.loads(raw)
        msg = ((j.get("choices") or [{}])[0] or {}).get("message") or {}
        content = msg.get("content") or ""
        if isinstance(content, list):
            content = " ".join(str(p.get("text", "")) if isinstance(p, dict) else str(p) for p in content)
        return self._clean_text(content), {"usage": j.get("usage") or {}, "timings": j.get("timings") or {}, "api": "chat"}

    def _transcribe_audio_api(self, wav_bytes, context, max_tokens):
        """/v1/audio/transcriptions（multipart，字段 file/response_format/model）——llama.cpp b13733 内置该端点
        （内部转成 OpenAI Chat Completions 的 input_audio 请求）。"""
        boundary = "----DSDiveX" + os.urandom(8).hex()

        def field(name, value):
            return ("--%s\r\nContent-Disposition: form-data; name=\"%s\"\r\n\r\n%s\r\n" % (boundary, name, value)).encode("utf-8")

        body = b"".join([
            ("--%s\r\nContent-Disposition: form-data; name=\"file\"; filename=\"speech.wav\"\r\n"
             "Content-Type: audio/wav\r\n\r\n" % boundary).encode("utf-8"),
            wav_bytes, b"\r\n",
            field("model", "qwen3-asr"),
            field("response_format", "json"),
        ])
        if context:
            body += field("prompt", context)
        body += ("--%s--\r\n" % boundary).encode("utf-8")
        req = urllib.request.Request(
            "http://127.0.0.1:%d/v1/audio/transcriptions" % self.port,
            data=body,
            headers={"Content-Type": "multipart/form-data; boundary=" + boundary},
            method="POST",
        )
        try:
            with _local_open(req, timeout=90) as r:
                raw = r.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                detail = e.read().decode("utf-8", "replace")[:300]
            except Exception:
                pass
            raise RuntimeError("llama-server HTTP %s %s" % (e.code, detail))
        except Exception as e:
            raise RuntimeError("llama-server request failed: %s" % e)
        j = json.loads(raw)
        content = j.get("text")
        if content is None:
            msg = ((j.get("choices") or [{}])[0] or {}).get("message") or {}
            content = msg.get("content") or ""
        return self._clean_text(content), {"usage": j.get("usage") or {}, "timings": j.get("timings") or {}, "api": "transcriptions"}

    def transcribe(self, samples, context, max_tokens):
        wav_bytes = self._wav_bytes(samples)
        if self._api == "transcriptions":
            return self._transcribe_audio_api(wav_bytes, context, max_tokens)
        try:
            return self._transcribe_chat(wav_bytes, context, max_tokens)
        except RuntimeError as e:
            status = getattr(e, "http_status", None)
            detail = str(e)
            if status in (400, 404, 405, 415, 422) or "input_audio" in detail or "content part" in detail.lower():
                # 某些构建/模板不接受 chat.completions 的 input_audio 内容部件：改用转录端点并记住选择
                try:
                    text, extra = self._transcribe_audio_api(wav_bytes, context, max_tokens)
                    self._api = "transcriptions"
                    sys.stderr.write("qwen3vulkan: chat input_audio rejected (%s); switched to /v1/audio/transcriptions\n" % detail[:160])
                    return text, extra
                except Exception as e2:  # noqa
                    raise RuntimeError("%s ; transcriptions fallback failed: %s" % (detail, e2))
            raise

    def close(self):
        p = self.proc
        self.proc = None
        if p is not None:
            try:
                if p.poll() is None:
                    p.terminate()
                    try:
                        p.wait(timeout=2.5)
                    except Exception:
                        p.kill()
            except Exception:
                pass
        job = self._job
        self._job = None
        if job is not None:
            try:
                import ctypes
                ctypes.windll.kernel32.CloseHandle(job)
            except Exception:
                pass


def _wav_chunks(w, chunk_size):
    """Stream PCM16 WAV in fixed 16 kHz blocks, including one second to flush the VAD."""
    if w.getsampwidth() != 2:
        raise ValueError("expected 16-bit PCM WAV")
    frames, channels, rate = w.getnframes(), w.getnchannels(), w.getframerate()
    count = frames * 16000 // rate
    # Same global grid as np.linspace(0, frames - 1, count), including across blocks.
    scale = (frames - 1) / max(1, count - 1)
    for start in range(0, count + 16000, chunk_size):
        n = min(chunk_size, count - start)
        chunk = np.zeros(chunk_size, dtype=np.float32)
        if n > 0:
            if rate == 16000:
                first, length = start, n
            else:
                positions = np.arange(start, start + n, dtype=np.float64) * scale
                first = int(positions[0])
                length = min(frames, int(positions[-1]) + 2) - first
                w.setpos(first)
            samples = np.frombuffer(w.readframes(length), dtype="<i2")
            if samples.size != length * channels:
                raise ValueError("truncated PCM WAV")
            samples = samples.astype(np.float32) / 32768.0
            if channels > 1:
                samples = samples.reshape(-1, channels).mean(axis=1)
            if rate == 16000:
                chunk[:n] = samples
            else:
                chunk[:n] = np.interp(positions - first, np.arange(length), samples)
        yield chunk


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="", help="SenseVoice model.int8.onnx (sensevoice engine only)")
    ap.add_argument("--tokens", default="", help="SenseVoice tokens.txt (sensevoice engine only)")
    ap.add_argument("--vad", required=True)
    ap.add_argument("--device", default="")
    ap.add_argument("--wav", default="", help="offline test: feed a 16k mono wav through the VAD state machine")
    ap.add_argument("--mute-ms", type=int, default=0, help="ignore microphone for N ms after model load (startup sound)")
    ap.add_argument("--preview", action="store_true", help="provisional local transcript during long speech")
    ap.add_argument("--cloud", action="store_true", help="cloud ASR mode: do not load local ASR; emit segment WAVs instead")
    ap.add_argument("--engine", choices=["sensevoice", "qwen3mlx", "qwen3vulkan"], default="sensevoice",
                    help="local ASR engine (qwen3vulkan = Qwen3-ASR GGUF via llama-server, Windows)")
    ap.add_argument("--mlx-model", default="", help="local directory of Qwen3-ASR MLX model (qwen3mlx engine)")
    ap.add_argument("--llama-server", default="", help="path to llama-server(.exe) (qwen3vulkan engine)")
    ap.add_argument("--gguf-model", default="", help="Qwen3-ASR GGUF model file (qwen3vulkan engine)")
    ap.add_argument("--mmproj", default="", help="audio mmproj GGUF file (qwen3vulkan engine)")
    ap.add_argument("--hotwords", default="", help="hotword context string (qwen3mlx/qwen3vulkan engine; placed in system prompt)")
    ap.add_argument("--max-context", type=int, default=2048,
                    help="qwen3mlx/qwen3vulkan 总上下文预算（系统提示+热词+音频token+生成token），默认 2048")
    args = ap.parse_args()

    import onnxruntime as ort
    # One tiny, serial inference every 32 ms. Avoid a spinning pool on the desktop.
    vad_options = ort.SessionOptions()
    vad_options.intra_op_num_threads = 1
    vad_options.inter_op_num_threads = 1
    vad_sess = ort.InferenceSession(args.vad, sess_options=vad_options, providers=["CPUExecutionProvider"])
    vad_state = np.zeros((2, 1, 128), dtype=np.float32)
    vad_input = np.zeros((1, 64 + 512), dtype=np.float32)
    sr_arr = np.array(16000, dtype=np.int64)

    recognizer = None
    cloud_mode = bool(args.cloud)
    engine = args.engine if args.engine in ("qwen3mlx", "qwen3vulkan") else "sensevoice"
    # qwen3mlx 上下文预算（默认 2048）：overhead=固定提示 token，rate=每秒音频 token
    budget = {"max_context": max(512, int(args.max_context or 2048)), "overhead": 20, "rate": 12.5, "tok": None}
    if not cloud_mode:
        t0 = time.time()
        if engine == "qwen3mlx":
            if not args.mlx_model:
                emit({"event": "error", "error": "mlx_model_missing"})
                return
            from qwen3_asr_mlx import Qwen3ASR
            recognizer = Qwen3ASR.from_pretrained(args.mlx_model)
            load_ms = round((time.time() - t0) * 1000)
            # 声明式上下文长度（运行时真正生效的是下面 fit_budget() 的 token 预算）
            try:
                recognizer._config.text_decoder.max_position_embeddings = budget["max_context"]
            except Exception:
                pass
            # 自校准：固定提示 token 数 + 每秒音频 token 数（用 2s 静音实测，避免写死）
            try:
                import mlx.core as mx
                from qwen3_asr_mlx import build_prompt
                from qwen3_asr_mlx.audio import log_mel_spectrogram
                budget["overhead"] = len(build_prompt(0, None, None))
                probe_sec = 2.0
                mel = log_mel_spectrogram(np.zeros(int(16000 * probe_sec), dtype=np.float32))
                enc = recognizer._encoder(mel)
                mx.eval(enc)
                rate = float(enc.shape[1]) / probe_sec
                if rate > 0:
                    budget["rate"] = rate
                budget["tok"] = recognizer._tokenizer
            except Exception as e:  # noqa
                sys.stderr.write("qwen3mlx budget probe failed: %s\n" % e)
            try:
                import mlx.core as mx
                mx.set_cache_limit(512 * 1024 * 1024)  # 缓存上限 512MB（安全阀，正常每句都会清空）
            except Exception as e:  # noqa
                sys.stderr.write("qwen3mlx set_cache_limit failed: %s\n" % e)
            try:
                recognizer.warm_up()
            except Exception as e:  # noqa
                sys.stderr.write("qwen3mlx warm_up failed: %s\n" % e)
            release_mlx()  # 预热/自校准产生的缓冲区不留在缓存里
            ctx_ids = budget["tok"].encode(args.hotwords.strip()) if (budget["tok"] and args.hotwords.strip()) else []
            emit({"event": "model_loaded", "load_ms": load_ms, "engine": "qwen3mlx",
                  "hotwords_chars": len(args.hotwords or ""),
                  "max_context": budget["max_context"], "prompt_overhead": budget["overhead"],
                  "audio_tokens_per_sec": round(budget["rate"], 2), "hotwords_tokens": len(ctx_ids)})
        elif engine == "qwen3vulkan":
            if not args.llama_server or not os.path.isfile(args.llama_server):
                emit({"event": "error", "error": "llama_server_missing: " + (args.llama_server or "")})
                return
            if not args.gguf_model or not os.path.isfile(args.gguf_model):
                emit({"event": "error", "error": "gguf_model_missing: " + (args.gguf_model or "")})
                return
            if not args.mmproj or not os.path.isfile(args.mmproj):
                emit({"event": "error", "error": "mmproj_missing: " + (args.mmproj or "")})
                return
            try:
                recognizer = VulkanASR(args.llama_server, args.gguf_model, args.mmproj, budget["max_context"])
            except Exception as e:  # noqa
                emit({"event": "error", "error": "vulkan_init: " + str(e)})
                return
            load_ms = round((time.time() - t0) * 1000)
            # 没有本地 tokenizer，用一次性 1s 静音请求实测 prompt/生成开销并校正 rate（失败则保留保守默认值）
            try:
                probe = np.zeros(16000, dtype=np.float32)
                _, _, _, pinfo = fit_budget_vk(budget, probe, args.hotwords)
                _, pextra = recognizer.transcribe(probe, None, 8)
                ptok = ((pextra.get("usage") or {}).get("prompt_tokens"))
                if isinstance(ptok, (int, float)) and ptok > 0:
                    # prompt_tokens ≈ overhead + audio_tokens(len=1s) + 固定音频模板开销
                    est_overhead = int(ptok) - int(pinfo["audio_tokens_est"])
                    if est_overhead > 0:
                        budget["overhead"] = est_overhead
            except Exception as e:  # noqa
                sys.stderr.write("qwen3vulkan budget probe failed: %s\n" % e)
            if args.hotwords.strip():
                cjk = sum(1 for ch in args.hotwords if ord(ch) >= 0x2E80)
                hw_tokens = int(cjk + (len(args.hotwords) - cjk) * 0.5) + 8
            else:
                hw_tokens = 0
            dev = ""
            for line in recognizer._device_hint().splitlines():
                if "Vulkan" in line:
                    dev = line.strip()
                    break
            emit({"event": "model_loaded", "load_ms": load_ms, "engine": "qwen3vulkan",
                  "hotwords_chars": len(args.hotwords or ""),
                  "max_context": budget["max_context"], "prompt_overhead": budget["overhead"],
                  "audio_tokens_per_sec": round(budget["rate"], 2), "hotwords_tokens": hw_tokens,
                  "device": dev})
        else:
            import sherpa_onnx
            recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
                model=args.model, tokens=args.tokens, num_threads=2,
                use_itn=True, language="auto", debug=False,
            )
            emit({"event": "model_loaded", "load_ms": round((time.time() - t0) * 1000), "engine": "sensevoice"})
            for _ in range(3):  # warm-up with 0.3s of silence
                s = recognizer.create_stream()
                s.accept_waveform(16000, np.zeros(4800, dtype=np.float32))
                recognizer.decode_stream(s)
    else:
        emit({"event": "model_loaded", "load_ms": 0, "mode": "cloud"})

    audio_q = queue.Queue(maxsize=400)
    wav_mode = bool(args.wav)
    asr_q = queue.Queue(maxsize=2 if wav_mode else 0)

    def audio_cb(indata, frames, time_info, status):
        try:
            audio_q.put_nowait(indata[:, 0].astype(np.float32, copy=True))
        except queue.Full:
            pass

    # One decoder, no parallel GPU requests. An optional partial is only queued
    # while idle, and is skipped if the full segment is already available.
    decoding = threading.Event()

    def asr_loop():
        while True:
            item = asr_q.get()
            if item is None:
                return
            samples, dur_ms, turn_id, preview = item
            if preview and not asr_q.empty():
                continue
            decoding.set()
            t_asr = time.time()
            try:
                if engine == "qwen3mlx":
                    x = np.ascontiguousarray(samples, dtype=np.float32)
                    x, ctx_text, max_tokens, binfo = fit_budget(budget, x, args.hotwords)
                    if binfo.get("trimmed_ms"):
                        sys.stderr.write("qwen3mlx: 音频超 2k 预算，裁掉尾部 %dms\n" % binfo["trimmed_ms"])
                    if binfo.get("over_budget"):
                        sys.stderr.write("qwen3mlx: 预算仍不足，max_tokens=%d\n" % binfo["max_tokens"])
                    res = recognizer.transcribe(x, context=ctx_text, max_tokens=max_tokens)
                    text = (getattr(res, "text", "") or "").strip()
                    text = re.sub(r"<\|[^|]*\|>", "", text).strip()
                    extra = binfo
                    release_mlx()  # 关键：不让 MLX 缓冲区缓存逐句累积
                    mem = mlx_mem_mb()
                    if mem:
                        extra = dict(extra, mlx_mb=mem)
                    del res
                elif engine == "qwen3vulkan":
                    x = np.ascontiguousarray(samples, dtype=np.float32)
                    x, ctx_text, max_tokens, binfo = fit_budget_vk(budget, x, args.hotwords)
                    if binfo.get("trimmed_ms"):
                        sys.stderr.write("qwen3vulkan: 音频超上下文预算，裁掉尾部 %dms\n" % binfo["trimmed_ms"])
                    text, vk_extra = recognizer.transcribe(x, ctx_text, max_tokens)
                    usage = vk_extra.get("usage") or {}
                    timings = vk_extra.get("timings") or {}
                    extra = dict(binfo)
                    if usage:
                        extra["prompt_tokens"] = usage.get("prompt_tokens")
                        extra["completion_tokens"] = usage.get("completion_tokens")
                    if timings:
                        for k in ("prompt_ms", "predicted_ms", "predicted_per_second"):
                            if k in timings:
                                extra[k] = timings[k]
                    gc.collect()
                else:
                    st = recognizer.create_stream()
                    st.accept_waveform(16000, samples)
                    recognizer.decode_stream(st)
                    text = (st.result.text or "").strip()
                    text = re.sub(r"<\|[^|]*\|>", "", text).strip()
                    extra = {}
                asr_ms = round((time.time() - t_asr) * 1000)
                if preview:
                    if text and asr_q.empty():
                        emit({"turn_id": turn_id, "event": "partial", "text": text, "asr_ms": asr_ms})
                elif text:
                    emit({"turn_id": turn_id, "event": "final", "text": text, "dur_ms": dur_ms, "asr_ms": asr_ms, "engine": engine, **extra})
                else:
                    emit({"turn_id": turn_id, "event": "empty", "dur_ms": dur_ms})
            except Exception as e:  # noqa
                if not preview and not closing.is_set():
                    emit({"turn_id": turn_id, "event": "error", "error": "asr: " + str(e)})
            finally:
                decoding.clear()

    closing = threading.Event()
    th = threading.Thread(target=asr_loop, daemon=True)
    if not cloud_mode:
        th.start()

    def samples_to_wav_b64(samples):
        pcm = np.clip(samples, -1.0, 1.0)
        pcm16 = (pcm * 32767.0).astype("<i2")
        bio = io.BytesIO()
        with wave.open(bio, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(16000)
            w.writeframes(pcm16.tobytes())
        return base64.b64encode(bio.getvalue()).decode("ascii")

    # A transcript can arrive after another utterance has started or the user has stopped.
    turn_id = 0
    # VAD state machine
    CHUNK = 512               # 32 ms @ 16k
    SILENCE_END_MS = 300      # endpoint after 300 ms below KEEP_PROB (leave room for soft final syllables)
    MIN_SPEECH_MS = 160       # discard shorter noise (clicks / key taps)
    MAX_SEG_MS = 15000
    PREROLL_CHUNKS = 20       # 640 ms pre-roll
    TRIGGER_PROB = 0.68       # stricter onset: need TRIGGER_CHUNKS consecutive frames above this
    TRIGGER_CHUNKS = 2
    KEEP_PROB = 0.40          # inside a segment, frames below this count as silence
    MIN_ENERGY = 0.008        # RMS gate: ignore quiet sounds even if VAD is unsure
    TRAILING_PAD_MS = 360     # keep audio up to 360 ms after the last voiced frame (never clip the last word by duration)
    state = "idle"
    trigger = 0
    silence_ms = 0
    speech_ms = 0
    noise_floor = 0.001       # adaptive ambient RMS while idle
    seg = []                  # list of np arrays
    last_voiced_ms = 0        # segment-timeline position (ms) of the last frame with prob >= KEEP_PROB
    preroll = collections.deque(maxlen=PREROLL_CHUNKS)
    stopped = False

    def handle_signal(_s, _f):
        nonlocal stopped
        stopped = True
        try:
            audio_q.put_nowait(None)
        except Exception:
            pass

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    stream = None
    wav_reader = None
    if wav_mode:
        try:
            wav_reader = wave.open(args.wav, "rb")
            chunks = _wav_chunks(wav_reader, CHUNK)
            emit({"event": "ready", "device": "wav"})
        except Exception as e:
            emit({"event": "error", "error": "wav_open: " + str(e)})
            return
    else:
        if args.mute_ms and args.mute_ms > 0:
            emit({"event": "wait_mute", "ms": args.mute_ms})
            time.sleep(args.mute_ms / 1000.0)
        try:
            import sounddevice as sd
            stream_kwargs = dict(samplerate=16000, channels=1, dtype="float32", blocksize=CHUNK, callback=audio_cb)
            if args.device:
                stream_kwargs["device"] = args.device
            stream = sd.InputStream(**stream_kwargs)
            stream.start()
        except Exception as e:  # noqa
            emit({"event": "error", "error": "audio_open: " + str(e)})
            return
        emit({"event": "ready", "device": str(sd.query_devices(kind="input").get("name", ""))})

    parent_pid = os.getppid()
    level_frame = 0
    try:
        while not stopped:
            if os.getppid() != parent_pid:
                break
            try:
                chunk = next(chunks, None) if wav_mode else audio_q.get(timeout=0.5)
            except (wave.Error, OSError, ValueError, EOFError) as e:
                emit({"event": "error", "error": "wav_read: " + str(e)})
                break
            except queue.Empty:
                # 宿主(DSDiveX)异常退出时自动结束，避免孤儿进程继续占用麦克风
                if os.getppid() != parent_pid:
                    break
                continue
            if chunk is None:
                break
            if len(chunk) < CHUNK:
                chunk = np.pad(chunk, (0, CHUNK - len(chunk)))
            elif len(chunk) > CHUNK:
                chunk = chunk[:CHUNK]

            # Silero VAD v5 onnx: input = [batch, 576] (64 ctx + 512 chunk), state [2, batch, 128]
            try:
                vad_input[0, 64:] = chunk
                out, vad_state = vad_sess.run(None, {"input": vad_input, "state": vad_state, "sr": sr_arr})
                vad_input[0, :64] = chunk[-64:]
                prob = float(out[0][0])
            except Exception:
                prob = 0.0

            rms = float(np.sqrt(np.mean(chunk * chunk)))
            if state == "idle":
                if prob < 0.25:
                    noise_floor = 0.92 * noise_floor + 0.08 * rms
                gate = max(MIN_ENERGY, noise_floor * 2.2)
                preroll.append(chunk)
                if prob >= TRIGGER_PROB and rms >= gate:
                    trigger += 1
                elif prob >= 0.5 and trigger > 0:
                    trigger = max(0, trigger - 1)
                else:
                    trigger = 0
                if trigger >= TRIGGER_CHUNKS:
                    state = "recording"
                    seg = list(preroll)  # includes pre-roll + current chunk (pre-roll captured the onset)
                    speech_ms = TRIGGER_CHUNKS * 32
                    silence_ms = 0
                    last_voiced_ms = len(seg) * 32
                    next_preview_ms = 1024
                    turn_id += 1
                    emit({"event": "voice_start", "turn_id": turn_id, "pre_ms": (len(preroll) - 1) * 32})
            elif state == "recording":
                # the triggering chunk is already the last element of seg (from preroll)
                if chunk is not seg[-1]:
                    seg.append(chunk)
                total_ms = len(seg) * 32
                if prob >= KEEP_PROB:
                    speech_ms += 32
                    silence_ms = 0
                    last_voiced_ms = total_ms
                else:
                    silence_ms += 32
                if (args.preview and not cloud_mode and speech_ms >= next_preview_ms
                        and silence_ms == 0 and total_ms < MAX_SEG_MS - 512
                        and not decoding.is_set() and asr_q.empty()):
                    asr_q.put_nowait((np.concatenate(seg), total_ms, turn_id, True))
                    next_preview_ms = speech_ms + 1536
                if total_ms >= MAX_SEG_MS or (silence_ms >= SILENCE_END_MS and speech_ms >= MIN_SPEECH_MS):
                    samples = np.concatenate(seg) if seg else np.zeros(0, dtype=np.float32)
                    # Trim only excess trailing silence. Anchor on the last voiced frame position
                    # (not speech_ms, which undercounts frames with prob < KEEP_PROB and used to
                    # chop off the final syllable).
                    keep_ms = min(total_ms, last_voiced_ms + TRAILING_PAD_MS)
                    samples = samples[: int(keep_ms * 16)]
                    dur_ms = round(len(samples) / 16.0)
                    emit({"turn_id": turn_id, "event": "voice_end", "dur_ms": dur_ms})
                    if speech_ms >= MIN_SPEECH_MS:
                        if cloud_mode:
                            emit({"turn_id": turn_id, "event": "segment", "wav_b64": samples_to_wav_b64(samples), "dur_ms": dur_ms})
                        elif wav_mode:
                            # Offline processing can wait for a slow decoder without losing audio.
                            while not stopped and os.getppid() == parent_pid:
                                try:
                                    asr_q.put((samples, dur_ms, turn_id, False), timeout=0.5)
                                    break
                                except queue.Full:
                                    continue
                        elif asr_q.qsize() >= 2:
                            # 识别跟不上说话速度：丢掉这一句，避免音频在队列里无限堆积
                            emit({"turn_id": turn_id, "event": "dropped", "dur_ms": dur_ms, "queued": asr_q.qsize()})
                        else:
                            asr_q.put((samples, dur_ms, turn_id, False))
                    else:
                        emit({"turn_id": turn_id, "event": "too_short", "dur_ms": dur_ms})
                    state = "idle"
                    trigger = 0
                    silence_ms = 0
                    speech_ms = 0
                    last_voiced_ms = 0
                    seg = []
                    preroll.clear()
                elif silence_ms >= 700 and speech_ms < MIN_SPEECH_MS:
                    emit({"event": "too_short", "turn_id": turn_id, "dur_ms": speech_ms})
                    state = "idle"
                    trigger = 0
                    silence_ms = 0
                    speech_ms = 0
                    last_voiced_ms = 0
                    seg = []
                    preroll.clear()
            # 真实语音电平（仅在录音/输入中发送，约 16Hz）：供顶部指示器绘制真实波形
            if state == "recording":
                level_frame += 1
                if level_frame % 2 == 0:
                    lvl = (rms ** 0.5) / 0.32
                    if lvl < 0.0:
                        lvl = 0.0
                    elif lvl > 1.0:
                        lvl = 1.0
                    emit({"event": "level", "v": round(lvl, 3)})
    finally:
        if stream is not None:
            try:
                stream.stop(); stream.close()
            except Exception:
                pass
        if wav_reader is not None:
            wav_reader.close()
        # Do not block shutdown on a full offline queue after cancellation.
        if not cloud_mode:
            try:
                asr_q.put(None, timeout=0.5 if stopped else 30)
            except queue.Full:
                emit({"event": "error", "error": "asr_queue_timeout"})
        closing.set()
        if not cloud_mode:
            # 先等 ASR 线程把队列里最后一句识别完，再关闭 llama-server（否则会打断正在进行的请求）
            try:
                th.join(timeout=30 if wav_mode else 5)
            except Exception:
                pass
        if engine == "qwen3vulkan" and recognizer is not None:
            try:
                recognizer.close()
            except Exception:
                pass
        if wav_mode:
            emit({"event": "done"})


if __name__ == "__main__":
    main()
