# ---- build ----
FROM node:24-slim AS build
# The project tests use git (against local repos).
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci
COPY . .
RUN npm run typecheck && npm test && npm run build

# ---- server dependencies (pure JavaScript, so they run on any Linux) ----
FROM node:24-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --omit=dev -w server && npm cache clean --force

# ---- colibri: an engine for very large mixture-of-experts models (Settings → Colibri), pinned to a release ----
# Built from source for x86-64 CPUs and, with CUDA, for CUDA_ARCH (sm_75 = Turing; the release files start at sm_80).
FROM nvidia/cuda:12.4.1-devel-ubuntu22.04 AS colibri
ARG COLIBRI_REF=v2.1.0
ARG CUDA_ARCH=sm_75
ENV COLIBRI_REF=$COLIBRI_REF CUDA_ARCH=$CUDA_ARCH
RUN apt-get update && apt-get install -y --no-install-recommends git make build-essential python3 ca-certificates && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch "$COLIBRI_REF" https://github.com/JustVugg/colibri.git /src
COPY server/colibri/build.sh /build.sh
RUN sh /build.sh

# ---- ollama-gpu-router: starts the Ollama inside HiveMind, one per card in the order you pick (AI providers → Ollama) ----
# Ollama itself is not in the image: one click downloads it into /data/engines.
FROM golang:1.24-alpine AS router
ARG ROUTER_REF=30bf8b6952972ed689f6d421a841f546a6cc3f34
WORKDIR /src
RUN wget -qO- "https://github.com/turkushan490/ollama-gpu-router/archive/${ROUTER_REF}.tar.gz" | tar -xz --strip-components=1 \
 && CGO_ENABLED=0 go build -trimpath -ldflags=-s -o /ollama-gpu-router .

# ---- whisper.cpp: built-in speech-to-text (Settings → Voice), the same engine that ships in the Windows .exe ----
# A static CPU build, so one small binary copies in; the ggml model files download into /data/whisper on first use.
FROM debian:bookworm-slim AS whisper
ARG WHISPER_REF=v1.7.4
RUN apt-get update && apt-get install -y --no-install-recommends git cmake build-essential ca-certificates && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch "$WHISPER_REF" https://github.com/ggerganov/whisper.cpp /src
WORKDIR /src
RUN cmake -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=ON \
 && cmake --build build -j --target whisper-cli \
 && mkdir -p /opt/whisper && cp build/bin/whisper-cli /opt/whisper/whisper-cli && strip /opt/whisper/whisper-cli

# ---- Sculta (GPL-3.0, github.com/wrong-nebula/sculta): a short script → a watertight 3D model (chat: make_3d_model) ----
# One static 4 MB binary, no Blender, no GPU. The download is checked against this sha256: a different file fails the build.
FROM debian:bookworm-slim AS sculta
ARG SCULTA_VERSION=v0.4.7
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL "https://github.com/wrong-nebula/sculta/releases/download/${SCULTA_VERSION}/sculta-linux-x86_64-musl.tar.gz" -o /tmp/sculta.tgz \
 && echo "6372c368ff2fd2c5525d400ef1746ea8765617c0c0f701809933027d6d107f29  /tmp/sculta.tgz" | sha256sum -c - \
 && mkdir -p /tmp/sculta /opt/sculta && tar -xzf /tmp/sculta.tgz -C /tmp/sculta \
 && cp "$(find /tmp/sculta -type f -name sculta | head -n 1)" /opt/sculta/sculta && chmod 755 /opt/sculta/sculta \
 && printf 'Sculta %s\nLicence: GPL-3.0 (the unchanged release binary, run as a separate program)\nSource: https://github.com/wrong-nebula/sculta/tree/%s\n' "${SCULTA_VERSION}" "${SCULTA_VERSION}" > /opt/sculta/ABOUT.txt \
 && /opt/sculta/sculta --help >/dev/null

