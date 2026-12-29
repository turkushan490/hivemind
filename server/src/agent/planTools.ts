// R294: the chat's own agenda: remind_me, schedule_task, notify_me, wake_up_later. They write in one stored list
// (services/chatPlans.ts). A guest on a shared link plans nothing; a planned turn may tell the owner something or plan
// its own next step, but not start new planned tasks.
import type { Chat } from '@hivemind/shared';
import type { User } from '../api/auth.js';
import { now } from '../clock.js';
import { addNotice, addPlan, changePlan, deletePlan, getPlan, listPlans, MAX_PLANS, type Plan, sayMoment, sayRepeat, turnBy, whenOf } from '../services/chatPlans.js';
import { messagesOfAnyChat } from '../services/hivebotChatStore.js';
import { boxTool as t, type Json, list, N, oneOf, S, str } from './boxKit.js';
import type { AgentTool } from './chatAgent.js';
import { askFirst, confirmed } from './workflowTools.js';

/** A chat that wakes itself this often without a word from the user stops doing so. */
export const MAX_WAKES = 10;

const WHEN = {
  at: { type: 'string', description: '"YYYY-MM-DD HH:MM" local time, or "HH:MM"' },
  in_minutes: N,
  days: { ...list(S), description: 'To repeat: mon, tue, … sun, or ["every"] for every day' },
};

