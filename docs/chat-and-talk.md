# Chat & Talk

The easiest way to use HiveMind is to **ask a saved workflow**, by typing or by speaking.

> **Coming soon:** a Chat block that keeps a whole conversation on the canvas. Until then, use the ways below.

## Use mode

**Use** in the top menu is the simple screen: pick a canvas, type a question, get the answer. A compact view under the answer shows how it was made (which models, how long, the cost). You can attach pictures, files and audio to a question.

Viewers (a role for people who only use shared canvases) see only this screen.

## New chat and the "/" menu

Every chat is an agent: it plans, uses tools and workflows, and checks its work. **＋ New chat** makes one with one click (or tap). It is locked or unlocked like the chat you had open. If the open chat is still new and empty, it just jumps to that chat. Chats made earlier as "Chat", "Prompt writer", "Builder" and so on now run as the agent too, with all tools.

Type **/** in the message box to see what you can pick:

- **Ways of working:** **/plan** (writes a plan and waits for your OK), **/deep** (or /think), **/fast**, **/ultra**, **/prompt** (turns a rough idea into a clear prompt), **/picture-prompt** (or /picture: an image prompt from a photo or description), **/skill-maker** (drafts and tests a skill, saves after your OK) and **/builder** (builds and edits workflows). Each one shows as a chip above the message box; ✕ turns it off. Only one of Prompt, Picture prompt, Skill maker and Builder is on at a time, and it works together with Plan and a mode.
- **Attach:** /skill, /project, /memory, /file, /workflow, /model. `/skill sfw` searches your skills.
- **Commands:** /compact, /md, /zip.

`/plan make a website` + Enter turns Plan on and sends *make a website*. This also works with the other words, and with two at once (`/deep /prompt a poem about rain`). A "/" inside a path or web address (`/usr/bin`, `https://…/plan`) or an unknown word is left as it is.

API: `POST /api/chats` always makes an agent chat (a `preset` in the body is ignored). A way of working is a chat attachment `{kind: "work", id: "prompt" | "picturePrompt" | "skillMaker" | "builder"}`. Any other id gets a 400.

## Talk with your voice

- **🎤** next to *Ask* (and on the canvas Question block): click, speak, click again. HiveMind writes down what you said and runs the canvas.
- **🔊 Read aloud** on answers. A question asked by voice is answered aloud by itself.

Set it up in **Settings → Voice**. The Docker image has built-in speech-to-text and a built-in voice; the Windows .exe has built-in speech-to-text. You can also use Groq (free tier), OpenAI or your own speech server. Details: [voice.md](voice.md).

> The microphone only works in the browser over **HTTPS** (or on `localhost`). Behind a reverse proxy, set `SECURE_COOKIES=true`.

## Read aloud and conversation mode in the chat

Works in your own chats and in HiveBot chats on the Chat page.

- **🔊 Read aloud** next to *Copy* on every answer. Long answers are read one sentence at a time, so you hear the start within a couple of seconds. Code blocks, tables and links are skipped. Tap it again (■ Stop) to stop. Only one voice talks at a time: starting a new read stops the old one.
- **🔈 Voice menu** next to the message box:
  - *Read answers aloud while they are written*: on or off, remembered in this browser.
  - *Voice*: the default from Settings → Voice, a Piper voice made in Lab → Voices, a cloned voice or a built-in one. Remembered per user in this browser. HiveBot chats always use the character's own voice.
  - *Stop reading*.
- **🗣 Conversation mode** opens a full view over the chat. Talk, then pause. It writes down what you said, sends it into this same chat (so tools and history work), reads the answer while it is written, and then listens again. Talk while it speaks to interrupt it. The circle shows the state: *Listening*, *Hearing you*, *Thinking*, *Speaking*. Use **Mute** to stop it listening and **End** to close the view. Everything said stays in the chat as text.
  - It needs speech to text (Settings → Voice) and the microphone, which means https. If something is missing, the view says so. On a phone, tap *Tap to start listening* if it asks. The screen stays on while the view is open, where the browser allows it.
  - Spoken turns are marked `spoken: true` on the turn (stored as `saidAloud` on the message). The model is asked to answer in short spoken sentences. The answer is never a fixed reply.
- **"Read that to me"**, typed or said: the chat agent has a `read_aloud` tool (`what: "last_answer"` or `"text"`). The agent decides when to use it, and the page reads the text once. It is not read again after a reload or reconnect.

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

### The chat makes a workflow by itself

You don't have to say "workflow". When it pays off, the AI builds one and runs it: the same steps for several things (*"write these 5 pages"*), many rounds of make-check-fix, work you'll want to repeat, several models side by side, or long work that can go on while you keep chatting. For one answer, one picture or one small edit it just does the work itself.

