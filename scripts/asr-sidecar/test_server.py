# -*- coding: utf-8 -*-
"""server.py 纯函数的单测（不需要 sherpa_onnx 和模型）：python3 -m unittest scripts/asr-sidecar/test_server.py"""
import base64
import json
import os
import struct
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import server  # noqa: E402


def make_wav(payload, rate=16000, channels=1, bits=16, tag=1, extra_chunk=False):
    fmt = struct.pack("<HHIIHH", tag, channels, rate, rate * channels * bits // 8, channels * bits // 8, bits)
    chunks = b"fmt " + struct.pack("<I", len(fmt)) + fmt
    if extra_chunk:  # 奇数长度的 LIST 块，要按偶数对齐跳过
        chunks += b"LIST" + struct.pack("<I", 3) + b"abc\x00"
    chunks += b"data" + struct.pack("<I", len(payload)) + payload
    return b"RIFF" + struct.pack("<I", 4 + len(chunks)) + b"WAVE" + chunks


class DecodeWavTest(unittest.TestCase):
    def test_pcm16_mono(self):
        pcm = np.array([0, 16384, -32768, 32767], dtype="<i2").tobytes()
        x, rate = server.decode_wav(make_wav(pcm, extra_chunk=True))
        self.assertEqual(rate, 16000)
        self.assertEqual(x.dtype, np.float32)
        np.testing.assert_allclose(x, [0, 0.5, -1, 32767 / 32768], atol=1e-6)

    def test_stereo_downmix_and_other_formats(self):
        pcm = np.array([1000, 3000, -2000, 0], dtype="<i2").tobytes()
        x, rate = server.decode_wav(make_wav(pcm, rate=48000, channels=2))
        self.assertEqual(rate, 48000)
        np.testing.assert_allclose(x, [2000 / 32768, -1000 / 32768], atol=1e-6)

        f32 = np.array([0.25, -0.5], dtype="<f4").tobytes()
        x, _ = server.decode_wav(make_wav(f32, bits=32, tag=3))
        np.testing.assert_allclose(x, [0.25, -0.5])

        u8 = bytes([128, 255, 0])
        x, _ = server.decode_wav(make_wav(u8, bits=8))
        np.testing.assert_allclose(x, [0, 127 / 128, -1], atol=1e-6)

        s24 = b"\x00\x00\x40" + b"\x00\x00\xc0"  # +0.5、-0.5
        x, _ = server.decode_wav(make_wav(s24, bits=24))
        np.testing.assert_allclose(x, [0.5, -0.5], atol=1e-6)

    def test_bad_input(self):
        with self.assertRaises(server.BadAudio):
            server.decode_wav(b"not a wav file")
        with self.assertRaises(server.BadAudio):
            server.decode_wav(make_wav(b"\x00\x00", tag=85))  # MP3 编码
        no_data = b"RIFF" + struct.pack("<I", 4) + b"WAVE"
        with self.assertRaises(server.BadAudio):
            server.decode_wav(no_data)


class TextTest(unittest.TestCase):
    def test_lang_and_text(self):
        self.assertEqual(server.parse_lang("<|yue|>"), "yue")
        self.assertEqual(server.parse_lang("<|ZH|>"), "zh")
        self.assertEqual(server.parse_lang("<|nospeech|>"), "")
        self.assertEqual(server.parse_lang(None), "")
        self.assertEqual(server.clean_text(" <|yue|><|NEUTRAL|>你好  啊 "), "你好 啊")


class ParseRequestTest(unittest.TestCase):
    def test_raw_wav_with_query_hint(self):
        wav = make_wav(b"\x00\x00" * 10)
        self.assertEqual(server.parse_request(wav, "audio/wav", "hint=yue"), (wav, "yue"))
        self.assertEqual(server.parse_request(wav, "", ""), (wav, ""))

    def test_json_base64(self):
        wav = make_wav(b"\x00\x00" * 10)
        body = json.dumps({"audio": base64.b64encode(wav).decode(), "lang": "cmn"}).encode()
        self.assertEqual(server.parse_request(body, "application/json", ""), (wav, "cmn"))
        with self.assertRaises(server.BadAudio):
            server.parse_request(b'{"text": "x"}', "application/json", "")
        with self.assertRaises(server.BadAudio):
            server.parse_request(b"{bad json", "application/json", "")


if __name__ == "__main__":
    unittest.main()
