// The HiveMind map: a graph of everything the owner's HiveMind did — chats (locked and unlocked), the models that
// answered, the tools the agent used, the files it wrote, pictures, workflows, skills and decision-model (Jev) use —
// for the whole HiveMind or for one chat. Read-only. Hidden workflows and memory are never part of it.
import type { ChatEvent } from '@hivemind/shared';
import { db } from '../db/index.js';
import type { User } from '../api/auth.js';
import { getChat, listChats } from './chatStore.js';
import { listProjects, projectTree } from './projects.js';
import { mirrorPath } from './chatMirror.js';
import { isUnlocked } from './unlock.js';
import { tree as memoryTree } from './memoryFiles.js';

export type MapKind = 'core' | 'hub' | 'chat' | 'model' | 'tool' | 'project' | 'file' | 'workflow' | 'skill' | 'picture' | 'decision' | 'helper' | 'memory' | 'agent' | 'conversation' | 'mdfile';
export interface MapNode {
  id: string;
  label: string;
  kind: MapKind;
  /** How much it was used (messages, calls, files…): the bubble size. */
  size: number;
  /** Shown when the mouse is on the bubble: what it is and what it did. */
  info: string;
  /** Where a click goes (a HiveMind tab or a preview link). */
  link?: string;
  lock?: 'locked' | 'unlocked';
}
export interface MapLink {
  source: string;
  target: string;
  weight: number;
}
export interface TreeItem {
  label: string;
  nodeId?: string;
  link?: string;
  children?: TreeItem[];
}
export interface HiveMap {
  title: string;
  /** Unlock mode is on: the unlocked area (unlocked chats) is part of the map. Off: only the normal area. */
  unlocked: boolean;
  nodes: MapNode[];
  links: MapLink[];
  tree: TreeItem[];
  stats: { label: string; value: number }[];
}

