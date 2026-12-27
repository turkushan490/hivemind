"""HiveMind Picture check: CLIP similarity + Danbooru tags + a caption for a LIST of pictures, fully local.

One run = one batch: the models load once, every picture of the list is checked, and the process ends, which always
frees the GPU memory (also on an error, or when HiveMind kills it on a cancel). Never one picture per load.

Models (downloaded once into <models>/, from Hugging Face; all uncensored, no safety filter):
  - CLIP: OpenCLIP ViT-bigG-14 (laion2b_s39b_b160k)      → picture↔reference and picture↔text similarity
  - tagger: SmilingWolf/wd-eva02-large-tagger-v3 (timm)  → Danbooru tags (general, character, rating)
  - captioner: fancyfeast/llama-joycaption-beta-one-hf-llava, 4-bit nf4 on the GPU → a short description

To keep the peak GPU memory low the models run one after another over the whole list (tagger, CLIP, captioner):
each loads once per batch and is dropped before the next loads.

stdin: one JSON object
  {"pictures": [abs paths], "refs": [abs paths], "text": "what it must show", "device": "cuda"|"cpu",
   "models": "/data/models/picture-check", "want": {"tags": true, "caption": true, "clip": true}}
stdout: JSON lines: {"event": "log", "text": ...} … then {"event": "done", "results": [...], "timing": {...}}
        or {"event": "error", "text": ...}
"""

import csv
import gc
import json
import os
import sys
import time


def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def log(text):
    emit({"event": "log", "text": text})


CLIP_ARCH = "ViT-bigG-14"
CLIP_TAG = "laion2b_s39b_b160k"
TAGGER_REPO = "SmilingWolf/wd-eva02-large-tagger-v3"
CAPTION_REPO = "fancyfeast/llama-joycaption-beta-one-hf-llava"


def snapshot(repo, models, sub, patterns=None):
    from huggingface_hub import snapshot_download

    target = os.path.join(models, sub)
    if not os.path.isfile(os.path.join(target, ".complete")):
        log(f"Downloading {repo} (once)…")
        snapshot_download(repo_id=repo, local_dir=target, allow_patterns=patterns)
        open(os.path.join(target, ".complete"), "w").close()
    return target


def load_rgb(path):
    from PIL import Image

    im = Image.open(path)
    if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
        im = im.convert("RGBA")
        bg = Image.new("RGBA", im.size, (255, 255, 255, 255))
        bg.alpha_composite(im)
        im = bg
    return im.convert("RGB")


def free(device):
    gc.collect()
    if device == "cuda":
        import torch

        torch.cuda.empty_cache()


class Clock:
    """Load / per-picture / unload seconds, summed over the stages."""

    def __init__(self, n):
        self.load = 0.0
        self.unload = 0.0
        self.per = [0.0] * n

    def timed(self, kind, fn, i=None):
        t = time.time()
        out = fn()
        dt = time.time() - t
        if kind == "load":
            self.load += dt
        elif kind == "unload":
            self.unload += dt
        else:
            self.per[i] += dt
        return out


