import type { ChatEvent, ChatLevel, ChatMode, ChatStats, PictureGallery, PictureVerdictEvent, RecalledMemory, TurnEnding, TurnTiming } from '@hivemind/shared';
import { CHAT_MODES, fmtDuration, pictureGallery, ratingOf, tidyMarkdown } from '@hivemind/shared';
import { ReferencesCard } from './ReferencesCard';
import { GalleryCard, type OnVote, type Votes } from './GalleryCard';
import { SkillCard } from './SkillCard';
import { RateAnswer, type OnRate } from './RateAnswer';
import { useRef, useState } from 'react';
import { bubbleOf, useEnterOnce } from '../components/enterOnce';
import { Working } from '../components/Motion';
import { AnswerView, fileIcon, fileUrl, rawFile } from '../components/AnswerView';
import { TimingSummary, useNow } from './Timing';
import { LinkText } from '../components/LinkText';
import { GpuTurnCard, PlaceTag } from './GpuAlert';
import { isLegacyGpuLine, turnGpu } from './gpuNotice';
import { Build3dLive } from './Build3dLive';
import { WebLive } from './WebLive';
import { MadePage } from './MadePage';
import { Model3dCard } from './Model3dCard';
import { VaultCard } from './VaultCard';
import { turnModels } from './model3d';
import { writingStep } from './LiveStream';
import { toolKey } from './live';
import { WorkCard, type CardNotice } from './WorkCard';
import { ReadAloud } from './talk/ReadAloud';

/** Collapses a turn's event stream into what the page shows. */
interface Shaped {
  model?: { model: string; level: ChatLevel; reason: string; mode?: ChatMode };
  status?: string;
  thinking: string;
  text: string;
  chips: { key: string; kind: 'tool' | 'workflow' | 'job'; label: string; status: string; detail?: string; link?: string; start?: number; end?: number; /** R164: what it was asked (plain words). */ asked?: string; /** R175: browser screenshots (file paths). */ shots?: string[]; /** R297: it only answered, nothing was made. */ nothing?: boolean }[];
  notices: { kind: 'loop' | 'verify' | 'redo' | 'watch' | 'supervisor'; text: string; ok?: boolean; ev?: ChatEvent }[];
  /** The newest verdict of each picture, by its path. */
  verdicts: Map<string, PictureVerdictEvent>;
  timing?: TurnTiming;
  statusAt?: number;
  images: { path: string; name: string; prompt?: string }[];
  /** What the agent told the user while working (plan, progress), in order. */
  says: string[];
  ask?: { question: string; buttons: string[] };
  /** R179: vault cards (a secret to type, a login to allow, a host key, a command to confirm, a password to move). */
  vault: Extract<ChatEvent, { type: 'vault' }>['card'][];
  /** R199: found reference pictures, to tick the right ones. */
  references?: { subject: string; paths: string[]; from?: string[]; own?: number[] }[];
  stats?: ChatStats;
  /** R86: how the turn ended (typed, with the reason). */
  ending?: TurnEnding;
  error?: string;
  /** R80: "Done check: ✓ 4/4 pictures, ✓ checked" — the plan compared with what the tools really did. */
  doneCheck?: string;
  /** R50: a gallery card sent as such ("list the pictures you made"). */
  gallery?: PictureGallery;
  /** R51: the short closing, shown after the gallery. */
  closing?: string;
  /** R69: the memories code put into this turn's context. */
  memories?: RecalledMemory[];
  /** R127: skills drafted in this answer (card with Save). */
  skills: { id: string; name: string; isNew: boolean }[];
  /** R127: files made for the user, with a Download button whatever the model wrote about them. */
  files: { path: string; name: string }[];
  done: boolean;
}

/**
 * R50: the per-picture lines answers before v1.0.88 had ("**Pictures** (checked …):" and "- Picture 3 — 72%, ✕ wrong …")
 * — the gallery card shows them now, so they are not shown twice.
 */
