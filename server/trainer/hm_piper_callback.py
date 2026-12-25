"""HiveMind's callback inside Piper's trainer (Lightning), added with --trainer.callbacks+=hm_piper_callback.HiveMindProgress.

NOT TESTED on real hardware yet. It writes progress to <job>/status.json (batches, epoch, loss, ETA), saves
<job>/ckpt/last.ckpt every few epochs and at the end, and on SIGUSR1 (HiveMind's pause: a chat or ComfyUI needs the
GPU) saves a checkpoint after the current batch, writes state "paused" and stops; the next run goes on from it.
Every HM_SAMPLE_EVERY epochs it exports the checkpoint and renders a test sentence (<job>/sample/…wav).
"""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

try:
    from lightning.pytorch import Callback
except ImportError:  # older Lightning
    from pytorch_lightning import Callback  # type: ignore

D = Path(os.environ.get("HM_JOB_DIR", "."))
SAMPLE_TEXT = "Hello, this is a test of my new voice."


def status(**kw) -> None:
    try:
        cur = json.loads((D / "status.json").read_text())
    except (OSError, ValueError):
        cur = {}
    cur.update(kw)
    tmp = D / "status.json.tmp"
    tmp.write_text(json.dumps(cur))
    os.replace(tmp, D / "status.json")


class HiveMindProgress(Callback):
    def __init__(self) -> None:
        super().__init__()
        self.pause = False
        self.paused = False
        self.batches = 0
        self.total = 0
        self.t0 = time.time()
        self.ckpt_every = int(os.environ.get("HM_CKPT_EVERY", "5"))
        self.sample_every = int(os.environ.get("HM_SAMPLE_EVERY", "50"))
        signal.signal(signal.SIGUSR1, self._on_pause)

    def _on_pause(self, *_):
        self.pause = True

    def _save(self, trainer) -> None:
        (D / "ckpt").mkdir(exist_ok=True)
        tmp = D / "ckpt" / "last.ckpt.tmp"
        trainer.save_checkpoint(str(tmp))
        os.replace(tmp, D / "ckpt" / "last.ckpt")

    def on_train_start(self, trainer, pl_module) -> None:
        self.t0 = time.time()
        per_epoch = int(trainer.num_training_batches or 0)
        self.total = max(1, (int(trainer.max_epochs or 0) - int(trainer.current_epoch)) * per_epoch)
        status(state="training", step=0, totalSteps=self.total, epoch=int(trainer.current_epoch), note="Training", error=None)

    def on_train_batch_end(self, trainer, pl_module, outputs, batch, batch_idx) -> None:
        self.batches += 1
        if self.pause and not self.paused:
            self.paused = True
            status(note="Saving a checkpoint to pause")
            self._save(trainer)
            status(state="paused", note="Paused: the checkpoint is saved", etaS=None)
            trainer.should_stop = True
            return
        if self.batches % 10 == 0:
            metrics = trainer.callback_metrics
            loss = None
            for key in ("loss_gen_all", "loss_g", "loss_disc_all", "loss"):
                if key in metrics:
                    try:
                        loss = float(metrics[key])
                        break
                    except (TypeError, ValueError):
                        pass
            per = (time.time() - self.t0) / self.batches
            status(state="training", step=self.batches, totalSteps=self.total, epoch=int(trainer.current_epoch), loss=loss,
                   etaS=int(per * max(0, self.total - self.batches)), note=f"Epoch {int(trainer.current_epoch)} of {int(trainer.max_epochs)}")

    def on_train_epoch_end(self, trainer, pl_module) -> None:
        if self.paused:
            return
        epoch = int(trainer.current_epoch) + 1
        if epoch % self.ckpt_every == 0:
            self._save(trainer)
        if self.sample_every and epoch % self.sample_every == 0:
            self._sample(epoch)

    def on_train_end(self, trainer, pl_module) -> None:
        if not self.paused:
            self._save(trainer)
            status(state="exporting", note="Training finished: exporting")

    def _sample(self, epoch: int) -> None:
        """A test sentence from the newest checkpoint: export it, speak with Piper. Never stops the training."""
        try:
            out = D / "sample"
            out.mkdir(exist_ok=True)
            onnx = out / "sample.onnx"
            subprocess.run([sys.executable, "-m", "piper.train.export_onnx", "--checkpoint", str(D / "ckpt" / "last.ckpt"), "--output-file", str(onnx)],
                           check=True, capture_output=True, timeout=600)
            (out / "sample.onnx.json").write_bytes((D / "config.json").read_bytes())
            import wave

            from piper import PiperVoice

            voice = PiperVoice.load(str(onnx))
            wav_path = out / f"sample-epoch-{epoch}.wav"
            with wave.open(str(wav_path), "wb") as w:
                voice.synthesize_wav(SAMPLE_TEXT, w)
            status(sample=str(wav_path))
        except Exception as e:  # noqa: BLE001
            print(f"hivemind: test sentence at epoch {epoch} failed: {e}", flush=True)
