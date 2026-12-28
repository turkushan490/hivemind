// R294: longer work and the chats themselves: wait_for (go on when a page, file or run changed), new_chat (a task to its
// own chat) and manage_chats (rename, archive). Only the owner's own chats of the same lock state; nothing is deleted.
import { readFileSync } from 'node:fs';
import type { Chat, ChatAttachment } from '@hivemind/shared';
import type { User } from '../api/auth.js';
import { now } from '../clock.js';
import { findChatFile, saveInChatFolder } from '../services/chatFolder.js';
import { addPlan, sayMoment, turnBy } from '../services/chatPlans.js';
import { createChat, listChats, renameChat, setAttachments } from '../services/chatStore.js';
import { safePath } from '../services/files.js';
import { startWait } from '../services/waitFor.js';
import { boxTool as t, type Json, list, N, oneOf, S, str } from './boxKit.js';
import type { AgentTool } from './chatAgent.js';
import { askFirst, confirmed } from './workflowTools.js';

export interface WorkOpts {
  user: User;
  chat: Pick<Chat, 'id' | 'lock' | 'title'>;
  project: (v: unknown) => { id: string; name: string };
  now?: string;
  /** Archives chats of this user (tests pass a stand-in). */
  archive?: (user: User, chats: { id: string; title: string }[]) => Promise<{ archived: { title: string }[]; skipped: { title: string; why: string }[] }>;
}