# ---- Blender (GPL, blender.org): 3D models in the chat (make_3d_model). The official LTS release, checked by sha256 ----
# It runs without a screen and without a graphics card (Cycles on the processor draws the pictures).
FROM debian:bookworm-slim AS blender
ARG BLENDER_VERSION=4.5.18
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates xz-utils && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL "https://download.blender.org/release/Blender${BLENDER_VERSION%.*}/blender-${BLENDER_VERSION}-linux-x64.tar.xz" -o /tmp/blender.txz \
 && echo "1109ac2261edee8d1074283ddefc6f150a7590e1d6c73ac00144ce64cc81ffad  /tmp/blender.txz" | sha256sum -c - \
 && mkdir -p /opt/blender && tar -xJf /tmp/blender.txz -C /opt/blender --strip-components=1 && rm /tmp/blender.txz

# ---- Obscura (Apache-2.0, github.com/h4ckf0r0day/obscura): the light browser the chat agent uses (open_pages) ----
# The normal build (not the stealth one: no anti-bot tricks). The download is checked against its sha256: a different
# file fails the build. Chromium (Playwright, below) stays for test_site, the Browser block and as the fallback.
FROM debian:bookworm-slim AS obscura
ARG OBSCURA_VERSION=v0.2.9
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
RUN case "${TARGETARCH:-amd64}" in \
      arm64) A=aarch64; SUM=ef709abd0ebe8f1c777c8bf6b143420a9469a4982e3426f3eb626adcf029a527 ;; \
      *) A=x86_64; SUM=c96b3997f6a9993b113d3f680d4c0799583dace51bc6329803b34d9ec9c71b25 ;; \
    esac \
 && curl -fsSL "https://github.com/h4ckf0r0day/obscura/releases/download/${OBSCURA_VERSION}/obscura-${A}-linux.tar.gz" -o /tmp/obscura.tgz \
 && echo "${SUM}  /tmp/obscura.tgz" | sha256sum -c - \
 && mkdir -p /tmp/obscura /opt/obscura && tar -xzf /tmp/obscura.tgz -C /tmp/obscura \
 && cp "$(find /tmp/obscura -type f -name obscura | head -n 1)" /opt/obscura/obscura \
 && W="$(find /tmp/obscura -type f -name obscura-worker | head -n 1)" && if [ -n "$W" ]; then cp "$W" /opt/obscura/obscura-worker; fi \
 && L="$(find /tmp/obscura -maxdepth 2 -type f \( -iname 'LICENSE*' -o -iname 'NOTICE*' \) | head -n 1)" && if [ -n "$L" ]; then cp "$L" /opt/obscura/LICENSE; fi \
 && chmod 755 /opt/obscura/obscura* \
 && printf 'Obscura %s by h4ckf0r0day\nLicence: Apache-2.0 (the unchanged release binary, run as a separate program)\nSource: https://github.com/h4ckf0r0day/obscura/tree/%s\n' "${OBSCURA_VERSION}" "${OBSCURA_VERSION}" > /opt/obscura/ABOUT.txt

# ---- runtime: the training stack (PyTorch, CUDA, Unsloth, TRL, llama.cpp) with HiveMind on top ----
# Without a GPU everything except training works as before; with --gpus=all the built-in trainer can fine-tune models.
FROM unsloth/unsloth:core
COPY --from=deps /usr/local/bin/node /usr/local/bin/node
# npm and npx for project builds (Build block), git for projects on GitHub, and the unprivileged user builds run as.
COPY --from=deps /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && (command -v git >/dev/null || (apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*)) \
 && (id hmbuild >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin hmbuild) \
 && git --version && npm --version && npx --version && id hmbuild
