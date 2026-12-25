# HiveBot

HiveBot is a **robot companion** that runs on HiveMind. It has characters (Jev, Jarvis, Ultron, Vision, Ghost, and Friday on the robot only), each with its own name, voice, memory and workflows. You talk to it on a small robot device, or in the browser on the **HiveBot** page.

## How it works

- You speak; HiveMind writes down what you said and decides **which character** answers, from the name you used and the conversation so far.
- The character runs its workflows, reads and writes its [memory files](memory.md), and answers out loud.
- Long tasks (such as building a website) run as **background jobs**. The robot keeps talking and tells you when a job is done.
- A background job can **say something, ask you a question, or tell you that a step failed three times**. The robot and the HiveBot page say it at once. Answer on the page, or let the robot send your answer.
- You can **pause** a job and go on later (⏸ and ▶ next to the job on the page). The step that runs now finishes first. Time it is paused doesn't count, and after a restart it is still paused.
- When ComfyUI is making pictures and a job needs the GPU, the job asks: **free ComfyUI or wait?** Without an answer it waits, looks again every 30 seconds, and goes on after two hours at the latest.
- A question that nobody answers for a day counts as a **no**.
- Quick chat goes ahead of background work in the [GPU queue](ollama.md#the-gpu-queue).

## Jobs API (for the robot or your own app)

All of these work only for the owner of the job.

| Call | What it does |
|---|---|
| `GET /api/robot/jobs` | The jobs. `status` is `queued`, `running`, `paused`, `done`, `failed` or `cancelled`. Also: `parentId` and `children` (jobs started by a job), `progress.agent` (`step`, `maxSteps`, `tool`, `doing`), `progress.waiting` (`gpu` or `owner`), `notices` (not said yet) and `question` (waits for an answer now). |
| `POST /api/robot/jobs/:id/pause` | Pauses the job and the jobs it started. `{"children": false}`: only this one. |
| `POST /api/robot/jobs/:id/resume` | Goes on with a paused job. With `{"fromNode": "…"}`: starts a finished job again from that block. |
| `POST /api/robot/jobs/:id/cancel` | Stops the job and the jobs it started. |
| `POST /api/robot/jobs/:id/answer` | `{"answer": "free"}` or `"wait"` for the GPU question, else yes, no or text. `noticeId` picks a question. |
| `GET /api/robot/notices?unseen=1` | Everything the jobs said that nobody said out loud yet. |
| `POST /api/robot/notices/:id/seen` | Marks one as said. |
| `POST /api/robot/models/free-comfy` | ComfyUI gives its GPU memory back. |

## HiveBot chats

Every talk with the robot, the Windows app or the HiveBot page is kept as a **HiveBot chat** until you delete it, apart from your own chats: they never show up in each other's list, search, shares, memory or exports. The list is next to the talk on the **HiveBot** page (on a phone: **☰ Chats**). Open one and go on talking, by voice or text. After 30 quiet minutes the next talk starts a new chat (*new chat minutes* in `hivebot/rules/listening.md`).

- **Guest talks** (🔒) have their own tab. Whether a chat is locked is fixed when it starts.
- A robot counts as **locked** unless its last heartbeat (`{"locked": false}`, under 2 minutes ago) says otherwise. While locked it only reaches guest chats, and its talks are guest talks.
- A PIN said out loud is replaced by `[PIN]` before it is stored.

| Call | What it does |
|---|---|
| `POST /api/hivebot/chats/turn` | `{device, kind, character, question, answer, guest?, turnId?, chatId?}` → `{chatId, title, isNew}`. The same `turnId` is saved once. `/v1` calls with `hivemind_vars.session` save themselves. |
| `POST /api/hivebot/chats/new` | `{device}`: the next turn starts a new chat. |
| `POST /api/hivebot/chats/open` | `{device, chatId?, query?, last?, locked?}` → `{chat, messages}`, or `{candidates}` when several fit. |
| `GET /api/hivebot/chats`, `GET /api/hivebot/chats/:id` | List (`q`, `character`, `guest`, `limit`, `before`) and read (`last`). |
| `PATCH` / `DELETE /api/hivebot/chats/:id` | Rename, pin (`{title?, pinned?}`), delete. Not for robots. |

## Set it up

1. **Settings → Voice:** pick speech-to-text and a voice (see [voice.md](voice.md)).
2. **HiveBot** page: try the characters in the browser first.
3. **Settings → Robots & installers** (admins): add a robot. Each robot gets its **own API token**, limited to the robot API, the voice API and the HiveBot workflows, so a lost robot can be revoked on its own. Set the device's PIN (4–8 digits) there too.
4. The robot reports in every minute (battery, Wi-Fi, firmware) and gets its settings back (volume, microphone sensitivity, screen).

## Give a character its own voice

Use the Voice blocks: **Audio prep → Voice dataset → Voice clone**. Attach recordings to the question and type the character's name, for example `Jarvis`. The result is a voice called `clone:jarvis` that the robot and the app can speak with. See [blocks.md](blocks.md#voice).

## Example

On the **HiveBot** page, say or type:

> *"Jarvis, remember that I like my coffee black."*

Jarvis answers and can keep the fact in its memory files (see them on the **Memory** page). Ask *"Jarvis, how do I take my coffee?"* later and it looks it up.
