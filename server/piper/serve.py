"""Piper voices for HiveMind, on the CPU: the ONNX voice files run directly with onnxruntime (no Piper package).

A Piper voice is <name>.onnx + <name>.onnx.json (rhasspy/piper's format, also what HiveMind's Piper training makes).
The text becomes espeak-ng phonemes (phonemizer + the espeak-ng library from espeakng-loader, both already in the image
for Kokoro), the phonemes become ids with the voice's phoneme_id_map, and the VITS model in the .onnx makes the audio.
Voices stay loaded (a few at a time), so a sentence takes ~0.1-0.2 s and never waits for a model to load.

HiveMind starts this on 127.0.0.1 and keeps it running.
Usage: serve.py <port> <voices dir>
"""

import io
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import unicodedata
import wave
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import onnxruntime as ort

PORT, VOICES = int(sys.argv[1]), sys.argv[2]
MAX_VOICES = max(1, int(os.environ.get("PIPER_MAX_VOICES", "6")))
THREADS = max(1, int(os.environ.get("PIPER_THREADS", str(min(4, os.cpu_count() or 4)))))
NAME = re.compile(r"^[a-z0-9][a-z0-9_-]{0,39}$")

# A bigger CPU share than the background models where the container allows it (A2); without CAP_SYS_NICE this fails
# quietly and the process keeps the normal priority.
try:
    os.nice(-5)
except (OSError, AttributeError):
    pass

voices: "OrderedDict[str, dict]" = OrderedDict()
voices_lock = threading.Lock()
# espeak-ng is not thread safe: one phonemizer call at a time (a sentence takes a few milliseconds).
phon_lock = threading.Lock()
backends: dict = {}


def log(*a):
    print(*a, flush=True)


def espeak_backend(language: str):
    """One phonemizer backend per language, made once (making one costs ~100 ms)."""
    if language in backends:
        return backends[language]
    from phonemizer.backend import EspeakBackend
    from phonemizer.backend.espeak.wrapper import EspeakWrapper

    try:
        import espeakng_loader

        EspeakWrapper.set_library(espeakng_loader.get_library_path())
        EspeakWrapper.set_data_path(espeakng_loader.get_data_path())
    except ImportError:
        pass  # a system espeak-ng
    b = EspeakBackend(language, preserve_punctuation=True, with_stress=True, language_switch="remove-flags")
    backends[language] = b
    return b


def phonemes(text: str, cfg: dict) -> list:
    """Text → the voice's phonemes, one list per sentence."""
    if cfg.get("phoneme_type") == "text":
        return [list(unicodedata.normalize("NFD", text))]
    from phonemizer.separator import Separator

    language = (cfg.get("espeak") or {}).get("voice") or "en-us"
    sentences = [s for s in re.split(r"(?<=[.!?])\s+", text.strip()) if s.strip()] or [text]
    with phon_lock:
        out = espeak_backend(language).phonemize(sentences, separator=Separator(phone="", word=" ", syllable=""), strip=True)
    return [list(unicodedata.normalize("NFD", p)) for p in out if p.strip()]


def to_ids(phs: list, id_map: dict) -> list:
    """Piper's own mapping: ^ (start), each known phoneme followed by _ (pad), $ (end)."""
    pad = list(id_map.get("_", [0]))
    ids = list(id_map.get("^", [1])) + pad
    for p in phs:
        if p in id_map:
            ids += list(id_map[p]) + pad
    return ids + list(id_map.get("$", [2]))


def load(name: str) -> dict:
    """The voice, loaded once and kept (the least used one goes when more than MAX_VOICES are loaded)."""
    if not NAME.match(name):
        raise ValueError("bad voice name")
    model = os.path.join(VOICES, f"{name}.onnx")
    conf = model + ".json"
    if not (os.path.isfile(model) and os.path.isfile(conf)):
        raise FileNotFoundError(f'there is no Piper voice "{name}"')
    mtime = max(os.path.getmtime(model), os.path.getmtime(conf))
    with voices_lock:
        v = voices.get(name)
        if v and v["mtime"] == mtime:
            voices.move_to_end(name)
            return v
    t = time.time()
    with open(conf, encoding="utf-8") as f:
        cfg = json.load(f)
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = THREADS
    opts.inter_op_num_threads = 1
    opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    sess = ort.InferenceSession(model, sess_options=opts, providers=["CPUExecutionProvider"])
    v = {"sess": sess, "cfg": cfg, "mtime": mtime, "inputs": {i.name for i in sess.get_inputs()}, "rate": int((cfg.get("audio") or {}).get("sample_rate") or 22050)}
    # Warm up once, so the first real sentence is as fast as the rest.
    synth(v, "Hello there.", None, None, None)
    with voices_lock:
        voices[name] = v
        voices.move_to_end(name)
        while len(voices) > MAX_VOICES:
            voices.popitem(last=False)
    log(f"piper: {name} loaded in {time.time() - t:.2f}s ({v['rate']} Hz)")
    return v