WORKDIR /app
ENV NODE_ENV=production PORT=4820 DATA_DIR=/data WEB_DIR=/app/web HF_HOME=/data/trainer-cache/huggingface
COPY --from=deps /app ./
# Colibri: the engine builds (/opt/colibri/cpu, /opt/colibri/cuda) and HiveMind's bridge to its catalog and downloads.
COPY --from=colibri /opt/colibri /opt/colibri
# Built-in speech-to-text: the whisper.cpp binary (Settings → Voice). Models download into /data/whisper on first use.
COPY --from=whisper /opt/whisper /opt/whisper
# Built-in voice: Kokoro (kokoro-onnx) in its own folder, so the training stack's packages stay as they are. The model
# files (~350 MB) are downloaded into /data/kokoro the first time a voice is needed.
# numpy is pinned: the voice engine's numba refuses 2.6.
RUN /opt/unsloth-venv/bin/pip install --no-cache-dir --quiet --target /opt/kokoro-lib kokoro-onnx==0.6.1 'numpy==2.5.5'  && rm -rf /opt/kokoro-lib/bin && PYTHONPATH=/opt/kokoro-lib /opt/unsloth-venv/bin/python -c 'import kokoro_onnx, soundfile; print("kokoro ok")'
# Voice engine for cloned voices (HiveBot's Voice trainer): Qwen3-TTS with the transformers it was made for, in its own
# folder (the training stack keeps its own versions); onnxruntime and soundfile come from /opt/kokoro-lib. Its model
# (~2.5 GB) is downloaded into /data/models/voice the first time a voice speaks.
RUN /opt/unsloth-venv/bin/pip install --no-cache-dir --quiet --target /opt/voice-lib --no-deps qwen-tts==0.1.1 transformers==4.57.3 accelerate==1.12.0 sox==1.5.0 tokenizers==0.22.1 'huggingface_hub<1.0'  && rm -rf /opt/voice-lib/bin && PYTHONPATH=/opt/voice-lib:/opt/kokoro-lib /opt/unsloth-venv/bin/python -c 'import qwen_tts; print("voice engine ok")'
# Fast speech to text in the same worker: faster-whisper (MIT) on CTranslate2 (MIT), next to Qwen3-TTS. No PyAV (ffmpeg
# decodes, the worker stands in for it); the GPU uses the CUDA 12 libraries PyTorch already ships. Models download into
# /data/whisper/fast from Settings → Voice.
RUN /opt/unsloth-venv/bin/pip install --no-cache-dir --quiet --target /opt/voice-lib --no-deps faster-whisper==1.2.1 ctranslate2==4.9.0  && rm -rf /opt/voice-lib/bin && PYTHONPATH=/opt/voice-lib:/opt/kokoro-lib /opt/unsloth-venv/bin/python -c 'import sys, types; sys.modules.setdefault("av", types.ModuleType("av")); import yaml, tqdm, onnxruntime, ctranslate2, faster_whisper; print("fast speech ok", ctranslate2.__version__, faster_whisper.__version__)'
# Picture check (chat + the Check picture block): OpenCLIP ViT-bigG-14, the WD14 eva02 tagger (timm) and JoyCaption
# (LLaVA, 4-bit via the stack's bitsandbytes) with the transformers in /opt/voice-lib. Only small pure-Python packages
# here (a few MB); the models (~25 GB) download into /data/models/picture-check the first time a picture is checked.
RUN /opt/unsloth-venv/bin/pip install --no-cache-dir --quiet --target /opt/piccheck-lib --no-deps open_clip_torch==2.32.0 timm==1.0.15 ftfy==6.3.1 wcwidth==0.2.13 \
 && rm -rf /opt/piccheck-lib/bin && du -sh /opt/piccheck-lib \
 && PYTHONPATH=/opt/piccheck-lib:/opt/voice-lib /opt/unsloth-venv/bin/python -c 'import open_clip, timm, ftfy, bitsandbytes, transformers; from transformers import LlavaForConditionalGeneration, BitsAndBytesConfig; print("picture check ok", open_clip.__version__, timm.__version__, transformers.__version__)'