- **make_workflow** does it in one go: it first shows saved workflows that may fit (then it runs one of those), else it plans the blocks, the builder checks them (one repair round), saves the workflow and runs it. Its result comes back into the answer.
- **A list** (*"these 5 pages"*) runs over the list: one item per line into a For each block.
- **Saved for good** in the folder *From chat*, with a clear name and the chat it came from in its description. Open it on the Workflow tab like any other. Your own workflows are never changed without asking (that is **change_workflow**). Made in an unlocked chat: it is hidden.
- **Limits:** at most 25 blocks, 30 items per run, 3 new workflows per answer. A workflow made in a chat can't start other workflows (or itself), train or deploy models. Blocks that act outside HiveMind are still asked first before it runs.
- **Stop** in the chat while it still runs stops the run too. A chat message still goes before night work.
- **Live in the answer:** a small picture of the workflow, with its blocks in order and lines between them. The block that works glows, light runs along the line to the next one, finished blocks get a tick and their time, errors are red, and a For each shows *"Item 3 of 5"*. Under it you see the current step in words and the last lines being written. Tap a block to see what went in and what came out. **Open on canvas** and **Stop** are on the card. After the run it folds to one line; **Replay** plays it again, also after a reload and in HiveBot chats. It follows your motion setting (and the system's reduced motion).
- **Workflows that look at pictures:** *"make a workflow that looks at Nidoking pictures and describes them"*. The Search block has **Look for: Pictures**; it finds pictures on the web, or takes the ones you sent, and a vision model describes them (at most 4 per block; more go one by one). A workflow the AI only wrote as text doesn't count: it is sent back to make a real one.

## You go before the night work

The Model test, the agent test, Night work, the night memory runs, nightly training and uncensoring stop the moment a message comes in through a chat, HiveBot or the API: the question they were asking is cut off and their model leaves the graphics card. After five minutes without any message they go on where they were (a Night work canvas starts over). A test you start by hand is not cut off.

## Which model does the work

In **Auto** the chat uses the results of the **Model test** by itself. When a kind of work starts (3D building, 3D checking, coding, picture prompts, tools), it takes the best tested model for exactly that work, and one line under the model's name says which one and why: *"Qwen4 for this hard 3D model: 1 of 2 hard jobs right, 35 tokens/s"*.

- **How hard is it?** The planning AI judges the task: easy, normal or hard. Only scores at that level count, not the total.
- **Done counts.** A test with jobs that did not run ("4 of 6 done") counts as not known. If no model was tested at that level, the chat says so and keeps your present choice.
- **Quality first, then speed.** Scores within 5 points or one job are equally good; then the one that is done first wins. A clearly better model wins although it is slower, unless it cannot finish in time; then the chat names it.
- **It must fit:** installed, without content limits, on your graphics cards, and able to see when there are pictures.
- **Your own choice stays:** a model you attach, a mode you choose, your 3D model and your picture checker in Settings. Switch it all off with **Model test → Agent → Use the best tested model for each kind of work**.
- When the same part of a 3D model stays wrong, the next best builder takes over, and the chat says so.
- Ask *"which model is good for this?"* and it looks it up. The Model test page shows the same choice under **What the chat picks**.

## 3D models

There are two ways, and the AI picks one:

| | Blender | ComfyUI |
|---|---|---|
| For | precise models, and everything when in doubt | a model made from a picture, or a simple one that need not be precise |
| Example | *"a box of 100 × 60 × 40 mm with a lid"*, *"a phone stand"*, *"a dragon, 120 mm high"* | *"make a model from this image"* |
| How | the AI builds it itself, step by step | TRELLIS.2 turns the picture into a mesh |

You can also just say it: *"make it in Blender"*.

### In Blender

Blender is part of the Docker image, there is nothing to set up. The AI writes a short script and Blender builds the model on the processor in a few seconds, so it doesn't wait for the graphics card. Code checks the sizes and that the model is closed, and the AI looks at a picture from four sides and may improve it.

- **Which model writes it:** in Auto, the one under Settings → Chat → **3D models** (default `qwen3.6:35b-a3b-coding`, when it is installed). Leave it empty and the chat's own model does it. With a picture in the message, or a mode or model you picked yourself, the chat's own choice stays.
- **Boxes with a lid:** walls, bottom and lid are worked out by code from the size and wall thickness you give. The lid has a rim that goes into the box with 0.3 mm play on every side, and is drawn above the box so you see the inside; the size you ask is the box without its lid. A lid that would hit the box, or a divider that is too high for it, is sent back to the AI.
- **Figures, animals and vehicles** are built in steps within one answer: a plan with the proportions, the big shapes first, then a look, then the worst part fixed, then the details. A new try that turns out worse is thrown away and the better version stays. The AI stops after six looks, after two rounds without improvement, or after 15 minutes.
- **Measured against your picture:** with a picture in the chat, Blender draws the model from the same side. Code cuts your object out of the picture (this works best on a plain background) and compares the two outlines: how much they overlap, and where they differ, for example *"at 60-75% of the height 12 mm too narrow on the left"*. A picture taken from an angle is not measured. The viewer sees each side large, next to your picture, and names at most three faults per side.
- **Ready examples:** proven scripts for a creature, a four-legged animal, a chibi person, a car, a vase, a house, a mechanical part and a plant. The AI reads the one closest to your request before it starts.
- **Downloads:** GLB, STL (in millimetres), the Blender file and the script; 3MF and OBJ when you ask. STEP only for models of plain blocks.
- **Part changes:** the AI can send only the part that changes (for example just the arm), so the rest of the model stays exactly as it was.
- **Changes:** *"make the handle 5 mm longer"* makes a new version. A model that came from a picture can be changed here too: *"put a 4 mm hole in it"*, *"put it on a round stand"*.
- **A first shape from a picture (optional):** Settings → Chat → **First 3D shape from a picture** installs the Python parts of [Code-Any-Shape 4B](https://github.com/dyfcalid/code-any-shape) (Apache 2.0; the model file itself must be in `/data/models3d/code-any-shape-4b`). For a hard shape the AI can then let it write a rough start from one picture or from a 3D file you sent, and go on from that in Blender. It needs 11.5 GB free on one graphics card: models nobody uses are taken off it first, and without room the AI builds without it.
- **Craft:** the AI starts with a few short rules about proportions, order of work and comparing. They are our own words, written after reading [blender-skills](https://github.com/arjun988/blender-skills) and [cc-blender-skill](https://github.com/RobLe3/cc-blender-skill) (both MIT).
- **Safe:** a script can only build shapes: no files, no network and no system commands, with a time limit.

### From a picture

The chat uses your ComfyUI to turn a picture into a real textured mesh with TRELLIS.2 (several pictures of the same thing from other sides: Pixal3D).

- **What is needed:** ComfyUI set in Settings → Chat → Pictures, with the TRELLIS.2 nodes and files: the TRELLIS.2 model, the DINOv3 vision model, the shape and texture VAEs and the birefnet background remover. HiveMind reads them from ComfyUI by file name. When something is missing, the chat just doesn't offer this, and nothing is downloaded.
- **No picture?** The chat first makes one with its picture tool: one subject, whole, plain background, seen from the front at an angle. It's checked before the 3D step.
- **Figures get four sides:** for a figure, animal or character the chat first makes its front, left, back and right from the one picture with the picture tool (same character, neutral pose, a true side profile, plain background). A vision model checks each side: which side it shows, whether it's the same character, whether it's whole. A wrong side is made once more; a side that's still wrong is left out, and the chat says so. Pictures you give as sides are checked the same way, so loose poses are never used as sides. The sides show in the chat as normal pictures. For a character it just made up, the chat asks you to approve the sides first; when you already said *"make the 3D model of these"*, it goes on.
- **Shape:** two or more good sides go to Pixal3D, otherwise TRELLIS.2 uses the one picture. Each side picture is then compared with the model from that side, and the answer names the worst side. When a side is clearly wrong, one second try with another seed is made and the better one is kept.
- **What comes out:** a card with the side pictures, renders from several sides, a 3D view you can turn and paint on, and downloads as GLB (with colours), STL and 3MF. The STL is in millimetres, at the height you asked for. With no height it's 100 mm, and the card says that's a guess.
- **Print ready (Blender):** every model from a picture is finished in Blender: one closed solid, loose crumbs removed, standing on the bed at the exact height, a flat base (0.5 to 2 mm cut off the feet, or a low round plinth when that's not enough), walls thinner than 1.2 mm pushed outward as far as it goes, and what's still thin is reported. A model bigger than the bed (220 × 220 × 250 mm) is split into parts with alignment pins (0.2 mm play). The card shows what was done, with the numbers before and after. When this step fails, you get the unfinished model and the chat says so. Code also measures the finished STL: whether it's closed and whether pieces hang in the air.
- **Which tool:** figures and characters that must look like pictures use this. Sizes, parts that fit and technical things use the Blender script. When you name Blender or ComfyUI, that decides.
- **Make it better:** *"improve it"* or *"give it longer ears"* makes a new try. A named change is first made in the picture, otherwise it tries again in good quality. A vision model compares the old and new versions with the picture. The new one is only kept when it is better; if not, the chat says so and the old version stays.
- **Time:** a draft takes a few minutes on the graphics card, good quality longer. It waits its turn with pictures and can be stopped.

## Chat from other apps

Every saved canvas is a chat model on the [OpenAI-compatible API](api.md). Send the whole conversation in `messages` and the canvas gets it as `{{history}}`. This works with Open WebUI, Home Assistant, phone apps and anything that speaks OpenAI.

## Example

1. On the **Workflow** page, click **New ▾ → Voice → Voice assistant** and save it.
2. Open **Use**, pick it, press 🎤 and say *"What's a quick dinner with potatoes?"*.
3. The answer appears and is read aloud.

### Starting from a 3D file you already have
Drop a GLB, STL, OBJ or FBX file (at most 25 MB) into the message box and say what you want: "use this and make the horn longer", "take only the head", "make it printable, 12 cm high". The AI opens it in Blender, shows it in a card and works on it: cut parts out, add parts, scale, repaint. A texture becomes a few plain colours, so cutting and printing keep them. An STL has no colours of its own. For sites such as Sketchfab: log in there yourself and choose the GLB download (a zip is not opened).

### Reference pictures

When the AI looks for reference pictures you see them as a numbered card. Tap the right ones and press **Use these**, or **None are right** to look for others. For a 3D model the AI first asks which ones are right, lists the details they show, and after every build compares the model with them and names what is missing.
