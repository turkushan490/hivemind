import type { ChatArtifact, ChatEvent, ChatLevel } from '@hivemind/shared';
import { useState } from 'react';
import { AnswerView } from '../components/AnswerView';

/** Collapses a turn's event stream into what the page shows: a model badge, thinking, chips, notices, text and an ask. */
interface Shaped {
  model?: { model: string; level: ChatLevel; reason: string };
  thinking: string;
  text: string;
  /** Tool / workflow / artifact chips, latest status per key. */
  chips: { key: string; kind: 'tool' | 'workflow' | 'artifact'; label: string; status: string; detail?: string; artifact?: ChatArtifact }[];
  notices: { kind: 'loop' | 'verify'; text: string; ok?: boolean }[];
  ask?: { question: string; buttons: string[] };
  verified?: boolean;
  error?: string;
}

function shape(events: ChatEvent[]): Shaped {
  const s: Shaped = { thinking: '', text: '', chips: [], notices: [] };
  const chipAt = (key: string) => s.chips.find((c) => c.key === key);
  for (const ev of events) {
    switch (ev.type) {
      case 'token':
        s.text += ev.text;
        break;
      case 'thinking':
        s.thinking += ev.text;
        break;
      case 'model':
        s.model = { model: ev.model, level: ev.level, reason: ev.reason };
        break;
      case 'tool': {
        const key = `tool:${ev.name}`;
        const c = chipAt(key);
        if (c) ((c.status = ev.status), (c.detail = ev.detail ?? c.detail));
        else s.chips.push({ key, kind: 'tool', label: ev.name, status: ev.status, detail: ev.detail });
        break;
      }
      case 'workflow': {
        const key = `wf:${ev.id}`;
        const c = chipAt(key);
        if (c) c.status = ev.status;
        else s.chips.push({ key, kind: 'workflow', label: ev.name, status: ev.status });
        break;
      }
      case 'artifact':
        s.chips.push({ key: `art:${ev.artifact.kind}:${ev.artifact.id}`, kind: 'artifact', label: ev.artifact.name, status: 'made', artifact: ev.artifact });
        break;
      case 'ask':
        s.ask = { question: ev.question, buttons: ev.buttons };
        break;
      case 'loop':
        s.notices.push({ kind: 'loop', text: ev.note });
        break;
      case 'verify':
        s.notices.push({ kind: 'verify', text: ev.note, ok: ev.ok });
        s.verified = ev.ok;
        break;
      case 'done':
        if (!s.text.trim()) s.text = ev.message.text;
        if (ev.message.meta?.verified !== undefined) s.verified = ev.message.meta.verified;
        if (ev.message.meta?.buttons?.length && !s.ask) s.ask = { question: '', buttons: ev.message.meta.buttons };
        if (ev.message.meta?.model && !s.model) s.model = { model: ev.message.meta.model, level: ev.message.meta.level ?? 'normal', reason: '' };
        break;
      case 'error':
        s.error = ev.message;
        break;
    }
  }
  return s;
}

const ARTIFACT_GLYPH: Record<ChatArtifact['kind'], string> = { workflow: '🔧', file: '📄', image: '🖼️', skill: '🧩' };
const STATUS_TONE: Record<string, string> = {
  start: 'border-indigo-500/40 text-indigo-200',
  running: 'border-indigo-500/40 text-indigo-200',
  done: 'border-emerald-600/40 text-emerald-200',
  made: 'border-emerald-600/40 text-emerald-200',
  error: 'border-red-700/50 text-red-200',
};

function Thinking({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-md border border-[#30363d] bg-[#0d1117]/60 text-xs">
      <button className="w-full px-2 py-1 text-left text-slate-400 hover:text-slate-200" onClick={() => setOpen((o) => !o)}>
        {open ? '▾' : '▸'} Thinking
      </button>
      {open && <pre className="whitespace-pre-wrap px-2 pb-2 text-slate-400">{text}</pre>}
    </div>
  );
}

/**
 * Renders one assistant turn from its ChatEvents: the model badge, a collapsible thinking block, tool/workflow/artifact
 * chips, loop/verify notices, the streamed text, and ask-with-buttons. Used live and for stored messages alike.
 */
export function TurnView({ events, live, onAnswer, onOpenArtifact }: { events: ChatEvent[]; live?: boolean; onAnswer?: (answer: string) => void; onOpenArtifact?: (a: ChatArtifact) => void }) {
  const s = shape(events);
  const empty = !s.text && !s.thinking && !s.chips.length && !s.notices.length && !s.ask && !s.error;
  return (
    <div className="space-y-2">
      {s.model && (
        <div className="inline-flex items-center gap-1 rounded-full border border-[#30363d] bg-[#0d1117] px-2 py-0.5 text-xs text-slate-300" title={s.model.reason}>
          <span className="text-indigo-300">◆</span> {s.model.model}
          <span className="text-slate-500">· {s.model.level}</span>
        </div>
      )}
      {s.thinking && <Thinking text={s.thinking} />}
      {s.chips.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {s.chips.map((c) => (
            <button
              key={c.key}
              onClick={() => c.artifact && onOpenArtifact?.(c.artifact)}
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs ${STATUS_TONE[c.status] ?? 'border-[#30363d] text-slate-300'} ${c.artifact ? 'cursor-pointer hover:bg-[#161b22]' : 'cursor-default'}`}
              title={c.detail}
            >
              <span>{c.kind === 'artifact' && c.artifact ? ARTIFACT_GLYPH[c.artifact.kind] : c.kind === 'workflow' ? '⚙️' : '🛠️'}</span>
              {c.label}
              {c.status === 'start' || c.status === 'running' ? <span className="animate-pulse">…</span> : c.status === 'error' ? ' ✕' : ''}
            </button>
          ))}
        </div>
      )}
      {s.notices.map((n, i) => (
        <div key={i} className={`text-xs ${n.kind === 'verify' ? (n.ok ? 'text-emerald-300' : 'text-amber-300') : 'text-slate-400'}`}>
          {n.kind === 'verify' ? (n.ok ? '✓ ' : '⚠ ') : '↻ '}
          {n.text}
        </div>
      ))}
      {s.text && <AnswerView text={s.text} compact />}
      {s.error && <div className="rounded-md border border-red-800 bg-red-950/40 p-2 text-xs text-red-200">{s.error}</div>}
      {s.ask && (
        <div className="space-y-1">
          {s.ask.question && <div className="text-sm text-slate-200">{s.ask.question}</div>}
          <div className="flex flex-wrap gap-1.5">
            {s.ask.buttons.map((b) => (
              <button key={b} disabled={!onAnswer} onClick={() => onAnswer?.(b)} className="rounded-full border border-indigo-500/50 bg-indigo-500/15 px-3 py-1 text-sm text-indigo-100 hover:bg-indigo-500/30 disabled:opacity-50">
                {b}
              </button>
            ))}
          </div>
        </div>
      )}
      {live && empty && <span className="text-sm text-slate-500">Thinking…</span>}
    </div>
  );
}
