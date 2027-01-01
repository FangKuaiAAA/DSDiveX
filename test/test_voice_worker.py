"""Synthetic WAV, VAD and decoder checks. No mic, model downloads or network."""
import io
import json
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
    def test_enhanced_enrollment_checks_prompt_content(self):
        self.assertTrue(worker.enrollment_text_match("你好，请帮我打开今天的日程安排", 0)[0])
        self.assertTrue(worker.enrollment_text_match("请把刚才的内容整理成清晰的文档", 1)[0])
        self.assertTrue(worker.enrollment_text_match("确认保存文件并告诉我最终位置", 2)[0])
        self.assertFalse(worker.enrollment_text_match("今天天气怎么样", 2)[0])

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

    def test_listening_control_toggles_capture_without_closing_worker(self):
        control = worker.ListeningControl()
        self.assertTrue(control.enabled.is_set())
        self.assertTrue(control.feed('{"cmd":"set_listening","enabled":false}'))
        self.assertFalse(control.enabled.is_set())
        self.assertFalse(control.closed.is_set())
        self.assertTrue(control.feed('{"cmd":"set_listening","enabled":true}'))
        self.assertTrue(control.enabled.is_set())
        self.assertTrue(control.feed('{"cmd":"reset_speaker"}'))
        self.assertTrue(control.reset_speaker.is_set())
        self.assertTrue(control.feed('{"cmd":"start_speaker_enrollment"}'))
        self.assertTrue(control.start_speaker_enrollment.is_set())
        self.assertTrue(control.feed('{"cmd":"cancel_speaker_enrollment"}'))
        self.assertTrue(control.cancel_speaker_enrollment.is_set())
        self.assertFalse(control.feed('not-json'))
        paused_start = worker.ListeningControl(start_paused=True)
        self.assertFalse(paused_start.enabled.is_set())
        self.assertFalse(paused_start.closed.is_set())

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

    def test_slow_offline_asr_keeps_all_segments(self):
        phrase = np.r_[np.full(8000, 9000), np.zeros(12000)]
        events, _ = self.run_worker(wav_bytes(np.tile(phrase, 12)), cloud=False)
        names = [event["event"] for event in events]
        self.assertNotIn("error", names)
        self.assertNotIn("dropped", names)
        self.assertEqual(names.count("final"), 12)
        self.assertEqual(names[-1], "done")

    def test_short_pause_segments_share_an_utterance_and_long_pause_splits(self):
        speech = np.full(8000, 9000, dtype=np.int16)
        short_gap = np.zeros(12800, dtype=np.int16)   # 0.8s < 1.4s merge gap
        long_gap = np.zeros(32000, dtype=np.int16)    # 2.0s > 1.4s merge gap
        merged, _ = self.run_worker(wav_bytes(np.r_[speech, short_gap, speech]))
        segs = [e for e in merged if e["event"] == "segment"]
        ends = [e for e in merged if e["event"] == "utterance_end"]
        self.assertEqual(len(segs), 2)
        self.assertEqual(segs[0]["utterance_id"], segs[1]["utterance_id"])
        self.assertEqual(ends[-1]["segments"], 2)

        split, _ = self.run_worker(wav_bytes(np.r_[speech, long_gap, speech]))
        ends2 = [e for e in split if e["event"] == "utterance_end"]
        self.assertEqual(len({e["utterance_id"] for e in ends2}), 2)
        self.assertTrue(all(e["segments"] == 1 for e in ends2))

    def test_speaker_gate_enrolls_current_user_and_rejects_other_voice(self):
        class FakeStream:
            def __init__(self):
                self.value = None
            def accept_waveform(self, rate, samples):
                self.value = float(samples[0])
            def input_finished(self):
                pass
        class FakeExtractor:
            def __init__(self, cfg):
                self.cfg = cfg
            def create_stream(self):
                return FakeStream()
            def is_ready(self, stream):
                return True
            def compute(self, stream):
                return [1.0, 0.0] if stream.value > 0 else [0.0, 1.0]
        fake = type("FakeSherpa", (), {
            "SpeakerEmbeddingExtractorConfig": staticmethod(lambda **kw: kw),
            "SpeakerEmbeddingExtractor": FakeExtractor,
        })
        with tempfile.TemporaryDirectory() as tmp:
            model = Path(tmp) / "speaker.onnx"
            model.write_bytes(b"fake-model")
            profile = Path(tmp) / "profile.json"
            with patch.dict(sys.modules, {"sherpa_onnx": fake}):
                default_gate = worker.SpeakerGate(str(model), str(Path(tmp) / "default-profile.json"))
                self.assertAlmostEqual(default_gate.threshold, 0.45)
                gate = worker.SpeakerGate(str(model), str(profile), 0.7)
                positive = np.r_[1.0, np.zeros(63999, dtype=np.float32)]
                negative = np.r_[-1.0, np.zeros(63999, dtype=np.float32)]
                self.assertEqual(gate.check(positive)[1]["speaker_status"], "calibrating")
                self.assertEqual(gate.check(positive)[1]["speaker_status"], "enrolled")
                accepted, info = gate.check(positive)
                self.assertTrue(accepted)
                self.assertEqual(info["speaker_status"], "accepted")
                rejected, info = gate.check(negative)
                self.assertFalse(rejected)
                self.assertEqual(info["speaker_status"], "rejected")
                self.assertTrue(profile.exists())
                # 清除并重新录入必须清掉 worker 内存里的旧声纹，下一句才会重新 enrolled。
                gate.embedding = None
                self.assertEqual(gate.check(positive)[1]["speaker_status"], "calibrating")
                session_only = worker.SpeakerGate(str(model), "", 0.7)
                accepted, info = session_only.check(positive)
                self.assertTrue(accepted)
                self.assertEqual(info["speaker_status"], "profile_save_failed")
                session_only.profile_path = str(Path(tmp) / "retry-profile.json")
                self.assertEqual(session_only.check(positive)[1]["speaker_status"], "calibrating")
                self.assertTrue((Path(tmp) / "retry-profile.json").exists())

    def test_speaker_preprocessing_and_multi_prototype_profile(self):
        wave = 0.2 * np.sin(np.arange(16000, dtype=np.float32) * 2 * np.pi * 180 / 16000)
        quiet = worker.SpeakerGate._prepare_audio(wave * 0.01)
        normal = worker.SpeakerGate._prepare_audio(wave)
        self.assertEqual(len(quiet), len(normal))
        self.assertLess(float(np.max(np.abs(quiet - normal))), 1e-5)

        class FakeStream:
            def __init__(self): self.value = 0.0
            def accept_waveform(self, rate, samples): self.value = float(samples[0])
            def input_finished(self): pass
        class FakeExtractor:
            def __init__(self, cfg): pass
            def create_stream(self): return FakeStream()
            def is_ready(self, stream): return True
            def compute(self, stream): return [1.0, 0.0] if stream.value > 0 else [0.0, 1.0]
        fake = type("FakeSherpa", (), {
            "SpeakerEmbeddingExtractorConfig": staticmethod(lambda **kw: kw),
            "SpeakerEmbeddingExtractor": FakeExtractor,
        })
        with tempfile.TemporaryDirectory() as tmp:
            model = Path(tmp) / "speaker.onnx"; model.write_bytes(b"fake-model")
            profile = Path(tmp) / "profile.json"
            with patch.dict(sys.modules, {"sherpa_onnx": fake}):
                gate = worker.SpeakerGate(str(model), str(profile), 0.65)
                positive = np.r_[1.0, np.zeros(63999, dtype=np.float32)]
                self.assertEqual(gate.check(positive)[1]["speaker_status"], "calibrating")
                self.assertEqual(gate.check(positive)[1]["speaker_status"], "enrolled")
            doc = json.loads(profile.read_text(encoding="utf-8"))
            self.assertEqual(doc["version"], 3)
            self.assertGreaterEqual(doc["count"], 2)
            self.assertGreaterEqual(len(doc["prototypes"]), 1)
            self.assertGreaterEqual(doc["duration_ms"], 8000)
            self.assertFalse(doc["calibrating"])

            guided_profile = Path(tmp) / "guided-profile.json"
            with patch.dict(sys.modules, {"sherpa_onnx": fake}):
                guided = worker.SpeakerGate(str(model), str(guided_profile), 0.65)
                guided.begin_enrollment()
                for _ in range(3):
                    ok, info = guided.add_enrollment_sample(positive)
                    self.assertTrue(ok)
                self.assertEqual(info["profile_count"], 3)
                self.assertTrue(guided.finish_enrollment())
            guided_doc = json.loads(guided_profile.read_text(encoding="utf-8"))
            self.assertEqual(guided_doc["version"], 3)
            self.assertEqual(guided_doc["count"], 3)
            self.assertFalse(guided_doc["calibrating"])