export function dropPictureLines(text: string): string {
  return text
    .replace(/^\*\*Pictures\*\* \(checked against the references[^\n]*\n(?:- Picture \d+ — [^\n]*(?:\n|$))*/m, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The text without the closing at its end (the closing is shown after the gallery). */
export function withoutClosing(text: string, closing: string | undefined): string {
  if (!closing) return text;
  const t = text.trimEnd();
  return t.endsWith(closing.trim()) ? t.slice(0, t.length - closing.trim().length).trimEnd() : text;
}

export function shape(events: ChatEvent[]): Shaped {
  const s: Shaped = { thinking: '', text: '', chips: [], notices: [], images: [], says: [], verdicts: new Map(), skills: [], files: [], vault: [], done: false };
  const chipAt = (key: string) => s.chips.find((c) => c.key === key);
  for (const ev of events) {
    switch (ev.type) {
      case 'token':
        s.text += ev.text;
        break;
      case 'thinking':
        s.thinking += ev.text;
        break;
      case 'status':
        s.status = ev.text;
        s.statusAt = ev.at;
        break;
      case 'model':
        s.model = { model: ev.model, level: ev.level, reason: ev.reason, ...(ev.mode && { mode: ev.mode }) };
        break;
      case 'redo':
        // The answer so far broke a rule and is written again: start the text over.
        s.text = '';
        s.thinking = '';
        // An empty note: what came so far was the model thinking out loud (moved to Thinking), not a real redo.
        if (ev.note) s.notices.push({ kind: 'redo', text: ev.note });
        break;
      case 'tool': {
        const made = ev.status === 'done' ? rawFile(ev.link) : undefined;
        if (made) s.files = [...s.files.filter((f) => f.path !== made.path), made];
        // Every call has its own row: a call that starts while there is one with this name is the next one; an end
        // belongs to the oldest one still running.
        const same = s.chips.filter((x) => x.kind === 'tool' && x.label === ev.name);
        const key = toolKey(ev.name, same.length + 1);
        const c = ev.status === 'start' ? undefined : (same.find((x) => x.status === 'start') ?? same.at(-1));
        const start = ev.status === 'start' ? ev.at : (ev.startedAt ?? c?.start);
        const end = ev.status === 'start' ? undefined : (ev.endedAt ?? ev.at);
        if (c) ((c.status = ev.status), (c.detail = ev.detail ?? c.detail), (c.link = ev.link ?? c.link), (c.start = start), (c.end = end), (c.asked = ev.asked ?? c.asked), (c.shots = ev.shots ?? c.shots), (c.nothing = ev.nothing));
        else s.chips.push({ key, kind: 'tool', label: ev.name, status: ev.status, detail: ev.detail, ...(ev.link && { link: ev.link }), ...(ev.asked && { asked: ev.asked }), ...(ev.shots && { shots: ev.shots }), ...(ev.nothing && { nothing: true }), start, end });
        break;
      }
      case 'workflow': {
        const key = `wf:${ev.id}`;
        const c = chipAt(key);
        if (c) c.status = ev.status;
        else s.chips.push({ key, kind: 'workflow', label: ev.name, status: ev.status });
        break;
      }
      case 'job': {
        const key = `job:${ev.id}`;
        const c = chipAt(key);
        // R164: a job of a turn split into parts ("Job 2: …") is no picture job.
        const label = /^Job \d+: /.test(ev.name) ? `🔀 ${ev.name}` : `🖼 ${ev.name} (background)`;
        const end = ev.status === 'running' ? undefined : (ev.endedAt ?? ev.at);
        if (c) ((c.status = ev.status), (c.detail = ev.detail ?? c.detail), (c.start = ev.startedAt !== undefined && end ? ev.startedAt : (c.start ?? ev.at)), (c.end = end));
        else s.chips.push({ key, kind: 'job', label, status: ev.status, detail: ev.detail, start: ev.at, end });
        break;
      }
      case 'watch':
        // R154: the old R152 GPU line is shown as the warning card (turnGpu), not a second time here.
        if (!isLegacyGpuLine(ev)) s.notices.push({ kind: 'watch', text: ev.note, ok: ev.level === 'info', ev });
        break;
      case 'verdict':
        if (ev.path) s.verdicts.set(ev.path, ev);
        break;
      case 'timing':
        s.timing = ev.timing;
        break;
      case 'say':
        // The plan and the tool rows are in the work card: not said a second time under it.
        if (!isLegacyGpuLine(ev) && !ev.of) s.says.push(ev.text);
        break;
      case 'image':
        s.images.push({ path: ev.path, name: ev.name, prompt: ev.prompt });
        break;
      case 'gallery':
        s.gallery = ev.gallery;
        break;
      case 'references':
        s.references = [...(s.references ?? []).filter((r) => r.subject !== ev.subject), { subject: ev.subject, paths: ev.paths, ...(ev.from && { from: ev.from }), ...(ev.own && { own: ev.own }) }];
        break;
      case 'skill':
        // A newer draft of the same skill in this answer takes the place of the first.
        s.skills = [...s.skills.filter((x) => x.name !== ev.name), { id: ev.id, name: ev.name, isNew: ev.isNew }];
        break;
      case 'closing':
        s.closing = ev.text;
        break;
      case 'memories':
        s.memories = [...(s.memories ?? []), ...ev.items];
        break;
      case 'ask':
        s.ask = { question: ev.question, buttons: ev.buttons };
        break;
      case 'vault':
        if (!s.vault.some((c) => c.id === ev.card.id)) s.vault.push(ev.card);
        break;
      case 'loop':
        s.notices.push({ kind: 'loop', text: ev.note });
        break;
      case 'verify':
        s.notices.push({ kind: 'verify', text: ev.note, ok: ev.ok });
        break;
      case 'supervisor':
        s.notices.push({ kind: 'supervisor', text: ev.note, ok: ev.ok });
        break;
      case 'stats':
        s.stats = ev.stats;
        break;
      case 'done': {
        s.done = true;
        const m = ev.message;
        // The saved text is the clean final answer (notes a model repeated are stripped): it wins over the streamed words.
        if (m.text.trim() || !s.text.trim()) s.text = m.text;
        if (m.meta?.buttons?.length && !s.ask) s.ask = { question: '', buttons: m.meta.buttons };
        if (m.meta?.model && !s.model) s.model = { model: m.meta.model, level: m.meta.level ?? 'normal', reason: '' };
        if (m.meta?.stats && !s.stats) s.stats = m.meta.stats;
        if (m.meta?.ending) s.ending = m.meta.ending;
        if (m.meta?.error && !s.error) s.error = m.meta.error;
        if (m.meta?.doneCheck) s.doneCheck = m.meta.doneCheck;
        if (!s.images.length && m.images?.length) s.images = m.images.map((p) => ({ path: p, name: p.split('/').pop() ?? p }));
        break;
      }
      case 'error':
        s.error = ev.message;
        break;
    }
  }
  s.text = withoutClosing(s.text, s.closing);
  if (s.images.length || s.gallery) s.text = dropPictureLines(s.text);
  s.text = tidyMarkdown(s.text, { closeFences: s.done }); // R155: a block still streaming stays open (no colours yet)
  return s;
}

/** The gallery of a turn: the card it sent, else built from its picture events (old answers: from the saved paths). */
export function turnGallery(events: ChatEvent[], s: Pick<Shaped, 'gallery' | 'images'>): PictureGallery | undefined {
  if (s.gallery) return s.gallery;
  if (!s.images.length) return undefined;
  const known = new Set(events.flatMap((e) => (e.type === 'image' ? [e.path] : [])));
  const extra: ChatEvent[] = s.images.filter((im) => !known.has(im.path)).map((im) => ({ type: 'image', path: im.path, name: im.name }));
  return pictureGallery([...events, ...extra]);
}

/** P8: the whole model name (without the provider); the pill wraps it to 2 lines and a tap shows all of it. */
const shortModel = (m: string) => m.split('/').slice(1).join('/') || m;

function Thinking({ text, live }: { text: string; live?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-md border border-[#30363d] bg-[#0d1117]/60 text-xs">
      <button className="w-full px-2 py-1 text-left text-slate-400 hover:text-slate-200" onClick={() => setOpen((o) => !o)}>
        {open ? '▾' : '▸'} Thinking{live ? '…' : ''} <span className="text-slate-600">({text.length} chars)</span>
        {live && <span className="hm-orb ml-1.5 align-middle" aria-hidden />}
      </button>
      {open && <pre className="max-h-64 overflow-auto whitespace-pre-wrap px-2 pb-2 text-slate-400">{text}</pre>}
    </div>
  );
}

const MEMORY_SOURCE: Record<RecalledMemory['source'], string> = { fact: 'Memory', archive: 'Archived chat', chat: 'Earlier chat' };

/** R69: "🧠 used 3 memories" under the answer; opens to which ones (where from, the date, the text the model saw). */
export function MemoriesLine({ items, inChat = true }: { items: RecalledMemory[]; inChat?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="text-xs text-slate-500" data-testid="turn-memories">
      <button className="rounded px-1 py-0.5 hover:bg-[#21262d] hover:text-slate-300" onClick={() => setOpen(!open)} aria-expanded={open} title="The memories HiveMind put into this answer">
        🧠 used {items.length} {items.length === 1 ? 'memory' : 'memories'} {open ? '▾' : '▸'}
      </button>
      {open && (
        <ul className="mt-1 space-y-1.5 border-l border-[#30363d] pl-2">
          {items.map((m, i) => (
            <li key={`${i}-${m.title}`} className="min-w-0">
              <div className="flex flex-wrap items-baseline gap-x-1.5">
                <span className="text-slate-400">{m.why === 'pictures' ? 'Picture preferences' : MEMORY_SOURCE[m.source]}</span>
                {m.link ? (
                  <a
                    className="break-words text-indigo-300 hover:underline"
                    href={m.link}
                    onClick={(e) => {
                      // An earlier chat opens right here in the chat page (no reload).
                      const id = m.source === 'chat' ? new URLSearchParams(m.link!.split('?')[1] ?? '').get('chat') : null;
                      if (!id || !inChat) return;
                      e.preventDefault();
                      window.dispatchEvent(new CustomEvent('hm:open-chat', { detail: { id } }));
                    }}
                  >
                    {m.title}
                  </a>
                ) : (
                  <span className="break-words text-slate-300">{m.title}</span>
                )}
                <span>{m.date}</span>
                {m.space === 'unlocked' && <span title="From the unlocked space">🔓</span>}
                {m.why === 'meaning' && <span title="Found by meaning, not by the same words">≈</span>}
              </div>
              <div className="line-clamp-3 whitespace-pre-wrap break-words text-slate-500">{m.text}</div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const ENDING_LOOK: Record<TurnEnding['kind'], { icon: string; label: string; cls: string }> = {
  done: { icon: '✓', label: 'Done', cls: 'text-emerald-400/80' },
  needs_user: { icon: '?', label: 'Needs you', cls: 'text-sky-400' },
  stuck: { icon: '⚠', label: 'Stuck', cls: 'text-amber-400' },
  budget: { icon: '⏱', label: 'Out of steps', cls: 'text-amber-400' },
  stopped: { icon: '■', label: 'Stopped', cls: 'text-slate-400' },
  error: { icon: '✕', label: 'Error', cls: 'text-red-400' },
};

/** R86: the typed ending of a turn under its answer: done / needs you / stuck / out of steps / stopped / error. */
/** R301 F: "Qwen4 for this hard 3D model: 1 of 2 hard jobs right, 35 tokens/s": which model does which work, and why. */
export function PickLines({ events }: { events: ChatEvent[] }) {
  const lines = events.flatMap((e) => (e.type === 'watch' && e.pick ? [e.note] : []));
  if (!lines.length) return null;
  return (
    <ul className="min-w-0 text-[11px] text-slate-400" data-testid="picks">
      {lines.map((l, i) => (
        <li key={i} className="min-w-0 [overflow-wrap:anywhere]">
          {l}
        </li>
      ))}
    </ul>
  );
}

export function EndingLine({ ending }: { ending: TurnEnding }) {
  const look = ENDING_LOOK[ending.kind] ?? ENDING_LOOK.done;
  return (
    <span className={`min-w-0 max-w-full break-words text-[11px] ${look.cls}`} title={ending.reason} data-ending={ending.kind}>
      {look.icon} {look.label}
      {ending.kind !== 'done' || ending.reason !== 'answered' ? <span className="text-slate-500"> — {ending.reason}</span> : null}
    </span>
  );
}

export function StatsLine({ stats }: { stats: ChatStats }) {
  return (
    <span className="text-[11px] text-slate-500" title={stats.model}>
      {stats.outputTokens} tokens
      {stats.inputTokens !== undefined && ` · ${stats.inputTokens} in`}
      {` · ${stats.seconds}s`}
      {stats.tokensPerSecond !== undefined && ` · ${stats.tokensPerSecond} tok/s`}
      {stats.firstTokenSeconds !== undefined && ` · first token ${stats.firstTokenSeconds}s`}
    </span>
  );
}

/** Older answers saved buttons as objects ({label: "…"}): show their text, never "[object Object]". */
const buttonLabel = (b: unknown): string => {
  if (typeof b === 'string') return b;
  if (b && typeof b === 'object') {
    const o = b as Record<string, unknown>;
    const v = ['label', 'text', 'title', 'name', 'value'].map((k) => o[k]).find((x) => typeof x === 'string') ?? Object.values(o).find((x) => typeof x === 'string');
    return typeof v === 'string' ? v : '';
  }
  return b == null ? '' : String(b);
};

/** One assistant turn: model, live status, thinking, chips, notices, the answer, pictures, ask buttons, stats, actions. */
export function TurnView({
  events,
  live,
  onAnswer,
  onRetry,
  onContinue,
  onOpenImage,
  votes,
  onVote,
  onRate,
  own,
  newest,
  speakVoice,
}: {
  events: ChatEvent[];
  /** R184: the voice 🔊 Read aloud uses (HiveBot chats: the character's own); undefined = the chat's chosen voice. */
  speakVoice?: string;
  /** R73: the chat's 👍/👎 per picture, and how to give one. */
  votes?: Votes;
  onVote?: OnVote;
  /** R126: rates the answer; only given for the newest one. */
  onRate?: OnRate;
  /** The owner's own chat page (not a shared link): file and skill cards work. */
  own?: boolean;
  /** R295: the last answer of the chat, with nothing running after it. */
  newest?: boolean;
  live?: boolean;
  onAnswer?: (answer: string) => void;
  onRetry?: () => void;
  /** Set when this answer stopped before it was finished: picks it up without redoing what is done. */
  onContinue?: () => void;
  onOpenImage?: (path: string) => void;
}) {
  const s = shape(events);
  const gpuEv = turnGpu(events);
  const gallery = turnGallery(events, s);
  const models = turnModels(events);
  // Live: every second (running timers); an older turn only for its "2 min ago".
  const now = useNow(live ? 1000 : events.some((e) => e.at !== undefined) ? 30_000 : false);
  // R164: a file still being typed for a tool call is a running step of its own (its code opens like any step's).
  const typing = live ? writingStep(events) : undefined;
  const chips = typing ? [...s.chips, typing] : s.chips;
  const [copied, setCopied] = useState(false);
  const [showPrompts, setShowPrompts] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [fullModel, setFullModel] = useState(false);
  // R198: a turn slides in once when it arrives (its chat bubble, when it has one); never again on a re-render.
  const root = useRef<HTMLDivElement>(null);
  useEnterOnce(root, 'turn', bubbleOf);
  const copy = () => {
    void navigator.clipboard?.writeText([s.text, s.closing].filter(Boolean).join('\n\n')).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };
  return (
    <div ref={root} className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {s.model && (
          <span
            className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-2xl border border-[#30363d] bg-[#0d1117] px-2 py-0.5 text-xs text-slate-300"
            title={`${s.model.model}\n${s.model.reason}`}
            onClick={() => setFullModel((v) => !v)}
          >
            <span className="shrink-0 text-indigo-300">◆</span> <span className={`min-w-0 break-all ${fullModel ? '' : 'line-clamp-2'}`}>{shortModel(s.model.model)}</span>
            {/* The mode you picked (Ultra = the hard-level model plus helpers), with the model level it uses. */}
            <span className="shrink-0 text-slate-500">· {s.model.mode && s.model.mode !== 'normal' ? `${CHAT_MODES.find((m) => m.id === s.model!.mode)?.label ?? s.model.mode} (${s.model.level} model)` : s.model.level}</span>
          </span>
        )}
        {live && s.model && !s.error && <PlaceTag model={s.model.model} status={s.status} />}
      </div>
      {gpuEv && <GpuTurnCard ev={gpuEv} live={live} />}
      {s.thinking && <Thinking text={s.thinking} live={live && !s.text} />}
      {/* All it does for this answer, once: steps, what it does now and why, tool calls, live text, folded notes. */}
      <PickLines events={events} />
      <WorkCard events={events} rows={chips} notices={s.notices.filter((n): n is CardNotice => n.kind !== 'verify' && !(n.ev?.type === 'watch' && n.ev.pick))} live={live && !s.error} own={own} now={now} />
      {s.notices
        .filter((n) => n.kind === 'verify')
        .map((n, i) => (
          <div key={i} className={`text-xs ${n.ok ? 'text-emerald-300' : 'text-amber-300'}`}>
            {n.ok ? '✓ ' : '⚠ '}
            {n.text}
          </div>
        ))}
      {/* What the agent told the user while working: its plan first, then a line as each part starts or finishes. */}
      {/* R292: Blender at work, step by step. */}
      {live && own && <Build3dLive events={events} />}
      {/* R295: the web browser, live; a page handed to the user stays until they write back. */}
      {own && <WebLive events={events} live={!!live} newest={!!newest} />}
      {s.says.length > 0 && (
        <div className="space-y-0.5 border-l-2 border-indigo-500/40 pl-2 text-sm text-slate-200">
          {s.says.map((t, i) => (
            <div key={i} className="whitespace-pre-wrap">
              <LinkText text={t} />
            </div>
          ))}
        </div>
      )}
      {s.text ? <AnswerView text={s.text} compact live={!!live && !s.done} /> : live && !s.error && <Working />}
      {own && s.files.filter((f) => f.name.endsWith('.page.html')).map((f) => <MadePage key={f.path} path={f.path} />)}
      {own && s.files.length > 0 && (
        <div className="flex flex-wrap gap-2" data-testid="made-files">
          {s.files.map((f) => (
            <a key={f.path} href={fileUrl(f.path, false)} download={f.name} className="flex min-h-11 min-w-0 items-center gap-2 rounded-md border border-[#30363d] bg-[#0d1117] px-3 py-2 text-sm text-slate-100 hover:border-indigo-500" title={`Download ${f.name}`}>
              <span className="min-w-0 break-all">
                {fileIcon(f.name)} {f.name}
              </span>
              <span className="shrink-0 text-indigo-300">⤓ Download</span>
            </a>
          ))}
        </div>
      )}
      {/* R157: 3D models made in this turn (also in stored turns; a share page shows the picture). */}
      {models.map((m) => (
        <Model3dCard key={m.script || `${m.name}-${m.version}`} model={m} own={own} onOpenImage={onOpenImage} />
      ))}
      {s.skills.map((k) => (
        <SkillCard key={k.id} {...k} own={own} />
      ))}
      {s.doneCheck && (
        <div className={`text-xs ${s.doneCheck.includes('✗') ? 'text-amber-500' : 'text-slate-500'}`} data-testid="done-check">
          {s.doneCheck}
        </div>
      )}
      {gallery && (
        <div className="space-y-1.5">
          <GalleryCard gallery={gallery} onOpenImage={onOpenImage} votes={votes} onVote={onVote} />
          {/* The prompt each picture was made from (what was actually sent to the image model). */}
          {s.images.some((im) => im.prompt) && (
            <div className="text-xs">
              <button className="text-slate-500 hover:text-slate-300" onClick={() => setShowPrompts((o) => !o)}>
                {showPrompts ? '▾' : '▸'} Picture prompts ({s.images.filter((im) => im.prompt).length})
              </button>
              {showPrompts && (
                <div className="mt-1 space-y-1">
                  {s.images.map((im, i) =>
                    im.prompt ? (
                      <div key={im.path} className="rounded-md border border-[#30363d] bg-[#0d1117] p-2">
                        <div className="mb-0.5 text-[10px] text-slate-500">Picture {i + 1} · {im.name}</div>
                        <div className="whitespace-pre-wrap text-[11px] text-slate-300">{im.prompt}</div>
                      </div>
                    ) : null,
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {/* R51: the friendly closing comes after the gallery card. */}
      {s.closing && (
        <div className="whitespace-pre-wrap text-sm text-slate-200" data-testid="turn-closing">
          <LinkText text={s.closing} />
        </div>
      )}
      {s.memories && s.memories.length > 0 && <MemoriesLine items={s.memories} />}
      {s.error && (
        <div className="flex flex-wrap items-start gap-2 rounded-md border border-red-800 bg-red-950/40 p-2 text-xs text-red-200">
          {/* The reason wraps above the buttons when it is long (a phone squeezed it to one word per line). */}
          <span className="min-w-[12rem] flex-1">{s.error}</span>
          {onContinue && !live && (
            <button className="shrink-0 rounded border border-emerald-700 px-2 py-0.5 text-emerald-200 hover:bg-emerald-900/40" onClick={onContinue} title="Go on from where it stopped — keeps what is already done">
              ▶ Continue
            </button>
          )}
          {onRetry && !live && (
            <button className="shrink-0 rounded border border-red-700 px-2 py-0.5 hover:bg-red-900/50" onClick={onRetry}>
              ↻ Try again
            </button>
          )}
        </div>
      )}
      {/* R179: only on the owner's own chat page (never on a shared link). */}
      {s.references?.map((r) => <ReferencesCard key={r.subject} set={r} onSay={own ? onAnswer : undefined} onOpen={onOpenImage} />)}
      {own && s.vault.map((c) => <VaultCard key={c.id} card={c} onSay={onAnswer} />)}
      {s.ask && (
        <div className="space-y-1.5">
          {/* The question is usually the answer text too: show it once. */}
          {s.ask.question && s.ask.question.trim() !== s.text.trim() && !s.closing?.includes(s.ask.question.trim()) && <div className="text-sm text-slate-200">{s.ask.question}</div>}
          {/* The options under each other, numbered, full width (long answers stay readable). */}
          <ol className="flex flex-col gap-1.5">
            {s.ask.buttons.map(buttonLabel).filter(Boolean).map((b, i) => (
              <li key={`${i}-${b}`}>
                <button
                  disabled={!onAnswer}
                  onClick={() => (b.endsWith('…') ? setDraft(b.replace(/\s*…$/, ' ')) : onAnswer?.(b))}
                  className="flex w-full items-start gap-2.5 rounded-lg border border-indigo-500/40 bg-indigo-500/10 px-3 py-2 text-left text-sm text-indigo-100 hover:border-indigo-400/70 hover:bg-indigo-500/25 disabled:opacity-50"
                >
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-indigo-500/30 text-xs font-semibold text-indigo-100">{i + 1}</span>
                  <span className="min-w-0 flex-1 break-words">{b}</span>
                </button>
              </li>
            ))}
          </ol>
          {/* "Remake with …": the user writes what should change. */}
          {draft !== null && onAnswer && (
            <form
              className="flex gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                if (draft.trim()) onAnswer(draft.trim());
                setDraft(null);
              }}
            >
              <input autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} className="min-w-0 flex-1 rounded-md border border-[#30363d] bg-[#0d1117] px-2 py-1 text-sm text-slate-200" />
              <button className="rounded-md border border-indigo-500/50 px-2 text-sm text-indigo-100 hover:bg-indigo-500/20">Send</button>
            </form>
          )}
        </div>
      )}
      {s.timing && !live && <TimingSummary timing={s.timing} />}
      {!live && (s.text || s.stats || s.ending) && (
        <div className="flex flex-wrap items-center gap-3 pt-1">
          {s.ending && <EndingLine ending={s.ending} />}
          {s.stats && <StatsLine stats={s.stats} />}
          <span className="ml-auto flex gap-1">
            {s.text && (
              <button className="rounded px-1.5 py-0.5 text-xs text-slate-500 hover:bg-[#21262d] hover:text-slate-200" onClick={copy} title="Copy the answer">
                {copied ? '✓ Copied' : '⧉ Copy'}
              </button>
            )}
            {/* R184: read aloud in pieces (code and tables left out), with the chat's voice; only on own pages. */}
            {own && s.text && <ReadAloud text={[s.text, s.closing].filter(Boolean).join('\n\n')} voiceId={speakVoice} />}
            {onContinue && !s.error && (
              <button className="rounded px-1.5 py-0.5 text-xs text-emerald-400/80 hover:bg-[#21262d] hover:text-emerald-200" onClick={onContinue} title="Go on from where it stopped — keeps what is already done">
                ▶ Continue
              </button>
            )}
            {onRetry && !s.error && (
              <button className="rounded px-1.5 py-0.5 text-xs text-slate-500 hover:bg-[#21262d] hover:text-slate-200" onClick={onRetry} title="Answer this again from scratch">
                ↻ Retry
              </button>
            )}
          </span>
        </div>
      )}
      {/* R126: asked at the end of an answer, not when it asks something itself. */}
      {!live && s.text && !s.ask && <RateAnswer rating={ratingOf(events)} onRate={onRate} canRetry={!!onRetry} />}
    </div>
  );
}
