import type { ChatEvent } from '@hivemind/shared';
import { useEffect, useRef, useState } from 'react';
import { fileUrl, setFileRoute } from '../components/AnswerView';
import type { StoredMessage } from '../chat/chatApi';
import { openSharedChat, sendSharedPrompt, ShareGone, sharedFileUrl, type SharedChat } from '../chat/shareApi';
import { TurnView } from '../chat/TurnView';
import { Loading } from '../components/Motion';

const MAX_PICTURES = 4;

const readAsDataUrl = (f: File) =>
  new Promise<string>((ok, fail) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result));
    r.onerror = () => fail(r.error);
    r.readAsDataURL(f);
  });

/**
 * The page behind a shared chat link (/share/<token>): no login, nothing else of HiveMind. Shows that one chat and,
 * on a "can prompt" link, a message box. It reloads now and then, so a stopped or deleted link closes the page.
 */
export function SharePage({ token }: { token: string }) {
  const [chat, setChat] = useState<SharedChat | null>(null);
  const [gone, setGone] = useState<string | null>(null);
  const [live, setLive] = useState<ChatEvent[] | null>(null);
  const [text, setText] = useState('');
  const [pictures, setPictures] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const abortRef = useRef<(() => void) | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Pictures come through this link; the link never leaks to other sites through the Referer header.
    setFileRoute((path, inline) => sharedFileUrl(token, path, inline));
    const meta = document.createElement('meta');
    meta.name = 'referrer';
    meta.content = 'no-referrer';
    document.head.appendChild(meta);
  }, [token]);

  const load = async () => {
    try {
      const c = await openSharedChat(token);
      setChat(c);
      document.title = `${c.title} · shared chat`;
    } catch (e) {
      if (e instanceof ShareGone) {
        abortRef.current?.();
        setGone(e.message);
      }
    }
  };

  useEffect(() => {
    void load();
    const t = setInterval(() => !busyRef.current && void load(), 5000);
    return () => clearInterval(t);
  }, [token]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [chat?.messages.length, live?.length]);

  const send = async (prompt: string) => {
    const t = prompt.trim();
    if ((!t && !pictures.length) || busyRef.current || !chat) return;
    busyRef.current = true;
    setError(null);
    setText('');
    const imgs = pictures;
    setPictures([]);
    const events: ChatEvent[] = [];
    setLive([]);
    const run = sendSharedPrompt(token, { text: t, images: imgs }, (ev) => {
      if (ev.type === 'user') {
        setChat((c) => (c ? { ...c, messages: [...c.messages, ev.message] } : c));
        return;
      }
      if (ev.type === 'queued') return; // R68: only the owner's own page shows a waiting line
      if (ev.type === 'live') return; // R164: the live view is the owner's own (the server does not send it here either)
      events.push(ev);
      setLive([...events]);
    });
    abortRef.current = run.abort;
    try {
      await run.done;
    } catch (e) {
      if (e instanceof ShareGone) setGone(e.message);
      else if ((e as Error).name !== 'AbortError') setError((e as Error).message);
    } finally {
      abortRef.current = null;
      busyRef.current = false;
      setLive(null);
      void load();
    }
  };

  const addFiles = async (files: FileList | File[]) => {
    const list = [...files].filter((f) => f.type.startsWith('image/')).slice(0, MAX_PICTURES - pictures.length);
    const urls = await Promise.all(list.map(readAsDataUrl));
    setPictures((p) => [...p, ...urls].slice(0, MAX_PICTURES));
  };

  if (gone)
    return (
      <div className="mx-auto mt-24 max-w-md rounded-lg border border-[#30363d] bg-[#161b22] p-6 text-center">
        <div className="mb-2 text-3xl">🔗</div>
        <p className="text-slate-200">{gone}</p>
        <p className="mt-1 text-sm text-slate-500">Ask the person who shared it for a new link.</p>
      </div>
    );
  if (!chat) return <Loading className="mt-24 text-center text-sm text-slate-500" />;

  const canPrompt = chat.kind === 'prompt';
  const busy = !!live || chat.busy;
  const userBubble = (m: StoredMessage) => (
    <div key={m.id} className="ml-auto w-fit max-w-[80%] space-y-1.5">
      {m.images?.length ? (
        <div className="flex flex-wrap justify-end gap-1.5">
          {m.images.map((p) => (
            <a key={p} href={fileUrl(p)} target="_blank" rel="noreferrer" className="overflow-hidden rounded-lg border border-[#30363d]">
              <img src={fileUrl(p)} alt="" className="h-28 w-auto object-cover" />
            </a>
          ))}
        </div>
      ) : null}
      {m.text && <div className="whitespace-pre-wrap rounded-2xl bg-indigo-600/25 px-4 py-2 text-sm text-slate-100">{m.text}</div>}
    </div>
  );

  return (
    <div className="mx-auto flex h-[100dvh] max-w-3xl flex-col">
      <header className="flex items-center gap-2 border-b border-[#30363d] px-4 py-3">
        <span className="min-w-0 flex-1 truncate font-medium text-slate-100" title={chat.title}>
          {chat.title}
        </span>
        <span className="shrink-0 rounded-full border border-[#30363d] px-2 py-0.5 text-xs text-slate-400">{canPrompt ? 'Shared chat · you can prompt' : 'Shared chat · read only'}</span>
      </header>
      <main className="flex-1 space-y-4 overflow-y-auto px-4 py-4">
        {chat.messages.length === 0 && !live && <p className="text-center text-sm text-slate-500">No messages yet.</p>}
        {chat.messages.map((m) =>
          m.role === 'user' ? (
            userBubble(m)
          ) : (
            <div key={m.id} className="max-w-[92%] rounded-2xl border border-[#30363d] bg-[#161b22] px-4 py-3">
              <TurnView events={[...(m.events ?? []), { type: 'done', message: m }]} onAnswer={canPrompt && !busy ? (a) => void send(a) : undefined} onOpenImage={(p) => window.open(fileUrl(p), '_blank', 'noreferrer')} />
            </div>
          ),
        )}
        {live && (
          <div className="max-w-[92%] rounded-2xl border border-[#30363d] bg-[#161b22] px-4 py-3">
            <TurnView events={live} live />
          </div>
        )}
        {!live && chat.busy && <p className="animate-pulse text-xs text-slate-500">An answer is being written…</p>}
        <div ref={endRef} />
      </main>
      {canPrompt && (
        <form
          className="space-y-2 border-t border-[#30363d] px-4 py-3"
          onSubmit={(e) => {
            e.preventDefault();
            void send(text);
          }}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            void addFiles(e.dataTransfer.files);
          }}
        >
          {error && <div className="rounded-md border border-red-800 bg-red-950/40 p-2 text-xs text-red-200">{error}</div>}
          {pictures.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {pictures.map((p, i) => (
                <span key={i} className="relative">
                  <img src={p} alt="" className="h-14 w-14 rounded border border-[#30363d] object-cover" />
                  <button type="button" className="absolute -right-1 -top-1 rounded-full bg-black px-1 text-xs text-slate-300" onClick={() => setPictures((l) => l.filter((_, j) => j !== i))}>
                    ✕
                  </button>
                </span>
              ))}
            </div>
          )}
          <div className="flex items-end gap-2">
            <label className="btn-ghost h-11 cursor-pointer px-3" title="Add a picture">
              📎
              <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden onChange={(e) => e.target.files && void addFiles(e.target.files)} />
            </label>
            <textarea
              className="input min-h-11 flex-1 resize-none"
              rows={2}
              placeholder={busy ? 'Wait until the answer is done…' : 'Write a message'}
              value={text}
              maxLength={20000}
              onChange={(e) => setText(e.target.value)}
              onPaste={(e) => {
                const files = [...e.clipboardData.files];
                if (files.length) void addFiles(files);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void send(text);
                }
              }}
            />
            <button type="submit" className="btn h-11 shrink-0 px-4" disabled={busy || (!text.trim() && !pictures.length)}>
              Send
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
