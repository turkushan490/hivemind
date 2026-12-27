import type { ChatAttachment, ChatLock } from '@hivemind/shared';
import { CHAT_MODES } from '@hivemind/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { ModelList, useModelEntries, type ModelPickerItem } from '../components/ModelPicker';
import { Loading } from '../components/Motion';
import { slashItems, type SlashItem, type SlashWay } from './slashWords';

/** One option the user can attach. */
type Option = { id: string; name: string; hint?: string };
export type AttachKind = ChatAttachment['kind'];

interface KindDef {
  kind: AttachKind;
  label: string;
  glyph: string;
  /** What you type after "/" to jump here. */
  slash: string;
  load?: (lock: ChatLock) => Promise<Option[]>;
}

const memoryOptions = async (lock: ChatLock): Promise<Option[]> => {
  const list = async (hidden: boolean) => {
    const r = await api<{ files: { path: string; preview?: string }[] }>(`/api/memory-files/tree${hidden ? '?hidden=1' : ''}`, { quiet: true }).catch(() => ({ files: [] }));
    const files = r.files ?? [];
    // Folders first (attach a whole folder), then every note.
    const folders = [...new Set(files.map((f) => f.path.split('/').slice(0, -1).join('/')).filter(Boolean))].sort();
    const pre = hidden ? 'hidden:' : '';
    const tag = hidden ? ' 🔓' : '';
    return [
      ...folders.map((d) => ({ id: `${pre}${d}/`, name: `📂 ${d}/${tag}`, hint: 'every note in this folder' })),
      ...files.map((f) => ({ id: `${pre}${f.path}`, name: `${f.path}${tag}`, hint: f.preview?.slice(0, 80) })),
    ];
  };
  return [...(await list(false)), ...(lock === 'unlocked' ? await list(true) : [])];
};

export const KINDS: KindDef[] = [
  {
    kind: 'skill',
    label: 'Skill',
    glyph: '🧩',
    slash: 'skill',
    load: () => api<{ id: string; name: string; description?: string; hidden?: boolean }[]>('/api/skills', { quiet: true }).then((l) => l.map((s) => ({ id: s.id, name: `${s.name}${s.hidden ? ' 🔓' : ''}`, hint: s.description }))),
  },
  { kind: 'project', label: 'Project', glyph: '📁', slash: 'project', load: () => api<{ id: string; name: string }[]>('/api/projects', { quiet: true }).then((l) => l.map((p) => ({ id: p.id, name: p.name }))) },
  { kind: 'memory', label: 'Memory note', glyph: '🧠', slash: 'memory', load: memoryOptions },
  { kind: 'file', label: 'File', glyph: '📄', slash: 'file', load: () => api<{ path: string }[]>('/api/files', { quiet: true }).then((l) => l.map((f) => ({ id: f.path, name: f.path }))) },
  {
    kind: 'workflow',
    label: 'Workflow',
    glyph: '⚙️',
    slash: 'workflow',
    load: () =>
      api<{ data: { id: string; name?: string; description?: string; hivemind?: { kind?: string } }[] }>('/v1/models', { quiet: true }).then((r) =>
        (r.data ?? []).filter((m) => m.hivemind?.kind !== 'model' && m.id !== 'auto').map((m) => ({ id: m.id, name: m.name || m.id, hint: m.description })),
      ),
  },
  { kind: 'model', label: 'Model', glyph: '◆', slash: 'model' },
  {
    kind: 'mode',
    label: 'Mode & commands',
    glyph: '⚡',
    slash: 'mode',
    load: async () => [
      ...CHAT_MODES.map((m) => ({ id: m.id, name: m.label, hint: m.hint })),
      { id: 'cmd:compact', name: 'Compact the chat', hint: 'summarise older messages so the model keeps room' },
      { id: 'cmd:md', name: 'Save as Markdown (.md)', hint: 'download the conversation' },
      { id: 'cmd:zip', name: 'Export as zip', hint: 'conversation + all pictures and files' },
    ],
  },
];

const groupOf = (i: SlashItem) => (i.type === 'way' && i.way.attachment.kind === 'skill' ? 'skill' : i.type);
const GLYPHS: Record<string, string> = Object.fromEntries(KINDS.map((k) => [k.kind, k.glyph]));

/** Every /v1 model entry, loaded once per page. */
let v1Cache: Promise<ModelPickerItem[]> | undefined;
/** After a model was added (an uncensoring job finished): the next picker fetches the list again. */
export const forgetV1Items = () => {
  v1Cache = undefined;
};
export const v1Items = () =>
  (v1Cache ??= api<{ data: ModelPickerItem[] }>('/v1/models', { quiet: true })
    .then((r) => r.data ?? [])
    .catch(() => {
      v1Cache = undefined;
      return [];
    }));

