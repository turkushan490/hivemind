# Builds the chonk.cpp download of HiveMind (AI providers → Ollama → Engine: chonk.cpp) from source:
# llama.cpp at the commit chonk.cpp is made for, with chonk.cpp's own patches (github.com/V3sr/chonk.cpp, MIT).
#   docker build -f server/engines/chonk.Dockerfile --output out server/engines
# gives chonk-<version>-linux-x64-cuda.tar.zst. Its CUDA 12 libraries come from the Ollama it works in.
FROM nvidia/cuda:12.8.1-devel-ubuntu24.04 AS build
ARG CHONK_REF=v1.2.1
ARG LLAMA_REF=80ca635e13fe0baadbb82861e5937b0400ce7ba2
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates cmake git ninja-build zstd
RUN git clone -q --depth 1 --branch "$CHONK_REF" https://github.com/V3sr/chonk.cpp /chonk \
 && git init -q /src && cd /src && git remote add origin https://github.com/ggml-org/llama.cpp.git \
 && git fetch -q --depth 1 origin "$LLAMA_REF" && git checkout -q FETCH_HEAD \
 && git apply --whitespace=nowarn /chonk/release_bundle/chonk-v1.1.patch \
 && git apply --whitespace=nowarn /chonk/patches/chonk-v2-broadening.patch /chonk/patches/chonk-v2-sniper-strikes.patch
# Every x64 processor (the best variant is picked at start) and NVIDIA cards from Turing (GTX 16, T4) up.
RUN nice cmake -S /src -B /src/build -G Ninja -DCMAKE_BUILD_TYPE=Release -DLLAMA_CURL=OFF \
      -DGGML_NATIVE=OFF -DGGML_BACKEND_DL=ON -DGGML_CPU_ALL_VARIANTS=ON \
      -DGGML_CUDA=ON -DGGML_CUDA_NCCL=OFF "-DCMAKE_CUDA_ARCHITECTURES=75;86;89-virtual;120-virtual" \
      -DCMAKE_BUILD_WITH_INSTALL_RPATH=ON '-DCMAKE_INSTALL_RPATH=$ORIGIN' -DCMAKE_EXE_LINKER_FLAGS=-Wl,--allow-shlib-undefined \
 && nice cmake --build /src/build -j 24 \
 && mkdir -p /pack /out && cp -a /src/build/bin/*.so* /src/build/bin/llama-server /pack/ \
 && cp /chonk/LICENSE /pack/LICENSE.chonk && cp /src/LICENSE /pack/LICENSE.llama.cpp \
 && strip --strip-unneeded /pack/llama-server /pack/*.so* \
 && tar --zstd -cf "/out/chonk-${CHONK_REF#v}-linux-x64-cuda.tar.zst" -C /pack .
FROM scratch
COPY --from=build /out/ /
