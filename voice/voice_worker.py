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
from difflib import SequenceMatcher
import gc
import io
import json
import math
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

SPEAKER_ENROLLMENT_PHRASES = [
    "你好，请帮我打开今天的日程安排",
    "请把刚才的内容整理成一份清晰的文档",
    "确认保存这个文件，并告诉我最终的保存位置",
]
SPEAKER_ENROLLMENT_KEYWORDS = [
    ("你好", "打开", "今天", "日程", "安排"),
    ("刚才", "内容", "整理", "清晰", "文档"),
    ("确认", "保存", "文件", "告诉", "最终", "位置"),
]
# 增强识别质量门槛：宁可提示重录，也不要用轻声或背景人声污染声纹。
SPEAKER_ENROLL_MIN_RMS = 0.005          # 约 -46 dBFS，正常近距离说话通常约 0.015~0.08
SPEAKER_ENROLL_MAX_AMBIENT_RMS = 0.010  # 约 -40 dBFS 的环境底噪上限
SPEAKER_ENROLL_MIN_SNR_DB = 8.0
SPEAKER_ENROLL_MAX_VOICE_RATIO = 0.18   # 朗读前 4 秒内，背景人声活跃帧超过 18% 即判定环境不安静
SPEAKER_ENROLL_VOICE_WINDOW_CHUNKS = 125  # 4 秒（每帧 32ms）
SPEAKER_ENROLL_RMS_WINDOW_CHUNKS = 313    # 约 10 秒，供低分位环境底噪估计


def enrollment_text_match(text, phrase_index):
    heard = re.sub(r"[\s，。！？、,.!?；;：:\"'“”‘’]", "", str(text or "").lower())
    expected = re.sub(r"[\s，。！？、,.!?；;：:\"'“”‘’]", "", SPEAKER_ENROLLMENT_PHRASES[phrase_index].lower())
    ratio = SequenceMatcher(None, heard, expected).ratio() if heard and expected else 0.0
    keywords = SPEAKER_ENROLLMENT_KEYWORDS[phrase_index]
    hits = sum(1 for word in keywords if word in heard)
    return bool(heard) and (ratio >= 0.38 or hits >= 2), round(ratio, 3), hits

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