/** The model chooser: the shared grouped picker (groups, filter chips, tags, search). */
export function ModelChooser({ value, onPick, autoFocus }: { value?: string; onPick: (id: string, name: string) => void; autoFocus?: boolean }) {
  const [items, setItems] = useState<ModelPickerItem[] | null>(null);
  useEffect(() => {
    void v1Items().then(setItems);
  }, []);
  const models = useMemo(() => (items ?? []).filter((m) => m.hivemind?.kind === 'model'), [items]);
  const entries = useModelEntries(undefined, undefined, models);
  if (!items) return <div className="px-2 py-1 text-xs text-slate-500">Loading models…</div>;
  return <ModelList entries={entries} kind="text" selectedId={value} onPick={(e) => onPick(e.id, e.name)} storeKey="chat.models" autoFocus={autoFocus} maxHeight="max-h-80" />;
}

/**
 * The "/" picker: choose a kind, then search and pick an item; it stays attached to the chat. Opened with a kind
 * and search already filled in when the user typed "/skill sfw" in the message box.
 */
export function AttachMenu({
  lock,
  onPick,
  onClose,
  initialKind,
  initialSearch = '',
  attached,
  keys,
  onWay,
  onSlashKind,
  skills,
}: {
  lock: ChatLock;
  /** R229: the user's skills, found by their own name in the main "/" menu. */
  skills?: SlashWay[];
  onPick: (a: ChatAttachment) => void;
  /** R218: a way of working picked in the main "/" menu (Plan, Deep thinking… Prompt, Builder). */
  onWay: (w: SlashWay) => void;
  /** Opened by typing "/": a list picked in the main menu is opened by writing its word in the box ("/skill "). */
  onSlashKind?: (word: string) => void;
  onClose: () => void;
  initialKind?: AttachKind;
  initialSearch?: string;
  attached: ChatAttachment[];
  /**
   * Opened by typing "/…" in the message box: the box keeps the focus and drives the search; its arrow keys and
   * Enter come in here (returns true when the key was used).
   */
  keys?: React.MutableRefObject<((key: string) => boolean) | null>;
}) {
  const [kind, setKind] = useState<KindDef | null>(KINDS.find((k) => k.kind === initialKind) ?? null);
  const [options, setOptions] = useState<Option[] | null>(null);
  const [search, setSearch] = useState(initialSearch);
  const [active, setActive] = useState(0);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [onClose]);

  useEffect(() => setSearch(initialSearch), [initialSearch]);
  useEffect(() => {
    const k = KINDS.find((x) => x.kind === initialKind);
    if (k) setKind(k);
  }, [initialKind]);

  useEffect(() => {
    setOptions(null);
    setActive(0);
    if (kind?.load) kind.load(lock).then(setOptions).catch(() => setOptions([]));
  }, [kind, lock]);

  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const isOn = (o: Option) => attached.some((a) => a.kind === kind?.kind && a.id === o.id);
  const shown = (options ?? []).filter((o) => words.every((w) => `${o.name} ${o.id} ${o.hint ?? ''}`.toLowerCase().includes(w))).slice(0, 200);
  const pick = (o: Option) => kind && onPick({ kind: kind.kind, id: o.id, name: o.name.replace(/^📂 /, '').replace(/ 🔓$/, '') });
  // R218: the main "/" menu: ways of working first, then what can be attached, then the commands.
  const items = kind ? [] : slashItems(search.trim(), skills);
  const pickItem = (i: SlashItem) => {
    if (i.type === 'way') onWay(i.way);
    else if (i.type === 'cmd') onPick({ kind: 'mode', id: i.cmd.id, name: i.cmd.label });
    else if (onSlashKind) onSlashKind(i.kind.word);
    else setKind(KINDS.find((k) => k.kind === i.kind.kind) ?? null);
  };
  useEffect(() => setActive(0), [search]);
  const move = (key: string): boolean => {
    const count = kind ? shown.length : items.length;
    if (kind?.kind === 'model') return false;
    if (key === 'ArrowDown') setActive((a) => Math.min(count - 1, a + 1));
    else if (key === 'ArrowUp') setActive((a) => Math.max(0, a - 1));
    else if (key === 'Enter' || key === 'Tab') {
      if (!kind) {
        if (!items[active]) return false;
        pickItem(items[active]);
      } else {
        if (!shown[active]) return false;
        pick(shown[active]);
      }
    } else return false;
    return true;
  };
  if (keys) keys.current = move;
  useEffect(() => () => {
    if (keys) keys.current = null;
  }, [keys]);

  return (
    <div ref={box} className="absolute bottom-full left-0 z-40 mb-2 w-[26rem] max-w-[90vw] rounded-lg border border-[#30363d] bg-[#161b22] p-2 shadow-xl" onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      {!kind ? (
        <div className="max-h-[60vh] space-y-0.5 overflow-auto" data-testid="slash-menu">
          {items.length === 0 && <div className="px-2 py-1 text-xs text-slate-500">Nothing matches.</div>}
          {items.map((it, i) => {
            const head = i === 0 || groupOf(items[i - 1]) !== groupOf(it) ? (it.type === 'way' ? (it.way.attachment.kind === 'skill' ? 'Your skills' : 'Ways of working') : it.type === 'kind' ? 'Attach' : 'Commands') : null;
            const [glyph, label, hint, word] =
              it.type === 'way'
                ? [it.way.glyph, it.way.label, it.way.hint, it.way.word]
                : it.type === 'kind'
                  ? [GLYPHS[it.kind.kind] ?? '•', it.kind.label, it.kind.hint, it.kind.word]
                  : ['⌘', it.cmd.label, it.cmd.hint, it.cmd.word];
            const on = it.type === 'way' && attached.some((a) => a.kind === it.way.attachment.kind && a.id === it.way.attachment.id);
            return (
              <div key={`${it.type}:${word}`}>
                {head && <div className="px-2 pb-0.5 pt-1.5 text-[10px] uppercase tracking-wide text-slate-500">{head}</div>}
                <button
                  type="button"
                  onMouseEnter={() => setActive(i)}
                  onClick={() => pickItem(it)}
                  className={`flex min-h-9 w-full items-center gap-2 rounded px-2 py-1 text-left text-sm ${i === active ? 'bg-[#21262d]' : ''} ${on ? 'text-emerald-300' : 'text-slate-200'}`}
                >
                  <span className="shrink-0">{glyph}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">
                      {on && '✓ '}
                      {label}
                    </span>
                    <span className="block truncate text-xs text-slate-500">{hint}</span>
                  </span>
                  <span className="shrink-0 text-xs text-slate-500">/{word}</span>
                </button>
              </div>
            );
          })}
          {keys && <div className="px-2 pt-1 text-[11px] text-slate-500">↑↓ to choose, Enter to pick · “/plan make a website” + Enter sends it with Plan on, “/name-of-a-skill …” with that skill</div>}
        </div>
      ) : (
        <div className="space-y-2">
          <button onClick={() => setKind(null)} className="text-xs text-slate-400 hover:text-slate-200">
            ‹ {kind.glyph} {kind.label}
          </button>
          {kind.kind === 'model' ? (
            <>
              <p className="text-xs text-slate-500">Without a model here, the desk model picks easy / normal / hard for every message. A model you pick replaces that until you remove it.</p>
              <ModelChooser autoFocus onPick={(id, name) => onPick({ kind: 'model', id, name })} />
            </>
          ) : (
            <>
              {keys ? (
                <div className="px-1 text-xs text-slate-500">
                  {search ? <>Matching “{search}” — </> : null}↑↓ to choose, Enter to attach
                </div>
              ) : (
              <input
                autoFocus
                className="input w-full text-sm"
                placeholder={`Search ${kind.label.toLowerCase()}s…`}
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setActive(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setActive((a) => Math.min(shown.length - 1, a + 1));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setActive((a) => Math.max(0, a - 1));
                  } else if (e.key === 'Enter' && shown[active]) {
                    e.preventDefault();
                    pick(shown[active]);
                  }
                }}
              />
              )}
              <div className="max-h-72 space-y-0.5 overflow-auto">
                {options === null ? (
                  <Loading className="px-2 py-1 text-xs text-slate-500" />
                ) : shown.length === 0 ? (
                  <div className="px-2 py-1 text-xs text-slate-500">{options.length ? 'Nothing matches.' : `No ${kind.label.toLowerCase()}s yet.`}</div>
                ) : (
                  shown.map((o, i) => (
                    <button
                      key={o.id}
                      onMouseEnter={() => setActive(i)}
                      onClick={() => pick(o)}
                      className={`block w-full rounded px-2 py-1 text-left text-sm ${i === active ? 'bg-[#21262d]' : ''} ${isOn(o) ? 'text-emerald-300' : 'text-slate-200'}`}
                      title={o.id}
                    >
                      <span className="block truncate">
                        {isOn(o) && '✓ '}
                        {o.name}
                      </span>
                      {o.hint && <span className="block truncate text-xs text-slate-500">{o.hint}</span>}
                    </button>
                  ))
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
