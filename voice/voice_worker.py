#!/usr/bin/env python3
# DSDiveX voice worker: continuous 16k mono capture -> Silero VAD state machine
# (pre-roll 640ms, endpoint silence 300ms) -> ASR.
# Two ASR modes:
#   default (local): SenseVoice-Small (sherpa-onnx) non-streaming ASR, emits {"event":"final"}
#   --cloud        : skip local ASR; emit {"event":"segment","wav_b64":..., "dur_ms":...} as
#                    16-bit PCM mono 16k WAV so the Electron main process can call a cloud ASR
#                    (e.g. DeepSeek POST /v1/tools/asr).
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
import sys
import threading
import time
import wave

import numpy as np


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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="", help="SenseVoice model.int8.onnx (sensevoice engine only)")
    ap.add_argument("--tokens", default="", help="SenseVoice tokens.txt (sensevoice engine only)")
    ap.add_argument("--vad", required=True)
    ap.add_argument("--device", default="")
    ap.add_argument("--wav", default="", help="offline test: feed a 16k mono wav through the VAD state machine")
    ap.add_argument("--mute-ms", type=int, default=0, help="ignore microphone for N ms after model load (startup sound)")
    ap.add_argument("--cloud", action="store_true", help="cloud ASR mode: do not load local ASR; emit segment WAVs instead")
    ap.add_argument("--engine", choices=["sensevoice", "qwen3mlx"], default="sensevoice", help="local ASR engine")
    ap.add_argument("--mlx-model", default="", help="local directory of Qwen3-ASR MLX model (qwen3mlx engine)")
    ap.add_argument("--hotwords", default="", help="hotword context string (qwen3mlx engine; placed in system prompt)")
    ap.add_argument("--max-context", type=int, default=2048,
                    help="qwen3mlx 总上下文预算（系统提示+热词+音频token+生成token），默认 2048")
    args = ap.parse_args()

    import onnxruntime as ort
    import sounddevice as sd

    vad_sess = ort.InferenceSession(args.vad, providers=["CPUExecutionProvider"])
    vad_state = np.zeros((2, 1, 128), dtype=np.float32)
    vad_ctx = np.zeros(64, dtype=np.float32)  # Silero v5 needs 64-sample context + 512 new samples (576)
    sr_arr = np.array(16000, dtype=np.int64)

    recognizer = None
    cloud_mode = bool(args.cloud)
    engine = "qwen3mlx" if args.engine == "qwen3mlx" else "sensevoice"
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
    asr_q = queue.Queue()

    def audio_cb(indata, frames, time_info, status):
        try:
            audio_q.put_nowait(indata[:, 0].astype(np.float32, copy=True))
        except queue.Full:
            pass

    def asr_loop():
        while True:
            item = asr_q.get()
            if item is None:
                return
            samples, dur_ms = item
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
                else:
                    st = recognizer.create_stream()
                    st.accept_waveform(16000, samples)
                    recognizer.decode_stream(st)
                    text = (st.result.text or "").strip()
                    text = re.sub(r"<\|[^|]*\|>", "", text).strip()
                    extra = {}
                asr_ms = round((time.time() - t_asr) * 1000)
                if text:
                    emit({"event": "final", "text": text, "dur_ms": dur_ms, "asr_ms": asr_ms, "engine": engine, **extra})
                else:
                    emit({"event": "empty", "dur_ms": dur_ms})
            except Exception as e:  # noqa
                emit({"event": "error", "error": "asr: " + str(e)})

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

    wav_mode = bool(args.wav)
    stream = None
    if wav_mode:
        try:
            w = wave.open(args.wav, "rb")
            sr0 = w.getframerate()
            ch = w.getnchannels()
            raw = w.readframes(w.getnframes())
            w.close()
            data = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
            if ch > 1:
                data = data.reshape(-1, ch).mean(axis=1)
            if sr0 != 16000:
                n = int(len(data) * 16000 / sr0)
                data = np.interp(np.linspace(0, len(data) - 1, n), np.arange(len(data)), data).astype(np.float32)
            data = np.concatenate([data, np.zeros(16000, dtype=np.float32)])  # trailing silence to flush the last segment
            for i in range(0, len(data), CHUNK):
                c = data[i:i + CHUNK]
                if len(c) < CHUNK:
                    c = np.pad(c, (0, CHUNK - len(c)))
                audio_q.put_nowait(c)
            audio_q.put_nowait(None)
            emit({"event": "ready", "device": "wav"})
        except Exception as e:  # noqa
            emit({"event": "error", "error": "wav_open: " + str(e)})
            return
    else:
        if args.mute_ms and args.mute_ms > 0:
            emit({"event": "wait_mute", "ms": args.mute_ms})
            time.sleep(args.mute_ms / 1000.0)
        try:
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
                chunk = audio_q.get(timeout=0.5)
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
                x = np.concatenate([vad_ctx, chunk])[None, :]
                out, vad_state = vad_sess.run(None, {"input": x, "state": vad_state, "sr": sr_arr})
                vad_ctx = chunk[-64:].copy()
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
                    emit({"event": "voice_start", "pre_ms": (len(preroll) - 1) * 32})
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
                    emit({"event": "voice_end", "dur_ms": dur_ms})
                    if speech_ms >= MIN_SPEECH_MS:
                        if cloud_mode:
                            emit({"event": "segment", "wav_b64": samples_to_wav_b64(samples), "dur_ms": dur_ms})
                        elif asr_q.qsize() >= 2:
                            # 识别跟不上说话速度：丢掉这一句，避免音频在队列里无限堆积
                            emit({"event": "dropped", "dur_ms": dur_ms, "queued": asr_q.qsize()})
                        else:
                            asr_q.put((samples, dur_ms))
                    else:
                        emit({"event": "too_short", "dur_ms": dur_ms})
                    state = "idle"
                    trigger = 0
                    silence_ms = 0
                    speech_ms = 0
                    last_voiced_ms = 0
                    seg = []
                    preroll.clear()
                elif silence_ms >= 700 and speech_ms < MIN_SPEECH_MS:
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
        asr_q.put(None)
        if wav_mode:
            if not cloud_mode:
                th.join(timeout=6)
            emit({"event": "done"})


if __name__ == "__main__":
    main()