/** What the agent's tool rows mean, by their label ("Writing index.html", "Checking picture 3"…). */
const TOOL_KINDS: { re: RegExp; label: string; info: string }[] = [
  { re: /\(the coding model writes/i, label: 'Coding model writes code', info: 'The fast step model handed a code file to the coding model (write_code)' },
  { re: /^(Writing|Adding to|Changing) /i, label: 'Writing files', info: 'Files the agent wrote or changed in a project' },
  { re: /^Testing .* in a browser/i, label: 'Browser tests', info: 'The site was opened in a real browser: every page, button and game, at desktop and phone width, with a vision check of the screenshots' },
  { re: /^Checking picture|^Checking the background/i, label: 'Picture checks', info: 'A vision model compared a picture with a reference picture (right subject, no copies, safe for work)' },
  { re: /picture\(s\)|^Making pictures|^Starting \d+ picture/i, label: 'Making pictures', info: 'Pictures made with ComfyUI' },
  { re: /^Copying picture/i, label: 'Copying pictures', info: 'Pictures copied into a project' },
  { re: /^(Copying|Moving) chat file/i, label: 'Copying chat files', info: 'Chat files copied or moved into a project' },
  { re: /^(Reading|Looking (in|at)) /i, label: 'Looking around', info: 'Reading files and listing projects' },
  { re: /workflow/i, label: 'Workflows', info: 'Workflows the agent made or ran' },
  { re: /^Creating project/i, label: 'New projects', info: 'Projects the agent made' },
  { re: /image models|LoRA/i, label: 'Image models & LoRAs', info: 'Looking up ComfyUI checkpoints and LoRAs' },
];
const toolKind = (name: string) => TOOL_KINDS.find((k) => k.re.test(name)) ?? { label: 'Other tools', info: 'Other agent tools' };
const shortModel = (m: string) => m.split('/').slice(1).join('/').replace(/^hf\.co\//, '') || m;
const PREVIEW = /\/api\/projects\/preview\/([A-Za-z0-9_-]+)\.[^/]+\/(.+)$/;

type Row = { chat_id: string; role: string; meta: string | null; events: string | null; images: string | null; text: string; created_at: string };

/** What one chat used: models (answers, tokens), tool kinds, files, pictures, helper models. */
function usageOf(rows: Row[]) {
  const models = new Map<string, { answers: number; tokens: number; seconds: number }>();
  const tools = new Map<string, { n: number; info: string }>();
  const files = new Map<string, { project: string; path: string; link: string; n: number }>();
  const helpers = new Map<string, { n: number; why: string }>();
  let pictures = 0;
  const reasons: string[] = [];
  for (const r of rows) {
    if (r.images) pictures += (JSON.parse(r.images) as unknown[]).length;
    if (r.role !== 'assistant') continue;
    const meta = r.meta ? (JSON.parse(r.meta) as { model?: string; stats?: { outputTokens?: number; inputTokens?: number; seconds?: number } }) : {};
    if (meta.model) {
      const m = models.get(meta.model) ?? { answers: 0, tokens: 0, seconds: 0 };
      m.answers++;
      m.tokens += (meta.stats?.outputTokens ?? 0) + (meta.stats?.inputTokens ?? 0);
      m.seconds += meta.stats?.seconds ?? 0;
      models.set(meta.model, m);
    }
    for (const e of (r.events ? JSON.parse(r.events) : []) as ChatEvent[]) {
      if (e.type === 'tool' && e.status === 'done') {
        const k = toolKind(e.name);
        const t = tools.get(k.label) ?? { n: 0, info: k.info };
        t.n++;
        tools.set(k.label, t);
        const m = e.link ? PREVIEW.exec(e.link) : null;
        if (m && /^(Writing|Adding to|Changing|Copying)|writes /i.test(e.name)) {
          const key = `${m[1]}:${m[2]}`;
          const f = files.get(key) ?? { project: m[1], path: decodeURIComponent(m[2]), link: e.link!, n: 0 };
          f.n++;
          files.set(key, f);
        }
      } else if (e.type === 'model') {
        if (e.reason) reasons.push(`${shortModel(e.model)}: ${e.reason}`);
        if (!models.has(e.model)) models.set(e.model, { answers: 0, tokens: 0, seconds: 0 });
      } else if (e.type === 'watch') {
        const by = /^Picture check by ([^ ]+)/.exec(e.note);
        if (by) {
          const h = helpers.get(by[1]) ?? { n: 0, why: 'checks pictures (vision model — the writing model cannot see)' };
          h.n++;
          helpers.set(by[1], h);
        }
        const team = /Team for this task — ([^ ]+) \(fast\).*· ([^ ]+) \(coding model\).*· ([^ ]+) \(vision\)/.exec(e.note);
        if (team) {
          for (const [m, why] of [
            [team[1], 'fast step model: plans, looks around, copies, tests'],
            [team[2], 'coding model: writes every code file'],
            [team[3], 'vision model: checks pictures and screenshots'],
          ] as const) {
            const h = helpers.get(m) ?? { n: 0, why };
            h.n++;
            helpers.set(m, h);
          }
          reasons.push(e.note.replace(/^🔀 /, ''));
        }
      }
    }
  }
  return { models, tools, files, helpers, pictures, reasons };
}

const rowsOf = (ownerId: string, chatId?: string): Row[] =>
  (chatId
    ? db.prepare('SELECT m.chat_id, m.role, m.meta, m.events, m.images, m.text, m.created_at FROM chat_messages m WHERE m.chat_id = ? ORDER BY m.seq').all(chatId)
    : db.prepare('SELECT m.chat_id, m.role, m.meta, m.events, m.images, m.text, m.created_at FROM chat_messages m JOIN chats c ON c.id = m.chat_id WHERE c.owner_id = ? AND c.deleted_at IS NULL ORDER BY m.seq').all(ownerId)) as unknown as Row[];

/** The map of one chat: the chat in the middle, its models, tools, files, pictures and helper models around it. */
export function chatMap(user: User, chatId: string): HiveMap {
  const chat = getChat(user.id, chatId);
  // An unlocked chat belongs to the unlocked area: its map only while unlock mode is on.
  if (chat.lock === 'unlocked' && !isUnlocked(user)) throw Object.assign(new Error('Turn on unlock mode first'), { statusCode: 403 });
  const rows = rowsOf(user.id, chat.id);
  const u = usageOf(rows);
  const projects = new Map(listProjects(user).map((p) => [p.id, p.name]));
  const nodes: MapNode[] = [];
  const links: MapLink[] = [];
  const core = `chat:${chat.id}`;
  const turns = rows.filter((r) => r.role === 'user').length;
  nodes.push({ id: core, label: chat.title, kind: 'core', size: 30, lock: chat.lock === 'unlocked' ? 'unlocked' : 'locked', info: `This chat (${chat.lock === 'unlocked' ? 'unlocked' : 'locked'}): ${turns} messages from you, ${rows.length - turns} answers. Saved as ${mirrorPath(user, chat)}`, link: `/?tab=chat&chat=${chat.id}` });
  for (const [m, s] of u.models) {
    const id = `model:${m}`;
    const help = u.helpers.get(shortModel(m)) ?? u.helpers.get(m.split('/').pop() ?? m);
    nodes.push({ id, label: shortModel(m), kind: 'model', size: 6 + Math.min(20, s.answers * 2), info: `Model ${m}: wrote ${s.answers} answer${s.answers === 1 ? '' : 's'}, ${s.tokens.toLocaleString('en')} tokens, ${Math.round(s.seconds)} s${help ? ` — role: ${help.why}` : ''}`, link: '/?tab=settings' });
    links.push({ source: core, target: id, weight: 1 + s.answers });
  }
  for (const [m, h] of u.helpers) {
    if ([...u.models.keys()].some((k) => shortModel(k) === m || k.endsWith(`/${m}`))) continue;
    const id = `helper:${m}`;
    nodes.push({ id, label: m, kind: /jev|decide|clef/i.test(m) ? 'decision' : 'helper', size: 6 + Math.min(16, h.n * 2), info: `${m} — ${h.why} (${h.n}×)`, link: '/?tab=settings' });
    links.push({ source: core, target: id, weight: 1 + h.n });
  }
  for (const [label, t] of u.tools) {
    const id = `tool:${label}`;
    nodes.push({ id, label, kind: label === 'Picture checks' || label === 'Browser tests' ? 'helper' : 'tool', size: 5 + Math.min(18, t.n), info: `${t.info} — ${t.n}× in this chat` });
    links.push({ source: core, target: id, weight: 1 + t.n });
  }
  const seenProjects = new Set<string>();
  for (const [key, f] of u.files) {
    const pid = `project:${f.project}`;
    if (!seenProjects.has(f.project)) {
      seenProjects.add(f.project);
      nodes.push({ id: pid, label: projects.get(f.project) ?? f.project, kind: 'project', size: 14, info: `Project ${projects.get(f.project) ?? f.project}: files this chat wrote are linked to it`, link: '/?tab=projects' });
      links.push({ source: core, target: pid, weight: 2 });
    }
    const id = `file:${key}`;
    nodes.push({ id, label: f.path, kind: 'file', size: 4 + Math.min(10, f.n), info: `${f.path} in ${projects.get(f.project) ?? 'a project'} — written or changed ${f.n}×. Click to open it.`, link: f.link });
    links.push({ source: pid, target: id, weight: f.n });
    const tool = u.tools.has('Coding model writes code') ? 'tool:Coding model writes code' : u.tools.has('Writing files') ? 'tool:Writing files' : '';
    if (tool) links.push({ source: tool, target: id, weight: 1 });
  }
  if (u.pictures) {
    nodes.push({ id: 'pictures', label: `${u.pictures} pictures`, kind: 'picture', size: 6 + Math.min(16, u.pictures), info: `${u.pictures} pictures made or attached in this chat` });
    links.push({ source: core, target: 'pictures', weight: u.pictures });
    if (u.tools.has('Picture checks')) links.push({ source: 'tool:Picture checks', target: 'pictures', weight: 2 });
  }
  const tree: TreeItem[] = [
    { label: `Models (${u.models.size})`, children: [...u.models.keys()].map((m) => ({ label: shortModel(m), nodeId: `model:${m}` })) },
    { label: `Tools (${u.tools.size})`, children: [...u.tools.entries()].map(([l, t]) => ({ label: `${l} · ${t.n}×`, nodeId: `tool:${l}` })) },
    { label: `Files (${u.files.size})`, children: [...u.files.entries()].map(([k, f]) => ({ label: f.path, nodeId: `file:${k}`, link: f.link })) },
    { label: `Why it switched models (${u.reasons.length})`, children: u.reasons.slice(-20).map((r) => ({ label: r.slice(0, 160) })) },
    { label: `Messages (${turns})`, children: rows.filter((r) => r.role === 'user').slice(-40).map((r, i) => ({ label: `${i + 1}. ${r.text.replace(/\s+/g, ' ').slice(0, 70)}`, nodeId: core })) },
  ];
  const tokens = [...u.models.values()].reduce((a, s) => a + s.tokens, 0);
  return {
    title: chat.title,
    unlocked: isUnlocked(user),
    nodes,
    links: links.filter((l) => nodes.some((n) => n.id === l.target) && nodes.some((n) => n.id === l.source)),
    tree,
    stats: [
      { label: 'messages', value: rows.length },
      { label: 'models', value: u.models.size },
      { label: 'tool calls', value: [...u.tools.values()].reduce((a, t) => a + t.n, 0) },
      { label: 'files', value: u.files.size },
      { label: 'pictures', value: u.pictures },
      { label: 'tokens', value: tokens },
    ],
  };
}

/** The map of the whole HiveMind: locked and unlocked chats, models, tools, projects, workflows, skills, Jev. */
export function hiveMap(user: User): HiveMap {
  // Unlock mode off: the map is the normal area only — no unlocked chats, nothing they used, no hidden workflow runs.
  const open = isUnlocked(user);
  const chats = listChats(user.id).filter((c) => open || c.lock !== 'unlocked');
  const allowed = new Set(chats.map((c) => c.id));
  const rows = rowsOf(user.id).filter((r) => allowed.has(r.chat_id));
  const byChat = new Map<string, Row[]>();
  for (const r of rows) (byChat.get(r.chat_id) ?? byChat.set(r.chat_id, []).get(r.chat_id)!).push(r);
  const nodes: MapNode[] = [];
  const links: MapLink[] = [];
  const add = (n: MapNode) => (nodes.push(n), n.id);
  const core = add({ id: 'core', label: 'HiveMind', kind: 'core', size: 34, info: 'Your HiveMind: every chat, model, tool, project, workflow and skill, and how they connect' });
  const hubs = {
    locked: add({ id: 'hub:locked', label: 'Locked chats', kind: 'hub', size: 20, info: 'Safe-for-work chats', link: '/?tab=chat', lock: 'locked' }),
    ...(open && { unlocked: add({ id: 'hub:unlocked', label: 'Unlocked chats', kind: 'hub', size: 20, info: 'Unlocked chats (the unlocked area)', link: '/?tab=chat', lock: 'unlocked' }) }),
    models: add({ id: 'hub:models', label: 'Models', kind: 'hub', size: 20, info: 'Every model that answered a chat or ran in a workflow', link: '/?tab=settings' }),
    tools: add({ id: 'hub:tools', label: 'Agent tools', kind: 'hub', size: 18, info: 'What the chat agent did with its tools' }),
    projects: add({ id: 'hub:projects', label: 'Projects', kind: 'hub', size: 18, info: 'Your projects (websites, apps, files)', link: '/?tab=projects' }),
    workflows: add({ id: 'hub:workflows', label: 'Workflows', kind: 'hub', size: 18, info: 'Your workflows (hidden ones are not shown)', link: '/?tab=canvas' }),
    skills: add({ id: 'hub:skills', label: 'Skills', kind: 'hub', size: 16, info: 'Your skills', link: '/?tab=skills' }),
    memory: add({ id: 'hub:memory', label: 'Memory', kind: 'hub', size: 18, info: 'Your memory files: written by you, created by an agent, or merged by an agent (deleted ones in the archive are left out)', link: '/?tab=memory' }),
    agents: add({ id: 'hub:agents', label: 'Agents', kind: 'hub', size: 18, info: 'Every agent on its own: workflow agent blocks and the agents that created or merged memory' }),
  };
  /** One agent bubble per name (made the first time something links to it). */
  const agent = (name: string, info: string, link?: string) => {
    const id = `agent:${name}`;
    if (!nodes.some((n) => n.id === id)) {
      add({ id, label: name, kind: 'agent', size: 8, info, ...(link && { link }) });
      links.push({ source: hubs.agents, target: id, weight: 2 });
    }
    return id;
  };
  for (const h of Object.values(hubs)) links.push({ source: core, target: h, weight: 4 });
  const modelUse = new Map<string, { answers: number; tokens: number; calls: number; decision: boolean }>();
  const toolUse = new Map<string, { n: number; info: string }>();
  const projectNames = new Map(listProjects(user).map((p) => [p.id, p]));
  const projectChats = new Map<string, Set<string>>();
  let pictures = 0;
  for (const c of chats) {
    const u = usageOf(byChat.get(c.id) ?? []);
    const id = `chat:${c.id}`;
    const n = (byChat.get(c.id) ?? []).length;
    const lock = c.lock === 'unlocked' ? 'unlocked' : 'locked';
    add({ id, label: c.title, kind: 'chat', size: 4 + Math.min(14, Math.sqrt(n) * 2), lock, info: `Chat "${c.title}" (${lock}) — ${n} messages, ${u.models.size} model${u.models.size === 1 ? '' : 's'}, ${[...u.tools.values()].reduce((a, t) => a + t.n, 0)} tool calls, ${u.files.size} files${u.pictures ? `, ${u.pictures} pictures` : ''}. Last ${c.updatedAt.slice(0, 10)}. Saved as ${mirrorPath(user, c)}`, link: `/?tab=chat&chat=${c.id}` });
    links.push({ source: (lock === 'unlocked' ? hubs.unlocked : hubs.locked) ?? hubs.locked, target: id, weight: 1 });
    // Each chat apart: its conversation (the messages), its Markdown copy, and the files it made.
    add({ id: `${id}:conv`, label: 'Conversation', kind: 'conversation', size: 4 + Math.min(10, Math.sqrt(n)), lock, info: `The conversation of "${c.title}": ${n} messages`, link: `/?tab=chat&chat=${c.id}` });
    links.push({ source: id, target: `${id}:conv`, weight: 3 });
    add({ id: `${id}:md`, label: 'MD copy', kind: 'mdfile', size: 4, lock, info: `"${c.title}" saved as Markdown: ${mirrorPath(user, c)} (kept up to date)`, link: `/api/chats/${c.id}/export.md` });
    links.push({ source: id, target: `${id}:md`, weight: 3 });
    for (const f of [...u.files.values()].slice(0, 15)) {
      const fid = `file:${f.project}/${f.path}`;
      if (!nodes.some((x) => x.id === fid)) add({ id: fid, label: f.path.split('/').pop() || f.path, kind: 'file', size: 4 + Math.min(8, f.n), lock, info: `${f.path} — made by the agent in "${c.title}" (${f.n} write${f.n === 1 ? '' : 's'})`, link: f.link });
      links.push({ source: id, target: fid, weight: 2 });
      links.push({ source: fid, target: `project:${f.project}`, weight: 1 });
    }
    pictures += u.pictures;
    for (const [m, s] of u.models) {
      const mu = modelUse.get(m) ?? { answers: 0, tokens: 0, calls: 0, decision: false };
      mu.answers += s.answers;
      mu.tokens += s.tokens;
      modelUse.set(m, mu);
      links.push({ source: id, target: `model:${m}`, weight: 1 + s.answers });
    }
    for (const [label, t] of u.tools) {
      const tu = toolUse.get(label) ?? { n: 0, info: t.info };
      tu.n += t.n;
      toolUse.set(label, tu);
      links.push({ source: id, target: `tool:${label}`, weight: t.n });
    }
    for (const f of u.files.values()) (projectChats.get(f.project) ?? projectChats.set(f.project, new Set()).get(f.project)!).add(id);
  }
  // Workflow runs: which models ran how often (decision models like Jev included).
  const decisionProviders = new Set((db.prepare("SELECT id FROM providers WHERE kind = 'decision'").all() as { id: string }[]).map((p) => p.id));
  const usageSql = `SELECT provider_id, model, COUNT(*) AS n, SUM(input_tokens + output_tokens) AS t FROM run_usage WHERE owner_id = ?${open ? '' : ' AND run_id NOT IN (SELECT r.id FROM runs r JOIN canvases c ON c.id = r.canvas_id WHERE c.hidden = 1)'} GROUP BY provider_id, model`;
  for (const r of db.prepare(usageSql).all(user.id) as { provider_id: string; model: string; n: number; t: number }[]) {
    const key = `${r.provider_id}/${r.model}`;
    const mu = modelUse.get(key) ?? { answers: 0, tokens: 0, calls: 0, decision: false };
    mu.calls += r.n;
    mu.tokens += r.t ?? 0;
    mu.decision ||= decisionProviders.has(r.provider_id);
    modelUse.set(key, mu);
  }
  for (const [m, s] of modelUse) {
    const id = add({
      id: `model:${m}`,
      label: shortModel(m),
      kind: s.decision ? 'decision' : 'model',
      size: 5 + Math.min(20, Math.sqrt(s.answers + s.calls) * 2),
      info: `${s.decision ? 'Decision model (picks between choices, very fast)' : 'Model'} ${m}: ${s.answers} chat answers, ${s.calls} workflow calls, ${s.tokens.toLocaleString('en')} tokens`,
      link: '/?tab=settings',
    });
    links.push({ source: hubs.models, target: id, weight: 2 });
  }
  for (const [label, t] of toolUse) {
    const id = add({ id: `tool:${label}`, label, kind: label === 'Picture checks' || label === 'Browser tests' ? 'helper' : 'tool', size: 5 + Math.min(18, Math.sqrt(t.n) * 2), info: `${t.info} — ${t.n}× in all chats` });
    links.push({ source: hubs.tools, target: id, weight: 2 });
  }
  if (pictures) {
    add({ id: 'pictures', label: `${pictures} pictures`, kind: 'picture', size: 6 + Math.min(18, Math.sqrt(pictures) * 2), info: `${pictures} pictures made or attached in chats`, link: '/?tab=files' });
    links.push({ source: core, target: 'pictures', weight: 2 });
  }
  for (const p of projectNames.values()) {
    const id = add({ id: `project:${p.id}`, label: p.name, kind: 'project', size: 8 + Math.min(14, (projectChats.get(p.id)?.size ?? 0) * 3), info: `Project ${p.name}${projectChats.get(p.id)?.size ? ` — ${projectChats.get(p.id)!.size} chat(s) wrote files in it` : ''}`, link: '/?tab=projects' });
    links.push({ source: hubs.projects, target: id, weight: 2 });
    for (const c of projectChats.get(p.id) ?? []) links.push({ source: c, target: id, weight: 2 });
  }
  const workflows = db.prepare('SELECT id, name, folder, graph FROM canvases WHERE owner_id = ? AND (hidden IS NULL OR hidden = 0) ORDER BY folder, name').all(user.id) as { id: string; name: string; folder: string | null; graph: string | null }[];
  const skillLinks: { from: string; name: string }[] = [];
  const blockTree = new Map<string, TreeItem[]>();
  for (const w of workflows) {
    const id = add({ id: `workflow:${w.id}`, label: w.name, kind: 'workflow', size: 7, info: `Workflow "${w.name}"${w.folder ? ` in ${w.folder}` : ''}`, link: `/?tab=canvas&canvas=${w.id}` });
    links.push({ source: hubs.workflows, target: id, weight: 1 });
    // Every agent block of the workflow on its own, linked to its model and skills.
    let graph: { nodes?: { id: string; type: string; label?: string; config?: { model?: { providerId: string; model: string }; skills?: string[] } }[] } = {};
    try {
      graph = JSON.parse(w.graph || '{}');
    } catch {
      /* broken graph: just the workflow */
    }
    const blocks: TreeItem[] = [];
    for (const b of (graph.nodes ?? []).filter((x) => x.config?.model?.model).slice(0, 40)) {
      const bid = add({ id: `block:${w.id}:${b.id}`, label: b.label || b.type, kind: 'agent', size: 5, info: `Agent "${b.label || b.type}" (${b.type}) in workflow "${w.name}" — model ${b.config!.model!.model}${b.config?.skills?.length ? `, skills: ${b.config.skills.join(', ')}` : ''}`, link: `/?tab=canvas&canvas=${w.id}` });
      links.push({ source: id, target: bid, weight: 2 }, { source: hubs.agents, target: bid, weight: 1 });
      const key = `${b.config!.model!.providerId}/${b.config!.model!.model}`;
      if (!nodes.some((x) => x.id === `model:${key}`)) {
        add({ id: `model:${key}`, label: shortModel(key), kind: decisionProviders.has(b.config!.model!.providerId) ? 'decision' : 'model', size: 5, info: `Model ${key}: set in workflow agents, not used yet`, link: '/?tab=settings' });
        links.push({ source: hubs.models, target: `model:${key}`, weight: 2 });
      }
      links.push({ source: bid, target: `model:${key}`, weight: 2 });
      for (const sk of b.config?.skills ?? []) if (sk !== 'auto' && sk !== 'force') skillLinks.push({ from: bid, name: sk });
      blocks.push({ label: `${b.label || b.type} → ${shortModel(key)}`, nodeId: bid });
    }
    blockTree.set(w.id, blocks);
  }
  // Locked (hidden) skills belong to the unlocked area: only while unlocked, and only their name.
  const hasHidden = (db.prepare('PRAGMA table_info(skills)').all() as { name: string }[]).some((c) => c.name === 'hidden');
  const skills = db.prepare(`SELECT id, name, description${hasHidden ? ', hidden' : ', 0 AS hidden'} FROM skills WHERE owner_id = ?${hasHidden && !open ? ' AND (hidden IS NULL OR hidden = 0)' : ''} ORDER BY name`).all(user.id) as { id: string; name: string; description: string; hidden: number | null }[];
  for (const s of skills) {
    const id = add({ id: `skill:${s.id}`, label: s.name, kind: 'skill', size: 6, ...(s.hidden && { lock: 'unlocked' as const }), info: s.hidden ? `Locked skill "${s.name}" (unlocked area)` : `Skill "${s.name}"${s.description ? ` — ${s.description.slice(0, 160)}` : ''}`, link: '/?tab=skills' });
    links.push({ source: hubs.skills, target: id, weight: 1 });
  }
  const skillByName = new Map(skills.map((s) => [s.name, `skill:${s.id}`]));
  for (const l of skillLinks) if (skillByName.has(l.name)) links.push({ source: l.from, target: skillByName.get(l.name)!, weight: 1 });
  // Memory: the normal memory files only (never the hidden memory), without the deleted ones in the archive.
  // Each file is linked to who made it: you, or the agent that created or merged it.
  let mem: ReturnType<typeof memoryTree> = [];
  try {
    mem = memoryTree(user.id).filter((f) => !f.path.startsWith('archive/')).slice(0, 400);
  } catch {
    /* no memory yet */
  }
  const memTree = new Map<string, TreeItem[]>();
  for (const f of mem) {
    const folder = f.path.includes('/') ? f.path.split('/').slice(0, -1).join('/') : '(top)';
    const fid = `memdir:${folder}`;
    if (!nodes.some((x) => x.id === fid)) {
      add({ id: fid, label: folder, kind: 'memory', size: 9, info: `Memory folder ${folder}`, link: '/?tab=memory' });
      links.push({ source: hubs.memory, target: fid, weight: 2 });
    }
    const by = f.by && f.by !== 'owner' ? f.by : '';
    const how = !by ? 'written by you' : /merg|consolid|night|dedup/i.test(by) ? `merged by ${by}` : `created by ${by}`;
    const id = add({ id: `mem:${f.path}`, label: f.title || f.path.split('/').pop()!, kind: 'memory', size: 4 + Math.min(8, Math.sqrt(f.size / 400)), info: `Memory ${f.path} — ${how}, ${(f.at ?? '').slice(0, 10)}, ${f.size.toLocaleString('en')} bytes`, link: '/?tab=memory' });
    links.push({ source: fid, target: id, weight: 2 });
    if (by) links.push({ source: id, target: agent(by, `Agent "${by}": created or merged memory files`), weight: 2 });
    (memTree.get(folder) ?? memTree.set(folder, []).get(folder)!).push({ label: `${f.path.split('/').pop()} (${how})`, nodeId: id });
  }
  const month = (iso: string) => iso.slice(0, 7);
  const chatTree = (lock: 'locked' | 'unlocked'): TreeItem[] => {
    const groups = new Map<string, TreeItem[]>();
    for (const c of chats.filter((x) => (x.lock === 'unlocked' ? 'unlocked' : 'locked') === lock)) (groups.get(month(c.createdAt)) ?? groups.set(month(c.createdAt), []).get(month(c.createdAt))!).push({ label: c.title, nodeId: `chat:${c.id}`, link: `/?tab=chat&chat=${c.id}` });
    return [...groups.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([m, items]) => ({ label: m, children: items }));
  };
  const tree: TreeItem[] = [
    { label: 'Locked chats', nodeId: hubs.locked, children: chatTree('locked') },
    ...(open ? [{ label: 'Unlocked chats', nodeId: hubs.unlocked, children: chatTree('unlocked') }] : []),
    {
      label: 'Projects',
      nodeId: hubs.projects,
      children: [...projectNames.values()].map((p) => {
        let files: TreeItem[] = [];
        try {
          files = projectTree(p).filter((f) => f.path.split('/').length <= 3).slice(0, 80).map((f) => ({ label: f.path }));
        } catch {
          /* gone */
        }
        return { label: p.name, nodeId: `project:${p.id}`, children: files };
      }),
    },
    { label: 'Workflows', nodeId: hubs.workflows, children: workflows.map((w) => ({ label: w.folder ? `${w.folder} / ${w.name}` : w.name, nodeId: `workflow:${w.id}`, link: `/?tab=canvas&canvas=${w.id}`, children: blockTree.get(w.id) })) },
    { label: 'Memory', nodeId: hubs.memory, children: [...memTree.entries()].map(([folder, items]) => ({ label: folder, nodeId: `memdir:${folder}`, children: items })) },
    { label: 'Models', nodeId: hubs.models, children: [...modelUse.keys()].map((m) => ({ label: shortModel(m), nodeId: `model:${m}` })) },
    { label: 'Skills', nodeId: hubs.skills, children: skills.map((s) => ({ label: s.name, nodeId: `skill:${s.id}` })) },
  ];
  const ids = new Set(nodes.map((n) => n.id));
  return {
    title: 'HiveMind',
    unlocked: open,
    nodes,
    links: links.filter((l) => ids.has(l.source) && ids.has(l.target)),
    tree,
    stats: [
      { label: 'chats', value: chats.length },
      { label: 'messages', value: rows.length },
      { label: 'models', value: modelUse.size },
      { label: 'projects', value: projectNames.size },
      { label: 'workflows', value: workflows.length },
      { label: 'memory files', value: mem.length },
      { label: 'pictures', value: pictures },
    ],
  };
}
