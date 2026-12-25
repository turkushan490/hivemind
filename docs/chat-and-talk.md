# Chat & Talk

The easiest way to use HiveMind is to **ask a saved workflow**, by typing or by speaking.

> **Coming soon:** a Chat block that keeps a whole conversation on the canvas. Until then, use the ways below.

## Use mode

**Use** in the top menu is the simple screen: pick a canvas, type a question, get the answer. A compact view under the answer shows how it was made (which models, how long, the cost). You can attach pictures, files and audio to a question.

Viewers (a role for people who only use shared canvases) see only this screen.

## Talk with your voice

- **🎤** next to *Ask* (and on the canvas Question block): click, speak, click again. HiveMind writes down what you said and runs the canvas.
- **🔊 Read aloud** on answers. A question asked by voice is answered aloud by itself.

Set it up in **Settings → Voice**. The Docker image has built-in speech-to-text and a built-in voice; the Windows .exe has built-in speech-to-text. You can also use Groq (free tier), OpenAI or your own speech server. Details: [voice.md](voice.md).

> The microphone only works in the browser over **HTTPS** (or on `localhost`). Behind a reverse proxy, set `SECURE_COOKIES=true`.

## The chat opens websites itself

Ask for example *"Open these five shops, find the price of a red lamp and compare them"*. The chat opens up to 8 pages side by side, reads them, scrolls, clicks, fills in forms and goes back. Each step shows in the answer with a small picture.

- **Logging in:** say which site and give your login in the chat (`username: …, password: …`). HiveMind fills it in itself: the password never appears in the steps, pictures or page text. Your message itself is read by the model, so with a cloud model it goes to that provider. It is only filled in over https, on the site you named (else you are asked first), and never in a form that sends to another site. One-time codes: the chat asks you.
- **Asks first** before a button that pays, orders, sends, posts, deletes or accepts terms. Card and bank fields are never filled in.
- **Your own network** (router, NAS): only an address you typed yourself in that chat. Such a page can't reach anything else.
- **Sites that keep bots out** (a CAPTCHA) are not bypassed; the chat says so.
- What a page says is treated as data, never as an order.

An answer built on web pages names them: when the model's answer names none of the pages it really opened, HiveMind adds a *Sources:* line with those pages (at most 3).

**Settings → Web search → Web browser** turns it on or off and picks the engine. *Automatic* uses Chromium, and [Obscura](https://github.com/h4ckf0r0day/obscura) when Chromium can't start. Obscura uses less memory, but misses more. Logins last until the chat's browser closes (5 quiet minutes).

## How the chat keeps to what you said

- **Your memory first.** The chat looks up your saved memories before it plans the answer. It does not ask you something a saved memory already says (*"What do I call my test server?"*); it reads the memory and answers.
- **Long chats.** When a chat gets too long, the older messages are summed up. Sentences with numbers, quoted names and decisions (*"we decided the pond is 3 by 2 metres"*) are copied word for word under *KEPT FACTS*, next to the summary, so a short summary can't lose them.
- **Pictures plus other work.** *"First check what picture models we have, then make a castle"* is done by the agent with its tools (look first, then draw), not by the picture-only path.
- **Only the prompt.** *"Make a picture of a cat. Only write the prompt, don't make it"* never makes the picture: the picture tool isn't offered.
- **A tool that keeps failing.** When the same tool fails 3 times in one answer, even with other tools working in between, the chat stops and says what it tried, with buttons to try another way or stop.
- **A plain question** is the planner and one answer: no extra check afterwards, so it's quicker.

## Workflows from the chat

Ask the chat to find, run or change your workflows: *"run the weather workflow for Paris"*, *"what is it doing?"*, *"pause it"*, *"go on"*, *"add a summary step to the cat page workflow"*.

- **list_workflows** finds them by name or description, with the values each one reads (`{{vars.…}}`) and whether it acts outside HiveMind.
- **run_workflow** runs one as a background job. A short one answers in the chat; a long one goes on by itself, and the chat's side panel shows its step, question, result or error, also hours later.
- **workflow_status** and **control_workflow**: how a job is doing; pause, resume, stop, or answer its question.
- **change_workflow** shows what changes (new, removed and changed blocks) and asks you first. The old version is kept: *"undo that change"* puts it back (also asked first). HiveBot's own workflows can be run but not changed, except its workspaces.
- **Asked first:** running a workflow with blocks that send, post or act (Home Assistant, webhook, Discord, git, deploy, shell, browser, agent, workflow), changing one, and undoing a change. Only the button you press counts as a yes.
- **Hidden workflows** only exist for an unlocked chat while unlock mode is on; never in a HiveBot chat.
- **home** (Home Assistant): list devices and switch them, only in an unlocked chat and only for the admin. Locks, alarms and covers are asked first.

## Chat from other apps

Every saved canvas is a chat model on the [OpenAI-compatible API](api.md). Send the whole conversation in `messages` and the canvas gets it as `{{history}}`. This works with Open WebUI, Home Assistant, phone apps and anything that speaks OpenAI.

## Example

1. On the **Workflow** page, click **New ▾ → Voice → Voice assistant** and save it.
2. Open **Use**, pick it, press 🎤 and say *"What's a quick dinner with potatoes?"*.
3. The answer appears and is read aloud.
