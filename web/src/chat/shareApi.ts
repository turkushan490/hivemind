// Shared chat links: the owner's calls (Share button, Shared links tab) and the guest page's calls (no login).
import { api } from '../api';
import type { StoredMessage, TurnEvent } from './chatApi';

export type ShareKind = 'read' | 'prompt';

export interface ChatShare {
  id: string;
  token: string;
  chatId: string;
  chatTitle: string;
  kind: ShareKind;
  active: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

export const KIND_LABEL: Record<ShareKind, string> = { read: 'Read only', prompt: 'Can prompt' };

export const shareUrl = (token: string) => `${location.origin}/share/${token}`;

/** SQLite "YYYY-MM-DD HH:MM:SS" (UTC) as local time. */
export const when = (t: string | null) => (t ? new Date(t.replace(' ', 'T') + 'Z').toLocaleString() : 'never');

// ---- Owner ----

export const listShares = (chatId?: string) => api<{ shares: ChatShare[] }>(`/api/shares${chatId ? `?chat=${encodeURIComponent(chatId)}` : ''}`).then((r) => r.shares);
export const createShare = (chatId: string, kind: ShareKind) => api<ChatShare>(`/api/chats/${chatId}/shares`, { body: { kind } });
export const setShareActive = (id: string, active: boolean) => api<ChatShare>(`/api/shares/${id}`, { method: 'PATCH', body: { active } });
export const deleteShare = (id: string) => api(`/api/shares/${id}`, { method: 'DELETE' });
export const stopAllShares = () => api<{ stopped: number }>('/api/shares/stop-all', { method: 'POST' });
export const deleteAllShares = () => api<{ deleted: number }>('/api/shares', { method: 'DELETE' });

// ---- Guest ----

export interface SharedChat {
  title: string;
  kind: ShareKind;
  busy: boolean;
  messages: StoredMessage[];
}

export class ShareGone extends Error {}

export async function openSharedChat(token: string): Promise<SharedChat> {
  const res = await fetch(`/api/share/${encodeURIComponent(token)}`, { cache: 'no-store' });
  const data = await res.json().catch(() => ({}));
  if (res.status === 404) throw new ShareGone((data as { error?: string }).error ?? 'This link does not work (anymore)');
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  return data as SharedChat;
}

export const sharedFileUrl = (token: string, path: string, inline: boolean) =>
  `/api/share/${encodeURIComponent(token)}/file?${inline ? 'inline=1&' : ''}path=${encodeURIComponent(path)}`;

/** A guest prompt, streamed like the chat page's turn. The returned abort ends it on this side. */
export function sendSharedPrompt(token: string, input: { text: string; images: string[] }, onEvent: (ev: TurnEvent) => void): { done: Promise<void>; abort: () => void } {
  const ctl = new AbortController();
  const done = (async () => {
    const res = await fetch(`/api/share/${encodeURIComponent(token)}/turn`, {
      method: 'POST',
      signal: ctl.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok || !res.body) {
      const e = await res.json().catch(() => ({}));
      if (res.status === 404) throw new ShareGone((e as { error?: string }).error ?? 'This link does not work (anymore)');
      throw new Error((e as { error?: string }).error ?? `HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done: finished, value } = await reader.read();
      if (finished) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 2);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') return;
        try {
          onEvent(JSON.parse(data) as TurnEvent);
        } catch {
          // A half-written frame: ignore it.
        }
      }
    }
  })();
  return { done, abort: () => ctl.abort() };
}
