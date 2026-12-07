import { useMemo } from 'react';
import type { ChatAttachment, ChatEvent, ChatStats, ChatTurnMessage } from '@hivemind/shared';

/** A stored chat message as the Chat page holds it: the turn plus the events it streamed. */
type Msg = ChatTurnMessage & { events?: ChatEvent[] };

/** Short token count: 1234 → "1.2k", 12345 → "12k". */
const tok = (n: number | undefined) => {
  const v = n ?? 0;
  if (v >= 10_000) return `${Math.round(v / 1000)}k`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
};
const shortModel = (m: string) => m.split('/').pop() || m;

/**
 * Right-panel "Usage" widget: how much this chat has cost so far (tokens in/out, per model), the last turn's upkeep
 * (its input tokens = how big the context got, output tokens, tokens/sec), what is loaded into the context now
 * (skills, workflows, files, memory, pinned model — the things that make the prompt bigger) and which tools/skills it
 * actually used. All of it comes from the stats each answer already stores, so there is no extra server cost.
 */
export function UsagePanel({ messages, live, attachments }: { messages: Msg[]; live: ChatEvent[] | null; attachments: ChatAttachment[] }) {
  const u = useMemo(() => {
    const stats: ChatStats[] = [];
    const tools = new Set<string>();
    const addEvents = (evs: ChatEvent[] | undefined) => {
      for (const e of evs ?? []) {
        if (e.type === 'stats') stats.push(e.stats);
        if (e.type === 'tool' && e.name) tools.add(e.name);
      }
    };
    for (const m of messages) {
      if (m.meta?.stats) stats.push(m.meta.stats);
      addEvents(m.events);
    }
    addEvents(live ?? undefined);
    let totalIn = 0;
    let totalOut = 0;
    let totalSec = 0;
    const byModel = new Map<string, { in: number; out: number; turns: number }>();
    for (const s of stats) {
      totalIn += s.inputTokens ?? 0;
      totalOut += s.outputTokens ?? 0;
      totalSec += s.seconds ?? 0;
      const row = byModel.get(s.model) ?? { in: 0, out: 0, turns: 0 };
      row.in += s.inputTokens ?? 0;
      row.out += s.outputTokens ?? 0;
      row.turns += 1;
      byModel.set(s.model, row);
    }
    const last = stats.at(-1);
    const models = [...byModel.entries()].sort((a, b) => b[1].in + b[1].out - (a[1].in + a[1].out));
    return { totalIn, totalOut, totalSec, models, last, tools: [...tools] };
  }, [messages, live, attachments]);

  // What is loaded into every turn's context (skills/files/etc. make the prompt bigger). 'mode' is the chat mode, not context.
  const kinds = ['skill', 'workflow', 'file', 'memory', 'project', 'model'] as const;
  const counts = kinds
    .map((k) => [k, attachments.filter((a) => a.kind === k).length] as const)
    .filter(([, n]) => n > 0);

  if (!u.last && !counts.length) {
    return <div className="text-xs text-slate-500">No tokens used yet — send a message and the upkeep shows here.</div>;
  }

  const total = u.totalIn + u.totalOut;
  return (
    <div className="space-y-2 text-xs">
      {/* Total for the whole chat. */}
      <div className="rounded-md border border-[#30363d] px-2 py-1.5">
        <div className="flex items-baseline gap-1">
          <span className="text-base font-semibold text-slate-100">{tok(total)}</span>
          <span className="text-slate-500">tokens total</span>
        </div>
        <div className="text-slate-500">
          {tok(u.totalIn)} in · {tok(u.totalOut)} out{u.totalSec ? ` · ${Math.round(u.totalSec)}s gen` : ''}
        </div>
      </div>

      {/* Last turn = the current upkeep: its input tokens are how big the context got. */}
      {u.last && (
        <div className="rounded-md border border-[#30363d] px-2 py-1.5">
          <div className="mb-0.5 text-slate-500">Last turn</div>
          <div className="truncate text-slate-300" title={u.last.model}>
            ◆ {shortModel(u.last.model)}
          </div>
          <div className="text-slate-400">
            context <span className="text-slate-200">{tok(u.last.inputTokens)}</span> in · {tok(u.last.outputTokens)} out
            {u.last.tokensPerSecond ? ` · ${u.last.tokensPerSecond.toFixed(1)} tok/s` : ''}
          </div>
        </div>
      )}

      {/* Per-model breakdown (most tokens first). */}
      {u.models.length > 1 && (
        <div>
          <div className="mb-0.5 text-slate-500">By model</div>
          <div className="space-y-0.5">
            {u.models.map(([m, r]) => (
              <div key={m} className="flex items-center gap-1">
                <span className="truncate text-slate-300" title={m}>
                  {shortModel(m)}
                </span>
                <span className="ml-auto shrink-0 text-slate-400">
                  {tok(r.in + r.out)} <span className="text-slate-600">({r.turns}×)</span>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* What is loaded into the context (the things that make the prompt bigger). */}
      {counts.length > 0 && (
        <div>
          <div className="mb-0.5 text-slate-500">In context</div>
          <div className="flex flex-wrap gap-1">
            {counts.map(([k, n]) => (
              <span key={k} className="rounded border border-[#30363d] px-1.5 py-0.5 text-slate-300">
                {n} {k}
                {n > 1 ? 's' : ''}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Tools and skills it actually used this chat (MCP / workflow / skill tools show up here by name). */}
      <div>
        <div className="mb-0.5 text-slate-500">Tools used</div>
        {u.tools.length ? (
          <div className="flex flex-wrap gap-1">
            {u.tools.map((t) => (
              <span key={t} className="rounded border border-[#30363d] px-1.5 py-0.5 text-slate-400" title={t}>
                {t.length > 22 ? `${t.slice(0, 21)}…` : t}
              </span>
            ))}
          </div>
        ) : (
          <div className="text-slate-600">none yet</div>
        )}
      </div>

      <div className="text-[10px] leading-snug text-slate-600">
        “context … in” is the whole prompt each turn (system + history + the attachments above). Trim attachments or start a
        new chat to shrink it.
      </div>
    </div>
  );
}
