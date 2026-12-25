"""HiveMind: fine-tune a Piper voice (job kind "piper"), started by server.py as `piper_train.py <job dir>`.

NOT TESTED on real hardware yet (see docs/voice.md, "Piper training"). What it does:
1. the checkpoint to start from: this job's own last checkpoint (resume), else the voice's checkpoint from an earlier
   training ("train more"), else a pretrained one from rhasspy/piper-checkpoints (downloaded once);
2. Piper's trainer (OHF-Voice/piper1-gpl, GPL-3.0, its own venv /opt/piper-train-venv, run as a separate program)
   with HiveMind's callback (hm_piper_callback.py): progress in status.json, a checkpoint and "paused" on SIGUSR1,
   a test sentence now and then;
3. ONNX export → out/<voice>.onnx + .onnx.json, and the checkpoint kept for next time; status "done".

job.json: {voice, csv, audioDir, base (folder in rhasspy/piper-checkpoints), initCkpt?, keepCkpt, epochs, device,
resume, batchSize?}. Standard library + huggingface_hub and torch (the trainer's Python) only.
"""

from __future__ import annotations

import json
import os
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

D = Path(sys.argv[1])
HERE = Path(__file__).resolve().parent
JOB = json.loads((D / "job.json").read_text())
PIPER_PY = os.environ.get("PIPER_TRAIN_PYTHON") or "/opt/piper-train-venv/bin/python"
CKPT = D / "ckpt"
LAST = CKPT / "last.ckpt"
OUT = D / "out"


def status(**kw) -> None:
    try:
        cur = json.loads((D / "status.json").read_text())
    except (OSError, ValueError):
        cur = {}
    cur.update(kw)
    tmp = D / "status.json.tmp"
    tmp.write_text(json.dumps(cur))
    os.replace(tmp, D / "status.json")


def log(*a) -> None:
    print(*a, flush=True)


def base_ckpt(folder: str) -> Path:
    """The pretrained checkpoint of one voice in rhasspy/piper-checkpoints (a dataset repo), downloaded once."""
    from huggingface_hub import hf_hub_download, list_repo_files

    repo = "rhasspy/piper-checkpoints"
    files = [f for f in list_repo_files(repo, repo_type="dataset") if f.startswith(folder.rstrip("/") + "/") and f.endswith(".ckpt")]
    if not files:
        raise RuntimeError(f"No checkpoint in {repo}/{folder}")
    status(state="loading", note=f"Downloading the pretrained voice ({sorted(files)[-1].split('/')[-1]})")
    return Path(hf_hub_download(repo, sorted(files)[-1], repo_type="dataset"))


def epoch_of(path: Path) -> int:
    import torch

    return int(torch.load(str(path), map_location="cpu", weights_only=False).get("epoch", 0))


def espeak_voice(folder: str) -> str:
    # The language of the checkpoint it starts from (Piper's British voices use espeak-ng's "en-gb-x-rp").
    return "en-gb-x-rp" if "/en_GB/" in f"/{folder}/" else "en-us"


def main() -> int:
    if not Path(PIPER_PY).exists():
        status(state="error", error="Piper training is not installed in this HiveMind image (/opt/piper-train-venv); see docs/voice.md")
        return 1
    CKPT.mkdir(exist_ok=True)
    OUT.mkdir(exist_ok=True)
    state_file = D / "piper-state.json"
    st = json.loads(state_file.read_text()) if state_file.exists() else {}
    if JOB.get("resume") and LAST.exists():
        start = LAST
    elif JOB.get("initCkpt") and Path(JOB["initCkpt"]).exists():
        start = Path(JOB["initCkpt"])
    else:
        start = base_ckpt(JOB["base"])
    if "targetEpoch" not in st:
        # Lightning goes on from the checkpoint's epoch: train `epochs` more than it has.
        st["targetEpoch"] = epoch_of(start) + int(JOB.get("epochs") or 1000)
        state_file.write_text(json.dumps(st))
    gpu = JOB.get("device") != "cpu"
    batch = int(JOB.get("batchSize") or (16 if gpu else 8))
    cmd = [
        PIPER_PY, "-m", "piper.train", "fit",
        "--data.voice_name", JOB["voice"],
        "--data.csv_path", JOB["csv"],
        "--data.audio_dir", JOB["audioDir"],
        "--model.sample_rate", "22050",
        "--data.espeak_voice", espeak_voice(JOB["base"]),
        "--data.cache_dir", str(D / "cache"),
        "--data.config_path", str(D / "config.json"),
        "--data.batch_size", str(batch),
        "--trainer.max_epochs", str(st["targetEpoch"]),
        "--trainer.accelerator", "gpu" if gpu else "cpu",
        "--trainer.devices", "1",
        "--trainer.default_root_dir", str(D / "lightning"),
        "--trainer.callbacks+=hm_piper_callback.HiveMindProgress",
        "--ckpt_path", str(start),
    ]
    env = {
        **os.environ,
        "PYTHONPATH": os.pathsep.join([str(HERE), os.environ.get("PYTHONPATH", "")]).strip(os.pathsep),
        "HM_JOB_DIR": str(D),
        "HM_VOICE": JOB["voice"],
        "PYTHONUNBUFFERED": "1",
    }
    status(state="loading", note=f"Starting Piper's trainer from {start.name} (to epoch {st['targetEpoch']})", error=None)
    log("piper:", " ".join(cmd))
    # The CPU belongs to the chat models first: the trainer runs at a low CPU priority (the lowest on the CPU).
    child = subprocess.Popen(cmd, env=env, preexec_fn=lambda: os.nice(10 if gpu else 19))
    # server.py's pause (SIGUSR1) reaches the trainer itself; cancel (SIGTERM) goes to the whole process group.
    signal.signal(signal.SIGUSR1, lambda *_: child.send_signal(signal.SIGUSR1))
    code = child.wait()
    cur = json.loads((D / "status.json").read_text()) if (D / "status.json").exists() else {}
    if cur.get("state") in ("paused", "cancelled"):
        return 0
    if code != 0:
        status(state="error", error=f"Piper's trainer stopped with exit code {code} (see train.log)")
        return 1
    if not LAST.exists():
        status(state="error", error="Piper's trainer finished without a checkpoint")
        return 1
    status(state="exporting", note="Exporting the voice to ONNX")
    onnx = OUT / f"{JOB['voice']}.onnx"
    p = subprocess.run([PIPER_PY, "-m", "piper.train.export_onnx", "--checkpoint", str(LAST), "--output-file", str(onnx)], env=env)
    if p.returncode != 0 or not onnx.exists():
        status(state="error", error="The ONNX export failed (see train.log)")
        return 1
    shutil.copyfile(D / "config.json", OUT / f"{JOB['voice']}.onnx.json")
    keep = JOB.get("keepCkpt")
    if keep:
        Path(keep).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(LAST, keep)
    status(state="done", onnx=str(onnx), json=str(OUT / f"{JOB['voice']}.onnx.json"), ckpt=str(keep or LAST), etaS=0, note="Done", finishedAt=time.time())
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:  # noqa: BLE001 - the reason goes to HiveMind
        status(state="error", error=str(e)[:1000])
        raise
