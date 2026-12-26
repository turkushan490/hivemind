import type { ChatAttachment, ChatLock } from '@hivemind/shared';
import { CHAT_MODES } from '@hivemind/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { ModelList, useModelEntries, type ModelPickerItem } from '../components/ModelPicker';
import { Loading } from '../components/Motion';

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

/** "/think" → search "deep" in the mode menu, "/export" → "zip"… */
export const MODE_SEARCH: Record<string, string> = { think: 'deep', build: 'normal', export: 'zip', save: 'markdown', md: 'markdown', compact: 'compact' };

/** Words after "/" that open the mode menu straight away ("/ultra", "/think", "/compact"…). */
const MODE_WORDS = ['auto', 'ultra', 'deep', 'think', 'fast', 'plan', 'build', 'normal', 'compact', 'md', 'zip', 'export', 'save'];

/** The kind a typed "/word" points at ("/sk" → skill), if any. */
export const kindForSlash = (word: string): KindDef | undefined =>
  word
    ? KINDS.find((k) => k.slash.startsWith(word.toLowerCase()) || (word.toLowerCase() === 'models' && k.kind === 'model')) ??
      (MODE_WORDS.some((w) => w.startsWith(word.toLowerCase()) || word.toLowerCase().startsWith(w)) ? KINDS.find((k) => k.kind === 'mode') : undefined)
    : undefined;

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
}: {
  lock: ChatLock;
  onPick: (a: ChatAttachment) => void;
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
  const move = (key: string): boolean => {
    if (!kind || kind.kind === 'model') return false;
    if (key === 'ArrowDown') setActive((a) => Math.min(shown.length - 1, a + 1));
    else if (key === 'ArrowUp') setActive((a) => Math.max(0, a - 1));
    else if (key === 'Enter' || key === 'Tab') {
      if (!shown[active]) return false;
      pick(shown[active]);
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
        <div className="grid grid-cols-2 gap-1">
          {KINDS.map((k) => (
            <button key={k.kind} onClick={() => setKind(k)} className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-slate-200 hover:bg-[#21262d]">
              <span>{k.glyph}</span> {k.label}
              <span className="ml-auto text-xs text-slate-500">/{k.slash}</span>
            </button>
          ))}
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
