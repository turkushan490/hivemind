// The chat agent's own to-do list (like Claude's): it writes its steps, marks them doing/done, and adds steps when one
// fails. The turn reads it to see real progress (a step done) and to tell the user where it is.
import type { AgentTool } from './chatAgent.js';

export type TodoStatus = 'todo' | 'doing' | 'done' | 'dropped';
export interface TodoItem {
  text: string;
  status: TodoStatus;
}

const STATUS = new Set<string>(['todo', 'doing', 'done', 'dropped']);
const ALIAS: Record<string, TodoStatus> = { in_progress: 'doing', pending: 'todo', completed: 'done', cancelled: 'dropped' };

export class TodoList {
  items: TodoItem[] = [];
  /** Lines for the user since the last read (the plan, steps added, a step done). */
  private said: string[] = [];

  /** Replace the list (the model always sends the whole list). Returns how many steps got done by this change. */
  set(raw: unknown): number {
    const list = Array.isArray(raw) ? raw : [];
    const next: TodoItem[] = [];
    for (const r of list.slice(0, 60)) {
      const o = (typeof r === 'string' ? { text: r } : r ?? {}) as Record<string, unknown>;
      const text = String(o.text ?? o.step ?? o.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
      if (!text) continue;
      const s = String(o.status ?? 'todo').toLowerCase();
      next.push({ text, status: STATUS.has(s) ? (s as TodoStatus) : ALIAS[s] ?? 'todo' });
    }
    const first = !this.items.length;
    const wasDone = new Set(this.items.filter((i) => i.status === 'done').map((i) => i.text));
    const added = next.filter((n) => !this.items.some((i) => i.text === n.text));
    this.items = next;
    const doneNow = next.filter((i) => i.status === 'done' && !wasDone.has(i.text));
    if (first && next.length) this.said.push(`My to-do list: ${next.map((x, i) => `${i + 1}) ${x.text.replace(/[.\s]+$/, '')}`).join(' ')}`);
    else if (added.length) this.said.push(`Added ${added.length} step${added.length > 1 ? 's' : ''}: ${added.map((a) => a.text).join('; ')}`);
    const total = next.filter((i) => i.status !== 'dropped').length;
    const done = next.filter((i) => i.status === 'done').length;
    for (const d of doneNow) this.said.push(`✓ ${d.text} (${done} of ${total} done)`);
    return doneNow.length;
  }

  open(): TodoItem[] {
    return this.items.filter((i) => i.status === 'todo' || i.status === 'doing');
  }

  /** The lines to show the user since the last call. */
  take(): string[] {
    return this.said.splice(0);
  }

  text(): string {
    if (!this.items.length) return 'Your to-do list is empty.';
    const mark: Record<TodoStatus, string> = { todo: '[ ]', doing: '[>]', done: '[x]', dropped: '[-]' };
    return this.items.map((i, n) => `${n + 1}. ${mark[i.status]} ${i.text}`).join('\n');
  }
}

export function todoTool(list: TodoList): AgentTool {
  return {
    def: {
      type: 'function',
      function: {
        name: 'todo',
        description:
          'Your own to-do list for this request. Call it first with your steps (status "todo"); set a step to "doing" when you start it and "done" when its check passed. When a step fails, ADD steps to fix it (always send the whole list). Steps you will not do: "dropped". Finish only when no step is open.',
        parameters: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              description: 'The whole list, in order.',
              items: { type: 'object', properties: { text: { type: 'string' }, status: { type: 'string', enum: ['todo', 'doing', 'done', 'dropped'] } }, required: ['text', 'status'] },
            },
          },
          required: ['items'],
        },
      },
    },
    label: () => 'Updating its to-do list',
    run: async (a) => {
      list.set(a.items);
      return { text: `To-do list now:\n${list.text()}` };
    },
  };
}