def synth(v: dict, text: str, length_scale, noise_scale, noise_w, speaker: int = 0) -> np.ndarray:
    cfg = v["cfg"]
    inf = cfg.get("inference") or {}
    scales = np.array([
        float(noise_scale if noise_scale is not None else inf.get("noise_scale", 0.667)),
        float(length_scale if length_scale is not None else inf.get("length_scale", 1.0)),
        float(noise_w if noise_w is not None else inf.get("noise_w", 0.8)),
    ], dtype=np.float32)
    gap = np.zeros(int(v["rate"] * 0.2), dtype=np.float32)
    parts = []
    for phs in phonemes(text, cfg):
        ids = to_ids(phs, cfg["phoneme_id_map"])
        feed = {
            "input": np.array([ids], dtype=np.int64),
            "input_lengths": np.array([len(ids)], dtype=np.int64),
            "scales": scales,
        }
        if "sid" in v["inputs"]:
            feed["sid"] = np.array([speaker], dtype=np.int64)
        audio = v["sess"].run(None, feed)[0].squeeze().astype(np.float32)
        parts += [audio, gap]
    return np.concatenate(parts[:-1]) if parts else np.zeros(1, dtype=np.float32)


def wav_bytes(audio: np.ndarray, rate: int) -> bytes:
    # Piper's own scaling: the loudest sample at full scale.
    pcm = np.clip(audio * (32767.0 / max(0.01, float(np.max(np.abs(audio))))), -32767, 32767).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm.tobytes())
    return buf.getvalue()


def to_mp3(wav: bytes):
    if not shutil.which("ffmpeg"):
        return None
    p = subprocess.run(["ffmpeg", "-loglevel", "error", "-i", "pipe:0", "-f", "mp3", "-b:a", "96k", "pipe:1"], input=wav, capture_output=True, timeout=60)
    return p.stdout if p.returncode == 0 and p.stdout else None


def num(body: dict, key: str, lo: float, hi: float):
    x = body.get(key)
    if x is None:
        return None
    try:
        return min(hi, max(lo, float(x)))
    except (TypeError, ValueError):
        return None


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code: int, body: bytes, ctype: str = "application/json", extra=None):
        self.send_response(code)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(body)))
        for k, val in (extra or {}).items():
            self.send_header(k, val)
        self.end_headers()
        self.wfile.write(body)

    def error(self, code: int, message: str):
        self.send(code, json.dumps({"error": message[:500]}).encode())

    def do_GET(self):
        if self.path == "/health":
            with voices_lock:
                loaded = list(voices.keys())
            return self.send(200, json.dumps({"ok": True, "loaded": loaded, "threads": THREADS}).encode())
        self.error(404, "not found")

    def do_POST(self):
        try:
            body = json.loads(self.rfile.read(min(int(self.headers.get("content-length") or 0), 1_000_000)) or b"{}")
        except ValueError:
            return self.error(400, "the body is not JSON")
        try:
            if self.path == "/load":
                v = load(str(body.get("voice") or ""))
                return self.send(200, json.dumps({"ok": True, "rate": v["rate"]}).encode())
            if self.path == "/unload":
                with voices_lock:
                    voices.pop(str(body.get("voice") or ""), None)
                return self.send(200, b'{"ok":true}')
            if self.path != "/speak":
                return self.error(404, "not found")
            text = str(body.get("text") or "").strip()[:4000]
            if not text:
                return self.error(400, "text is empty")
            v = load(str(body.get("voice") or ""))
            t = time.time()
            audio = synth(v, text, num(body, "lengthScale", 0.3, 3), num(body, "noiseScale", 0, 2), num(body, "noiseW", 0, 2), int(body.get("speaker") or 0))
            wav = wav_bytes(audio, v["rate"])
            ms = int((time.time() - t) * 1000)
            extra = {"x-piper-ms": str(ms), "x-audio-seconds": f"{len(audio) / v['rate']:.2f}"}
            if body.get("format") == "mp3":
                mp3 = to_mp3(wav)
                if mp3:
                    return self.send(200, mp3, "audio/mpeg", extra)
            return self.send(200, wav, "audio/wav", extra)
        except FileNotFoundError as e:
            return self.error(404, str(e))
        except ValueError as e:
            return self.error(400, str(e))
        except Exception as e:  # noqa: BLE001 - the reason goes back to HiveMind
            log(f"piper error: {e}")
            return self.error(500, str(e))


log(f"piper: voices in {VOICES}, {THREADS} threads, listening on 127.0.0.1:{PORT}")
ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
