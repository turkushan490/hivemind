import { useEffect, useState } from 'react';
import { api } from '../api';
import { useUnlock } from '../unlock';
import { cardFor, groupsText, shortPage, type LoraCardView } from './loraCards';

interface Lora {
  name: string;
  file: string;
  baseModel?: string;
  triggers: string[];
  sizeBytes?: number;
  modified?: string;
  locked?: boolean;
}

/** R103: move a LoRA to the locked side (only seen unlocked) or back to the normal side. */
function LockButton({ name, locked, unlocked, onDone }: { name: string; locked?: boolean; unlocked: boolean; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  if (locked && !unlocked) return null;
  return (
    <button
      type="button"
      className={`btn-ghost text-xs ${locked ? 'text-rose-300' : ''}`}
      disabled={busy}
      title={locked ? 'Locked: only seen and used while unlocked (hidden chats). Click to move it to the normal side.' : 'Normal: seen and used everywhere. Click to move it to the locked side.'}
      onClick={() => {
        setBusy(true);
        api('/api/chat/lora-lock', { method: 'PUT', body: { name, locked: !locked } })
          .then(onDone)
          .catch(() => {})
          .finally(() => setBusy(false));
      }}
    >
      {busy ? '…' : locked ? '🔒 Locked → make normal' : '🔓 Normal → lock it'}
    </button>
  );
}

const mb = (b?: number) => (b ? `${Math.round(b / 1024 ** 2)} MB` : '');

/** R74: one LoRA card (read from Civitai): its trigger words can be edited (one group per line), read again or removed. */
function CardView({ card, onChange, unlocked, onLock }: { card: LoraCardView; onChange: (c: LoraCardView | undefined) => void; unlocked: boolean; onLock: () => void }) {
  const [text, setText] = useState(groupsText(card.groups));
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  useEffect(() => setText(groupsText(card.groups)), [card]);
  const run = (what: string, p: Promise<{ card?: LoraCardView }>, remove = false) => {
    setBusy(what);
    setError('');
    p.then((r) => onChange(remove ? undefined : r.card))
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(''));
  };
  const changed = text.trim() !== groupsText(card.groups).trim();
  return (
    <div className="space-y-1.5 rounded border border-slate-800 p-2 text-sm">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <a className="font-medium text-sky-300 hover:underline" href={card.page} target="_blank" rel="noreferrer">
          {card.title}
        </a>
        <span className="break-all text-xs text-slate-400">{shortPage(card.page)}</span>
        {card.baseModel && <span className="text-xs text-slate-400">{card.baseModel}</span>}
        {card.weight !== undefined && <span className="text-xs text-slate-300">weight {card.weight}</span>}
        {card.edited && <span className="text-xs text-amber-300">triggers edited</span>}
      </div>
      <p className="break-all text-xs text-slate-500">{card.name}</p>
      <label className="block text-xs text-slate-400">
        Trigger words — one group per line (the first line is the main look; it goes in every picture with this LoRA)
        <textarea className="input mt-1 w-full font-mono text-xs" rows={Math.min(6, Math.max(2, card.groups.length + 1))} value={text} onChange={(e) => setText(e.target.value)} />
      </label>
      {card.description && <p className="line-clamp-3 text-xs text-slate-400">{card.description}</p>}
      {!!card.examples.length && (
        <details className="text-xs text-slate-400">
          <summary className="cursor-pointer">{card.examples.length} example prompts from Civitai</summary>
          <ul className="mt-1 space-y-1">
            {card.examples.slice(0, 10).map((e, i) => (
              <li key={i} className="break-words">
                {e.prompt.slice(0, 300)}
                {(e.sampler || e.steps || e.cfg) && <span className="text-slate-500"> — {[e.sampler, e.steps && `${e.steps} steps`, e.cfg && `CFG ${e.cfg}`].filter(Boolean).join(', ')}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn px-3 py-1.5 text-xs" disabled={!changed || !!busy} onClick={() => run('save', api('/api/chat/lora-cards', { method: 'PUT', body: { name: card.name, triggers: text } }))}>
          {busy === 'save' ? 'Saving…' : 'Save triggers'}
        </button>
        <button type="button" className="btn-ghost text-xs" disabled={!!busy} onClick={() => run('read', api('/api/chat/lora-cards/read', { body: { name: card.name } }))}>
          {busy === 'read' ? 'Reading Civitai…' : 'Read Civitai again'}
        </button>
        <LockButton name={card.name} locked={card.locked} unlocked={unlocked} onDone={onLock} />
        <button type="button" className="btn-ghost text-xs" disabled={!!busy} onClick={() => run('del', api(`/api/chat/lora-cards?name=${encodeURIComponent(card.name)}`, { method: 'DELETE' }), true)}>
          Remove card
        </button>
      </div>
      {error && <p className="text-xs text-amber-400">{error}</p>}
    </div>
  );
}

/** The LoRAs the chat agent downloaded: ComfyUI's loras/HiveMind/ (listed through LoRA Manager in ComfyUI), with their Civitai cards. */
export function HivemindLorasCard({ active }: { active: boolean }) {
  const [list, setList] = useState<Lora[] | undefined>();
  const [others, setOthers] = useState<{ name: string; locked: boolean }[]>([]);
  const [othersQ, setOthersQ] = useState('');
  const unlock = useUnlock();
  const [cards, setCards] = useState<LoraCardView[]>([]);
  const [error, setError] = useState('');
  const [reading, setReading] = useState('');
  const [readError, setReadError] = useState('');
  const load = () => {
    void api<{ cards: LoraCardView[] }>('/api/chat/lora-cards')
      .then((r) => setCards(r.cards))
      .catch(() => {});
    return api<{ folder: string; loras: Lora[]; others?: { name: string; locked: boolean }[] }>('/api/chat/hivemind-loras')
      .then((r) => {
        setList(r.loras);
        setOthers(r.others ?? []);
        setError('');
      })
      .catch((e: Error) => setError(e.message));
  };
  useEffect(() => {
    if (active) void load();
  }, [active, unlock.unlocked]);
  const put = (name: string, c: LoraCardView | undefined) => setCards((cs) => (c ? [c, ...cs.filter((x) => x.name !== c.name)] : cs.filter((x) => x.name !== name)));
  const read = (name: string) => {
    setReading(name);
    setReadError('');
    api<{ card: LoraCardView }>('/api/chat/lora-cards/read', { body: { name } })
      .then((r) => put(name, r.card))
      .catch((e: Error) => setReadError(`${name.split('/').pop()}: ${e.message}`))
      .finally(() => setReading(''));
  };
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">LoRAs downloaded by HiveMind</h2>
        <span className="text-xs text-slate-400">ComfyUI · loras/HiveMind/</span>
        <button type="button" className="btn-ghost ml-auto text-xs" onClick={() => void load()}>
          Refresh
        </button>
      </div>
      {error && <p className="text-sm text-amber-400">Could not list them: {error}</p>}
      {list && !list.length && !error && <p className="text-sm text-slate-400">None yet. When the chat needs a character or style LoRA it does not have, it downloads one here (through LoRA Manager in ComfyUI).</p>}
      {!!list?.length && (
        <ul className="divide-y divide-slate-800 text-sm">
          {list.map((l) => (
            <li key={l.file} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-1.5">
              <span className="font-medium">{l.name}</span>
              <span className="break-all text-xs text-slate-400">{l.file}</span>
              {l.baseModel && <span className="text-xs text-slate-400">{l.baseModel}</span>}
              {l.sizeBytes ? <span className="text-xs text-slate-400">{mb(l.sizeBytes)}</span> : null}
              {!!l.triggers.length && <span className="text-xs text-slate-300">trigger: {l.triggers.join(', ')}</span>}
              {l.locked && <span className="text-xs text-rose-300">🔒</span>}
              <LockButton name={l.file} locked={l.locked} unlocked={unlock.unlocked} onDone={() => void load()} />
              {!cardFor(cards, l.file) && (
                <button type="button" className="btn-ghost ml-auto text-xs" disabled={!!reading} onClick={() => read(l.file)}>
                  {reading === l.file ? 'Reading Civitai…' : 'Read Civitai card'}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {!unlock.unlocked && <p className="text-[11px] text-slate-500">🔒 Locked: only the LoRAs HiveMind fetched for normal chats. Unlock with your PIN to see the hidden ones and every other LoRA on ComfyUI.</p>}
      {others.length > 0 && (
        <details className="rounded border border-rose-900/50 p-2">
          <summary className="cursor-pointer text-sm">
            {unlock.unlocked ? `🔓 Every other LoRA on ComfyUI (${others.length}) — locked ones only show while unlocked` : `Other ComfyUI LoRAs moved to the normal side (${others.length})`}
          </summary>
          <input className="input mt-2 py-1 text-xs" placeholder="Search…" value={othersQ} onChange={(e) => setOthersQ(e.target.value)} />
          {Object.entries(
            others
              .filter((o) => !othersQ || o.name.toLowerCase().includes(othersQ.toLowerCase()))
              .reduce<Record<string, { name: string; locked: boolean }[]>>((g, o) => {
                const n = o.name;
                const parts = n.replace(/\\/g, '/').split('/');
                const folder = parts.length > 1 ? parts.slice(0, -1).join('/') : '(top)';
                (g[folder] ??= []).push(o);
                return g;
              }, {}),
          )
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([folder, names]) => (
              <div key={folder} className="mt-2">
                <div className="text-xs font-semibold text-slate-300">{folder}</div>
                <ul className="divide-y divide-slate-800 text-xs">
                  {names.map(({ name: n, locked }) => (
                    <li key={n} className="flex items-center gap-2 py-1">
                      <span className="break-all">
                        {locked ? '🔒 ' : ''}
                        {n.replace(/\\/g, '/').split('/').pop()}
                      </span>
                      <span className="ml-auto flex gap-1">
                        <LockButton name={n} locked={locked} unlocked={unlock.unlocked} onDone={() => void load()} />
                        {!cardFor(cards, n) && (
                          <button type="button" className="btn-ghost text-xs" disabled={!!reading} onClick={() => read(n)}>
                            {reading === n ? 'Reading Civitai…' : 'Read Civitai card'}
                          </button>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
        </details>
      )}
      {readError && <p className="text-xs text-amber-400">{readError}</p>}
      <div className="space-y-2 pt-2">
        <h3 className="text-sm font-semibold">LoRA cards (from Civitai)</h3>
        {!cards.length ? (
          <p className="text-xs text-slate-400">None yet. A LoRA used for a picture gets its card by itself: all trigger words, the recommended weight and the example pictures' prompts and settings, from civitai.com or civitai.red.</p>
        ) : (
          cards.map((c) => <CardView key={c.name} card={c} onChange={(n) => put(c.name, n)} unlocked={unlock.unlocked} onLock={() => void load()} />)
        )}
      </div>
    </div>
  );
}
