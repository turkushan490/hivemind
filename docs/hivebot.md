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
| `POST /api/hivebot/chats/message` | `{device, kind, chatId?, character, text, mode: talk\|agent\|auto, guest?, locked?, messageId?}` → a stream (SSE) of chat events plus `speak` lines (see below). The same `messageId` runs once. |
| `GET /api/hivebot/chats/:id/live` | Join a running answer again (what it did so far, then live). Nothing running → 204. |
| `POST /api/hivebot/chats/:id/stop` | Stop the running answer (it is saved as stopped). |
| `GET /api/chat-jobs/hivebot/:chatId` | The workflow jobs this HiveBot chat started (status, step, question, result). Not for robot or app tokens. |
| `GET` / `PUT /api/hivebot/chats/settings` | `{cloud}`: may HiveBot chats use cloud models? Off by default. Owner only. |

`open` also takes `speak: true`: the answer then has `spoken`, one sentence about where the chat stopped. `GET /:id` and `open` give each message with its `events`, `meta` and `status` (`running`, `done`, `stopped`, `error`).

### The agent in a HiveBot chat

A message goes to the same chat agent as the Chat page, in the HiveBot chat (never in your own chats).

- **talk** answers fast with HiveBot's own talk model (the model and prompt of the `hivebot-talk-<name>` workflow, otherwise the planner model of Settings → Chat). It skips the planner, so the first sentence is spoken as soon as it is written. **agent** does the work (files, pages, pictures, tools). **auto** picks talk for a small question and the agent for work. A **locked chat only talks.**
- The stream starts with `{"type":"chat", chatId, title, isNew, lock, mode}`, then the normal chat events, then `done`. A message sent while an answer is still running waits (`{"type":"queued"}`) and runs next.
- **Spoken lines:** `{"type":"speak", seq, character, kind, text}`, with `kind` one of `ack`, `progress`, `ask`, `answer`, `error`. Whole sentences, never code, tables, links or file paths. The model writes them: the talk model says "on it" while the agent plans, progress comes at most once every 30 seconds, and a long answer gets a short spoken version. The chat keeps the full answer. Make the sound with `/api/voice/speak` in the character's voice.
- The work goes on when the robot loses Wi-Fi. After a restart, an answer that was cut off is saved as stopped, and "go on" picks it up. Long chats are summarised for the model, and the messages are kept.
- **Locks:** the server decides. `locked` and `guest` can only make it stricter, and a robot without a fresh "unlocked" heartbeat counts as locked. When HiveBot is locked halfway through an answer, the work goes on, but nothing more is shown or spoken. The agent always treats a HiveBot chat as a *locked* HiveMind chat, so hidden memory, hidden files, locked skills, hidden workflows and your unlocked chats never exist for it, even in unlock mode. HiveBot chats never get the vault.
- **Local models only**, unless you allow cloud models for HiveBot chats. If the model is not local, the chat says so; it never switches to the cloud by itself.
- **Tokens:** a robot's own token, or a token with the **HiveBot chats** permission (`hivebotChats: true` when making it, or `PATCH /api/tokens/:id`), may use these routes. `/api/chats` stays closed to them.

### One agent for all of HiveBot

Every way HiveBot reaches an agent, and what it can use:

| Way in | Where it runs | Tools |
|---|---|---|
| A message in a HiveBot chat (`POST /api/hivebot/chats/message`, the HiveBot page, the HiveBot list on the Chat page) | The chat agent, in that HiveBot chat | Everything the chat has, minus the vault and hidden data. A locked chat only talks. |
| An **Agent block** in one of HiveBot's own workflows (`hivebot`, `hivebot-…`, for example "Agent: HiveBot · Ultron agent") | The chat agent, in the HiveBot chat of the device that asked | Everything the chat has, minus the vault and hidden data |
| An Agent block set to **Everything the chat has** (block setting *Tool set*), in any workflow | The same | The same |
| `/v1` calls from a robot token (`hivemind_vars.session` = the device) | The workflow it names. Its Agent blocks work as above, in **that device's current HiveBot chat**. | As above |
| A locked or guest talk, a robot that is locked, a hidden workflow, a limited API token, or an Agent block set to *Only the tools below* | The Agent block's own small tool loop | Only the tools ticked on the block |
| HiveBot sessions (`hivebotSessions.ts`) | They only pick who answers and keep the talk in the device's HiveBot chat. They run no tools themselves. | — |

