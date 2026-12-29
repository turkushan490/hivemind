"""HiveMind voice ID worker: stays loaded, reads one JSON request per line on stdin, answers one JSON line on stdout.

Roles (one process each, so a slow transcription never holds up a speaker check):
  --role embed --model <wespeaker.onnx>   WeSpeaker ResNet34-LM (CC BY 4.0) on the CPU: filterbank in, voice embedding out.
  --role burst --model <faster-whisper dir>   the smallest Whisper model, int8 on the CPU, for "wait..." interruptions.

Requests: {"id": 1, "op": "embed", "frames": T, "feats": base64 float32 [T, 80]}
          {"id": 2, "op": "stt", "pcm": base64 float32 16 kHz, "language": "en", "prompt": "..."}
          {"id": 3, "op": "ping"}
The filterbank is made in HiveMind (server/src/services/voiceIdDsp.ts), so this file only runs the models.
Logs go to stderr; stdout carries only answers.
"""

import argparse
import base64
import json
import sys
import time

import numpy as np


def log(msg: str) -> None:
    print(f"voiceid: {msg}", file=sys.stderr, flush=True)


def answer(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


class Embedder:
    def __init__(self, model: str, threads: int):
        import onnxruntime as ort

        so = ort.SessionOptions()
        so.intra_op_num_threads = threads
        so.inter_op_num_threads = 1
        so.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self.sess = ort.InferenceSession(model, sess_options=so, providers=["CPUExecutionProvider"])
        self.inp = self.sess.get_inputs()[0].name
        self.out = self.sess.get_outputs()[0].name
        # The first run is slow (memory planning): do it now, not on the owner's first sentence.
        self.embed(np.zeros((200, 80), dtype=np.float32))

    def embed(self, feats: np.ndarray) -> list:
        emb = self.sess.run([self.out], {self.inp: feats[None, :, :].astype(np.float32)})[0].reshape(-1)
        n = float(np.linalg.norm(emb)) or 1.0
        return [round(float(x) / n, 6) for x in emb]


class Burst:
    def __init__(self, model: str, threads: int):
        try:
            import av  # noqa: F401
        except ImportError:
            # faster-whisper imports PyAV only for its own decoding; HiveMind sends samples, so a stand-in is enough.
            import types

            sys.modules["av"] = types.ModuleType("av")
        from faster_whisper import WhisperModel

        self.model = WhisperModel(model, device="cpu", compute_type="int8", cpu_threads=threads, num_workers=1)
        self.stt(np.zeros(8000, dtype=np.float32), None, None)

    def stt(self, pcm: np.ndarray, language, prompt) -> dict:
        segments, info = self.model.transcribe(
            pcm,
            language=language or None,
            beam_size=1,
            vad_filter=False,
            condition_on_previous_text=False,
            without_timestamps=True,
            initial_prompt=prompt or None,
        )
        return {
            "text": " ".join(s.text.strip() for s in segments).strip(),
            "language": info.language,
            "probability": round(float(info.language_probability), 3),
            "languages": {c: round(float(p), 4) for c, p in (getattr(info, "all_language_probs", None) or [])},
        }


def floats(b64: str) -> np.ndarray:
    return np.frombuffer(base64.b64decode(b64), dtype="<f4")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--role", choices=["embed", "burst"], required=True)
    ap.add_argument("--model", required=True)
    ap.add_argument("--threads", type=int, default=2)
    a = ap.parse_args()
    t = time.time()
    try:
        engine = Embedder(a.model, a.threads) if a.role == "embed" else Burst(a.model, a.threads)
    except Exception as e:  # noqa: BLE001
        answer({"ready": False, "error": f"{type(e).__name__}: {e}"[:500]})
        sys.exit(3)
    log(f"{a.role} loaded in {time.time() - t:.1f}s ({a.threads} threads)")
    answer({"ready": True, "role": a.role, "loadMs": int((time.time() - t) * 1000)})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        rid = None
        try:
            req = json.loads(line)
            rid = req.get("id")
            op = req.get("op")
            t = time.time()
            if op == "ping":
                answer({"id": rid, "ok": True})
            elif op == "embed" and a.role == "embed":
                frames = int(req["frames"])
                feats = floats(req["feats"]).reshape(frames, 80)
                answer({"id": rid, "emb": engine.embed(feats), "ms": int((time.time() - t) * 1000)})
            elif op == "stt" and a.role == "burst":
                heard = engine.stt(floats(req["pcm"]).astype(np.float32), req.get("language"), req.get("prompt"))
                answer({"id": rid, **heard, "ms": int((time.time() - t) * 1000)})
            else:
                answer({"id": rid, "error": f"unknown op {op!r} for role {a.role}"})
        except Exception as e:  # noqa: BLE001
            answer({"id": rid, "error": f"{type(e).__name__}: {e}"[:500]})


if __name__ == "__main__":
    main()
