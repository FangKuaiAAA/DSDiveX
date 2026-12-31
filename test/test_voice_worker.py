"""Synthetic WAV, VAD and decoder checks. No mic, model downloads or network."""
import io
import sys
import tempfile
import time
import unittest
import wave
from pathlib import Path
from unittest.mock import Mock, patch

import numpy as np

from voice import voice_worker as worker


def wav_bytes(samples, rate=16000, channels=1):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setparams((channels, 2, rate, 0, "NONE", ""))
        w.writeframes(samples.astype("<i2").tobytes())
    return buf.getvalue()


class VoiceTests(unittest.TestCase):
    def test_language_header_never_eats_command_text(self):
        for raw, expected in [
            ("language Chinese<asr_text>打开计算器。<|im_end|>", "打开计算器。"),
            ("language Chinese<asr_text>打开微信", "打开微信"),
            ("language English<asr_text>please open calculator", "please open calculator"),
            ("language Chinese\r\n打开浏览器", "打开浏览器"),
            ("language Chinese<asr_text>", ""),
            ("language learning tools", "language learning tools"),
            ("你好\n第二行", "你好\n第二行"),
        ]:
            with self.subTest(raw=raw):
                self.assertEqual(worker.VulkanASR._clean_text(raw), expected)

    def test_wav_blocks_match_full_resampling_and_flush(self):
        for rate, channels in [(16000, 1), (44100, 2), (8000, 1), (48000, 2)]:
            with self.subTest(rate=rate):
                raw = np.random.default_rng(42).integers(-32768, 32767, (rate + 347, channels))
                mono = (raw.astype(np.float32) / 32768.0).mean(axis=1)
                size = len(mono) * 16000 // rate
                expected = np.interp(np.linspace(0, len(mono) - 1, size), np.arange(len(mono)), mono)
                with wave.open(io.BytesIO(wav_bytes(raw, rate, channels)), "rb") as w:
                    blocks = list(worker._wav_chunks(w, 512))
                actual = np.concatenate(blocks)
                self.assertEqual(len(actual), ((size + 16000 + 511) // 512) * 512)
                np.testing.assert_allclose(actual[:size], expected, atol=1e-6)
                self.assertFalse(actual[size:].any())

    def run_worker(self, raw, cloud=True):
        events, seen = [], []
        def vad_run(_, feed):
            x = feed["input"]
            seen.append((id(x), x.copy()))
            return np.array([[int(np.max(x[0, 64:]) > 0.1)]]), feed["state"]

        ort = Mock()
        ort.InferenceSession.return_value.run.side_effect = vad_run
        sherpa = Mock()
        decoder = sherpa.OfflineRecognizer.from_sense_voice.return_value
        decoder.create_stream.return_value.result.text = "ok"
        decoder.decode_stream.side_effect = lambda _: time.sleep(0.02)
        modules = {"onnxruntime": ort, "sounddevice": None, "sherpa_onnx": sherpa}
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "sample.wav"
            path.write_bytes(raw)
            args = ["voice_worker", "--vad", "fake", "--wav", str(path)]
            if cloud:
                args.append("--cloud")
            with patch.dict(sys.modules, modules), patch.object(sys, "argv", args), \
                 patch.object(worker, "emit", side_effect=events.append), patch.object(worker.signal, "signal"):
                worker.main()
        return events, seen

    def test_long_file_without_microphone_preserves_context_and_last_utterance(self):
        data = np.zeros(16000 * 21, dtype=np.int16)
        data[-8000:] = 9000
        events, seen = self.run_worker(wav_bytes(data))
        names = [event["event"] for event in events]
        self.assertNotIn("error", names)
        self.assertEqual(names.count("segment"), 1)
        self.assertEqual(names[-1], "done")
        self.assertEqual(len(seen), (16000 * 22 + 511) // 512)
        self.assertEqual(len({key for key, _ in seen}), 1)
        frames = np.concatenate([x for _, x in seen])
        np.testing.assert_array_equal(frames[1:, :64], frames[:-1, -64:])

    def test_noise_releases_the_speech_gate(self):
        noise = np.r_[np.full(1200, 9000), np.zeros(16000)]
        events, _ = self.run_worker(wav_bytes(noise))
        self.assertEqual([(e["event"], e["turn_id"]) for e in events if "turn_id" in e],
                         [("voice_start", 1), ("too_short", 1)])

    def test_slow_offline_asr_keeps_all_segments(self):
        phrase = np.r_[np.full(8000, 9000), np.zeros(12000)]
        events, _ = self.run_worker(wav_bytes(np.tile(phrase, 12)), cloud=False)
        names = [event["event"] for event in events]
        self.assertNotIn("error", names)
        self.assertNotIn("dropped", names)
        self.assertEqual(names.count("final"), 12)
        for name in ("voice_start", "voice_end", "final"):
            self.assertEqual([ev["turn_id"] for ev in events if ev["event"] == name], list(range(1, 13)))
        self.assertEqual(names[-1], "done")