# Heretic (AGPL-3.0, github.com/p-e-w/heretic): Settings → Models → "Uncensor (Heretic)". Its own venv, so its newer
# transformers never touch the training stack; a .pth puts the training stack's packages BEHIND it, so pip sees the
# image's PyTorch/CUDA as installed and does not download a second one. Optional: if it can't be installed, the image
# still builds and the page says Heretic is missing.
ARG HERETIC_VERSION=2.1.0
RUN ( /opt/unsloth-venv/bin/python -m venv /opt/heretic-venv \
   && SP_BASE=$(/opt/unsloth-venv/bin/python -c 'import site; print(site.getsitepackages()[0])') \
   && SP_NEW=$(/opt/heretic-venv/bin/python -c 'import site; print(site.getsitepackages()[0])') \
   && echo "$SP_BASE" > "$SP_NEW/zz-training-stack.pth" \
   && /opt/heretic-venv/bin/pip install --no-cache-dir --quiet "heretic-llm==${HERETIC_VERSION}" \
   && /opt/heretic-venv/bin/python -c 'import torch, transformers, accelerate, optuna, lm_eval, questionary, heretic; print("heretic ok", transformers.__version__, "torch", torch.__version__)' \
   && du -sh /opt/heretic-venv ) \
 || (rm -rf /opt/heretic-venv && echo 'heretic: NOT installed in this image')
# Piper voice training (Lab → Voices, NOT TESTED yet, off by default): Piper's trainer from OHF-Voice/piper1-gpl (GPL-3.0,
# fits HiveMind's AGPL-3.0; run as a separate program) in its own venv on top of the training stack's PyTorch (same .pth
# trick as Heretic). Speaking Piper voices does not need this (server/piper/serve.py runs the ONNX files with the
# onnxruntime above). Optional: if it can't be installed, the image still builds and training says it is missing.
# setuptools goes in this venv itself: it brings distutils, which Python 3.12 no longer has and Cython needs.
ARG PIPER_TRAIN_REF=v1.9.2
RUN ( /opt/unsloth-venv/bin/python -m venv /opt/piper-train-venv \
   && SP_BASE=$(/opt/unsloth-venv/bin/python -c 'import site; print(site.getsitepackages()[0])') \
   && SP_NEW=$(/opt/piper-train-venv/bin/python -c 'import site; print(site.getsitepackages()[0])') \
   && echo "$SP_BASE" > "$SP_NEW/zz-training-stack.pth" \
   && git clone --depth 1 --branch "${PIPER_TRAIN_REF}" https://github.com/OHF-Voice/piper1-gpl.git /opt/piper-train-src \
   && /opt/piper-train-venv/bin/pip install --no-cache-dir --quiet --ignore-installed 'setuptools<81' 'cython>=3,<4' \
   && /opt/piper-train-venv/bin/pip install --no-cache-dir --quiet '/opt/piper-train-src[train]' \
   && cd "$SP_NEW/piper_tts/train/vits/monotonic_align" && mkdir -p monotonic_align \
   && cp "$(find /opt/piper-train-src/src -name core.pyx | head -1)" /tmp/core.pyx && cp /tmp/core.pyx core.pyx \
   && /opt/piper-train-venv/bin/python -m Cython.Build.Cythonize -i core.pyx && mv core*.so monotonic_align/ && cd / \
   && /opt/piper-train-venv/bin/python -c 'import torch, lightning, piper.train; from piper_tts.train.vits.monotonic_align import maximum_path; m = torch.ones(1, 4, 3); assert int(maximum_path(m, m).sum()) == 4; print("piper training ok", lightning.__version__, "torch", torch.__version__)' ) \
 || (rm -rf /opt/piper-train-venv /opt/piper-train-src && echo 'piper training: NOT installed in this image')
