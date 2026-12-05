// The tools the chat agent can call: make projects, write/read files in them, copy chat pictures into them, make
// workflows, and hand the user links. Everything goes through the same project/file services the Projects page uses,
// so the agent can never reach outside the owner's own projects.
import { randomUUID } from 'node:crypto';
import type { Chat } from '@hivemind/shared';
import { db } from '../db/index.js';
import type { User } from '../api/auth.js';
import { readOwnFile } from '../services/files.js';
import { createProject, findProject, listProjects, previewUrl, projectTree, readProjectText, recordChanges, writeProjectFile } from '../services/projects.js';
import type { AgentTool, ChatPicture, WorkflowDesign } from './chatAgent.js';

const str = (v: unknown, what: string): string => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) throw new Error(`Give ${what}`);
  return s;
};

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[]): AgentTool['def'] => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});

const PROJECT = { type: 'string', description: 'Project name or id' };

export function chatTools(o: {
  user: User;
  chat: Chat;
  model: string;
  chatPictures: ChatPicture[];
  designWorkflow?: (x: { ownerId: string; modelId: string; message: string; signal: AbortSignal }) => Promise<WorkflowDesign>;
}): AgentTool[] {
  const { user, chat } = o;
  // Models copy what they saw earlier: a name, an id, or a preview link (/api/projects/preview/<id>.<time>.<sig>/…).
  const project = (v: unknown) => {
    const raw = str(v, 'the project name');
    try {
      return findProject(user, raw);
    } catch (e) {
      const id = raw.replace(/^.*\/api\/projects\/preview\//, '').split(/[./]/)[0];
      if (id && id !== raw) return findProject(user, id);
      throw e;
    }
  };
  const record = (projectId: string, change: Parameters<typeof recordChanges>[1][number]) => {
    try {
      recordChanges(projectId, [change], `chat: ${chat.title}`.slice(0, 80));
    } catch {
      /* history is a nice-to-have */
    }
  };

  const tools: AgentTool[] = [
    {
      def: fn('list_projects', "List the user's projects (name and id).", {}, []),
      label: () => 'Looking at your projects',
      run: async () => {
        const list = listProjects(user);
        return { text: list.length ? list.map((p) => `- ${p.name} (id ${p.id})`).join('\n') : 'No projects yet.' };
      },
    },
    {
      def: fn(
        'create_project',
        'Create a new project (a folder on the Projects page). Use it when the user wants a project, website, app or files kept. Returns the project id.',
        { name: { type: 'string' }, description: { type: 'string' } },
        ['name'],
      ),
      label: (a) => `Creating project ${String(a.name ?? '')}`,
      run: async (a) => {
        const name = str(a.name, 'a project name');
        // Same name again: reuse it instead of making a second one.
        try {
          const existing = findProject(user, name);
          return { text: `Project "${existing.name}" already exists (id ${existing.id}); use it.`, link: '/?tab=projects' };
        } catch {
          /* new */
        }
        const p = createProject(user, name, { ...(typeof a.description === 'string' && { description: a.description }) });
        return { text: `Created project "${p.name}" (id ${p.id}).`, link: '/?tab=projects' };
      },
    },
    {
      def: fn('list_files', 'List the files in a project.', { project: PROJECT }, ['project']),
      label: (a) => `Looking in ${String(a.project ?? '')}`,
      run: async (a) => {
        const p = project(a.project);
        const files = projectTree(p).filter((f) => !(f as { dir?: boolean }).dir);
        return { text: files.length ? files.slice(0, 300).map((f) => `- ${f.path}`).join('\n') : 'The project is empty.' };
      },
    },
    {
      def: fn('read_file', 'Read a text file from a project.', { project: PROJECT, path: { type: 'string' } }, ['project', 'path']),
      label: (a) => `Reading ${String(a.path ?? '')}`,
      run: async (a) => {
        const p = project(a.project);
        const text = readProjectText(p, str(a.path, 'the file path'));
        if (text === undefined) throw new Error('Not a text file (or it does not exist)');
        return { text: text.slice(0, 20000) };
      },
    },
    {
      def: fn(
        'write_file',
        'Write a text file into a project (made or replaced; folders are made). Keep one call SHORT (at most about 150 lines): write a big file as a first part here and add the rest with append_file calls, so the user sees progress. For websites write index.html, style.css, script.js… with working content.',
        { project: PROJECT, path: { type: 'string', description: 'e.g. index.html or css/style.css' }, content: { type: 'string' } },
        ['project', 'path', 'content'],
      ),
      label: (a) => `Writing ${String(a.path ?? '')}`,
      run: async (a) => {
        const p = project(a.project);
        const path = str(a.path, 'the file path');
        const change = writeProjectFile(p, path, typeof a.content === 'string' ? a.content : String(a.content ?? ''), { byBlock: true });
        record(p.id, change);
        return { text: `Wrote ${change.path} (${change.status}). Link: ${previewUrl(p.id, change.path)}`, link: previewUrl(p.id, change.path) };
      },
    },
    {
      def: fn(
        'append_file',
        'Add text to the end of a file in a project (made if missing). Use it to write a big file in parts of at most about 150 lines after a first write_file.',
        { project: PROJECT, path: { type: 'string', description: 'e.g. index.html' }, content: { type: 'string' } },
        ['project', 'path', 'content'],
      ),
      label: (a) => `Adding to ${String(a.path ?? '')}`,
      run: async (a) => {
        const p = project(a.project);
        const path = str(a.path, 'the file path');
        const add = typeof a.content === 'string' ? a.content : String(a.content ?? '');
        const old = readProjectText(p, path) ?? '';
        const all = old && !old.endsWith('\n') && !add.startsWith('\n') ? `${old}\n${add}` : old + add;
        const change = writeProjectFile(p, path, all, { byBlock: true });
        record(p.id, change);
        return { text: `Added ${add.split('\n').length} lines to ${change.path} (now ${all.split('\n').length} lines). Link: ${previewUrl(p.id, change.path)}`, link: previewUrl(p.id, change.path) };
      },
    },
    {
      def: fn(
        'copy_chat_picture',
        'Copy a picture made earlier in this chat into a project (by its number in the list of pictures made in this chat).',
        {
          project: PROJECT,
          picture: { type: 'number', description: 'Number of the picture (1, 2, 3…)' },
          path: { type: 'string', description: 'Where in the project, e.g. images/picture-1.png' },
        },
        ['project', 'picture'],
      ),
      label: (a) => `Copying picture ${String(a.picture ?? '')} into ${String(a.project ?? '')}`,
      run: async (a) => {
        const p = project(a.project);
        const n = Number(a.picture);
        const pic = o.chatPictures.find((x) => x.n === n);
        if (!pic) throw new Error(`There is no picture ${String(a.picture)}: this chat has ${o.chatPictures.length} pictures (1-${o.chatPictures.length})`);
        const ext = pic.path.split('.').pop() || 'png';
        const path = typeof a.path === 'string' && a.path.trim() ? a.path.trim() : `images/picture-${n}.${ext}`;
        const change = writeProjectFile(p, path, readOwnFile(user, pic.path, { run: true }));
        record(p.id, change);
        return { text: `Copied picture ${n} to ${change.path}.`, link: previewUrl(p.id, change.path) };
      },
    },
    {
      def: fn(
        'file_link',
        'Get a link the user can click to open or download a file of a project (use it to give the user their files; no path = the project start page).',
        { project: PROJECT, path: { type: 'string' } },
        ['project'],
      ),
      label: (a) => `Link to ${String(a.path || a.project || '')}`,
      run: async (a) => {
        const p = project(a.project);
        const path = typeof a.path === 'string' ? a.path.trim() : '';
        const link = previewUrl(p.id, path);
        return { text: `Link: ${link}`, link };
      },
    },
  ];

  if (o.designWorkflow) {
    const design = o.designWorkflow;
    tools.push({
      def: fn(
        'make_workflow',
        'Make a HiveMind workflow (a canvas of blocks: models, skills, search, files, pictures…) from a description of what it should do, and save it so the user can open it on the Workflow tab.',
        { description: { type: 'string', description: 'What the workflow does, its inputs and outputs, which skill or model it uses' }, name: { type: 'string' } },
        ['description'],
      ),
      label: (a) => `Making workflow ${String(a.name ?? '')}`.trim(),
      run: async (a, signal) => {
        const d = await design({ ownerId: user.id, modelId: o.model, message: str(a.description, 'what the workflow should do'), signal });
        if (!d.graph) return { text: `Could not build a workflow: ${d.reply}` };
        const id = randomUUID().replace(/-/g, '').slice(0, 12);
        const name = (typeof a.name === 'string' && a.name.trim()) || d.name || 'Chat workflow';
        db.prepare(
          "INSERT INTO canvases (id, owner_id, name, description, graph, shared, folder, hidden, updated_at) VALUES (?, ?, ?, ?, ?, 0, 'From chat', ?, datetime('now'))",
        ).run(id, user.id, name.slice(0, 80), d.reply.slice(0, 500), JSON.stringify(d.graph), chat.lock === 'unlocked' ? 1 : 0);
        return {
          text: `Saved workflow "${name}" (id ${id}) in the folder "From chat"${d.ok ? '' : ` (warnings: ${d.note})`}. ${d.reply}`,
          link: '/?tab=canvas',
          artifact: { kind: 'workflow', id, name },
        };
      },
    });
  }
  return tools;
}