class SpeakerGate:
    """Lightweight current-user speaker verification backed by sherpa-onnx.

    A speaker-embedding model converts each VAD segment to a normalized vector.
    The first accepted segment creates the local user profile; later segments
    must exceed the cosine-similarity threshold. The profile is persisted as
    JSON and includes the embedding model signature.
    """

    def __init__(self, model_path, profile_path, threshold=0.45):
        if not model_path or not os.path.isfile(model_path):
            raise RuntimeError("speaker_model_missing")
        import sherpa_onnx
        if not hasattr(sherpa_onnx, "SpeakerEmbeddingExtractor"):
            raise RuntimeError("sherpa_onnx_speaker_api_missing")
        cfg = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
            model=model_path, num_threads=1, debug=False, provider="cpu",
        )
        self.extractor = sherpa_onnx.SpeakerEmbeddingExtractor(cfg)
        self.model_path = model_path
        self.model_id = "%s:%d" % (os.path.basename(model_path), os.path.getsize(model_path))
        self.profile_path = profile_path
        self.threshold = max(0.30, min(0.98, float(threshold if threshold is not None else 0.45)))
        self.embedding = None
        self.prototypes = []
        self.profile_count = 0
        self.profile_duration_ms = 0
        self.calibrating = False
        self._load_profile()

    def _load_profile(self):
        if not self.profile_path or not os.path.isfile(self.profile_path):
            return
        try:
            with open(self.profile_path, "r", encoding="utf-8") as f:
                doc = json.load(f)
            if doc.get("model") != self.model_id:
                return
            vectors = []
            for raw in doc.get("prototypes") or []:
                vec = np.asarray(raw, dtype=np.float32)
                norm = float(np.linalg.norm(vec))
                if vec.size and np.isfinite(norm) and norm > 0:
                    vectors.append(vec / norm)
            if not vectors:
                vec = np.asarray(doc.get("embedding") or [], dtype=np.float32)
                norm = float(np.linalg.norm(vec))
                if vec.size and np.isfinite(norm) and norm > 0:
                    vectors = [vec / norm]
            if vectors:
                self.prototypes = vectors[-6:]
                self.profile_count = max(len(self.prototypes), int(doc.get("count") or 1))
                self.profile_duration_ms = max(0, int(doc.get("duration_ms") or 0))
                if "calibrating" in doc:
                    self.calibrating = bool(doc.get("calibrating"))
                else:
                    # Version 1/2 profiles often came from a single short phrase.
                    self.calibrating = int(doc.get("version") or 1) < 3 and self.profile_count < 3
                self._refresh_centroid()
        except Exception:
            self.embedding = None
            self.prototypes = []
            self.profile_count = 0
            self.profile_duration_ms = 0
            self.calibrating = False

    def _refresh_centroid(self):
        if not self.prototypes:
            self.embedding = None
            return
        mean = np.mean(np.stack(self.prototypes, axis=0), axis=0)
        norm = float(np.linalg.norm(mean))
        self.embedding = (mean / norm).astype(np.float32) if np.isfinite(norm) and norm > 0 else self.prototypes[0]

    def _save_profile(self, embedding=None):
        if not self.profile_path:
            return False
        try:
            if not self.prototypes and embedding is not None:
                self.prototypes = [np.asarray(embedding, dtype=np.float32)]
            if self.prototypes:
                self._refresh_centroid()
            if self.embedding is None:
                return False
            os.makedirs(os.path.dirname(self.profile_path) or ".", exist_ok=True)
            tmp = self.profile_path + ".tmp"
            doc = {
                "version": 3,
                "model": self.model_id,
                "threshold": self.threshold,
                "count": max(1, int(self.profile_count or 1)),
                "duration_ms": max(0, int(self.profile_duration_ms or 0)),
                "calibrating": bool(self.calibrating),
                "updated_at": int(time.time()),
                "embedding": [round(float(x), 7) for x in self.embedding],
                "prototypes": [[round(float(x), 7) for x in vec] for vec in self.prototypes[-6:]],
            }
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(doc, f, ensure_ascii=False)
            os.replace(tmp, self.profile_path)
            return True
        except Exception as e:
            sys.stderr.write("speaker profile save failed: %s\n" % e)
            return False

    @staticmethod
    def _prepare_audio(samples):
        """Reduce quiet/normal volume shift and leading/trailing silence."""
        x = np.asarray(samples, dtype=np.float32).reshape(-1)
        if x.size == 0:
            return x
        x = x - float(np.mean(x))
        rms = float(np.sqrt(np.mean(x * x)))
        if rms > 1e-5:
            x = x * (0.06 / rms)
        # Keep the voiced span with a small guard while avoiding long VAD preroll/silence.
        if x.size >= 4800:
            frame = 320
            usable = x[: (x.size // frame) * frame].reshape(-1, frame)
            energy = np.sqrt(np.mean(usable * usable, axis=1))
            peak = float(np.max(energy)) if energy.size else 0.0
            active = np.where(energy >= max(1e-4, peak * 0.04))[0]
            if active.size:
                start = max(0, int(active[0]) - 2) * frame
                end = min(x.size, (int(active[-1]) + 3) * frame)
                if end - start >= 3200:
                    x = x[start:end]
        return np.ascontiguousarray(np.clip(x, -1.0, 1.0), dtype=np.float32)

    def embed(self, samples):
        try:
            samples = self._prepare_audio(samples)
            st = self.extractor.create_stream()
            st.accept_waveform(16000, samples)
            st.input_finished()
            ready = getattr(self.extractor, "is_ready", None)
            if ready is not None and not ready(st):
                return None
            vec = np.asarray(self.extractor.compute(st), dtype=np.float32)
            norm = float(np.linalg.norm(vec))
            if not vec.size or not np.isfinite(norm) or norm <= 0:
                return None
            return vec / norm
        except Exception as e:
            sys.stderr.write("speaker embedding failed: %s\n" % e)
            return None

    def reset(self):
        self.embedding = None
        self.prototypes = []
        self.profile_count = 0
        self.profile_duration_ms = 0
        self.calibrating = False

    def begin_enrollment(self):
        self.reset()
        self.calibrating = True

    def add_enrollment_sample(self, samples, minimum_ms=600):
        duration_ms = max(0, int(round(len(samples) / 16.0)))
        if duration_ms < minimum_ms:
            return False, {"reason": "too_short", "duration_ms": duration_ms}
        emb = self.embed(samples)
        if emb is None:
            return False, {"reason": "embedding_unavailable", "duration_ms": duration_ms}
        if not any(float(np.dot(emb, existing)) >= 0.995 for existing in self.prototypes):
            self.prototypes.append(np.asarray(emb, dtype=np.float32))
            self.prototypes = self.prototypes[-6:]
        self.profile_count += 1
        self.profile_duration_ms += duration_ms
        self.calibrating = True
        self._refresh_centroid()
        return True, {"profile_count": self.profile_count, "profile_duration_ms": self.profile_duration_ms}

    def finish_enrollment(self):
        if self.profile_count < 3 or self.profile_duration_ms < 2500:
            return False
        self.calibrating = False
        if self._save_profile():
            return True
        self.calibrating = True
        return False

    def _calibration_complete(self):
        return ((self.profile_count >= 2 and self.profile_duration_ms >= 4000) or
                (self.profile_count >= 3 and self.profile_duration_ms >= 2500))

    def _effective_threshold(self):
        # New profiles are based on one short utterance. Use a temporary tolerance
        # while collecting a few more examples, then return to the configured value.
        if self.profile_count < 3:
            return min(self.threshold, max(0.42, self.threshold - 0.13))
        if self.profile_count < 6:
            return min(self.threshold, max(0.45, self.threshold - 0.06))
        return self.threshold

    def _learn(self, emb, duration_ms=0):
        if not any(float(np.dot(emb, existing)) >= 0.995 for existing in self.prototypes):
            self.prototypes.append(np.asarray(emb, dtype=np.float32))
            self.prototypes = self.prototypes[-6:]
        self.profile_count = min(1000000, max(1, self.profile_count) + 1)
        self.profile_duration_ms = max(0, int(self.profile_duration_ms) + int(duration_ms or 0))
        if self.calibrating and self._calibration_complete():
            self.calibrating = False
        self._refresh_centroid()
        self._save_profile()

    def check(self, samples):
        duration_ms = max(0, int(round(len(samples) / 16.0)))
        emb = self.embed(samples)
        if emb is None:
            return True, {"speaker_status": "embedding_unavailable"}
        if self.embedding is None:
            # Legacy reset callers only set embedding=None; clear the remaining multi-profile state too.
            self.prototypes = []
            self.profile_count = 0
            self.profile_duration_ms = 0
            self.calibrating = False
            self.prototypes = [emb]
            self.profile_count = 1
            self.profile_duration_ms = duration_ms
            self.calibrating = True
            self._refresh_centroid()
            if not self._save_profile(emb):
                self.reset()
                return True, {"speaker_status": "profile_save_failed"}
            return True, {
                "speaker_status": "calibrating", "similarity": 1.0, "threshold": 0.0,
                "profile_count": self.profile_count, "profile_duration_ms": self.profile_duration_ms,
            }
        if not self.prototypes and self.embedding is not None:
            self.prototypes = [np.asarray(self.embedding, dtype=np.float32)]
            self.profile_count = max(1, self.profile_count)
        if self.calibrating:
            self._learn(emb, duration_ms)
            status = "calibrating" if self.calibrating else "enrolled"
            return True, {
                "speaker_status": status, "similarity": 1.0, "threshold": 0.0,
                "profile_count": self.profile_count, "profile_duration_ms": self.profile_duration_ms,
            }
        sim = float(np.max(np.stack(self.prototypes, axis=0) @ emb)) if self.prototypes else float(np.dot(self.embedding, emb))
        effective = self._effective_threshold()
        accepted = sim >= effective
        if accepted:
            self._learn(emb, duration_ms)
        return accepted, {
            "speaker_status": "accepted" if accepted else "rejected",
            "similarity": round(sim, 4),
            "threshold": round(effective, 4),
            "profile_count": self.profile_count,
            "profile_duration_ms": self.profile_duration_ms,
        }


class ListeningControl:
    """Thread-safe microphone listen switch driven by stdin JSON commands.

    Pausing clears only microphone capture / VAD state. The ASR model and worker
    stay loaded so resuming does not pay the model startup cost again.
    """

    def __init__(self, start_paused=False):
        self.enabled = threading.Event()
        if start_paused:
            self.enabled.clear()
        else:
            self.enabled.set()
        self.wake = threading.Event()
        self.closed = threading.Event()
        self.reset_speaker = threading.Event()
        self.start_speaker_enrollment = threading.Event()
        self.cancel_speaker_enrollment = threading.Event()

    def feed(self, line):
        try:
            obj = json.loads(line)
        except Exception:
            return False
        cmd = str(obj.get("cmd") or "")
        if cmd == "set_listening":
            if bool(obj.get("enabled")):
                self.enabled.set()
            else:
                self.enabled.clear()
            self.wake.set()
            return True
        if cmd == "reset_speaker":
            self.reset_speaker.set()
            self.wake.set()
            return True
        if cmd == "start_speaker_enrollment":
            self.start_speaker_enrollment.set()
            self.wake.set()
            return True
        if cmd == "cancel_speaker_enrollment":
            self.cancel_speaker_enrollment.set()
            self.wake.set()
            return True
        if cmd == "quit":
            self.enabled.clear()
            self.closed.set()
            self.wake.set()
            return True
        return False

    def start_stdin(self):
        def reader():
            try:
                raw = getattr(sys.stdin, "buffer", sys.stdin)
                while not self.closed.is_set():
                    line = raw.readline()
                    if not line:
                        break
                    if isinstance(line, bytes):
                        line = line.decode("utf-8", errors="replace")
                    self.feed(line)
            except Exception:
                pass
        threading.Thread(target=reader, daemon=True).start()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="", help="SenseVoice model.int8.onnx (sensevoice engine only)")
    ap.add_argument("--tokens", default="", help="SenseVoice tokens.txt (sensevoice engine only)")
    ap.add_argument("--vad", required=True)
    ap.add_argument("--device", default="")
    ap.add_argument("--wav", default="", help="offline test: feed a 16k mono wav through the VAD state machine")
    ap.add_argument("--mute-ms", type=int, default=0, help="ignore microphone for N ms after model load (startup sound)")
    ap.add_argument("--control-stdin", action="store_true",
                    help="accept JSON control lines on stdin (set_listening / reset_speaker / quit)")
    ap.add_argument("--start-paused", action="store_true",
                    help="load the ASR model but keep microphone capture paused until resumed")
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
    ap.add_argument("--utterance-gap-ms", type=int, default=1400,
                    help="相邻语音段间隔小于该值时合并为同一句话，默认 1400ms")
    ap.add_argument("--speaker-model", default="", help="sherpa-onnx speaker embedding ONNX model")
    ap.add_argument("--speaker-profile", default="", help="persistent current-user speaker profile JSON")
    ap.add_argument("--speaker-threshold", type=float, default=0.45,
                    help="cosine similarity threshold for accepting the enrolled speaker")
    args = ap.parse_args()
    control = ListeningControl(start_paused=args.start_paused)
    if args.control_stdin:
        control.start_stdin()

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

    speaker = None
    if args.speaker_model:
        try:
            speaker = SpeakerGate(args.speaker_model, args.speaker_profile, args.speaker_threshold)
            emit({
                "event": "speaker_ready", "model": os.path.basename(args.speaker_model),
                "profile_exists": speaker.embedding is not None, "threshold": speaker.threshold,
                "profile_count": speaker.profile_count,
            })
        except Exception as e:
            emit({"event": "speaker_unavailable", "error": str(e), "threshold": args.speaker_threshold})
    enrollment_active = False
    enrollment_ambient_reset = threading.Event()

    audio_q = queue.Queue(maxsize=400)
    wav_mode = bool(args.wav)
    asr_q = queue.Queue(maxsize=2 if wav_mode else 0)

    def audio_cb(indata, frames, time_info, status):
        try:
            audio_q.put_nowait(indata[:, 0].astype(np.float32, copy=True))
        except queue.Full:
            pass

    def asr_loop():
        nonlocal enrollment_active
        while True:
            item = asr_q.get()
            if item is None:
                return
            enrollment_info = item[4] if len(item) > 4 else None
            samples, dur_ms, utterance_id, seg_index = item[:4]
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
                if enrollment_info is not None:
                    phrase_index = int(enrollment_info.get("phrase_index") or 0)
                    matched, ratio, hits = enrollment_text_match(text, phrase_index)
                    if not text or not matched:
                        emit({"event": "speaker_enrollment_progress", "accepted": False,
                              "reason": "content_mismatch", "count": speaker.profile_count,
                              "required": 3, "duration_ms": speaker.profile_duration_ms,
                              "heard_text": text or "", "content_ratio": ratio, "keyword_hits": hits,
                              "noise_db": enrollment_info.get("snr_db"), "noise_floor": enrollment_info.get("noise_floor"),
                              "speech_rms": enrollment_info.get("speech_rms"),
                              "voice_activity_ratio": enrollment_info.get("voice_activity_ratio"),
                              "clipping": enrollment_info.get("clipping"),
                              "content_checked": True})
                        continue
                    ok_sample, sample_info = speaker.add_enrollment_sample(samples)
                    if not ok_sample:
                        emit({"event": "speaker_enrollment_progress", "accepted": False,
                              "reason": sample_info.get("reason", "sample_rejected"),
                              "count": speaker.profile_count, "required": 3,
                              "duration_ms": speaker.profile_duration_ms, "heard_text": text,
                              "content_ratio": ratio, "keyword_hits": hits,
                              "noise_db": enrollment_info.get("snr_db"), "noise_floor": enrollment_info.get("noise_floor"),
                              "speech_rms": enrollment_info.get("speech_rms"),
                              "voice_activity_ratio": enrollment_info.get("voice_activity_ratio"),
                              "clipping": enrollment_info.get("clipping"), "content_checked": True})
                        continue
                    # 本句是用户本人的有效样本；清理累积窗口，避免下一句把上一句误当作背景人声。
                    enrollment_ambient_reset.set()
                    count = speaker.profile_count
                    total_ms = speaker.profile_duration_ms
                    if count >= 3 and total_ms >= 2500:
                        if speaker.finish_enrollment():
                            enrollment_active = False
                            emit({"event": "speaker_enrollment_done", "count": count,
                                  "duration_ms": total_ms, "prototypes": len(speaker.prototypes),
                                  "threshold": speaker.threshold, "profile_exists": True,
                                  "content_checked": True, "last_text": text,
                                  "noise_db": enrollment_info.get("snr_db"), "noise_floor": enrollment_info.get("noise_floor"),
                                  "speech_rms": enrollment_info.get("speech_rms"),
                                  "voice_activity_ratio": enrollment_info.get("voice_activity_ratio"),
                                  "clipping": enrollment_info.get("clipping")})
                        else:
                            emit({"event": "speaker_enrollment_error", "error": "profile_save_failed"})
                    else:
                        emit({"event": "speaker_enrollment_progress", "accepted": True,
                              "count": count, "required": 3, "duration_ms": total_ms,
                              "heard_text": text, "content_ratio": ratio, "keyword_hits": hits,
                              "noise_db": enrollment_info.get("snr_db"), "noise_floor": enrollment_info.get("noise_floor"),
                              "speech_rms": enrollment_info.get("speech_rms"),
                              "voice_activity_ratio": enrollment_info.get("voice_activity_ratio"),
                              "clipping": enrollment_info.get("clipping"), "content_checked": True})
                    continue
                if text:
                    emit({"event": "final", "text": text, "dur_ms": dur_ms, "asr_ms": asr_ms,
                          "engine": engine, "utterance_id": utterance_id, "seg_index": seg_index, **extra})
                else:
                    emit({"event": "empty", "dur_ms": dur_ms, "utterance_id": utterance_id, "seg_index": seg_index})
            except Exception as e:  # noqa
                if not closing.is_set():
                    emit({"event": "error", "error": "asr: " + str(e)})
                    emit({"event": "empty", "dur_ms": dur_ms, "utterance_id": utterance_id, "seg_index": seg_index})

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

    # VAD state machine
    CHUNK = 512               # 32 ms @ 16k
    SILENCE_END_MS = 300      # endpoint after 300 ms below KEEP_PROB (leave room for soft final syllables)
    MIN_SPEECH_MS = 160       # discard shorter noise (clicks / key taps)
    MAX_SEG_MS = 15000
    UTTERANCE_GAP_MS = max(300, min(5000, int(args.utterance_gap_ms or 1400)))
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
    utterance_seq = 0
    active_utterance = None
    rec_utterance = None
    utterance_last_end_ms = 0.0
    utterance_segment_counts = {}
    audio_ms = 0
    ambient_rms_history = collections.deque(maxlen=SPEAKER_ENROLL_RMS_WINDOW_CHUNKS)
    ambient_voice_history = collections.deque(maxlen=SPEAKER_ENROLL_VOICE_WINDOW_CHUNKS)
    segment_ambient_rms = noise_floor
    segment_voice_ratio = 0.0

    def close_active_utterance():
        nonlocal active_utterance, rec_utterance
        uid = active_utterance
        if uid is None:
            return
        emit({"event": "utterance_end", "utterance_id": uid,
              "segments": int(utterance_segment_counts.pop(uid, 0))})
        active_utterance = None
        if rec_utterance == uid:
            rec_utterance = None

    def maybe_close_utterance():
        if active_utterance is not None and state == "idle" and utterance_last_end_ms:
            if audio_ms - utterance_last_end_ms >= UTTERANCE_GAP_MS:
                close_active_utterance()

    def reset_vad_cycle():
        nonlocal state, trigger, silence_ms, speech_ms, last_voiced_ms, noise_floor, seg, audio_ms, utterance_last_end_ms
        nonlocal segment_ambient_rms, segment_voice_ratio
        state = "idle"
        trigger = 0
        silence_ms = 0
        speech_ms = 0
        last_voiced_ms = 0
        noise_floor = 0.001
        segment_ambient_rms = noise_floor
        segment_voice_ratio = 0.0
        ambient_rms_history.clear()
        ambient_voice_history.clear()
        seg = []
        audio_ms = 0
        utterance_last_end_ms = 0.0
        preroll.clear()
        vad_state[:] = 0.0
        vad_input[:] = 0.0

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
    mic_active = False
    stream_device = ""
    if wav_mode:
        try:
            wav_reader = wave.open(args.wav, "rb")
            chunks = _wav_chunks(wav_reader, CHUNK)
            emit({"event": "ready", "device": "wav"})
        except Exception as e:
            emit({"event": "error", "error": "wav_open: " + str(e)})
            return
    else:
        if args.mute_ms and args.mute_ms > 0 and control.enabled.is_set():
            emit({"event": "wait_mute", "ms": args.mute_ms})
            mute_until = time.monotonic() + args.mute_ms / 1000.0
            while time.monotonic() < mute_until and control.enabled.is_set() and not control.closed.is_set():
                time.sleep(min(0.05, max(0.0, mute_until - time.monotonic())))
        try:
            import sounddevice as sd
            stream_kwargs = dict(samplerate=16000, channels=1, dtype="float32", blocksize=CHUNK, callback=audio_cb)
            if args.device:
                stream_kwargs["device"] = args.device
            stream = sd.InputStream(**stream_kwargs)
            stream_device = str(sd.query_devices(kind="input").get("name", ""))
            if control.enabled.is_set():
                stream.start()
                mic_active = True
        except Exception as e:  # noqa
            emit({"event": "error", "error": "audio_open: " + str(e)})
            return
        if mic_active:
            emit({"event": "ready", "device": stream_device})
        else:
            emit({"event": "listening_paused", "microphone": False, "device": stream_device})

    parent_pid = os.getppid()
    level_frame = 0
    try:
        while not stopped and not control.closed.is_set():
            if os.getppid() != parent_pid:
                break
            if control.cancel_speaker_enrollment.is_set():
                control.cancel_speaker_enrollment.clear()
                if enrollment_active:
                    enrollment_active = False
                    if speaker is not None:
                        speaker.reset()
                        speaker._load_profile()
                    emit({"event": "speaker_enrollment_cancelled",
                          "profile_exists": bool(speaker and speaker.embedding is not None)})
            if control.start_speaker_enrollment.is_set():
                control.start_speaker_enrollment.clear()
                if speaker is None:
                    emit({"event": "speaker_enrollment_error", "error": "speaker_unavailable"})
                else:
                    # 云端识别模式下同样支持声纹采集：不校验朗读内容，只按音质/时长/噪声门限采样本
                    speaker.begin_enrollment()
                    enrollment_active = True
                    enrollment_ambient_reset.set()
                    emit({"event": "speaker_enrollment_started", "required": 3,
                          "phrases": SPEAKER_ENROLLMENT_PHRASES,
                          "content_checked": not cloud_mode})
            if control.reset_speaker.is_set():
                control.reset_speaker.clear()
                if speaker is not None:
                    speaker.reset()
                    emit({"event": "speaker_reset", "profile_exists": False,
                          "threshold": speaker.threshold})
            if not wav_mode:
                want_listen = control.enabled.is_set()
                if want_listen and not mic_active:
                    while True:
                        try:
                            audio_q.get_nowait()
                        except queue.Empty:
                            break
                    reset_vad_cycle()
                    try:
                        stream.start()
                    except Exception as e:  # noqa
                        emit({"event": "error", "error": "audio_resume: " + str(e)})
                        control.enabled.clear()
                        control.wake.wait(0.1)
                        control.wake.clear()
                        continue
                    mic_active = True
                    control.wake.clear()
                    emit({"event": "listening_resumed", "device": stream_device})
                elif not want_listen and mic_active:
                    try:
                        stream.stop()
                    except Exception:
                        pass
                    mic_active = False
                    close_active_utterance()
                    reset_vad_cycle()
                    while True:
                        try:
                            audio_q.get_nowait()
                        except queue.Empty:
                            break
                    control.wake.clear()
                    emit({"event": "listening_paused", "microphone": False, "device": stream_device})
                if not mic_active:
                    control.wake.wait(0.08)
                    control.wake.clear()
                    continue
            try:
                chunk = next(chunks, None) if wav_mode else audio_q.get(timeout=0.1)
            except (wave.Error, OSError, ValueError, EOFError) as e:
                emit({"event": "error", "error": "wav_read: " + str(e)})
                break
            except queue.Empty:
                # 宿主(DSDiveX)异常退出时自动结束，避免孤儿进程继续占用麦克风
                if os.getppid() != parent_pid:
                    break
                maybe_close_utterance()
                continue
            if chunk is None:
                break
            if len(chunk) < CHUNK:
                chunk = np.pad(chunk, (0, CHUNK - len(chunk)))
            elif len(chunk) > CHUNK:
                chunk = chunk[:CHUNK]
            audio_ms += 32

            # Silero VAD v5 onnx: input = [batch, 576] (64 ctx + 512 chunk), state [2, batch, 128]
            try:
                vad_input[0, 64:] = chunk
                out, vad_state = vad_sess.run(None, {"input": vad_input, "state": vad_state, "sr": sr_arr})
                vad_input[0, :64] = chunk[-64:]
                prob = float(out[0][0])
            except Exception:
                prob = 0.0

            rms = float(np.sqrt(np.mean(chunk * chunk)))
            ambient_rms_history.append(rms)
            ambient_voice_history.append(1 if prob >= 0.5 and rms >= max(MIN_ENERGY, noise_floor * 1.5) else 0)
            if enrollment_ambient_reset.is_set():
                enrollment_ambient_reset.clear()
                ambient_rms_history.clear()
                ambient_voice_history.clear()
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
                    # 在用户本句开始时冻结环境快照，避免把朗读本身算进背景噪声。
                    if len(ambient_rms_history) >= 32:
                        segment_ambient_rms = float(np.percentile(np.fromiter(ambient_rms_history, dtype=np.float32), 20))
                    else:
                        segment_ambient_rms = noise_floor
                    segment_voice_ratio = (float(sum(ambient_voice_history)) / len(ambient_voice_history)) if len(ambient_voice_history) >= 32 else 0.0
                    if active_utterance is not None and utterance_last_end_ms and \
                            audio_ms - utterance_last_end_ms >= UTTERANCE_GAP_MS:
                        close_active_utterance()
                    if active_utterance is None:
                        utterance_seq += 1
                        active_utterance = utterance_seq
                        utterance_last_end_ms = audio_ms
                        utterance_segment_counts[active_utterance] = 0
                        emit({"event": "utterance_start", "utterance_id": active_utterance,
                              "gap_ms": UTTERANCE_GAP_MS})
                    rec_utterance = active_utterance
                    state = "recording"
                    seg = list(preroll)  # includes pre-roll + current chunk (pre-roll captured the onset)
                    speech_ms = TRIGGER_CHUNKS * 32
                    silence_ms = 0
                    last_voiced_ms = len(seg) * 32
                    emit({"event": "voice_start", "pre_ms": (len(preroll) - 1) * 32,
                          "utterance_id": rec_utterance})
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
                if total_ms >= MAX_SEG_MS or (silence_ms >= SILENCE_END_MS and speech_ms >= MIN_SPEECH_MS):
                    samples = np.concatenate(seg) if seg else np.zeros(0, dtype=np.float32)
                    # Trim only excess trailing silence. Anchor on the last voiced frame position
                    # (not speech_ms, which undercounts frames with prob < KEEP_PROB and used to
                    # chop off the final syllable).
                    keep_ms = min(total_ms, last_voiced_ms + TRAILING_PAD_MS)
                    samples = samples[: int(keep_ms * 16)]
                    dur_ms = round(len(samples) / 16.0)
                    uid = rec_utterance if rec_utterance is not None else active_utterance
                    emit({"event": "voice_end", "dur_ms": dur_ms, "utterance_id": uid})
                    if speech_ms >= MIN_SPEECH_MS:
                        utterance_last_end_ms = audio_ms
                        accepted = True
                        speaker_info = {}
                        if enrollment_active and speaker is not None:
                            accepted = False  # Enhancement prompts must never be submitted as tasks.
                            mono = np.asarray(samples, dtype=np.float32).reshape(-1)
                            speech_rms = float(np.sqrt(np.mean(mono * mono))) if mono.size else 0.0
                            effective_noise = max(noise_floor, segment_ambient_rms)
                            snr_db = 20.0 * math.log10(max(speech_rms, 1e-6) / max(effective_noise, 1e-6))
                            clipping = float(np.mean(np.abs(mono) >= 0.98)) if mono.size else 0.0
                            reason = ""
                            if dur_ms < 600:
                                reason = "too_short"
                            elif speech_rms < SPEAKER_ENROLL_MIN_RMS:
                                reason = "low_volume"
                            elif clipping > 0.08:
                                reason = "clipping"
                            elif effective_noise > SPEAKER_ENROLL_MAX_AMBIENT_RMS or snr_db < SPEAKER_ENROLL_MIN_SNR_DB or segment_voice_ratio > SPEAKER_ENROLL_MAX_VOICE_RATIO:
                                reason = "too_noisy"
                            if reason:
                                emit({"event": "speaker_enrollment_progress", "accepted": False,
                                      "reason": reason, "count": speaker.profile_count, "required": 3,
                                      "duration_ms": speaker.profile_duration_ms, "speech_rms": round(speech_rms, 5),
                                      "noise_floor": round(effective_noise, 5), "noise_db": round(snr_db, 1),
                                      "voice_activity_ratio": round(segment_voice_ratio, 3),
                                      "clipping": round(clipping, 3), "content_checked": False})
                            elif cloud_mode:
                                # 云端 ASR 在 Node 侧，worker 无法拿到文本做内容校验；直接按音质门槛收录样本
                                ok_sample, sample_info = speaker.add_enrollment_sample(samples)
                                qinfo = {"speech_rms": round(speech_rms, 5), "noise_floor": round(effective_noise, 5),
                                         "noise_db": round(snr_db, 1), "voice_activity_ratio": round(segment_voice_ratio, 3),
                                         "clipping": round(clipping, 3)}
                                if not ok_sample:
                                    emit({"event": "speaker_enrollment_progress", "accepted": False,
                                          "reason": sample_info.get("reason", "sample_rejected"),
                                          "count": speaker.profile_count, "required": 3,
                                          "duration_ms": speaker.profile_duration_ms,
                                          "heard_text": "", "content_checked": False, **qinfo})
                                else:
                                    enrollment_ambient_reset.set()
                                    count = speaker.profile_count
                                    total_ms = speaker.profile_duration_ms
                                    if count >= 3 and total_ms >= 2500:
                                        if speaker.finish_enrollment():
                                            enrollment_active = False
                                            emit({"event": "speaker_enrollment_done", "count": count,
                                                  "duration_ms": total_ms, "prototypes": len(speaker.prototypes),
                                                  "threshold": speaker.threshold, "profile_exists": True,
                                                  "content_checked": False, "last_text": "", **qinfo})
                                        else:
                                            emit({"event": "speaker_enrollment_error", "error": "profile_save_failed"})
                                    else:
                                        emit({"event": "speaker_enrollment_progress", "accepted": True,
                                              "count": count, "required": 3, "duration_ms": total_ms,
                                              "heard_text": "", "content_checked": False, **qinfo})
                            else:
                                enroll_info = {"phrase_index": min(2, speaker.profile_count),
                                               "noise_floor": round(effective_noise, 5),
                                               "snr_db": round(snr_db, 1), "speech_rms": round(speech_rms, 5),
                                               "voice_activity_ratio": round(segment_voice_ratio, 3),
                                               "clipping": round(clipping, 3)}
                                try:
                                    asr_q.put((samples, dur_ms, uid, 0, enroll_info))
                                except Exception as e:
                                    emit({"event": "speaker_enrollment_progress", "accepted": False,
                                          "reason": "asr_queue_error", "count": speaker.profile_count,
                                          "required": 3, "duration_ms": speaker.profile_duration_ms,
                                          "error": str(e), "content_checked": False})
                        elif speaker is not None:
                            accepted, speaker_info = speaker.check(samples)
                            status = speaker_info.get("speaker_status")
                            if status == "calibrating":
                                emit({"event": "speaker_calibrating", "utterance_id": uid,
                                      "profile_count": speaker_info.get("profile_count", 1),
                                      "duration_ms": speaker_info.get("profile_duration_ms", 0),
                                      "required_count": 2, "required_ms": 4000, "profile_exists": True})
                            elif status == "enrolled":
                                emit({"event": "speaker_enrolled", "utterance_id": uid,
                                      "threshold": speaker.threshold, "profile_exists": True,
                                      "profile_count": speaker_info.get("profile_count"),
                                      "duration_ms": speaker_info.get("profile_duration_ms")})
                            elif status == "profile_save_failed":
                                emit({"event": "speaker_profile_error", "utterance_id": uid,
                                      "threshold": speaker.threshold, "error": "profile_save_failed"})
                            elif not accepted:
                                emit({"event": "speaker_rejected", "utterance_id": uid,
                                      "similarity": speaker_info.get("similarity", 0.0),
                                      "threshold": speaker_info.get("threshold", speaker.threshold),
                                      "profile_count": speaker_info.get("profile_count"), "profile_exists": True})
                            elif status == "embedding_unavailable":
                                emit({"event": "speaker_embedding_unavailable", "utterance_id": uid,
                                      "profile_exists": speaker.embedding is not None})
                        if accepted:
                            seg_index = int(utterance_segment_counts.get(uid, 0))
                            if cloud_mode:
                                emit({"event": "segment", "wav_b64": samples_to_wav_b64(samples),
                                      "dur_ms": dur_ms, "utterance_id": uid, "seg_index": seg_index})
                                utterance_segment_counts[uid] = seg_index + 1
                            elif wav_mode:
                                # Offline processing can wait for a slow decoder without losing audio.
                                while not stopped and os.getppid() == parent_pid:
                                    try:
                                        asr_q.put((samples, dur_ms, uid, seg_index), timeout=0.5)
                                        utterance_segment_counts[uid] = seg_index + 1
                                        break
                                    except queue.Full:
                                        continue
                            elif asr_q.qsize() >= 2:
                                # 识别跟不上说话速度：丢掉这一句，避免音频在队列里无限堆积
                                emit({"event": "dropped", "dur_ms": dur_ms, "queued": asr_q.qsize(),
                                      "utterance_id": uid})
                            else:
                                asr_q.put((samples, dur_ms, uid, seg_index))
                                utterance_segment_counts[uid] = seg_index + 1
                    else:
                        emit({"event": "too_short", "dur_ms": dur_ms, "utterance_id": uid})
                    state = "idle"
                    trigger = 0
                    silence_ms = 0
                    speech_ms = 0
                    last_voiced_ms = 0
                    seg = []
                    preroll.clear()
                    rec_utterance = None
                elif silence_ms >= 700 and speech_ms < MIN_SPEECH_MS:
                    state = "idle"
                    trigger = 0
                    silence_ms = 0
                    speech_ms = 0
                    last_voiced_ms = 0
                    seg = []
                    preroll.clear()
                    rec_utterance = None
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
            maybe_close_utterance()
    finally:
        close_active_utterance()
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
