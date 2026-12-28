// R295: the AI's web browser, live in the chat: the page it is on, a dot where it clicks, and what it does. "Take over"
// gives the owner the mouse and keyboard (to log in); what is typed goes only to that page, never to the AI.
import type { ChatEvent } from '@hivemind/shared';
import { type KeyboardEvent, type MouseEvent, useEffect, useRef, useState } from 'react';
import { api } from '../api';

interface Step {
  at: number;
  page: number;
  host: string;
  text: string;
  x?: number;
  y?: number;
}
interface Look {
  pages: { n: number; host: string; title: string }[];
  page?: number;
  url?: string;
  owner?: { asked: boolean; why?: string };
  canTake: boolean;
  steps: Step[];
  frame?: string;
  no: number;
}
type Input = { k: 'click'; x: number; y: number } | { k: 'wheel'; x: number; y: number; dy: number } | { k: 'text'; text: string } | { k: 'key'; key: string } | { k: 'back' };

const BTN = 'flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md border border-[#30363d] bg-[#161b22] px-3 text-sm text-slate-100 hover:bg-[#21262d] disabled:opacity-50';
const KEY = 'hm.web.live';
/** Always one character in the hidden field, so a phone's backspace is noticed too. */
const HOLD = '\u200b';
const KEYS = new Set(['Enter', 'Tab', 'Escape', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);

/** The browser of these events, when there is something to see: while the answer runs, or when the page is the user's. */
export function webOf(events: readonly ChatEvent[], live: boolean, newest: boolean) {
  const all = events.filter((e) => e.type === 'web');
  // Handed over once in this answer: it stays the user's until they write back, whatever the AI tried after it.
  const e = all.find((x) => x.yours) ?? all.at(-1);
  return e && (live || (newest && e.yours)) ? e : undefined;
}

export function WebLive({ events, live, newest }: { events: readonly ChatEvent[]; live: boolean; newest: boolean }) {
  const w = webOf(events, live, newest);
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(KEY) !== '0';
    } catch {
      return true;
    }
  });
  if (!w) return null;
  const set = (v: boolean) => {
    setOpen(v);
    try {
      localStorage.setItem(KEY, v ? '1' : '0');
    } catch {
      /* not remembered then */
    }
  };
  // A page that waits for the user is always shown.
  if (!open && !w.yours)
    return (
      <button className="min-h-11 rounded-md border border-emerald-500/50 bg-emerald-500/15 px-3 py-2 text-sm text-emerald-100 hover:bg-emerald-500/30" onClick={() => set(true)}>
        ▶ Watch the website live
      </button>
    );
  return <WebPlayer chat={w.chat} yours={!!w.yours} onClose={w.yours ? undefined : () => set(false)} />;
}

