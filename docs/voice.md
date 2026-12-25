# Voice

- **🎤 Speak.** In **Use mode**, next to Ask, and on the canvas **Question** block: click it, speak, then click again. HiveMind transcribes what you said, puts it in as the question and runs the canvas. A recording stops by itself after 60 seconds.
- **🔊 Read aloud.** On answers in Use mode and on the canvas's final answer. In Use mode, a question asked by voice is answered aloud automatically; you can switch this off under the answer.

Everything is set up in **Settings → Voice** (admins change it; everyone uses it). Errors show as a message and are logged in **Problems** with the source *voice*.

## Speech to text

There are three engines. Pick one in **Settings → Voice → Speech to text**.

### Built-in, fast (faster-whisper) — Docker image

[faster-whisper](https://github.com/SYSTRAN/faster-whisper) (MIT) runs inside HiveMind's voice engine, the same worker that speaks cloned voices.

- **The model stays loaded** between recordings (until the voice engine has been idle for its "keep loaded" time), so the microphone, the Voice trainer and the check on cloned voices don't load it again for every clip.
- **GPU when it has room:** it follows the Voice engine's device setting. On *auto* it uses the GPU when that has enough free memory for the model (about 2.5 GB for Large v3 Turbo), so ComfyUI and Ollama are never pushed out. Otherwise it runs on the processor (int8), and it moves back to the GPU once there is room again.
- **Models:** download one in the list and pick it.
  - **Large v3 Turbo** (recommended with a GPU): about large-v3 accuracy, many languages including Dutch.
  - **Small:** quick on the processor.
  - **Medium**, **Large v3**, **Distil Large v3** (English only), **Base** and **Tiny** are also offered.
  - Models are stored in `/data/whisper/fast`.
- **Fallback:** if the fast engine fails (for example the GPU libraries don't load), the local whisper.cpp engine below takes over when it has a downloaded model, and the reason is logged in **Problems**. When the GPU failed but the processor worked, that is logged in Problems too.
- **Not switched off with cloned voices:** it works even when the Voice engine is switched off for cloned voices.

### Built-in (whisper.cpp)

A small CPU program that ships in the Docker image and in the Windows app. It loads the model for every recording, so it is slower than the fast engine on bigger models. Models are stored in `/data/whisper/models`.

### Speech server

HiveMind uses any server with the OpenAI `POST /audio/transcriptions` endpoint:

| Choice | Address | Model | Key |
|---|---|---|---|
| Groq (free tier) | `https://api.groq.com/openai/v1` | `whisper-large-v3-turbo` | Groq key |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini-transcribe` or `whisper-1` | OpenAI key |
| Local [speaches](https://github.com/speaches-ai/speaches) / faster-whisper | `http://<server>:8000/v1` | e.g. `Systran/faster-whisper-small` | none |

- **Language:** leave it empty to detect it, or set `en`, `nl`, `de` and so on.
- **API key:** leave it empty when an AI provider with the same address is set up. HiveMind then reuses that provider's key, so a Groq provider is enough for free voice input.

### Microphone and https

Browsers only allow the microphone on **https** or **localhost**. On plain `http://192.168.x.x:4820`, the 🎤 button says so and opens a file picker instead. On a phone, that picker can record a voice memo directly. For live recording on other devices, serve HiveMind over https, for example through Nginx Proxy Manager or a Tailscale/Cloudflare tunnel, and set `SECURE_COOKIES=true`.

The server takes recordings up to 25 MB in any common format: webm/opus from Chrome and Firefox, mp4 from Safari, and mp3, wav, ogg or flac files.

## Text to speech

- **Browser voice** (default): free and needs no setup. It uses the voices built into the device. Quality depends on the browser and operating system.
- **Speech server:** any OpenAI-compatible `POST /audio/speech` server. HiveMind asks it for mp3.

| Choice | Address | Model | Voice |
|---|---|---|---|
| OpenAI TTS | `https://api.openai.com/v1` | `gpt-4o-mini-tts` or `tts-1` | `alloy`, `nova`, … |
| [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) (local) | `http://<server>:8880/v1` | `kokoro` | `af_bella`, … |
| Piper via [openedai-speech](https://github.com/matatonic/openedai-speech) (local) | `http://<server>:8000/v1` | `tts-1` | `alloy`, … |

Markdown, links and code blocks are stripped before the text is spoken. Answers are cut at 4096 characters.

## Server routes

- `POST /api/voice/transcribe`: the body is the raw recording (`audio/*`); the answer is `{ "text": "…" }`. Add `?lang=nl` (an ISO code like `en`, `nl`, `pt-BR`) to transcribe in a known language for that one call, overriding the saved Settings → Voice language; a missing or malformed value falls back to the saved one. Useful for an app or robot that already knows which language is being spoken.
- `POST /api/voice/speak`: the body is `{ "text": "…" }`; the answer is the audio (`audio/mpeg`).
- `GET`/`PUT /api/settings/voice`: keys are never sent back, only whether one is saved.
- `GET /api/voice/fast-whisper`, `POST /api/voice/fast-whisper/:id/download`, `DELETE /api/voice/fast-whisper/:id`: the fast engine's models (download and delete are for admins); `/api/voice/whisper/…` does the same for whisper.cpp.

Both routes accept the session cookie or an API token. A phone app can use them too.

## Who is talking (voice ID)

Settings → Voice → **Who is talking** lets HiveBot hear whether it is you, someone you know, itself, or a stranger or the TV. It runs on the CPU beside speech to text (about 25 ms for a 3 s recording) and only reports; HiveBot decides what a sentence may do. **It is not a lock:** a recording or a cloned voice can fool it.

1. Switch on **Recognise voices** (downloads a 26 MB model once).
2. **Learn my voice here** and read the sentences: at least 5 good ones with 10 s of speech. Do it on every device you talk to: **Learn on …** opens learning on a robot or the PC app for 10 minutes.
3. Press **Test**. Set **How strict** between the scores of your own voice and those of others.

It keeps learning (**Keep learning while people talk**): a sentence of at least 1.5 s that is surely someone's (score 0.5 or more against what was *taught*, and clearly nobody else) improves their voiceprint for that device; a device that was never taught gets its own after 5 such sentences. What was taught always counts for at least half, so a voice can't drift.

Voices are stored encrypted per user, the recordings are deleted when learning ends (after 24 hours at the latest), and only an admin on the HiveMind page can switch it, open learning or forget a voice.

| Call | |
|---|---|
| `POST /api/voice/transcribe` | also answers `speaker: {decision, name?, score?, threshold?, speechSeconds?, reason?}` when it is on and someone is learned; `decision` is `owner`, `known`, `self`, `other` or `unknown` |
| `POST /api/voice/burst` | a short clip → `{text, speaker?}` from the smallest speech model, for interrupting |
| `GET /api/voice/speakers` | the learned people and devices |
| `POST /api/voice/speakers/:name/samples?device=` | one recording → `{speechSeconds, usable, reason?, samples, totalSpeechSeconds, ready}` |
| `POST /api/voice/speakers/:name/finish`, `…/cancel` | make the voiceprint, or stop; the recordings are deleted |
| `POST /api/voice/speakers/check` | a recording → only the `speaker` object |

An app or robot token gets 403 `enrol_closed` on samples, finish and cancel until learning is opened for it. To measure it in the container: `docker exec hivemind node /app/server/voiceid/bench.mjs`.