# The Shell block's sandbox (HiveBot H18): build and run code, make Windows .exe files without Windows. Go and the .NET 8
# SDK cross-build for Windows, Wine (64-bit) + Xvfb start an .exe headless, PowerShell 7 for pwsh scripts.
ARG PWSH_VERSION=7.4.6
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      zip unzip p7zip-full xvfb xauth wine wine64 golang-go dotnet-sdk-8.0 python3-venv python3-pip curl ca-certificates libicu74 \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL "https://github.com/PowerShell/PowerShell/releases/download/v${PWSH_VERSION}/powershell-${PWSH_VERSION}-linux-x64.tar.gz" -o /tmp/pwsh.tgz \
 && mkdir -p /opt/microsoft/powershell/7 && tar -xzf /tmp/pwsh.tgz -C /opt/microsoft/powershell/7 && rm /tmp/pwsh.tgz \
 && chmod +x /opt/microsoft/powershell/7/pwsh && ln -sf /opt/microsoft/powershell/7/pwsh /usr/local/bin/pwsh \
 && go version && dotnet --version && pwsh -NoLogo -NoProfile -Command '$PSVersionTable.PSVersion.ToString()' && wine --version && command -v xvfb-run
# The Browser block (HiveBot H19): headless Chromium for Playwright, with the system libraries it needs.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN cd /app/server && npx --yes playwright-core@1.49.1 install --with-deps chromium && rm -rf /var/lib/apt/lists/* && ls /opt/ms-playwright
RUN (ldconfig -p | grep -q 'libgomp.so.1' || (apt-get update && apt-get install -y --no-install-recommends libgomp1 && rm -rf /var/lib/apt/lists/*))  && (cat /opt/colibri/build.json 2>/dev/null || echo 'colibri: not in this image')
COPY --from=router /ollama-gpu-router /opt/ollama-gpu-router
# tini as the first process: it clears away finished programs whose parent is gone (a model server stopped with its engine).
RUN apt-get update && apt-get install -y --no-install-recommends tini && rm -rf /var/lib/apt/lists/* && tini --version
# R179: ssh_run (the vault's SSH keys) needs the OpenSSH client: ssh, ssh-keyscan, ssh-agent, ssh-add.
RUN (command -v ssh >/dev/null && command -v ssh-keyscan >/dev/null && command -v ssh-agent >/dev/null) || (apt-get update && apt-get install -y --no-install-recommends openssh-client && rm -rf /var/lib/apt/lists/*) && ssh -V
# Sculta: STEP files of 3D models (only the binary and a note with its version, licence and source).
COPY --from=sculta /opt/sculta /opt/sculta
# Obscura: the chat agent's own browser (only the binaries and a note with its version, licence and source).
COPY --from=obscura /opt/obscura /opt/obscura
# Blender: 3D models in the chat. The check starts it once, so a missing system library fails the build, not a chat.
COPY --from=blender /opt/blender /opt/blender
RUN /opt/obscura/obscura --version || echo 'obscura: does not start in this image (the chat browser uses Chromium)'
RUN /opt/blender/blender --background --version | head -n 1
# HiveMind's own code last: a code change only rebuilds these small layers, never the heavy installs above.
COPY --from=build /app/server/dist ./server/dist
# Scripts of the built-in trainer (copied into the Lab folder at start, run with the image's Python).
COPY --from=build /app/server/trainer ./server/trainer
COPY server/colibri/helper.py ./server/colibri/helper.py
COPY server/blender ./server/blender
COPY server/anyshape ./server/anyshape
COPY server/kokoro/serve.py ./server/kokoro/serve.py
COPY server/piper/serve.py ./server/piper/serve.py
COPY server/voice/worker.py ./server/voice/worker.py
COPY server/voiceid server/src/services/voiceIdDsp.ts ./server/voiceid/
COPY server/piccheck/worker.py ./server/piccheck/worker.py
# Skills that come with HiveMind (the workflow guide), installed and shared at start.
COPY server/skills ./server/skills
# HiveBot's first rule files (names, listening): written into the owner's memory the first time HiveBot asks for them.
COPY server/hivebot ./server/hivebot
COPY --from=build /app/web/dist ./web
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION
ARG APP_RELEASE=dev
ENV APP_RELEASE=$APP_RELEASE
VOLUME /data
EXPOSE 4820
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# The base image starts JupyterLab; HiveMind is the only process here (it starts the trainer itself).
ENTRYPOINT ["tini", "--"]
CMD ["node", "--disable-warning=ExperimentalWarning", "server/dist/main.js"]
