// R340: a skill that brings its own Python programs (scripts/*.py) really works in a chat: run_skill starts them. The
// owner says yes once per version of the programs. They run as the build user, which cannot read HiveMind's data folder,
// in a work folder that stays, so a step that was stopped (or cut off by a restart) goes on where it was.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { ChatEvent } from '@hivemind/shared';
import { gpuFreerFor, resolverFor } from '../api/providers.js';
import { db, getSetting, setSetting } from '../db/index.js';
import { child } from '../services/anyShape.js';
import { blenderBin } from '../services/blender.js';
import { lockDataDir } from '../services/build.js';
import { makeRoomForComfy } from '../services/comfyRoom.js';
import { talkActive } from '../services/gpuPriority.js';
import { readOwnFile } from '../services/files.js';
import { chownTree, sandboxDir, sandboxUser } from '../services/sandbox.js';
import { skillFileData } from '../services/skills.js';
import { comfyClient } from '../services/usageLog.js';
import { boxTool as t, fileKit, fileLink, type KitOpts, nameFrom, PYTHON, S, str } from './boxKit.js';
import type { AgentTool } from './chatAgent.js';
import { baseUrlOf, freeComfy } from './chatImages.js';
import { loraLocked } from './loraCardStore.js';
import { getChatModelSettings } from './chatModelSettings.js';