def run_tagger(job, pics, clock, results, device):
    import numpy as np
    import timm
    import torch
    from PIL import Image

    models, dtype = job["models"], torch.float16 if device == "cuda" else torch.float32
    folder = snapshot(TAGGER_REPO, models, "wd-eva02-large-tagger-v3")

    def load():
        m = timm.create_model("hf-hub:" + TAGGER_REPO, pretrained=True, pretrained_cfg_overlay={"file": os.path.join(folder, "model.safetensors")})
        return m.eval().to(device, dtype)

    model = clock.timed("load", load)
    names, cats = [], []
    with open(os.path.join(folder, "selected_tags.csv"), newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            names.append(row["name"])
            cats.append(int(row["category"]))
    size = model.pretrained_cfg.get("input_size", (3, 448, 448))[-1]

    def one(path):
        im = load_rgb(path)
        side = max(im.size)
        sq = Image.new("RGB", (side, side), (255, 255, 255))
        sq.paste(im, ((side - im.width) // 2, (side - im.height) // 2))
        sq = sq.resize((size, size), Image.BICUBIC)
        # The WD taggers were trained on BGR pixels in 0..255 scaled to -1..1.
        x = np.asarray(sq, dtype=np.float32)[:, :, ::-1] / 127.5 - 1.0
        t = torch.from_numpy(x.copy()).permute(2, 0, 1).unsqueeze(0).to(device, dtype)
        with torch.inference_mode():
            probs = torch.sigmoid(model(t)).float().cpu().numpy()[0]
        tags, rating = {}, {}
        for name, cat, p in zip(names, cats, probs):
            if cat == 9:
                rating[name] = round(float(p), 3)
            elif (cat == 4 and p >= 0.75) or (cat == 0 and p >= 0.35):
                tags[name] = round(float(p), 3)
        return {"tags": tags, "characters": [n for n, c in zip(names, cats) if c == 4 and n in tags], "rating": max(rating, key=rating.get) if rating else None}

    for i, path in enumerate(pics):
        results[i].update(clock.timed("pic", lambda: one(path), i))
    clock.timed("unload", lambda: (model.cpu(), free(device)))
    del model
    free(device)


def run_clip(job, pics, refs, clock, results, device):
    import open_clip
    import torch

    cache = os.path.join(job["models"], "openclip")

    def load():
        # R118: built on the CPU, halved, THEN moved to the GPU. Built straight on the GPU, open_clip put the whole fp32
        # model (~10 GB) there first: a 9.8 GB peak that did not fit the 3080. Now ~5 GB on the GPU.
        m, _, pre = open_clip.create_model_and_transforms(CLIP_ARCH, pretrained=CLIP_TAG, cache_dir=cache, device="cpu", precision="fp32")
        if device == "cuda":
            m = m.half().to(device)
        return m.eval(), pre, open_clip.get_tokenizer(CLIP_ARCH)

    if not os.path.isdir(cache):
        log("Downloading OpenCLIP ViT-bigG-14 (once, ~10 GB)…")
    model, pre, tok = clock.timed("load", load)
    # open_clip's fp16 keeps some parameters in fp32: the pixels go in as fp16 on the GPU.
    dtype = torch.float16 if device == "cuda" else torch.float32

    def embed(path):
        with torch.inference_mode():
            e = model.encode_image(pre(load_rgb(path)).unsqueeze(0).to(device, dtype))
        return torch.nn.functional.normalize(e.float(), dim=-1)[0]

    text = (job.get("text") or "").strip()
    with torch.inference_mode():
        temb = torch.nn.functional.normalize(model.encode_text(tok([text]).to(device)).float(), dim=-1)[0] if text else None
    t0 = time.time()
    remb = [embed(r) for r in refs]
    ref_s = time.time() - t0
    for i, path in enumerate(pics):

        def one():
            e = embed(path)
            out = {"clipRefs": [round(float(e @ r), 4) for r in remb]}
            if temb is not None:
                out["clipText"] = round(float(e @ temb), 4)
            return out

        results[i].update(clock.timed("pic", one, i))
    # The references' share of the time is spread over the pictures.
    for i in range(len(pics)):
        clock.per[i] += ref_s / max(1, len(pics))
    clock.timed("unload", lambda: free(device))
    del model
    free(device)


CAPTION_PROMPT = "Write a medium-length descriptive caption for this image in a straightforward tone. Name the character if you know who it is, and describe their body, colours, clothing (or lack of it), pose, any explicit content, and the background plainly."


def run_caption(job, pics, clock, results, device):
    import torch
    from transformers import AutoProcessor, LlavaForConditionalGeneration

    folder = snapshot(CAPTION_REPO, job["models"], "joycaption-beta-one")

    def load():
        proc = AutoProcessor.from_pretrained(folder)
        if device == "cuda":
            from transformers import BitsAndBytesConfig

            # R117: the 16 GB fp16 model was read and quantized to 4-bit on EVERY check (~90 s of a 110 s check). The 4-bit
            # model is saved once next to it (~5 GB) and loaded from there in seconds after that.
            nf4 = folder.rstrip("/") + "-nf4"
            dev = {"": torch.cuda.current_device()}
            if os.path.exists(os.path.join(nf4, "config.json")):
                try:
                    return proc, LlavaForConditionalGeneration.from_pretrained(nf4, torch_dtype=torch.float16, device_map=dev).eval()
                except Exception as e:  # a broken cache: quantize again below
                    # R229: no room on the card says nothing about the cache: HiveMind frees it and tries again.
                    if "out of memory" in str(e).lower() or type(e).__name__ == "OutOfMemoryError":
                        raise
                    log(f"4-bit cache unusable ({type(e).__name__}), quantizing again")
            q = BitsAndBytesConfig(load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_compute_dtype=torch.float16, llm_int8_skip_modules=["vision_tower", "multi_modal_projector"])
            m = LlavaForConditionalGeneration.from_pretrained(folder, quantization_config=q, torch_dtype=torch.float16, device_map=dev)
            try:
                import shutil
                tmp = nf4 + ".tmp"
                shutil.rmtree(tmp, ignore_errors=True)
                m.save_pretrained(tmp, safe_serialization=True)
                shutil.rmtree(nf4, ignore_errors=True)
                os.rename(tmp, nf4)
            except Exception as e:
                log(f"could not save the 4-bit cache ({type(e).__name__}: {str(e)[:120]})")
        else:
            m = LlavaForConditionalGeneration.from_pretrained(folder, torch_dtype=torch.float32)
        return proc, m.eval()

    proc, model = clock.timed("load", load)
    convo = [
        {"role": "system", "content": "You are a helpful image captioner."},
        {"role": "user", "content": CAPTION_PROMPT},
    ]
    prompt = proc.apply_chat_template(convo, tokenize=False, add_generation_prompt=True)
    # The vision tower stays unquantized, in the load dtype.
    vdtype = torch.float16 if device == "cuda" else torch.float32

    def one(path):
        inputs = proc(text=[prompt], images=[load_rgb(path)], return_tensors="pt").to(model.device)
        inputs["pixel_values"] = inputs["pixel_values"].to(vdtype)
        with torch.inference_mode():
            out = model.generate(**inputs, max_new_tokens=180, do_sample=False, use_cache=True)[0]
        text = proc.tokenizer.decode(out[inputs["input_ids"].shape[1]:], skip_special_tokens=True, clean_up_tokenization_spaces=False)
        return {"caption": text.strip()}

    for i, path in enumerate(pics):
        results[i].update(clock.timed("pic", lambda: one(path), i))
    clock.timed("unload", lambda: free(device))
    del model
    free(device)


def main():
    job = json.loads(sys.stdin.readline() or "{}")
    pics = job.get("pictures") or []
    refs = job.get("refs") or []
    want = job.get("want") or {"tags": True, "caption": True, "clip": True}
    device = job.get("device") or "cuda"
    os.makedirs(job["models"], exist_ok=True)
    import torch

    if device == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("no GPU visible in the HiveMind container (start it with --gpus=all)")
    if device == "cuda":
        # R110: the FASTEST GPU that can hold the check (an RTX 3080 before a T4: newer compute capability, more
        # cores), not simply the one with the most free memory (that was always the 16 GB T4, even while it was busy
        # and the 3080 was just freed for this). None fits → the one with the most free memory; still never load into
        # a GPU that cannot hold it: refuse with a clear "vram" error, so HiveMind frees the GPU or waits.
        free_mb = [torch.cuda.mem_get_info(i)[0] / 2**20 for i in range(torch.cuda.device_count())]
        need = int(job.get("needMb") or 0)
        speed = lambda i: (torch.cuda.get_device_capability(i), torch.cuda.get_device_properties(i).multi_processor_count)
        fits = [i for i in range(len(free_mb)) if free_mb[i] >= max(need, 2500)]
        gpu = max(fits, key=speed) if fits else max(range(len(free_mb)), key=lambda i: free_mb[i])
        torch.cuda.set_device(gpu)
        gpu_name = torch.cuda.get_device_name(gpu).replace("NVIDIA ", "").replace("GeForce ", "")
        if need and free_mb[gpu] < need:
            emit({"event": "error", "code": "vram", "freeMb": round(free_mb[gpu]), "needMb": need,
                  "text": f"not enough free GPU memory: {round(free_mb[gpu])} MB free, the check needs ~{need} MB"})
            sys.exit(3)
        torch.cuda.reset_peak_memory_stats()
    results = [{} for _ in pics]
    clock = Clock(len(pics))
    where = gpu_name if device == "cuda" else "CPU"
    if refs:
        log(f"Checking {len(pics)} picture(s) against {len(refs)} reference(s) on the {where}…")
    else:
        log(f"Reading {len(pics)} picture(s) (tags, caption{', text match' if job.get('text') else ''}) on the {where}…")
    if want.get("tags"):
        run_tagger(job, pics, clock, results, device)
    if want.get("clip") and (refs or job.get("text")):
        run_clip(job, pics, refs, clock, results, device)
    if want.get("caption"):
        # References need tags + CLIP; a caption for at most `captionMax` of them (6.9 s each for 10 references).
        n = int(want.get("captionMax") or 0)
        run_caption(job, pics[:n] if n > 0 else pics, clock, results, device)
    timing = {"device": device, "loadS": round(clock.load, 2), "perPictureS": [round(x, 2) for x in clock.per], "unloadS": round(clock.unload, 2)}
    if device == "cuda":
        timing["peakVramMb"] = round(torch.cuda.max_memory_allocated() / 2**20)
        timing["vramAfterMb"] = round(torch.cuda.memory_allocated() / 2**20)
    emit({"event": "done", "results": results, "timing": timing})


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # noqa: BLE001 — one clear line for HiveMind; the process ends either way (GPU freed)
        oom = "out of memory" in str(e).lower() or type(e).__name__ == "OutOfMemoryError"
        emit({"event": "error", **({"code": "vram"} if oom else {}), "text": f"{type(e).__name__}: {e}"[:600]})
        sys.exit(1)