export function WebPlayer({ chat, yours, onClose }: { chat: string; yours: boolean; onClose?: () => void }) {
  const base = `/api/chats/${encodeURIComponent(chat)}/web`;
  const [look, setLook] = useState<Look>();
  const [frame, setFrame] = useState('');
  const [gone, setGone] = useState(false);
  const [error, setError] = useState('');
  const [big, setBig] = useState(false);
  const [list, setList] = useState(false);
  const [page, setPage] = useState<number>();
  const field = useRef<HTMLInputElement>(null);
  const queue = useRef<Input[]>([]);
  const sending = useRef(false);

  useEffect(() => {
    let over = false;
    let timer = 0;
    let after = 0;
    let misses = 0;
    let step = 0;
    const next = async () => {
      let wait = 60;
      if (document.hidden) wait = 1000;
      else
        try {
          const r = await api<Look>(`${base}?after=${after}&step=${step}${page ? `&page=${page}` : ''}`, { quiet: true });
          if (over) return;
          misses = 0;
          setGone(false);
          if (r.frame) {
            after = r.no;
            setFrame(`data:image/jpeg;base64,${r.frame}`);
          }
          step = r.steps.at(-1)?.at ?? step;
          setLook(r);
        } catch {
          if (over) return;
          // It is still starting, or closed after a while without use.
          wait = Math.min(15_000, 700 * ++misses);
          if (misses > 4) {
            setGone(true);
            setFrame('');
            setLook(undefined);
            after = 0;
          }
        }
      timer = window.setTimeout(() => void next(), wait);
    };
    void next();
    return () => {
      over = true;
      clearTimeout(timer);
    };
  }, [base, page]);

  const mine = !!look?.owner;
  const send = (e: Input) => {
    const q = queue.current;
    const last = q.at(-1);
    if (e.k === 'text' && last?.k === 'text') last.text += e.text;
    else if (e.k === 'wheel' && last?.k === 'wheel') last.dy += e.dy;
    else q.push(e);
    void flush();
  };
  const flush = async () => {
    if (sending.current) return;
    sending.current = true;
    try {
      while (queue.current.length) {
        const list = queue.current.splice(0, 50);
        await api(`${base}/input`, { body: { page: look?.page, events: list }, quiet: true });
        setError('');
      }
    } catch (e) {
      queue.current = [];
      setError((e as Error).message);
    } finally {
      sending.current = false;
    }
  };
  const control = async (on: boolean) => {
    try {
      await api(`${base}/control`, { body: { on }, quiet: true });
      setError('');
      setLook((l) => l && { ...l, owner: on ? { asked: false } : undefined });
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const spot = (e: { clientX: number; clientY: number; currentTarget: Element }) => {
    const b = e.currentTarget.getBoundingClientRect();
    return { x: (e.clientX - b.left) / b.width, y: (e.clientY - b.top) / b.height };
  };
  // The wheel turns the website, not the chat around it.
  const view = useRef<HTMLDivElement>(null);
  const roll = useRef<(e: WheelEvent) => void>(() => {});
  roll.current = (e) => {
    if (!mine || !(e.target instanceof HTMLImageElement)) return;
    e.preventDefault();
    send({ k: 'wheel', ...spot({ clientX: e.clientX, clientY: e.clientY, currentTarget: e.target }), dy: e.deltaY });
  };
  useEffect(() => {
    const el = view.current;
    const on = (e: WheelEvent) => roll.current(e);
    el?.addEventListener('wheel', on, { passive: false });
    return () => el?.removeEventListener('wheel', on);
  }, []);
  const click = (e: MouseEvent) => {
    if (!mine) return;
    send({ k: 'click', ...spot(e) });
    field.current?.focus({ preventScroll: true });
  };
  const key = (e: KeyboardEvent<HTMLInputElement>) => {
    const name = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a' ? 'Control+a' : e.shiftKey && e.key === 'Tab' ? 'Shift+Tab' : KEYS.has(e.key) ? e.key : '';
    if (!name) return;
    e.preventDefault();
    send({ k: 'key', key: name });
  };
  const typed = (v: string, how: string | undefined) => {
    // Only what is really typed or pasted: a password manager that fills in this field must never send its password to the website.
    if (!how?.startsWith('insert') && !how?.startsWith('delete')) return void (field.current && (field.current.value = HOLD));
    if (how === 'insertReplacementText') return void (field.current && (field.current.value = HOLD));
    const text = v.replaceAll(HOLD, '');
    if (text) send({ k: 'text', text });
    else if (!v.includes(HOLD)) send({ k: 'key', key: 'Backspace' });
    if (field.current) field.current.value = HOLD;
  };
  const steps = look?.steps ?? [];
  const last = steps.at(-1);
  const dot = !mine && last?.x !== undefined && last.page === look?.page ? last : undefined;
  const host = look?.pages.find((p) => p.n === look.page)?.host;
  return (
    <div className={`space-y-2 rounded-lg border bg-[#0d1117] p-2 ${mine ? 'border-amber-400/70' : 'border-[#30363d]'}`} data-testid="web-live">
      <div className="flex flex-wrap items-center gap-2">
        {mine ? (
          <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[11px] font-semibold text-amber-200">YOUR TURN</span>
        ) : (
          <span className="flex items-center gap-1 rounded bg-red-500/20 px-1.5 py-0.5 text-[11px] font-semibold text-red-300">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-400" /> LIVE
          </span>
        )}
        <span className="min-w-0 flex-1 basis-32 truncate text-sm text-slate-200" title={look?.url}>
          🌐 {host ?? 'Web browser'}
        </span>
        {/* A page that was handed over goes back with the button under the question. */}
        {look?.canTake && !(yours && mine) && (
          <button className={BTN} onClick={() => void control(!mine)} data-testid="web-take">
            {mine ? 'Give it back' : '🖱 Take over'}
          </button>
        )}
        <button className={BTN} onClick={() => setBig(!big)} aria-pressed={big} aria-label={big ? 'Smaller' : 'Larger'} title={big ? 'Smaller' : 'Larger'}>
          {big ? '⤡' : '⤢'}
        </button>
        <button className={BTN} onClick={() => setList(!list)} aria-expanded={list}>
          Steps
        </button>
        {onClose && (
          <button className={BTN} onClick={onClose} aria-label="Close the live website">
            ✕
          </button>
        )}
      </div>
      {mine && (
        <div className="text-sm text-amber-100">
          {look?.owner?.why ? `${look.owner.why} ` : ''}Click and type in the page yourself. Only this website gets what you type, the AI does not see your password.
          {yours ? ' Then press the button below.' : ' The AI waits until you give it back.'}
        </div>
      )}
      {(look?.pages.length ?? 0) > 1 && (
        <div className="flex gap-1.5 overflow-x-auto" role="group" aria-label="Open pages">
          {look!.pages.map((p) => (
            <button key={p.n} className={`min-h-11 shrink-0 rounded border px-3 text-xs ${p.n === look!.page ? 'border-indigo-400 text-indigo-100' : 'border-[#30363d] text-slate-300 hover:bg-[#21262d]'}`} title={p.title} onClick={() => setPage(p.n === page ? undefined : p.n)}>
              {p.n}. {p.host}
              {p.n === page ? ' 📌' : ''}
            </button>
          ))}
        </div>
      )}
      <div ref={view} className="relative overflow-auto rounded-md border border-[#30363d] bg-black">
        <div className={`relative ${big ? 'w-[1280px] max-w-none' : 'w-full'}`}>
          {frame ? (
            <img
              src={frame}
              alt={`The website ${host ?? ''} as the AI sees it`}
              draggable={false}
              className={`block aspect-[1280/800] w-full select-none ${mine ? 'cursor-pointer' : ''}`}
              onClick={click}
            />
          ) : (
            <div className="flex aspect-[1280/800] w-full items-center justify-center p-3 text-center text-sm text-slate-400">{gone ? 'The browser of this chat is closed.' : 'Opening the website…'}</div>
          )}
          {dot && (
            <span key={dot.at} className="pointer-events-none absolute -ml-3 -mt-3 h-6 w-6" style={{ left: `${dot.x! * 100}%`, top: `${dot.y! * 100}%` }} data-testid="web-dot">
              <span className="absolute inset-0 animate-ping rounded-full bg-amber-400/60 motion-reduce:animate-none" />
              <span className="absolute inset-1.5 rounded-full border-2 border-black bg-amber-300" />
            </span>
          )}
        </div>
      </div>
      {mine && (
        <div className="flex flex-wrap gap-1.5">
          {/* What the keyboard goes into: a password field, so that nothing typed is shown or suggested here. */}
          <input ref={field} type="password" autoComplete="one-time-code" defaultValue={HOLD} aria-label="Type in the website" className="min-h-11 w-28 min-w-0 flex-1 rounded-md border border-[#30363d] bg-[#0d1117] px-3 text-base text-transparent caret-amber-300 focus:border-amber-300" onKeyDown={key} onFocus={(e) => e.currentTarget.setSelectionRange(1, 1)} onInput={(e) => typed(e.currentTarget.value, (e.nativeEvent as InputEvent).inputType)} />
          <button className={BTN} onClick={() => send({ k: 'key', key: 'Enter' })}>
            Enter
          </button>
          <button className={BTN} aria-label="Scroll the website up" onClick={() => send({ k: 'wheel', x: 0.5, y: 0.5, dy: -500 })}>
            ▲
          </button>
          <button className={BTN} aria-label="Scroll the website down" onClick={() => send({ k: 'wheel', x: 0.5, y: 0.5, dy: 500 })}>
            ▼
          </button>
          <button className={BTN} aria-label="Go back one page" onClick={() => send({ k: 'back' })}>
            ←
          </button>
        </div>
      )}
      {error && <div className="text-xs text-red-300">✕ {error}</div>}
      {!list && last && (
        <div className="truncate text-xs text-slate-300" data-testid="web-step">
          <span className="text-slate-500">{last.host} · </span>
          {last.text}
        </div>
      )}
      {list && (
        <ol className="max-h-48 space-y-0.5 overflow-y-auto text-xs text-slate-300">
          {steps.map((s, i) => (
            <li key={`${s.at}-${i}`} className="break-words">
              <span className="tabular-nums text-slate-500">
                {new Date(s.at).toLocaleTimeString()} · {s.host} ·{' '}
              </span>
              {s.text}
            </li>
          ))}
          {!steps.length && <li className="text-slate-500">Nothing yet</li>}
        </ol>
      )}
    </div>
  );
}
