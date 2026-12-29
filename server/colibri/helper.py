#!/usr/bin/env python3
"""HiveMind's bridge to colibri's own setup code: its model catalog and its resumable Hugging Face downloads.

Every command prints JSON lines on stdout: progress lines while it works, then one result line. Errors are one
line {"type": "error", "message": ...} and exit code 1. The token comes from HF_TOKEN in the environment.

  helper.py catalog <ram_bytes> <models_dir>         the catalog against this RAM and disk, with what is installed
  helper.py download <catalog_id> <models_dir>       one catalog model into <models_dir>/<id> (resumes)
  helper.py gguf <repo> <file_or_pattern> <models_dir> <name>
                                                     a GGUF from Hugging Face, then `coli import` into <models_dir>/<name>
  helper.py import <gguf_file> <models_dir> <name>   only the `coli import`, of weights that are already there
"""
import json
import os
import shutil
import subprocess
import sys
import time

COLI_DIR = os.environ.get("COLIBRI_DIR", "/opt/colibri/c")
sys.path.insert(0, COLI_DIR)

import setup_catalog  # noqa: E402
import setup_download  # noqa: E402


def out(obj):
    print(json.dumps(obj), flush=True)


def progress_printer(label):
    last = [0.0]

    def progress(ev):
        now = time.time()
        if now - last[0] >= 1 or ev.get("done") == ev.get("total"):
            last[0] = now
            out({"type": "progress", "label": label, "done": ev.get("done", 0), "total": ev.get("total", 0), "file": ev.get("file", "")})

    return progress


def cmd_catalog(ram, models_dir):
    os.makedirs(models_dir, exist_ok=True)
    disk = shutil.disk_usage(models_dir).free
    downloaded = {}
    for entry in setup_catalog.catalog():
        folder = os.path.join(models_dir, entry.id)
        manifest = setup_download.read_manifest(folder)
        if manifest:
            downloaded[entry.id] = setup_download.bytes_present(folder, manifest.get("files", []))
    rows = setup_catalog.recommend(ram, disk, downloaded=downloaded, include_images=False)
    models = []
    for row in rows:
        item = setup_catalog.as_dict(row)
        folder = os.path.join(models_dir, row["entry"].id)
        item["dir"] = folder
        item["installed"] = setup_download.is_complete(folder)
        if item["installed"]:
            # Downloaded before HiveMind ran the after-download steps (Kimi K3's tokenizer.json): run them now.
            try:
                post_install(row["entry"], folder)
            except Exception as error:  # noqa: BLE001 - shown on the model, the rest of the list still loads
                item["installed"] = False
                item["error"] = str(error)
        item["downloaded_bytes"] = downloaded.get(row["entry"].id, 0)
        item["size_class"] = row["entry"].size_class
        models.append(item)
    out({"type": "result", "disk_free": disk, "models": models})


def cmd_download(model_id, models_dir):
    entry = setup_catalog.by_id(model_id)
    folder = os.path.join(models_dir, entry.id)
    token = setup_download.hf_token()
    out({"type": "progress", "label": "Listing files", "done": 0, "total": 0, "file": ""})
    files = setup_download.list_repo_files(entry.repo, entry.revision, include=entry.include, exclude=entry.exclude, token=token)
    setup_download.download_repo(entry.repo, entry.revision, folder, files, token=token, progress=progress_printer(entry.name))
    post_install(entry, folder)
    out({"type": "result", "dir": folder})


def post_install(entry, folder):
    """The catalog's after-download steps (tool under tools/, file it creates), as colibri's own setup runs them:
    Kimi K3 ships only tiktoken.model, and tools/k3_tokenizer.py writes the tokenizer.json the engines read.
    A step whose file is already there is done."""
    for tool, creates in getattr(entry, "post_install", ()) or ():
        if os.path.exists(os.path.join(folder, creates)):
            continue
        out({"type": "progress", "label": f"Writing {creates}", "done": 0, "total": 0, "file": creates})
        script = os.path.join(COLI_DIR, "tools", f"{tool}.py")
        r = subprocess.run([sys.executable, script, folder], capture_output=True, encoding="utf-8", errors="replace")
        if r.returncode != 0 or not os.path.exists(os.path.join(folder, creates)):
            raise RuntimeError(f"tools/{tool}.py failed: {(r.stderr or r.stdout).strip()[-400:]}")