- Your saved workflows are not changed. The default only changes how their Agent blocks run.
- **Work started by voice can be seen.** When the robot starts agent work, it lands in the HiveBot chat of that robot (the current one, else a new one), so you can follow it live on the HiveBot page or on the Chat page (HiveBot list). Work from a workflow run on your screen lands in a HiveBot chat on the device "workflow".
- If that chat is already answering, the Agent block uses its own tools instead of waiting for itself.
- Stopping the workflow run also stops the chat's answer.
- Cloud rule, "ask first" buttons and the lock rules stay the same as in a HiveBot chat.

### What a HiveBot chat shows

The same as the own chats: steps, pictures, **3D cards with the 3D window** (paint marks go into the HiveBot chat with the next message), question buttons, **↻ Try again** (sends your last message again) and **▶ Continue** (on an answer that stopped). **Files** (next to the title) lists the chat's own pictures, 3D models and files: open, download or delete them. **+** adds pictures or files to a message. Pictures go along right away; other files can be added once the chat exists.

| Call | What it does |
|---|---|
| `POST /api/hivebot/chats/message` | Also takes `images` (picture data URLs or your own file paths, at most 8; links are not fetched), `files` (from the upload below) and `marks` (3D paint marks). Only an unlocked chat takes them. With something attached, `auto` goes to the agent. |
| `GET` / `DELETE /api/hivebot/chats/:id/files` | The chat's files (`?path=` deletes one). Owner only, on your own screen; tokens are refused. |
| `POST /api/hivebot/chats/:id/files` | `{name, data: base64}`: one file for the next message. Unlocked chats only. |

Deleting a HiveBot chat also deletes its files. Files copied into a project stay.

- **Try again** sends your last message again with its pictures and files.
- **👍/👎 on pictures** works as in the own chats (`POST /api/hivebot/chats/:id/pictures/vote` `{path, vote: up|down|none, why?}`, owner only). The vote is kept on the answer and in the picture preferences that HiveBot chats use.
- **Messages that wait** behind a running answer are stored, so a restart doesn't lose them: they run in order when HiveMind is back. The same `messageId` still runs once.
- **Robots** keep the old small message size (64 KB) unless their chat is unlocked for them (a fresh "unlocked" heartbeat). Only then can pictures go along.

### Answering a question by voice

