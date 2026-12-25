# Ollama & machines

[Ollama](https://ollama.com) runs models on your own GPU or CPU. HiveMind talks to it over HTTP, so Ollama can run on the same machine or on another one.

## Connect Ollama

- **On install:** set `OLLAMA_URL`, for example `http://your-server:11434`. It is added as the first AI provider on the first start.
- **Later:** **Settings → AI providers → Ollama → + Add → Yes, connect to it**, and paste the address. It is tested right away.
- **None yet?** Let HiveMind install it: see below.

In Docker, `localhost` means the HiveMind container itself. Use the machine's real address, or `http://host.docker.internal:11434` (the [`docker-compose.yml`](../docker-compose.yml) sets this up). The Windows .exe finds a local Ollama at `http://localhost:11434`.

## Ollama in HiveMind

The Docker image can run Ollama itself, without a second container. **Settings → AI providers → Ollama → + Add → No, install it in HiveMind**, then:

- **Cards and their order.** HiveMind lists the NVIDIA cards it sees. Tick the ones to use and put them in order; a model goes to the first one with room for it. Two cards together and the CPU are choices in the same list.
- **Engine.** *llama.cpp with MoE cache* (recommended) keeps the busiest parts of a mixture-of-experts model on the card, so models that are too big for it run much faster. *chonk.cpp* is a tuned version of the same idea (an extra download). *Standard Ollama* changes nothing.
- **Limits.** CPU threads, RAM for models, memory to keep free on every card, and how long a model stays loaded.
- **Model folder.** Add the folder of an Ollama you already have to the container as `/ollama` (Unraid: **Ollama folder** in the template) and both use the same models.

The container needs the cards: `--gpus=all`, or `--gpus '"device=0,1"'` for some of them. Start, stop, settings, updates and the log are on the Ollama card afterwards. An Ollama you used before can be replaced: your chats and workflows go along, and **Back to the old Ollama** undoes it. A HiveMind update also restarts this Ollama.

## Get models

**Settings → Download models**:

- live search of the whole Ollama library;
- recommendations for your GPU size (*fits*, *slow*, *too big*);
- Hugging Face GGUF search with every quant and its size;
- live download progress, and delete.

Good small models to start with: `gemma3:4b`, `qwen3:4b`, `llama3.2:3b`.

## Several machines

Add one Ollama provider per machine (**Settings → AI providers → Add**), each with its own address and name, for example *Ollama (desktop)* and *Ollama (server)*. Every model block can then pick a model from either machine.

Per provider you can switch on:

- **Run models at the same time:** by default local models on one Ollama run one after another, so they don't fight over VRAM. Switch this on if your GPU has room for several.
- **CPU only:** the model never uses the GPU, so it can answer while the GPU is busy with something else (for example a fast decision model next to a big image job).

## Decision models in HiveMind

**AI providers → Ollama decision models → Add → In HiveMind** runs decision models on the Ollama inside HiveMind: choose the cards (in the routing order) or the CPU, and a model to download. Is Ollama not in HiveMind yet, then it installs that first.

## Set it up without a browser

Put `engines/install.json` in HiveMind's data folder and restart the container. It is done once and then removed:

```json
{ "settings": { "motor": "moe", "routes": [] }, "move": ["ollama"] }
```

`routes` is the order of the cards (GPU UUIDs, `uuid+uuid`, `cpu`); empty is every card and then the CPU. `move` lists the ids of the providers that go along.

## The GPU queue

Ollama, ComfyUI and Colibri on the same machine take turns on the GPU. Every run and API call has a **priority from 1 to 200** (1 first, 100 is normal, 200 last). When the GPU is busy, the waiting job with the lowest number goes next. A job that is already writing is never cut off.

- The **Workflow** page has a **Prio** box.
- The API takes `"hivemind_vars": {"priority": 10}` or `"priority": 10` on `/api/runs`.
- **Activity** shows what runs and what waits.

### Who gets the graphics card

HiveMind decides this for you, in this order:

1. **A conversation**: HiveBot talk, spoken questions.
2. **A chat** you are using.
3. **Background chat work**: long agent jobs, pictures, 3D.
4. **Workflows and schedules** (priority 100, or the number you set).
5. **Training and tests** at night.

A priority you set yourself on a workflow always wins.

When you start talking and the card is busy:

- **Background work is never stopped or lost.** An agent job finishes the model call it is on. Your talk goes next, then the job carries on. A ComfyUI picture that is rendering finishes first.
- **Unused models make room.** HiveMind unloads models that have no call running. The order is: the talk model of a conversation that ended, then models unused for a few minutes (oldest first), then the rest. Desk models and CPU models stay loaded.
- **Nothing moves while nobody needs the room.** An unused model stays loaded, so the next answer is fast. HiveMind only unloads it when another job waits for that card, or when a model there is running partly on the CPU.
- **No back and forth.** A model is not moved again within 90 seconds. A desk model that a workflow keeps loaded for 24 hours does not come straight back while others wait.

**A full card never sends a model straight to the processor.** When a card says "out of memory", HiveMind first tries the cards again. It does this up to 3 times in about 20 seconds, making room in between. With ollama-gpu-router it takes another card that has room, and the chat says so, for example "The RTX 3080 was full: using the Tesla T4". Only when no card can hold the model does it run on the processor, and the chat says plainly that this is much slower. If a card frees up before any answer text has been shown, the processor run stops and starts again on that card. Its processor copy is unloaded right after, so the next call goes to a card again.

**ComfyUI gets room on its own card.** HiveMind reads which card ComfyUI uses from ComfyUI itself. Before pictures (and 3D and training jobs that use it), it makes room there:
- idle models are unloaded;
- models with no call running are moved to the other card when they fit there;
- the voice engine lets go of its memory when nobody is talking.

Background work never unloads the model of a conversation that is going on. If ComfyUI still runs out of memory, the job waits for room and tries again a few times instead of failing.

A chat counts as "a chat you are using" while its page is open. When nobody has it open, it is background work. HiveBot's long agent jobs are background too, but its spoken lines are conversation.

A conversation ends after about 75 seconds without a message. When it has ended, its model is the first to go if background work needs the room.

Turn this on or off in **Settings → Chat → Who gets the graphics card**. You can also set how many minutes count as "unused" (default 3). The last 20 decisions are listed there and on **Activity**, for example "Unloaded qwen3.5:4b: unused for 3 min, needed for your talk with Jarvis".

## See what is loaded

The header shows which Ollama models are in RAM/VRAM. Click to **unload** one or all of them and free the GPU.

## Example

Two machines, one council:

```
Question ─┬─▶ AI model: Ollama (desktop) · qwen3:8b  ─┐
          └─▶ AI model: Ollama (server)  · gemma3:4b ─┴─▶ Judge: a cloud model ─▶ Final answer
```

Both local models run at the same time because they are on different machines.