export function workTools(o: WorkOpts): AgentTool[] {
  const hidden = o.chat.lock === 'unlocked';
  const owner = (what: string, planned = false) => {
    const by = turnBy(o.chat.id);
    if (by === 'guest') throw new Error(`Only the owner of this chat can ${what}`);
    if (by === 'planned' && !planned) throw new Error(`This turn was started by a planned task: it cannot ${what}. Say in your answer what the user can do`);
  };
  /** This user's chats of the same lock state. */
  const mine = () => listChats(o.user.id).filter((c) => (c.lock === 'unlocked') === hidden);
  const pick = (v: unknown): Chat => {
    const want = str(v, 'the chat (its id or title from action "list")');
    const all = mine();
    const same = all.filter((c) => c.title.toLowerCase() === want.toLowerCase());
    const hit = all.find((c) => c.id === want) ?? (same.length === 1 ? same[0] : undefined);
    if (hit) return hit;
    throw new Error(same.length ? `${same.length} chats are called "${want}": use the id. ${same.map((c) => `${c.id} (${c.updatedAt.slice(0, 16)})`).join(', ')}` : `There is no chat "${want}". Use action "list" first`);
  };

  return [
    t(
      'wait_for',
      'wait until a page, a file or a workflow run changes, then go on by yourself',
      'Waits until something changes, then this chat goes on with your note. page: a web address. file: a file name of this chat (or of project). run: the id of a workflow run. words: only when these words are there. Ends your work for now.',
      { page: S, file: S, project: S, run: S, words: S, note: { type: 'string', description: 'What to do then' }, hours: { type: 'number', description: 'Give up after this long (default 24, at most 336)' } },
      ['note'],
      (a) => `Waiting for ${String(a.page ?? a.file ?? a.run ?? '').slice(0, 60)}`,
      async (a) => {
        owner('let this chat wait for something', true);
        const note = str(a.note, 'note: what to do then');
        const kinds = (['page', 'file', 'run'] as const).filter((k) => String(a[k] ?? '').trim());
        if (kinds.length !== 1) throw new Error('Give one of these: page, file or run');
        const what = kinds[0] === 'run' ? 'job' : kinds[0];
        const hours = a.hours === undefined || a.hours === '' ? 24 : Number(a.hours);
        if (!(hours > 0 && hours <= 336)) throw new Error('hours goes from 1 to 336 (two weeks)');
        const every = what === 'page' ? (hours > 48 ? 30 : 10) : 1;
        const from = now().getTime();
        const project = what === 'file' && a.project ? o.project(a.project).id : undefined;
        const words = String(a.words ?? '').trim().slice(0, 200);
        const data = await startWait(o.user, o.chat.id, { what, on: String(a[kinds[0]]).trim(), ...(words && { words }), ...(project && { project }), every, until: from + hours * 3_600_000 }, hidden);
        const p = addPlan({ ownerId: o.user.id, chatId: o.chat.id, hidden, kind: 'wait', text: note, when: { nextAt: from + every * 60_000, days: [] }, data: { ...data } });
        return { text: `Waiting (id ${p.id}): HiveMind looks every ${every === 1 ? 'minute' : `${every} minutes`}, until ${sayMoment(data.until)}. This chat goes on by itself when it happens. Now write a short answer: what you wait for, and what you do then.` };
      },
    ),
    t(
      'new_chat',
      'move a task to its own new chat',
      'Starts a new chat with a task; it is worked on there by itself, next to this one. That chat knows nothing of this one: write everything it must know in task.',
      { title: S, task: { type: 'string', description: 'The whole task with all facts, wishes and names' }, project: { type: 'string', description: 'A project to take along' }, files: { ...list(S), description: 'Files of this chat to copy along' } },
      ['title', 'task'],
      (a) => `Starting a new chat: ${String(a.title ?? '').slice(0, 50)}`,
      async (a) => {
        owner('start a new chat');
        const title = str(a.title, 'a title').slice(0, 100);
        const task = str(a.task, 'task: what must be done there');
        if (task.length < 30) throw new Error('The new chat does not know this conversation: write in task everything it needs (what, for whom, which names and numbers)');
        const project = a.project ? o.project(a.project) : undefined;
        const files = [a.files].flat().filter(Boolean).slice(0, 20).map((f) => findChatFile(o.chat.id, String(f)));
        if (files.reduce((n, f) => n + f.size, 0) > 200_000_000) throw new Error('Those files are over 200 MB together: take fewer');
        const chat = createChat(o.user.id, { title, lock: o.chat.lock });
        if (project) setAttachments(o.user.id, chat.id, [{ kind: 'project', id: project.id, name: project.name } satisfies ChatAttachment]);
        for (const f of files) saveInChatFolder(o.user.id, chat, f.name, readFileSync(safePath(f.path)));
        const text = `${task}${files.length ? `\n\nFiles in this chat: ${files.map((f) => f.name).join(', ')}` : ''}`;
        addPlan({ ownerId: o.user.id, chatId: chat.id, hidden, kind: 'task', text, when: { nextAt: now().getTime(), days: [] }, data: { from: o.chat.title.slice(0, 80) || 'another chat' } });
        const link = `/?tab=chat&chat=${chat.id}`;
        return { text: `The new chat [${title.replace(/[[\]]/g, '')}](${link}) is there. It starts within about a minute after this answer; the user gets a message when it is done. Do not do that task here as well.`, link };
      },
    ),
    t(
      'manage_chats',
      'find, rename or archive your chats',
      'The chats of the user. action: list (find = words of the title), rename (chat + title), archive (chats: takes them out of the list; they can be brought back). Never deletes.',
      { action: oneOf('list', 'rename', 'archive'), find: S, chat: { type: 'string', description: 'Id or title; "this" = this chat' }, title: S, chats: list(S), count: N },
      ['action'],
      (a) => (a.action === 'list' ? 'Looking at your chats' : `${a.action === 'archive' ? 'Archiving' : 'Renaming'} a chat`),
      async (a: Json) => {
        owner('change chats');
        if (a.action === 'list') {
          const words = String(a.find ?? '').toLowerCase().split(/\s+/).filter(Boolean);
          const all = mine().filter((c) => words.every((w) => c.title.toLowerCase().includes(w)));
          const max = Math.max(1, Math.min(100, Math.round(Number(a.count) || 30)));
          return { text: all.length ? `${all.length} chats${all.length > max ? `, the newest ${max}` : ''}:\n${all.slice(0, max).map((c) => `- ${c.id}: ${c.title} (${c.updatedAt.slice(0, 10)}${c.pinned ? ', pinned' : ''}${c.id === o.chat.id ? ', this chat' : ''})`).join('\n')}` : 'No chats like that.' };
        }
        if (a.action === 'rename') {
          const title = str(a.title, 'title: the new name').slice(0, 120);
          const c = String(a.chat ?? 'this').trim().toLowerCase() === 'this' ? mine().find((x) => x.id === o.chat.id) : pick(a.chat);
          if (!c) throw new Error('This chat is not in the list');
          // Another chat than this one: the owner says yes first.
          const key = `chat:rename:${c.id}`;
          const ok = c.id === o.chat.id ? { data: title } : confirmed(o.chat.id, key, o.now);
          if (!ok) return askFirst(o.chat.id, key, `Rename the chat “${c.title}” to “${title}”?`, 'Yes, rename it', 'No, leave it', title);
          renameChat(o.user.id, c.id, ok.data);
          return { text: `“${c.title}” is called “${String(ok.data)}” now.` };
        }
        if (a.action !== 'archive') throw new Error('action is list, rename or archive');
        const wanted = [a.chats ?? a.chat].flat().filter(Boolean);
        const key = 'chat:archive';
        const ok = confirmed(o.chat.id, key, o.now);
        if (ok) {
          const go = o.archive ?? (async (user, chats) => (await import('../api/chats.js')).archiveChats(user, chats));
          // Only what is still there and still of this lock state.
          const r = await go(o.user, mine().filter((c) => (ok.data as string[]).includes(c.id)));
          return { text: `Archived: ${r.archived.map((c) => c.title).join(', ') || 'nothing'}.${r.skipped.length ? ` Not: ${r.skipped.map((c) => `${c.title} (${c.why})`).join(', ')}.` : ''} They are under Archive and can be brought back.` };
        }
        if (!wanted.length) throw new Error('Give chats: the ids or titles');
        const all = [...new Map(wanted.slice(0, 50).map((x) => pick(x)).map((c) => [c.id, c])).values()];
        if (all.some((c) => c.id === o.chat.id)) throw new Error('This chat is answering now and cannot archive itself: the user can do that in the list');
        return askFirst(o.chat.id, key, `Archive ${all.length === 1 ? 'this chat' : `these ${all.length} chats`}? They leave the list and can be brought back.\n${all.slice(0, 20).map((c) => `- ${c.title}`).join('\n')}${all.length > 20 ? `\n… and ${all.length - 20} more` : ''}`, 'Yes, archive', 'No, leave them', all.map((c) => c.id));
      },
    ),
  ];
}