export const YES_RUN = 'Yes, it may run';
/** R357: a plain yes typed or spoken counts like the button; a yes with a question or a "but" in it does not. */
const YES = /^(?:yes|yep|yeah|sure|ok(?:ay)?|go ahead|do it|ja|jawel|prima|goed|is goed|doe maar|ga maar|het mag)\b/i;
const NOT_YES = /\?|\b(?:no|not|don'?t|but|wait|stop|first|nee|niet|geen|wacht|eerst)\b|(?<!doe |ga )\bmaar\b/i;
export const saysYes = (t: string) => t.trim() === YES_RUN || (t.trim().length <= 60 && YES.test(t.trim()) && !NOT_YES.test(t));
/** R356: the button under a question a program asks. */
export const YES_STEP = 'Yes, go on';
const PROGRAM = /^scripts\/[\w-]+\.py$/;
/** Hours: a 3D model from one picture with every side repainted takes long on a busy card. */
const RUN_MS = 4 * 3600_000;
const ROOM = 9 * 1024 ** 3;
const WORK_KEEP_MS = 30 * 86_400_000;
const PICTURE = /\.(png|jpe?g|webp|gif)$/i;

export const hasPrograms = (paths: Iterable<string>) => [...paths].some((p) => PROGRAM.test(p));

/** The command line as words, quotes respected; a shell never sees it. */
export function wordsOf(line: string): string[] {
  return [...line.matchAll(/(?:[^\s"']+|"(?:\\.|[^"\\])*"|'[^']*')+/g)].map(([w]) => w.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'/g, (_, d?: string, s?: string) => (d !== undefined ? d.replace(/\\(["\\])/g, '$1') : s!)));
}

/** "python scripts/make.py sides PICTURE OUT --name x" → the program and its words, with the real places filled in. */
export function commandOf(line: string, programs: string[], at: { picture?: string; out: string; job?: string }): { program: string; args: string[] } {
  const words = wordsOf(line);
  if (/^(?:python3?|py)(?:\.exe)?$/i.test(words[0] ?? '')) words.shift();
  const first = (words[0] ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  const program = programs.find((p) => p === first || basename(p) === basename(first)) ?? (programs.length === 1 ? programs[0] : undefined);
  if (!program) throw new Error(`Start the command with one of the skill's programs: ${programs.join(', ')}`);
  if (/\.py$/i.test(first)) words.shift();
  // R345: small models write "picture-1 rhinoknight" where the skill says PICTURE OUT: before the first --option that is clear.
  const options = words.findIndex((w) => w.startsWith('--'));
  const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const args = words.map((word, i) => {
    let w = word;
    if (i > 0 && (options < 0 || i < options) && !w.startsWith(at.out)) {
      if (!words.includes('PICTURE') && (PICTURE.test(w) || /^(?:picture|image|pic)?[-_ ]?\d*$/i.test(w))) w = 'PICTURE';
      else if (!words.includes('OUT') && !words.includes('OUTDIR') && (/^(?:out(?:put|dir)?|work|folder)$/.test(plain(w)) || (at.job && plain(w) === plain(at.job)))) w = 'OUT';
    }
    if (w === 'PICTURE') {
      if (!at.picture) throw new Error('Give picture: the number of the picture in this chat, or the name of a picture file');
      return at.picture;
    }
    return w === 'OUT' || w === 'OUTDIR' ? at.out : w;
  });
  return { program, args };
}

const files = (dir: string, skip: (rel: string) => boolean, base = dir): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    const rel = relative(base, full).replace(/\\/g, '/');
    return skip(rel) || e.isSymbolicLink() ? [] : e.isDirectory() ? files(full, skip, base) : [rel];
  });

/** Work folders nobody touched for a month go (what was made is in the chats). */
function sweep() {
  for (const n of existsSync(sandboxDir) ? readdirSync(sandboxDir) : []) {
    const dir = join(sandboxDir, n);
    if (n.startsWith('skill-') && Date.now() - statSync(dir).mtimeMs > WORK_KEEP_MS) rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * R358: the user said yes to a question of a skill: the call that waits for that yes. A small model only wrote the question
 * once more and nothing ran; now the chat gives this call itself when the model does not.
 */
export function skillCallAfterYes(chatId: string, buttons: string[] | undefined, now: string): Record<string, unknown> | undefined {
  const saved = (buttons?.includes(YES_RUN) || buttons?.includes(YES_STEP)) && saysYes(now) && getSetting(`skill.call.${chatId}`);
  return saved ? (JSON.parse(saved) as Record<string, unknown>) : undefined;
}

export interface SkillRunOpts extends KitOpts {
  /** The user's newest message, their own words (none: nobody is there to say yes). */
  now?: string;
  /** R358: which message of the user this is: the same words twice ("yes", "yes") are two answers. */
  nowId?: string;
  /** R357: the buttons under the answer the user replies to. */
  answers?: string[];
  /** Skills attached to this chat: their tool is offered at once, not only through the tool box. */
  attached?: string[];
  /** R346: the pictures the user sent last, when nothing was drawn after them (paths in the files folder). */
  sent?: string[];
  onEvent?: (e: ChatEvent) => void;
  /** R347: the model that sees answers the questions a program asks about its pictures. */
  lookAt?: (images: Buffer[], question: string, signal: AbortSignal) => Promise<string>;
}

/** R347: a program printed `EYES {"id","question","pictures"}`: the answer comes in <eyes>/<id>.txt. */
async function answerEyes(line: string, home: string, eyes: string, lookAt: NonNullable<SkillRunOpts['lookAt']>, signal: AbortSignal) {
  let id: number | undefined;
  let text: string;
  try {
    const q = JSON.parse(line.slice(5)) as { id?: unknown; question?: unknown; pictures?: unknown };
    if (!Number.isSafeInteger(q.id) || (q.id as number) < 0) return;
    id = q.id as number;
    const pictures = Array.isArray(q.pictures) ? q.pictures.map(String) : [];
    if (!pictures.length || pictures.length > 4) throw new Error('give one to four pictures');
    const images = pictures.map((p) => {
      const real = existsSync(p) ? realpathSync(p) : '';
      if (!real.startsWith(realpathSync(home) + sep) || !/\.(png|jpe?g|webp)$/i.test(real) || !statSync(real).isFile()) throw new Error(`${basename(p)} is not a picture in the work folder`);
      return readFileSync(real);
    });
    text = await lookAt(images, String(q.question ?? ''), signal);
  } catch (e) {
    if (id === undefined) return;
    text = `ERROR: ${e instanceof Error ? e.message : String(e)}`;
  }
  // The program owns this folder: never write through a link it put there.
  if (signal.aborted || !existsSync(eyes) || realpathSync(eyes) !== join(realpathSync(home), basename(eyes))) return;
  const temp = join(eyes, `${randomUUID()}.tmp`);
  writeFileSync(temp, text, { flag: 'wx' });
  renameSync(temp, join(eyes, `${id}.txt`));
}


export function skillRunTool(o: SkillRunOpts): AgentTool[] {
  const rows = () =>
    (db.prepare('SELECT id, name, hidden FROM skills WHERE owner_id = ?').all(o.user.id) as unknown as { id: string; name: string; hidden: number }[]).filter((r) => !r.hidden || o.chat.lock === 'unlocked');
  const tool = t(
    'run_skill',
    "run the Python programs a skill brings (its scripts), for example one picture to a full 3D model",
    "Runs a program of one of the user's skills (a file in its scripts folder) on the server, and puts what it makes in this chat. Write the command as the skill says; PICTURE and OUT stand for the picture and the work folder, never write a path. Do one step at a time. A step can take many minutes; a step that was stopped goes on where it was when you run it again.",
    {
      skill: { type: 'string', description: 'Name of the skill' },
      job: { type: 'string', description: 'Short name of the thing that is made. The same name = the same work folder: keep it for every step.' },
      command: { type: 'string', description: 'For example: scripts/make.py sides PICTURE OUT --name robot --kind object --text "a small robot"' },
      picture: { type: 'string', description: 'Leave it out for the picture the user sent. Otherwise the number of a picture made in this chat, or the name of a picture file (first step only)' },
      user_agreed: { type: 'string', description: 'Only when the program asked the user something and the newest message of the user says yes to it: the exact words they said yes with. Never your own words.' },
      add_pictures: { type: 'boolean', description: 'true = the pictures the user sent now show the same thing from other sides: they are added to the work that is there' },
      text_file: { type: 'string', description: 'Text the command needs as a file: use TEXT in the command for it, for example --look TEXT' },
    },
    ['skill', 'job', 'command'],
    (a) => `Running ${String(a.skill ?? 'the skill')}: ${wordsOf(String(a.command ?? '')).filter((w) => !/py(thon3?)?$/.test(w)).slice(0, 1).join('')}`,
    async (a, signal) => {
      if (o.user.role !== 'admin') throw new Error('Only the admin of this HiveMind may let a skill run programs');
      const want = str(a.skill, 'the name of the skill');
      const row = rows().find((r) => r.name.toLowerCase() === want.toLowerCase());
      if (!row) throw new Error(`The user has no skill "${want}" here`);
      const data = skillFileData(row.id);
      const code = [...data].filter(([p]) => p.startsWith('scripts/')).sort(([x], [y]) => (x < y ? -1 : 1));
      const programs = code.map(([p]) => p).filter((p) => PROGRAM.test(p));
      if (!programs.length) throw new Error(`The skill "${row.name}" has no programs: follow its text with your other tools`);

      // The yes belongs to exactly these programs: changed ones are asked again.
      const print = createHash('sha256');
      for (const [p, b] of code) print.update(`${p}\0${b.length}\0`).update(b);
      const hash = print.digest('hex');
      const key = `skill.run.${row.id}`;
      // What goes on after the yes: this same call, without "make it again".
      const waits = () => setSetting(`skill.call.${o.chat.id}`, JSON.stringify({ ...a, user_agreed: undefined, command: str(a.command, 'command').replace(/\s--again(?=\s|$)/g, '') }));
      const pending = `skill.ask.${o.chat.id}.${row.id}`; // saved: an update of HiveMind between question and yes asked again
      if (getSetting(key) !== hash) {
        if (getSetting(pending) === hash && o.answers?.includes(YES_RUN) && saysYes(o.now ?? '')) setSetting(key, hash);
        else {
          if (o.now === undefined) throw new Error(`The user must first allow the skill "${row.name}" to run its programs, in a chat on the screen`);
          setSetting(pending, hash);
          waits();
          return {
            nothing: true,
            text: 'Nothing ran yet: the user is asked with buttons whether this skill may run its programs. Stop now; after the yes, give the same command again.',
            event: { type: 'ask' as const, question: `The skill **${row.name}** wants to run its own programs on the server (${programs.map((p) => basename(p)).join(', ')}).\n\nThey run apart from HiveMind's data and can use the network and ComfyUI. You are asked again when the programs change.`, buttons: [YES_RUN, 'No'] },
          };
        }
      }

      sweep();
      const slug = nameFrom(str(a.job, 'job: a short name of what is made'), 'work').toLowerCase();
      // R346: a picture the user sent goes before the numbers of the made ones (their own picture was passed over for an older made one),
      // and another picture never goes on in the work folder of the first: the steps there keep what they find.
      const base = join(sandboxDir, `skill-${nameFrom(o.chat.id, 'chat')}-${nameFrom(row.name, 'skill').slice(0, 30)}-${slug}`);
      const named = String(a.picture ?? '').trim().replace(/^picture\s+/i, '');
      const nr = Number(/^(?:picture|image|pic)?[-_ ]?(\d+)$/i.exec(named)?.[1] ?? NaN);
      const mine = PICTURE.test(named) || a.add_pictures === true ? undefined : o.sent?.[(Number.isNaN(nr) ? 1 : nr) - 1];
      const started = (h: string) => existsSync(join(h, 'picture.txt'));
      const pic = mine ? readOwnFile(o.user, mine, { run: true }) : named ? fileKit(o).picture(named) : !started(base) && o.chatPictures.length === 1 ? fileKit(o).picture(o.chatPictures[0].n) : undefined;
      let home = base;
      for (let i = 2; started(home); i++) {
        if (pic ? readFileSync(readFileSync(join(home, 'picture.txt'), 'utf8')).equals(pic) : !started(`${base}-${i}`)) break;
        home = `${base}-${i}`;
      }
      const [out, src] = [join(home, 'out'), join(home, 'skill')];
      const user = sandboxUser();
      if (user) lockDataDir();
      const eyes = join(home, 'eyes');
      rmSync(eyes, { recursive: true, force: true });
      for (const d of [out, join(home, 'home'), eyes]) mkdirSync(d, { recursive: true });
      rmSync(src, { recursive: true, force: true });
      for (const [p, b] of data) {
        const to = resolve(src, p);
        if (!to.startsWith(resolve(src))) continue;
        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, b);
      }
      let picture = started(home) ? readFileSync(join(home, 'picture.txt'), 'utf8') : undefined;
      if (pic) {
        picture = join(home, `${slug}.${pic.toString('latin1', 1, 4) === 'PNG' ? 'png' : pic[0] === 0xff ? 'jpg' : 'webp'}`);
        writeFileSync(picture, pic);
        writeFileSync(join(home, 'picture.txt'), picture);
      }
      // R356: the other pictures the user sent: the program sees which side each one shows.
      const also = (o.sent ?? []).filter((p) => p !== mine).map((p) => readOwnFile(o.user, p, { run: true }));
      const main = picture && readFileSync(picture);
      for (const b of also) {
        if (main && b.equals(main)) continue;
        mkdirSync(join(out, 'work', 'also'), { recursive: true });
        writeFileSync(join(out, 'work', 'also', `${createHash('sha1').update(b).digest('hex').slice(0, 10)}.${b.toString('latin1', 1, 4) === 'PNG' ? 'png' : b[0] === 0xff ? 'jpg' : 'webp'}`), b);
      }
      // A question of the program counts as answered only with the user's own words, from a message after the question.
      const askFile = join(home, 'ask.json');
      const open = existsSync(askFile) ? (JSON.parse(readFileSync(askFile, 'utf8')) as { id: string; now: string }) : undefined;
      const plain = (s: unknown) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
      const words = plain(a.user_agreed);
      const turn = o.nowId ?? plain(o.now);
      const agreed = open && turn !== open.now && ((words && plain(o.now).includes(words)) || (o.answers?.includes(YES_STEP) && saysYes(o.now ?? ''))) ? open.id : undefined;
      if (a.text_file && a.text_file !== 'TEXT') writeFileSync(join(home, 'text.txt'), String(a.text_file));
      const { program, args } = commandOf(str(a.command, 'the command'), programs, { ...(picture && { picture }), out, job: slug });
      const list = args.indexOf('--also'); // the model cannot know where they are: they are in the work folder already
      if (list >= 0) args.splice(list, 1 + [...args.slice(list + 1), '--'].findIndex((w) => w.startsWith('--')));
      const lora = (args[args.indexOf('--lora') + 1] ?? '').replace(/:[\d.]+$/, '');
      if (args.includes('--lora') && o.chat.lock !== 'unlocked' && loraLocked(o.user.id, lora)) throw new Error(`There is no LoRA "${lora}"`);
      const argv = args.map((w) => (w === 'TEXT' ? join(home, 'text.txt') : w));
      if (user) chownTree(home, user.uid, user.gid);

      const providerId = getChatModelSettings(o.user.id).images.providerId;
      const provider = providerId ? await resolverFor(o.user)(providerId).catch(() => undefined) : undefined;
      let lastRoom = 0;
      const room = () => {
        if (!provider || Date.now() - lastRoom < 20_000) return;
        lastRoom = Date.now();
        return makeRoomForComfy(o.user.id, ROOM, 'background', { comfyProviderId: providerId, job: `the skill ${row.name}`, signal })
          .then(() => (talkActive() ? undefined : gpuFreerFor(o.user)(provider.hostKey, providerId)))
          .catch(() => {});
      };
      await room();
      const blender = blenderBin();
      const python = PYTHON();
      const before = new Map(files(out, () => false).map((f) => [f, statSync(join(out, f)).mtimeMs]));
      const said: string[] = [];
      let ask = undefined as { id: string; question: string } | undefined;
      const threads = String(Math.max(2, Math.min(8, Math.floor(availableParallelism() / 4))));
      const r = await child(python, ['-B', join(src, program), ...argv], {
        cwd: out,
        env: {
          PATH: process.env.PATH, HOME: join(home, 'home'), TMPDIR: join(home, 'home'), PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1', OMP_NUM_THREADS: threads, OPENBLAS_NUM_THREADS: threads,
          ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }),
          ...(provider && { COMFY: baseUrlOf(providerId!), COMFY_CLIENT: comfyClient('hivemind-skill') }),
          ...(blender && { BLENDER: blender }),
          ...(o.lookAt && { EYES: eyes }),
          ...(o.now !== undefined && { ASKS: '1' }),
          ...(agreed && { AGREED: agreed }),
        },
        signal,
        ms: RUN_MS,
        ...(user && { user }),
        line: (l) => {
          if (o.lookAt && l.startsWith('EYES ')) {
            o.onEvent?.({ type: 'status', text: 'The skill looks at its pictures' });
            void answerEyes(l, home, eyes, o.lookAt, signal).catch(() => {});
            return;
          }
          if (l.startsWith('ASK ')) {
            try {
              const q = JSON.parse(l.slice(4)) as { id?: unknown; question?: unknown };
              if (q.id && q.question) ask = { id: String(q.id), question: String(q.question).slice(0, 2000) };
            } catch {
              /* not a question */
            }
            return;
          }
          const line = l.trim().replaceAll(`${out}/`, '').replaceAll(out, 'OUT').slice(0, 300);
          if (!line) return;
          said.push(line);
          if (said.length > 60) said.shift();
          o.onEvent?.({ type: 'status', text: line.slice(0, 120) });
          // The program waits for the card, never pushes anything off: HiveMind knows what may go.
          if (/room on the card/i.test(line)) void room();
        },
      }).finally(() => (provider ? freeComfy(providerId!).catch(() => {}) : undefined));
      if (signal.aborted) throw Object.assign(new Error('Stopped'), { name: 'AbortError' });

      // What the user gets: everything new outside the work folder, and the pictures the program says to look at.
      const look = said.flatMap((l) => (/look at/i.test(l) ? wordsOf(l).filter((w) => PICTURE.test(w)) : [])).map((w) => w.replace(/^OUT\//, ''));
      const fresh = files(out, () => false).filter((f) => before.get(f) !== statSync(join(out, f)).mtimeMs && (!f.startsWith('work/') || look.includes(f)));
      const kit = fileKit(o);
      const shots: string[] = [];
      const made = fresh.map((f) => {
        const s = kit.save(basename(f), readFileSync(join(out, f)));
        if (PICTURE.test(f)) shots.push(s.rel);
        return s.said;
      });
      if (ask && !r.code) {
        writeFileSync(askFile, JSON.stringify({ id: ask.id, now: turn }));
        waits();
        return {
          nothing: true,
          text: `${said.length ? `It said:\n${said.slice(-25).join('\n')}\n\n` : ''}The program asks the user:\n${ask.question}\n\nThe user sees this question${shots.length ? ', the picture' : ''} and the buttons. Stop now and wait for the answer. After a yes: give the next step, with user_agreed. Otherwise: this step again with --again, and what must be different in --text.`,
          event: { type: 'ask' as const, question: `${shots.map((s) => `![${basename(s)}](${fileLink(s)})`).join('\n\n')}\n\n${ask.question}`.trim(), buttons: [YES_STEP, 'No, something must be different'] },
          ...(shots.length && { shots: shots.slice(0, 8) }),
        };
      }
      const why = r.code ? r.err.trim().split('\n').slice(-3).join(' ').slice(-500) || `it stopped with code ${r.code}` : '';
      return {
        ...(r.code !== 0 && { failed: true }),
        text: [
          r.late ? 'It did not finish in four hours. Run the same command again: it goes on where it was.' : why ? `The program stopped: ${why}\nSay this to the user. Running the same command again goes on where it was.` : 'This step is ready.',
          said.length ? `It said:\n${said.slice(-25).join('\n')}` : '',
          made.length ? `${made.join('\n')}\nGive the user the links.` : '',
          shots.length ? `Before the next step, look at each of these yourself with look_at, with exactly this path and no picture number (a number is the user's own picture), and say honestly what is not right: ${shots.map((s) => `path "${s}"`).join(', ')}.` : '',
        ].filter(Boolean).join('\n\n'),
        ...(shots.length && { shots: shots.slice(0, 8) }),
      };
    },
  );
  // Attached to this chat: offered at once.
  const names = new Set((o.attached ?? []).map((n) => n.toLowerCase()));
  if (names.size && rows().some((r) => names.has(r.name.toLowerCase()) && hasPrograms(skillFileData(r.id).keys()))) tool.later = false;
  return [tool];
}