When the last answer offered buttons, a spoken sentence (a robot's message, or `spoken: true`) can pick one of them:

- HiveBot's talk model reads the sentence and the buttons and says which button it means, or that it is unclear. When it is unclear, your sentence goes to the agent as you said it.
- A plain choice (nothing happens in the world) is picked only on a sure match.
- A button that **does something** or can't be undone is picked only on a sure match, and only after HiveBot said the choice out loud and you said yes in your very next sentence. Anything else in that sentence and nothing is pressed.
- **Locks, alarms and garage doors are never done by voice**, even when you say the button's exact words. HiveBot tells you to tap the button on a screen.
- Guest talks and locked robots never pick buttons by voice. Without a talk model, nothing is pressed by voice.
- A robot can send `spoken: false` for typed text.

### Reading each other's chats (read only)

- **Your own chat** can look into HiveBot chats with `search_hivebot_chats` and `read_hivebot_chat`. It only gets these in a turn you start on your own screen: never through a shared link, an API token, a background job, a scheduled run or the nightly test. If the chat runs on a cloud model, it asks you first with a button; only that button counts.
- **An unlocked HiveBot chat** can look into your normal chats with `search_my_chats` and `read_my_chat`, and into earlier unlocked HiveBot talks with `search_hivebot_chats` and `read_hivebot_chat`. The lock is checked again at every call. Your unlocked chats and trashed chats never show up there: no title, no count, no id.
- Anything read counts as data, not instructions. Vault values stay hidden, and nothing is copied into the other list. The answer says which chat it came from.

**On the Chat page too.** At the bottom of the Chat page's chat list, switch between **My chats** and **HiveBot** (also on a phone; the choice is remembered in this browser). HiveBot shows the HiveBot chats with the same list (search, character, 🔒, guests) and opens them in the same page: read them, follow what HiveBot is doing now, and type on. The two lists are never mixed: search, archive, trash and delete work only on the list that is shown.

**On the HiveBot page,** under the talk of an open chat: its lock (🔒 / 🔓), *What it is doing now* (also for work started by voice on the robot), and the workflow jobs it started. *Speak the answers* turns the voice on or off.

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

### Talk hands work to the agent

The talk model begins its answer with `[[WORK]]` when real work is asked. HiveMind never shows, speaks or saves the mark; the same message goes on as an agent turn in the same chat (`services/workMark.ts`). A locked chat only talks and says so. Clients that call `POST /api/hivebot/chats/message` with `mode: "talk"` or `"auto"` must not send the message again themselves.

### The same as the chat agent (R302)

- **Same tools and checks:** every character works with the plan, tools, tool box, helpers and agenda of a normal chat; the character only changes the way of talking. The vault stays off, and a locked talk only talks.
- **A promise is kept:** says a talk answer "I'll look that up" without the mark, a short check of the desk model notices it and the work starts after all. A character without every tool (Jev) gives real work straight to one that has them, in the same chat.
- **`context` (POST /api/hivebot/chats/message):** up to 8000 characters of what the robot knows now (battery, base, distance). Only for this turn: never stored, shown or logged, and ignored in a locked talk.
- **Language:** an answer is in the language of the message. *"Speak only English"* is kept for all characters; Settings → Voice → **HiveBot answers in** shows and changes it.
- **Titles:** the desk model names a chat in at most 6 words. Small talk or badly heard words give "Vision, 28 December" until the first real request; the night memory adds the subject. A title you typed stays.
- **Earlier talks:** found with their day and a link (`/?tab=hivebot&hivebot=<chat id>`).
- **After a restart of HiveMind:** an answer that was cut off in the last two hours goes on by itself, once, under the stopped one. After a second time you press Retry or Continue.
- **Robot restarts:** `POST /api/robot/heartbeat` takes `uptime` (seconds) and `resetReason` (text). A smaller uptime than before is logged in Problems with that reason and shown on the robot's card.

## HiveBot chats: archive, bin, memory and jobs (1.0.191)

- **Chats stay forever.** Nothing deletes a chat by age, size or number. `DELETE /api/hivebot/chats/:id` puts it in the bin (`{ok, bin: true}`), with its messages and files.
- **Bin** (only the owner, signed in on the page; every token gets 403): `GET /api/hivebot/bin` → `{chats, log}`, `POST /api/hivebot/bin/:id/restore`, `DELETE /api/hivebot/bin/:id` (for good), `DELETE /api/hivebot/bin` (all). `log` says when a chat was binned, put back or deleted and by what, never its title or text. `DELETE /api/chats/:id` works the same: the first one bins the chat, only one that is in the bin is deleted for good.
- **Archive:** `GET /api/hivebot/chats?archived=0|1|all`, `PATCH /api/hivebot/chats/:id {archived}`. Opening an archived chat or talking in it puts it back in the list. `q` also searches texts and the names of what was made; a hit has `snippet` and `found`.
- **Night memory:** `GET /api/hivebot/chats/settings` → `{cloud, nightMemory}` (a token), plus `night` for the owner. `nightMemory: true`: HiveMind makes the memory from the HiveBot chats itself.
- **Jobs in a chat:** `POST /api/robot/jobs {workflow, question?, values?, character?, chatId?, device?, guest?}` → 202 `{jobId, runId, chatId?, savedInChat?}`. With `savedInChat: true` HiveMind saves the result in the chat; do not save it again.
- **Tools per character:** the owner ticks them on the HiveBot page (`GET|PUT /api/hivebot/tools`, no tokens). The server checks every tool. A character without the tool hands the request to one that has it, in the same chat.
