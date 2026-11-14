#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""孝行：语音识别小服务（SenseVoice，Python 版 sherpa-onnx）。

给 glibc 低于 2.32 的机器用（如 CentOS 7）：sherpa-onnx-node 的预编译库加载不了，
而 Python 版 sherpa-onnx 有 manylinux2014（glibc 2.17）的 wheel。服务端用 custom-http 提供方对接：

  config/models.json
    "asr": { "provider": "custom-http", "options": { "url": "http://127.0.0.1:18300/asr" } }

接口（只监听 127.0.0.1）：
  POST /asr     两种请求体都可以，返回 {"text": "...", "lang": "yue", "ms": 123}
                - JSON {"audio": "<base64 WAV>", "lang": "yue"}（服务端 custom-http 的默认格式）
                - WAV 二进制（Content-Type: audio/wav），语言提示放查询参数 ?hint=yue
                WAV 支持 PCM 8/16/24/32 位和 32/64 位浮点，多声道取平均；采样率不是 16k 时由 sherpa 重采样。
                语言固定自动识别（hint 只用于日志）；lang 为 zh、yue、en、ja、ko，判断不了时为空字符串。
  GET  /health  {"ok": true, ...}

请求体不超过 5MB；识别用一把锁串行执行。只用标准库、numpy 和 sherpa_onnx。
运行：python3 scripts/asr-sidecar/server.py [--port 18300] [--model-dir DIR] [--threads 4]
守护运行见 scripts/asr-sidecar/run.sh。
"""
import argparse
import base64
import binascii
import json
import os
import re
import struct
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import numpy as np

HOST = "127.0.0.1"
DEFAULT_PORT = 18300
MAX_BODY_BYTES = 5 * 1024 * 1024
MODEL_DIR_NAME = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8"
MODEL_FILE = "model.int8.onnx"
TOKENS_FILE = "tokens.txt"
# 少于 0.1 秒当作没说话，和服务端 sensevoice 提供方一致
MIN_SECONDS = 0.1
LANGS = ("zh", "yue", "en", "ja", "ko")
ROOT_DIR = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))


def log(msg):
    sys.stderr.write("[asr] %s %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg))
    sys.stderr.flush()


# ---------------------------------------------------------------------------
# 纯函数（test_server.py 覆盖）
# ---------------------------------------------------------------------------


class BadAudio(ValueError):
    pass


def decode_wav(data):
    """解析 WAV 字节，返回 (float32 单声道采样 [-1, 1], 采样率)。"""
    if len(data) < 12 or data[0:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise BadAudio("不是 WAV 文件（缺少 RIFF/WAVE 头）")
    fmt = None
    pcm = None
    pos = 12
    while pos + 8 <= len(data):
        chunk_id = data[pos:pos + 4]
        size = struct.unpack_from("<I", data, pos + 4)[0]
        body = data[pos + 8:pos + 8 + size]
        if chunk_id == b"fmt ":
            if len(body) < 16:
                raise BadAudio("WAV 的 fmt 块不完整")
            tag, channels, rate, _, _, bits = struct.unpack_from("<HHIIHH", body, 0)
            if tag == 0xFFFE and len(body) >= 26:  # WAVE_FORMAT_EXTENSIBLE：真实格式在子格式 GUID 的前两个字节
                tag = struct.unpack_from("<H", body, 24)[0]
            fmt = (tag, channels, rate, bits)
        elif chunk_id == b"data":
            pcm = body
        pos += 8 + size + (size & 1)
    if fmt is None:
        raise BadAudio("WAV 缺少 fmt 块")
    if pcm is None:
        raise BadAudio("WAV 缺少 data 块")
    tag, channels, rate, bits = fmt
    if channels < 1 or rate < 1000:
        raise BadAudio("WAV 声道数或采样率不正确（%d 声道，%d Hz）" % (channels, rate))
    width = bits // 8
    if bits % 8 != 0 or width < 1:
        raise BadAudio("不支持 %d 位采样" % bits)
    frame = width * channels
    pcm = pcm[:len(pcm) - len(pcm) % frame]
    if tag == 1:
        if bits == 8:
            x = (np.frombuffer(pcm, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
        elif bits == 16:
            x = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
        elif bits == 24:
            b = np.frombuffer(pcm, dtype=np.uint8).reshape(-1, 3).astype(np.int32)
            v = b[:, 0] | (b[:, 1] << 8) | (b[:, 2] << 16)
            v = np.where(v >= 1 << 23, v - (1 << 24), v)
            x = v.astype(np.float32) / float(1 << 23)
        elif bits == 32:
            x = (np.frombuffer(pcm, dtype="<i4").astype(np.float64) / 2147483648.0).astype(np.float32)
        else:
            raise BadAudio("不支持 %d 位 PCM" % bits)
    elif tag == 3:
        if bits == 32:
            x = np.frombuffer(pcm, dtype="<f4").astype(np.float32)
        elif bits == 64:
            x = np.frombuffer(pcm, dtype="<f8").astype(np.float32)
        else:
            raise BadAudio("不支持 %d 位浮点" % bits)
    else:
        raise BadAudio("不支持的 WAV 编码（格式代码 %d），需要 PCM 或浮点" % tag)
    if channels > 1:
        x = x.reshape(-1, channels).mean(axis=1).astype(np.float32)
    return np.ascontiguousarray(np.clip(x, -1.0, 1.0), dtype=np.float32), rate


def strip_tag(raw):
    """<|yue|> → yue"""
    return re.sub(r"\|>$", "", re.sub(r"^<\|", "", (raw or "").strip())).strip()


def parse_lang(raw):
    """规范化识别出的语言：nospeech 等无效值返回空字符串"""
    tag = strip_tag(raw).lower()
    return tag if tag in LANGS else ""


def clean_text(text):
    """去掉残留的 <|...|> 标记和多余空白"""
    return re.sub(r"\s+", " ", re.sub(r"<\|[^|]*\|>", "", text or "")).strip()


def parse_request(body, content_type, query):
    """从请求里取出 (WAV 字节, 语言提示)。JSON 体为 {"audio": base64, "lang": 提示}，否则整个请求体就是 WAV。"""
    params = parse_qs(query or "")
    hint = (params.get("hint") or params.get("lang") or [""])[0]
    is_json = "json" in (content_type or "").lower() or body[:1] == b"{"
    if not is_json:
        return body, hint
    try:
        obj = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise BadAudio("请求体不是合法的 JSON")
    if not isinstance(obj, dict):
        raise BadAudio("JSON 请求体应为对象")
    audio = obj.get("audio", obj.get("wav"))
    if not isinstance(audio, str) or audio == "":
        raise BadAudio("JSON 里缺少 base64 字段 audio")
    try:
        wav = base64.b64decode(audio, validate=False)
    except (binascii.Error, ValueError):
        raise BadAudio("audio 字段不是合法的 base64")
    for key in ("lang", "hint"):
        if isinstance(obj.get(key), str) and obj[key]:
            hint = obj[key]
            break
    return wav, hint


# ---------------------------------------------------------------------------
# 识别器
# ---------------------------------------------------------------------------


class Recognizer:
    def __init__(self, model_dir, threads):
        import sherpa_onnx  # 延迟导入：纯函数的单测不需要它

        model = os.path.join(model_dir, MODEL_FILE)
        tokens = os.path.join(model_dir, TOKENS_FILE)
        for f in (model, tokens):
            if not os.path.isfile(f) or os.path.getsize(f) == 0:
                raise SystemExit("找不到 SenseVoice 模型文件：%s" % f)
        self.model_name = os.path.basename(os.path.normpath(model_dir))
        self.threads = threads
        self.version = getattr(sherpa_onnx, "__version__", "") or _dist_version("sherpa-onnx")
        started = time.time()
        self.recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=model, tokens=tokens, num_threads=threads, use_itn=True, language="auto"
        )
        self.load_ms = int((time.time() - started) * 1000)
        self.lock = threading.Lock()

    def transcribe(self, samples, sample_rate):
        if len(samples) < sample_rate * MIN_SECONDS:
            return "", ""
        with self.lock:
            stream = self.recognizer.create_stream()
            stream.accept_waveform(sample_rate, samples)
            self.recognizer.decode_stream(stream)
            r = stream.result
        return clean_text(r.text), parse_lang(getattr(r, "lang", ""))


def _dist_version(name):
    try:
        from importlib.metadata import version

        return version(name)
    except Exception:
        return ""


# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------


class Handler(BaseHTTPRequestHandler):
    server_version = "xiaoxing-asr/1"
    protocol_version = "HTTP/1.1"
    timeout = 30  # 读请求的超时秒数，防止半截请求一直占着线程
    recognizer = None  # type: Recognizer
    started_at = time.time()

    def log_message(self, fmt, *args):  # 默认的访问日志太啰嗦，识别结果在 do_POST 里单独记
        pass

    def send_json(self, status, obj):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = urlparse(self.path).path
        if path != "/health":
            self.send_json(404, {"error": "没有这个地址：%s" % path})
            return
        r = self.recognizer
        self.send_json(200, {
            "ok": True,
            "model": r.model_name,
            "sherpaOnnx": r.version,
            "threads": r.threads,
            "loadMs": r.load_ms,
            "uptimeS": int(time.time() - self.started_at),
        })

    def do_POST(self):
        url = urlparse(self.path)
        if url.path != "/asr":
            self.close_connection = True
            self.send_json(404, {"error": "没有这个地址：%s" % url.path})
            return
        length = self.headers.get("Content-Length")
        if length is None or not length.strip().isdigit():
            self.close_connection = True
            self.send_json(411, {"error": "需要 Content-Length"})
            return
        length = int(length)
        if length > MAX_BODY_BYTES:
            self.close_connection = True  # 不读请求体，直接断开
            self.send_json(413, {"error": "请求体超过 %d MB" % (MAX_BODY_BYTES // (1024 * 1024))})
            return
        body = self.rfile.read(length)
        started = time.time()
        try:
            wav, hint = parse_request(body, self.headers.get("Content-Type", ""), url.query)
            samples, rate = decode_wav(wav)
        except BadAudio as e:
            self.send_json(400, {"error": str(e)})
            return
        seconds = len(samples) / float(rate)
        try:
            text, lang = self.recognizer.transcribe(samples, rate)
        except Exception as e:  # 识别器内部错误：返回 500，进程继续服务
            log("识别失败：%s" % e)
            self.send_json(500, {"error": "识别失败：%s" % e})
            return
        ms = int((time.time() - started) * 1000)
        log("识别 %.1f 秒 %d Hz，提示 %s，结果 %s %d 字，用时 %d ms" % (seconds, rate, hint or "-", lang or "-", len(text), ms))
        self.send_json(200, {"text": text, "lang": lang, "ms": ms})


def main(argv=None):
    ap = argparse.ArgumentParser(description="孝行语音识别小服务（SenseVoice）")
    ap.add_argument("--port", type=int, default=int(os.environ.get("ASR_SIDECAR_PORT") or DEFAULT_PORT))
    ap.add_argument(
        "--model-dir",
        default=os.environ.get("ASR_SIDECAR_MODEL_DIR") or os.path.join(ROOT_DIR, "models", MODEL_DIR_NAME),
    )
    ap.add_argument("--threads", type=int, default=int(os.environ.get("ASR_SIDECAR_THREADS") or 4))
    args = ap.parse_args(argv)

    recognizer = Recognizer(args.model_dir, args.threads)
    Handler.recognizer = recognizer
    Handler.started_at = time.time()
    httpd = ThreadingHTTPServer((HOST, args.port), Handler)
    httpd.daemon_threads = True
    log("ASR 已就绪 http://%s:%d/asr（sherpa-onnx %s，%s，%d 线程，模型加载 %d ms）"
        % (HOST, args.port, recognizer.version or "?", recognizer.model_name, args.threads, recognizer.load_ms))
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