def missing_parts(paths):
    """Split GGUFs are named <name>-00001-of-00006.gguf: the parts of each set that are not in this list."""
    import re

    sets = {}
    for p in paths:
        m = re.match(r"^(.*)-(\d{5})-of-(\d{5})\.gguf$", p)
        if m:
            sets.setdefault((m.group(1), m.group(3)), set()).add(int(m.group(2)))
    missing = []
    for (stem, total), have in sets.items():
        for n in range(1, int(total) + 1):
            if n not in have:
                missing.append(f"{stem}-{n:05d}-of-{total}.gguf")
    return missing


def cmd_gguf(repo, pattern, models_dir, name):
    token = setup_download.hf_token()
    src = os.path.join(models_dir, ".gguf", name)
    wanted = (pattern,) if any(c in pattern for c in "*?[") else (pattern, pattern.replace("-00001-of-", "-*-of-"))
    files = setup_download.list_repo_files(repo, "main", include=wanted, token=token)
    files = [f for f in files if f["path"].endswith(".gguf")]
    if not files:
        raise setup_download.DownloadError(f"{repo}: no .gguf file matches {pattern}")
    # A split model needs every part; some repos are missing one (an upload that broke off). Say so before
    # downloading tens of GB that can never be imported.
    gone = missing_parts([f["path"] for f in files])
    if gone:
        raise RuntimeError(
            f"{repo} is missing part of this model on Hugging Face ({', '.join(os.path.basename(g) for g in gone[:3])}"
            f"{' …' if len(gone) > 3 else ''}), so it can't be imported. Pick another quant or repository, or try again once the uploader adds it."
        )
    setup_download.download_repo(repo, "main", src, files, token=token, progress=progress_printer(name))
    cmd_import(os.path.join(src, sorted(f["path"] for f in files)[0]), models_dir, name)


def cmd_import(first, models_dir, name):
    target = os.path.join(models_dir, name)
    out({"type": "progress", "label": "Importing (coli import)", "done": 0, "total": 0, "file": os.path.basename(first)})
    p = subprocess.run([sys.executable, os.path.join(COLI_DIR, "coli"), "import", first, "--out", target], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    sys.stderr.write(p.stdout or "")
    if p.returncode:
        # coli's own words (its last lines, without the banner), not just the exit code.
        banner = ("colibri v", "tiny engine", "model families", "─")
        lines = [l.strip() for l in (p.stdout or "").splitlines()]
        lines = [l for l in lines if l and l != "import" and not any(b in l for b in banner) and not l.startswith(("(\\", ")·>", "/ \\"))]
        why = " ".join(lines[-2:])[:400]
        raise RuntimeError(f"coli import failed: {why}" if why else f"coli import failed (exit code {p.returncode})")
    out({"type": "result", "dir": target})


def main(argv):
    try:
        if argv[:1] == ["catalog"] and len(argv) == 3:
            return cmd_catalog(int(argv[1]), argv[2])
        if argv[:1] == ["download"] and len(argv) == 3:
            return cmd_download(argv[1], argv[2])
        if argv[:1] == ["gguf"] and len(argv) == 5:
            return cmd_gguf(argv[1], argv[2], argv[3], argv[4])
        if argv[:1] == ["import"] and len(argv) == 4:
            return cmd_import(argv[1], argv[2], argv[3])
        raise SystemExit(__doc__)
    except KeyError as err:
        out({"type": "error", "message": f"unknown model {err}"})
    except Exception as err:  # noqa: BLE001 - every failure becomes one readable line
        out({"type": "error", "message": str(err)})
    sys.exit(1)


if __name__ == "__main__":
    main(sys.argv[1:])
