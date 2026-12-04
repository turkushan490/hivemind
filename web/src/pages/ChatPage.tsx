import type { Chat, ChatArtifact, ChatAttachment, ChatEvent, ChatLock } from '@hivemind/shared';
import { useEffect, useRef, useState } from 'react';
import { toast } from '../notify';
import { useIsPhone } from '../phone';
import { useStored } from '../stored';
import { AttachMenu } from '../chat/AttachMenu';
import { TurnView } from '../chat/TurnView';
import {
  createChat,
  deleteChat,
  getChat,
  listChats,
  patchChat,
  presetOf,
  PRESETS,
  restoreChat,
  runTurn,
  trashChat,
  type StoredMessage,
} from '../chat/chatApi';

/**
 * The HiveMind Chat page (own chat, not HiveBot): a list of chats (pinned first, plus a trash), each started from a
 * preset, with things attached by "/", a Locked/Unlocked toggle, and the streamed ChatEvents of each agent turn
 * (tokens, a model badge, thinking, tool/workflow/artifact chips, ask-with-buttons, loop/verify notices). Supersedes
 * the earlier Track-C typed chat; it streams through POST /api/chats/:id/turn.
 */
export function ChatPage({ active }: { active: boolean }) {
  const phone = useIsPhone();
  const [chats, setChats] = useState<Chat[] | null>(null);
  const [trash, setTrash] = useState<Chat[] | null>(null);
  const [showTrash, setShowTrash] = useState(false);
  const [currentId, setCurrentId] = useStored('chatv2.current', '');
  const [current, setCurrent] = useState<Chat | null>(null);
  const [messages, setMessages] = useState<StoredMessage[]>([]);
  const [live, setLive] = useState<ChatEvent[] | null>(null); // the streaming assistant turn
  const [busy, setBusy] = useState(false);
  const [input, setInput] = useState('');
  const [attachOpen, setAttachOpen] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<Chat | null>(null);
  const [showSidebar, setShowSidebar] = useState(!phone);
  const abort = useRef<(() => void) | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  const loadChats = () => listChats().then(setChats).catch(() => setChats([]));
  const loadTrash = () => listChats(true).then(setTrash).catch(() => setTrash([]));

  useEffect(() => {
    if (active && !chats) loadChats();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // Open the remembered (or first) chat once the list is in.
  useEffect(() => {
    if (!chats || current) return;
    const pick = chats.find((c) => c.id === currentId) ?? chats[0];
    if (pick) void openChat(pick.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chats]);

  useEffect(() => {
    if (active) endRef.current?.scrollIntoView({ block: 'end' });
  }, [messages, live, active]);

  const openChat = async (id: string) => {
    stop();
    try {
      const { chat, messages } = await getChat(id);
      setCurrent(chat);
      setMessages(messages);
      setCurrentId(id);
      setLive(null);
      if (phone) setShowSidebar(false);
    } catch {
      // Gone (deleted elsewhere): drop it from the list.
      void loadChats();
    }
  };

  const startChat = async (preset: string, lock: ChatLock) => {
    setNewOpen(false);
    try {
      const chat = await createChat(preset, lock);
      await loadChats();
      setCurrent(chat);
      setMessages([]);
      setLive(null);
      setCurrentId(chat.id);
      if (phone) setShowSidebar(false);
    } catch {
      /* toast already shown */
    }
  };

  const stop = () => {
    abort.current?.();
    abort.current = null;
    setBusy(false);
  };

  const send = async (text: string) => {
    const q = text.trim();
    if (!q || busy) return;
    let chat = current;
    if (!chat) {
      try {
        chat = await createChat('chat', 'locked');
        await loadChats();
        setCurrent(chat);
        setCurrentId(chat.id);
      } catch {
        return;
      }
    }
    setInput('');
    setBusy(true);
    // Optimistic user bubble; the real one comes back when the turn is saved.
    setMessages((m) => [...m, { id: `tmp-${Date.now()}`, role: 'user', text: q, createdAt: new Date().toISOString() }]);
    const events: ChatEvent[] = [];
    setLive([]);
    const turn = runTurn(chat.id, { text: q }, (ev) => {
      events.push(ev);
      setLive([...events]);
    });
    abort.current = turn.abort;
    try {
      await turn.done;
    } catch (e) {
      toast(`Chat: ${(e as Error).message}`);
      setLive([...events, { type: 'error', message: (e as Error).message }]);
    } finally {
      abort.current = null;
      setBusy(false);
      // Reconcile with what the server stored (assistant message + any new artifacts).
      try {
        const { chat: fresh, messages } = await getChat(chat.id);
        setCurrent(fresh);
        setMessages(messages);
        void loadChats();
      } catch {
        /* keep the live view */
      }
      setLive(null);
    }
  };

  const patchCurrent = async (body: Parameters<typeof patchChat>[1]) => {
    if (!current) return;
    try {
      const chat = await patchChat(current.id, body);
      setCurrent(chat);
      void loadChats();
    } catch {
      /* toast already shown */
    }
  };

  const addAttachment = (a: ChatAttachment) => {
    setAttachOpen(false);
    if (!current) return;
    if (current.attachments.some((x) => x.kind === a.kind && x.id === a.id)) return;
    void patchCurrent({ attachments: [...current.attachments, a] });
  };
  const removeAttachment = (a: ChatAttachment) =>
    current && void patchCurrent({ attachments: current.attachments.filter((x) => !(x.kind === a.kind && x.id === a.id)) });

  const onTrash = async (c: Chat) => {
    await trashChat(c.id).catch(() => {});
    if (current?.id === c.id) {
      setCurrent(null);
      setMessages([]);
      setCurrentId('');
    }
    void loadChats();
    void loadTrash();
  };
  const onRestore = async (c: Chat) => {
    await restoreChat(c.id).catch(() => {});
    void loadChats();
    void loadTrash();
  };
  const onDelete = async (c: Chat, withArtifacts: boolean) => {
    setConfirmDelete(null);
    await deleteChat(c.id, withArtifacts).catch(() => {});
    if (current?.id === c.id) {
      setCurrent(null);
      setMessages([]);
      setCurrentId('');
    }
    void loadTrash();
    void loadChats();
  };

  const rename = () => {
    if (!current) return;
    const title = window.prompt('Rename chat', current.title);
    if (title != null && title.trim()) void patchCurrent({ title: title.trim() });
  };

  const openArtifact = (a: ChatArtifact) => {
    if ((a.kind === 'file' || a.kind === 'image') && a.path) window.open(`/api/files/raw?inline=1&path=${encodeURIComponent(a.path)}`, '_blank');
    else toast(`${a.kind}: ${a.name}`);
  };

  if (chats === null) return null;
  const list = showTrash ? trash ?? [] : chats;

  return (
    <div className={`mx-auto flex max-w-6xl gap-3 ${phone ? 'pb-28' : ''}`} style={{ minHeight: phone ? undefined : '70vh' }}>
      {/* Sidebar: new chat, the chat list, the trash. */}
      {(showSidebar || !phone) && (
        <aside className={`${phone ? 'fixed inset-0 z-40 bg-[#0d1117] p-3' : 'w-60 shrink-0'} space-y-2`}>
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <button className="btn w-full text-sm" onClick={() => setNewOpen((o) => !o)}>
                ＋ New chat
              </button>
              {newOpen && (
                <div className="absolute left-0 top-full z-40 mt-1 w-56 rounded-lg border border-[#30363d] bg-[#161b22] p-1 shadow-xl">
                  {PRESETS.map((p) => (
                    <button key={p.id} onClick={() => startChat(p.id, p.lock ?? 'locked')} className="block w-full rounded-md px-2 py-1.5 text-left text-sm hover:bg-[#21262d]" title={p.hint}>
                      <span className="mr-1">{p.glyph}</span>
                      <span className="text-slate-200">{p.label}</span>
                      <span className="block text-xs text-slate-500">{p.hint}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            {phone && (
              <button className="btn-ghost px-2 text-sm" onClick={() => setShowSidebar(false)}>
                ✕
              </button>
            )}
          </div>
          <div className="flex gap-1 text-xs">
            <button className={`flex-1 rounded px-2 py-1 ${!showTrash ? 'bg-[#21262d] text-slate-100' : 'text-slate-400'}`} onClick={() => setShowTrash(false)}>
              Chats
            </button>
            <button
              className={`flex-1 rounded px-2 py-1 ${showTrash ? 'bg-[#21262d] text-slate-100' : 'text-slate-400'}`}
              onClick={() => {
                setShowTrash(true);
                if (!trash) void loadTrash();
              }}
            >
              Trash
            </button>
          </div>
          <div className="space-y-1 overflow-auto" style={{ maxHeight: phone ? '70vh' : '60vh' }}>
            {list.length === 0 && <div className="px-2 py-4 text-center text-xs text-slate-500">{showTrash ? 'Trash is empty.' : 'No chats yet.'}</div>}
            {list.map((c) => (
              <div
                key={c.id}
                className={`group flex items-center gap-1 rounded-md px-2 py-1.5 text-sm ${current?.id === c.id && !showTrash ? 'bg-[#21262d]' : 'hover:bg-[#161b22]'}`}
              >
                <button className="flex-1 truncate text-left" onClick={() => (showTrash ? undefined : openChat(c.id))} title={c.title}>
                  <span className="mr-1 text-xs">{presetOf(c.preset).glyph}</span>
                  {c.pinned && !showTrash && <span className="mr-1 text-amber-300">📌</span>}
                  {c.lock === 'unlocked' && <span className="mr-1" title="Unlocked">🔓</span>}
                  {c.title}
                </button>
                {showTrash ? (
                  <>
                    <button className="text-xs text-slate-400 hover:text-emerald-300" title="Restore" onClick={() => onRestore(c)}>
                      ↩
                    </button>
                    <button className="text-xs text-slate-400 hover:text-red-300" title="Delete for good" onClick={() => setConfirmDelete(c)}>
                      ✕
                    </button>
                  </>
                ) : (
                  <>
                    <button className="text-xs text-slate-500 opacity-0 hover:text-amber-300 group-hover:opacity-100" title={c.pinned ? 'Unpin' : 'Pin'} onClick={() => patchChat(c.id, { pinned: !c.pinned }).then(() => loadChats())}>
                      📌
                    </button>
                    <button className="text-xs text-slate-500 opacity-0 hover:text-red-300 group-hover:opacity-100" title="Move to trash" onClick={() => onTrash(c)}>
                      🗑
                    </button>
                  </>
                )}
              </div>
            ))}
          </div>
        </aside>
      )}

      {/* The open chat. */}
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        {current ? (
          <>
            <div className="card flex flex-wrap items-center gap-2">
              {phone && (
                <button className="btn-ghost px-2 text-sm" onClick={() => setShowSidebar(true)}>
                  ☰
                </button>
              )}
              <button className="truncate text-sm font-medium text-slate-100 hover:underline" onClick={rename} title="Rename">
                {presetOf(current.preset).glyph} {current.title}
              </button>
              <span className="rounded-full border border-[#30363d] px-2 py-0.5 text-xs text-slate-400">{presetOf(current.preset).label}</span>
              <div className="ml-auto flex items-center gap-2">
                {/* Locked / Unlocked toggle. */}
                <button
                  onClick={() => patchCurrent({ lock: current.lock === 'locked' ? 'unlocked' : 'locked' })}
                  className={`rounded-full border px-3 py-1 text-xs ${current.lock === 'unlocked' ? 'border-amber-500/50 bg-amber-500/15 text-amber-200' : 'border-[#30363d] text-slate-300'}`}
                  title={current.lock === 'unlocked' ? 'Unlocked: uncensored models and hidden workflows/files/skills/memory' : 'Locked: safe models and normal data only'}
                >
                  {current.lock === 'unlocked' ? '🔓 Unlocked' : '🔒 Locked'}
                </button>
                <button className="btn-ghost px-2 text-xs" title="Move to trash" onClick={() => onTrash(current)}>
                  🗑
                </button>
              </div>
              {/* Attachments that stay on the chat. */}
              {current.attachments.length > 0 && (
                <div className="flex w-full flex-wrap gap-1.5">
                  {current.attachments.map((a) => (
                    <span key={`${a.kind}:${a.id}`} className="inline-flex items-center gap-1 rounded-full border border-[#30363d] bg-[#0d1117] px-2 py-0.5 text-xs text-slate-300">
                      <span className="text-slate-500">{a.kind}</span> {a.name}
                      <button className="text-slate-500 hover:text-red-300" onClick={() => removeAttachment(a)}>
                        ✕
                      </button>
                    </span>
                  ))}
                </div>
              )}
              {/* Artifacts the chat made. */}
              {current.artifacts.length > 0 && (
                <div className="flex w-full flex-wrap gap-1.5">
                  <span className="text-xs text-slate-500">Made:</span>
                  {current.artifacts.map((a) => (
                    <button key={`${a.kind}:${a.id}`} onClick={() => openArtifact(a)} className="inline-flex items-center gap-1 rounded-full border border-emerald-700/40 bg-emerald-900/20 px-2 py-0.5 text-xs text-emerald-200 hover:bg-emerald-900/40">
                      {a.name}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="min-h-40 flex-1 space-y-3">
              {messages.length === 0 && !live && (
                <div className="py-10 text-center text-sm text-slate-500">
                  {presetOf(current.preset).hint} Attach things with “/” — they stay on this chat.
                </div>
              )}
              {messages.map((m) =>
                m.role === 'user' ? (
                  <div key={m.id} className="ml-auto max-w-[85%] whitespace-pre-wrap rounded-2xl bg-indigo-600/25 px-4 py-2 text-sm">
                    {m.text}
                  </div>
                ) : (
                  <div key={m.id} className="max-w-[90%] rounded-2xl border border-[#30363d] bg-[#161b22] px-4 py-2">
                    {m.events?.length ? <TurnView events={m.events} onAnswer={send} onOpenArtifact={openArtifact} /> : <TurnView events={[{ type: 'done', message: m }]} onAnswer={send} onOpenArtifact={openArtifact} />}
                  </div>
                ),
              )}
              {live && (
                <div className="max-w-[90%] rounded-2xl border border-[#30363d] bg-[#161b22] px-4 py-2">
                  <TurnView events={live} live onAnswer={send} onOpenArtifact={openArtifact} />
                </div>
              )}
              <div ref={endRef} />
            </div>

            {/* The message box, with the "/" attach menu. */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void send(input);
              }}
              className={`flex items-end gap-2 ${phone ? 'fixed inset-x-0 bottom-14 z-30 border-t border-[#30363d] bg-[#0d1117] p-2' : ''}`}
            >
              <div className="relative">
                <button type="button" className="btn-ghost h-12 px-3" title="Attach (skill, project, memory, model, workflow, file)" onClick={() => setAttachOpen((o) => !o)}>
                  ＋
                </button>
                {attachOpen && <AttachMenu onPick={addAttachment} onClose={() => setAttachOpen(false)} />}
              </div>
              <textarea
                className="input flex-1 resize-none"
                rows={phone ? 1 : 2}
                placeholder={`Message… (type “/” to attach)`}
                value={input}
                onChange={(e) => {
                  const v = e.target.value;
                  // "/" on an empty box opens the attach menu instead of typing a slash.
                  if (v === '/' && input === '') {
                    setAttachOpen(true);
                    return;
                  }
                  setInput(v);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void send(input);
                  }
                }}
                autoFocus={!phone}
              />
              {busy ? (
                <button type="button" className="btn h-12 shrink-0 bg-red-600 px-5 hover:bg-red-500" onClick={stop}>
                  Stop
                </button>
              ) : (
                <button className="btn h-12 shrink-0 px-6" disabled={!input.trim()}>
                  Send
                </button>
              )}
            </form>
          </>
        ) : (
          <div className="card flex flex-1 flex-col items-center justify-center gap-3 text-center text-sm text-slate-400">
            {phone && (
              <button className="btn-ghost px-3 text-sm" onClick={() => setShowSidebar(true)}>
                ☰ Chats
              </button>
            )}
            <p>Start a new chat from a preset, or pick one on the left.</p>
            <div className="flex flex-wrap justify-center gap-2">
              {PRESETS.map((p) => (
                <button key={p.id} onClick={() => startChat(p.id, p.lock ?? 'locked')} className="rounded-full border border-[#30363d] px-3 py-1 text-sm hover:bg-[#161b22]" title={p.hint}>
                  {p.glyph} {p.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Deleting a chat for good: offer to delete its artifacts too. */}
      {confirmDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => setConfirmDelete(null)}>
          <div className="card max-w-sm space-y-3" onClick={(e) => e.stopPropagation()}>
            <p className="text-sm text-slate-200">Delete “{confirmDelete.title}” for good?</p>
            {confirmDelete.artifacts.length > 0 && (
              <p className="text-xs text-slate-400">
                It made {confirmDelete.artifacts.length} artifact{confirmDelete.artifacts.length > 1 ? 's' : ''}: {confirmDelete.artifacts.map((a) => a.name).join(', ')}.
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <button className="btn-ghost px-3 text-sm" onClick={() => setConfirmDelete(null)}>
                Cancel
              </button>
              {confirmDelete.artifacts.length > 0 && (
                <button className="btn bg-red-700 px-3 text-sm hover:bg-red-600" onClick={() => onDelete(confirmDelete, true)}>
                  Delete chat + artifacts
                </button>
              )}
              <button className="btn bg-red-600 px-3 text-sm hover:bg-red-500" onClick={() => onDelete(confirmDelete, false)}>
                Delete chat only
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