export function planTools(o: { user: User; chat: Pick<Chat, 'id' | 'lock'>; /** The user's message of this turn (a pressed button is its text). */ now?: string }): AgentTool[] {
  const hidden = o.chat.lock === 'unlocked';
  const base = { ownerId: o.user.id, chatId: o.chat.id, hidden };
  const guard = (planned = false) => {
    const by = turnBy(o.chat.id);
    if (by === 'guest') throw new Error('Only the owner of this chat can plan something');
    if (by === 'planned' && !planned) throw new Error('This turn was started by a planned task: it cannot plan new tasks. Do the task and write the answer; use wake_up_later when you must go on later');
  };
  const line = (p: Plan) =>
    `- ${p.id}: ${p.kind === 'remind' ? 'reminder' : p.kind === 'task' ? 'task' : p.kind === 'wait' ? 'waiting' : 'wake-up'} “${p.text.slice(0, 160)}”, ${sayRepeat(p)}${p.nextAt && p.enabled ? `, next ${sayMoment(p.nextAt)}` : p.nextAt ? ', switched off' : ', over'}${p.lastResult ? ` (last time: ${p.lastResult})` : ''}${p.chatId === o.chat.id ? '' : ' [other chat]'}`;
  const own = (v: unknown): Plan => {
    const id = str(v, 'the id (from action "list")');
    const p = getPlan(o.user.id, id);
    // One of the other lock state is not there for this chat.
    if (!p || p.hidden !== hidden) throw new Error(`There is no plan "${id}". What there is:\n${listPlans(o.user.id, hidden).map(line).join('\n') || 'nothing'}`);
    return p;
  };

  return [
    t('remind_me', 'a reminder at a time you say, once or repeating', 'Reminds the user of something at a time: a message in HiveMind. Give at or in_minutes.', { text: { type: 'string', description: 'What to remind them of' }, ...WHEN }, ['text'], (a) => `Planning a reminder: ${String(a.text ?? '').slice(0, 50)}`, async (a) => {
      guard();
      const p = addPlan({ ...base, kind: 'remind', text: str(a.text, 'text: what to remind the user of'), when: whenOf(a) });
      return { text: `Planned (id ${p.id}): the user gets “${p.text}” ${p.days.length || p.everyMin ? `${sayRepeat(p)}, first on` : 'on'} ${sayMoment(p.nextAt!)}. It shows in HiveMind itself, so say that HiveMind must be open to see it.` };
    }),
    t(
      'schedule_task',
      'do a task later or every day or week by yourself; list, change, delete or run planned things',
      'Plans work this chat does by itself later: at that time the task is sent in this chat and you answer it. action: add (task + at/in_minutes, days or every_minutes to repeat), list (also reminders), change, delete, run_now (id from list).',
      { action: oneOf('add', 'list', 'change', 'delete', 'run_now'), task: { type: 'string', description: 'The whole task in words, so it can be done without this conversation' }, id: S, ...WHEN, every_minutes: { type: 'number', description: '15 or more' }, on: { type: 'boolean', description: 'change: switch it off or on' } },
      ['action'],
      (a) => (a.action === 'list' ? 'Looking at the planned things' : a.action === 'add' ? `Planning: ${String(a.task ?? '').slice(0, 50)}` : `Planned things: ${String(a.action ?? '').replace('_', ' ')}`),
      async (a: Json) => {
        if (a.action === 'list') {
          guard(true);
          const all = listPlans(o.user.id, hidden);
          return { text: all.length ? `It is now ${sayMoment(now().getTime())}.\n${all.map(line).join('\n')}` : 'Nothing is planned.' };
        }
        guard();
        const when = ['at', 'in_minutes', 'days', 'every_minutes'].some((k) => a[k] !== undefined && a[k] !== '');
        if (a.action === 'add' || a.action === undefined) {
          const p = addPlan({ ...base, kind: 'task', text: str(a.task, 'task: what to do, in words'), when: whenOf(a) });
          return { text: `Planned (id ${p.id}): ${sayRepeat(p)}, first on ${sayMoment(p.nextAt!)}. It then runs in this chat with the same rules; it waits while another chat is being answered, and it asks before anything risky.${hidden ? ' This chat is unlocked: it only runs while unlock mode is on.' : ''}` };
        }
        const p = own(a.id);
        const what = `${p.kind === 'remind' ? 'reminder' : 'task'} “${p.text.slice(0, 80)}”`;
        // Something another chat planned: the owner says yes first.
        if (p.chatId !== o.chat.id && a.action !== 'run_now') {
          const key = `plan:${a.action}:${p.id}`;
          if (!confirmed(o.chat.id, key, o.now)) return askFirst(o.chat.id, key, `${a.action === 'delete' ? 'Delete' : 'Change'} the ${what} that another chat planned?`, `Yes, ${a.action} it`, 'No, leave it');
        }
        if (a.action === 'delete') {
          deletePlan(o.user.id, p.id);
          return { text: `Deleted: the ${what}.` };
        }
        if (a.action === 'run_now') {
          if (p.kind !== 'task' && p.kind !== 'wake') throw new Error('Only a task can run now');
          changePlan(o.user.id, p.id, { runNow: true });
          return { text: `The ${what} starts within about a minute after this answer${p.chatId === o.chat.id ? '' : ', in its own chat'}. Do not do it here as well.` };
        }
        if (a.action !== 'change') throw new Error('action is add, list, change, delete or run_now');
        if (!when && a.task === undefined && a.on === undefined) throw new Error('Say what changes: task, at, days, every_minutes or on');
        // Only new days: the time stays.
        const w = when ? whenOf({ ...a, ...(a.days !== undefined && a.at === undefined && a.in_minutes === undefined && p.time && { at: p.time }), ...(a.at !== undefined && a.days === undefined && a.every_minutes === undefined && p.days.length && { days: p.days }) }) : undefined;
        const n = changePlan(o.user.id, p.id, { ...(a.task !== undefined && { text: String(a.task) }), ...(w && { when: w }), ...(a.on !== undefined && { enabled: a.on === true }) });
        return { text: `Changed:\n${line(n)}` };
      },
    ),
    t('notify_me', 'put a message on the user’s screen in HiveMind', 'Shows a short message on the page of the user, also when they look at another part of HiveMind. For when long work is done or something needs them.', { text: S }, ['text'], () => 'Sending a message to your screen', async (a) => {
      guard(true);
      addNotice({ ...base, text: str(a.text, 'text: the message') });
      return { text: 'It is on the user’s screen in HiveMind (or shows when they open it).' };
    }),
    t('wake_up_later', 'go on with this work by yourself after some minutes', 'Ends your work for now and lets this chat go on by itself after some minutes, with your note. For waiting on something slow.', { minutes: { type: 'number', description: '2 to 1440' }, note: { type: 'string', description: 'What to do then' } }, ['minutes', 'note'], (a) => `Going on in ${a.minutes ?? '?'} minutes`, async (a) => {
      guard(true);
      const minutes = Math.round(Number(a.minutes));
      if (!Number.isFinite(minutes) || minutes < 2 || minutes > 1440) throw new Error('minutes goes from 2 to 1440 (a day). For later than that use schedule_task');
      const all = messagesOfAnyChat(o.user.id, o.chat.id).filter((m) => m.role === 'user');
      const mine = all.length - 1 - all.findLastIndex((m) => !m.meta?.planned && !m.meta?.auto);
      if (mine >= MAX_WAKES) throw new Error(`This chat went on by itself ${mine} times without a word from the user. Stop here: write what is still open and let the user decide`);
      const open = listPlans(o.user.id, hidden).find((p) => p.kind === 'wake' && p.chatId === o.chat.id && p.enabled && p.nextAt);
      const when = whenOf({ in_minutes: minutes });
      const text = str(a.note, 'note: what to do then');
      const p = open ? changePlan(o.user.id, open.id, { text, when }) : addPlan({ ...base, kind: 'wake', text, when });
      return { text: `This chat goes on by itself on ${sayMoment(p.nextAt!)}. Now write a short answer: what is done, and that you go on then.` };
    }),
  ];
}
export { MAX_PLANS };
