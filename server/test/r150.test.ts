// R150: no LoRA here? Look online and offer it. A fake Civitai / Hugging Face / LoRA Manager (no network).
import { describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { chatAgentTurn, imageModelList, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import { chatTools } from '../src/agent/chatTools.js';
import { downloadViaLoraManager, findAndDownloadLora, lockedMessage, type LoraCandidate } from '../src/agent/loraDownload.js';
import { candidateFromLink, findLoras, mayDownload, parseLoraLink, spellings, type FoundLora } from '../src/agent/loraFind.js';
import { autoStyle } from '../src/agent/picturePlan.js';

const COMFY = 'http://192.0.2.1:8188';
const file = (name: string, id: number) => ({ name, type: 'Model', sizeKB: 200_000, metadata: { format: 'SafeTensor' }, downloadUrl: `https://civitai.com/api/download/models/${id}` });
const NIDO_A = { id: 501, name: 'Nidoking (Pokemon) Illustrious', stats: { thumbsUpCount: 50, downloadCount: 1000 }, modelVersions: [{ id: 5011, baseModel: 'Illustrious', trainedWords: ['nidoking'], files: [file('nidoking_a.safetensors', 5011)] }] };
const NIDO_B = { id: 502, name: 'Nidoking - Pokemon', stats: { thumbsUpCount: 20, downloadCount: 300 }, modelVersions: [{ id: 5021, baseModel: 'Illustrious', trainedWords: ['nidoking, pokemon'], files: [file('nidoking_b.safetensors', 5021)] }] };
const NIDO_PONY = { id: 504, name: 'Nidoking Pony', stats: { thumbsUpCount: 900 }, modelVersions: [{ id: 5041, baseModel: 'Pony', trainedWords: ['nidoking'], files: [file('nidoking_pony.safetensors', 5041)] }] };
const NIDO_C = { id: 503, name: 'Nidoking by someone', type: 'LORA', stats: { thumbsUpCount: 5 }, modelVersions: [{ id: 5031, baseModel: 'Illustrious', trainedWords: ['nidoking'], files: [file('nidoking_c.safetensors', 5031)] }] };

/** Civitai finds the subject only by its plain word (as it did: "nidokingillustrious" found nothing). */
function fakeNet(o: { exists?: number[]; refuse?: number[]; hang?: number[]; down?: boolean } = {}) {
  const calls: { method: string; url: string; body?: Record<string, unknown> }[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    calls.push({ method: init?.method ?? 'GET', url: u, ...(init?.body && { body: JSON.parse(String(init.body)) }) });
    if (/^https:\/\/civitai\.(com|red)\/api\/v1\/models\?/.test(u)) {
      const q = new URL(u).searchParams.get('query') ?? '';
      return Response.json({ items: /^nidoking( pokemon)?$/i.test(q) ? [NIDO_A, NIDO_B, NIDO_PONY] : [] });
    }
    if (/^https:\/\/civitai\.(com|red)\/api\/v1\/models\/503$/.test(u)) return Response.json(NIDO_C);
    if (u.startsWith('https://huggingface.co/api/models?')) return Response.json([]);
    if (u.startsWith('https://huggingface.co/api/models/someone/Nido-IL')) return Response.json({ id: 'someone/Nido-IL', likes: 3, tags: ['base_model:Illustrious'], siblings: [{ rfilename: 'nido.safetensors' }, { rfilename: 'nido.ckpt' }] });
    if (o.down && u.startsWith(COMFY)) throw new Error('fetch failed');
    if (u.endsWith('/api/lm/loras/roots')) return Response.json({ success: true, roots: ['/ComfyUI/models/loras'] });
    if (u.endsWith('/api/lm/download-model')) {
      const v = Number((JSON.parse(String(init?.body)) as { model_version_id?: number }).model_version_id);
      if (o.hang?.includes(v)) return new Promise<Response>(() => {});
      if (o.exists?.includes(v)) return Response.json({ success: false, error: 'Model version already exists in lora library' }, { status: 400 });
      if (o.refuse?.includes(v)) return Response.json({ success: false, error: 'Early access' }, { status: 401 });
      return Response.json({ success: true });
    }
    if (u.includes('/api/lm/download-progress/')) return Response.json({ success: true, progress: 40 });
    if (u.includes('/api/download/models/')) throw new Error('HiveMind must never download the file itself');
    return new Response('no', { status: 404 });
  }) as typeof fetch;
  return { f, calls, posted: () => calls.filter((c) => c.method === 'POST' && c.url.endsWith('/api/lm/download-model')).map((c) => c.body?.model_version_id) };
}

/** A normal chat may only use loras/HiveMind/ (the lock); everything else is locked. */
const normal = (n: string) => /^HiveMind\//.test(n.replace(/\\/g, '/'));
const LOCKED_A = 'char/secret/nidoking_a.safetensors';
const LOCKED_B = 'char/secret/nidoking_b.safetensors';

async function candidates(f: typeof fetch): Promise<FoundLora[]> {
  return (await findLoras({ subject: 'Nidoking', family: 'illustrious', sfw: true, fetch: f })).list.filter((c) => c.fits);
}

describe('R150 — the four proven cases', () => {
  it('1: list_image_models with no match tells it to look online (and so does the "no installed LoRA fits" note)', () => {
    const text = imageModelList({ checkpoints: ['waiIllustriousSDXL_v170.safetensors'], loras: ['HiveMind/Gengar.safetensors', 'HiveMind/Moebius.safetensors'] }, 'nidoking');
    expect(text).toMatch(/LoRAs matching "nidoking" \(0 of 2\)/);
    expect(text).toContain('Not installed here. Use find_lora to look online.');
    expect(imageModelList({ checkpoints: [], loras: ['HiveMind/Gengar.safetensors'] }, 'gengar')).not.toContain('find_lora');
    const note = autoStyle({ request: 'Nidoking on a beach', checkpoints: ['waiIllustriousSDXL_v170.safetensors'], loras: [], named: 'Nidoking' }).note;
    expect(note).toMatch(/no installed LoRA fits "Nidoking" \(not installed here; use find_lora to look online\)/);
  });

  it('2: "already exists" in a locked folder is no success — the next candidate is tried; all locked: the plain message, no locked name', async () => {
    const net = fakeNet({ exists: [5011, 5021] });
    const direct = await downloadViaLoraManager(COMFY, { source: 'civitai', modelId: 501, versionId: 5011, title: 'x', file: 'nidoking_a.safetensors' }, { fetch: net.f });
    expect(direct).toMatchObject({ ok: false, kind: 'exists' });
    const list = await candidates(net.f);
    const err = await findAndDownloadLora({ subject: 'Nidoking', family: 'illustrious', comfyUrl: COMFY, sfw: true, fetch: net.f, candidates: list, listLoras: async () => [LOCKED_A, LOCKED_B, 'HiveMind/Gengar.safetensors'], mayUse: normal }).catch((e: Error) => e.message);
    expect(net.posted()).toEqual([5011, 5011, 5021]); // the direct call, then both candidates
    expect(err).toBe(lockedMessage({ title: 'Nidoking (Pokemon) Illustrious', page: 'https://civitai.com/models/501' }));
    expect(err).toBe('I found Nidoking (Pokemon) Illustrious (https://civitai.com/models/501) but it cannot be added for normal chats. You can change that on the Models page (needs your PIN), or pick another one.');
    for (const bad of ['char', 'secret', 'nidoking_a', 'nidoking_b', '.safetensors', ' 2 ']) expect(err).not.toContain(bad);
  });

  it('3: a glued name from a web page is searched with simpler spellings ("nidokingillustrious" → "nidoking")', async () => {
    expect(spellings('nidokingillustrious')).toContain('nidoking');
    expect(spellings('NidokingIllustrious')).toContain('Nidoking');
    expect(spellings('Nidoking (Pokemon) LoRA')).toEqual(expect.arrayContaining(['Nidoking Pokemon', 'Nidoking']));
    expect(spellings('nidoking_pony_xl')).toContain('nidoking');
    const net = fakeNet();
    const r = await findLoras({ subject: 'nidokingillustrious', family: 'illustrious', sfw: true, fetch: net.f });
    expect(r.tried).toContain('nidoking');
    expect(r.list.map((c) => c.title)).toEqual(['Nidoking (Pokemon) Illustrious', 'Nidoking - Pokemon', 'Nidoking Pony']);
    expect(r.list.map((c) => [c.id, c.fits])).toEqual([['c1', true], ['c2', true], ['c3', false]]);
    expect(r.list[0]).toMatchObject({ page: 'https://civitai.com/models/501', family: 'illustrious', likes: 50, downloads: 1000, triggers: ['nidoking'], sizeBytes: 200_000 * 1024 });
    // Both Civitai hosts and Hugging Face are asked.
    for (const h of ['https://civitai.com/api/v1/models?', 'https://civitai.red/api/v1/models?', 'https://huggingface.co/api/models?']) expect(net.calls.some((c) => c.url.startsWith(h))).toBe(true);
  });

  it('4: a Civitai or Hugging Face link installs exactly that LoRA; other sites and non-safetensors are refused', async () => {
    expect(parseLoraLink('https://civitai.com/models/503/nidoking?modelVersionId=5031')).toEqual({ site: 'civitai', modelId: 503, versionId: 5031 });
    expect(parseLoraLink('https://civitai.red/api/download/models/5031')).toEqual({ site: 'civitai', versionId: 5031 });
    expect(parseLoraLink('https://huggingface.co/someone/Nido-IL/blob/main/nido.safetensors')).toEqual({ site: 'huggingface', repo: 'someone/Nido-IL', file: 'nido.safetensors' });
    expect(parseLoraLink('https://example.com/nido.safetensors')).toEqual({ site: 'other', host: 'example.com' });
    expect(parseLoraLink('nidoking')).toBeUndefined();
    const net = fakeNet();
    const c = await candidateFromLink('https://civitai.com/models/503/nidoking?modelVersionId=5031', { sfw: true, fetch: net.f });
    expect(c).toMatchObject({ source: 'civitai', modelId: 503, versionId: 5031, file: 'nidoking_c.safetensors', family: 'illustrious', title: 'Nidoking by someone' });
    const got = await findAndDownloadLora({ subject: c.title, family: 'illustrious', comfyUrl: COMFY, sfw: true, fetch: net.f, candidates: [c], listLoras: async () => ['HiveMind/nidoking_c.safetensors'], mayUse: normal });
    expect(got?.name).toBe('HiveMind/nidoking_c.safetensors');
    expect(net.posted()).toEqual([5031]);
    await expect(candidateFromLink('https://example.com/x.safetensors', { sfw: true, fetch: net.f })).rejects.toThrow(/Only Civitai and Hugging Face/);
    await expect(candidateFromLink('https://huggingface.co/someone/Nido-IL/resolve/main/nido.ckpt', { sfw: true, fetch: net.f })).rejects.toThrow(/not a \.safetensors file/);
    expect(await candidateFromLink('https://huggingface.co/someone/Nido-IL', { sfw: true, fetch: net.f })).toMatchObject({ source: 'huggingface', file: 'nido.safetensors', family: 'illustrious' });
  });
});

describe('R150 — installing: locked, usable, waiting for ComfyUI, the errors', () => {
  it('first candidate locked → the second is installed, and only returned once ComfyUI lists it (its exact name)', async () => {
    const net = fakeNet({ exists: [5011] });
    let reads = 0;
    // ComfyUI lists the new file only from its third read on (its list refreshes).
    const listLoras = async () => (++reads >= 3 ? [LOCKED_A, 'HiveMind\\Nidoking_B.safetensors'] : [LOCKED_A]);
    const got = await findAndDownloadLora({ subject: 'Nidoking', family: 'illustrious', comfyUrl: COMFY, sfw: true, fetch: net.f, candidates: await candidates(net.f), listLoras, mayUse: normal, listWaitMs: 2000 });
    expect(net.posted()).toEqual([5011, 5021]);
    expect(got).toMatchObject({ name: 'HiveMind\\Nidoking_B.safetensors', page: 'https://civitai.com/models/502', source: 'civitai' });
    expect(reads).toBeGreaterThanOrEqual(3);
  });

  it('already there and this chat may use it: it is used as listed (nothing new downloaded)', async () => {
    const net = fakeNet({ exists: [5011] });
    const got = await findAndDownloadLora({ subject: 'Nidoking', family: 'illustrious', comfyUrl: COMFY, sfw: true, fetch: net.f, candidates: await candidates(net.f), listLoras: async () => ['HiveMind/pokemon/nidoking_a.safetensors'], mayUse: normal });
    expect(got).toMatchObject({ name: 'HiveMind/pokemon/nidoking_a.safetensors', source: 'installed' });
    expect(net.posted()).toEqual([5011]);
  });

  it('the errors are told apart: a key or purchase, still downloading, not reachable', async () => {
    const key = await downloadViaLoraManager(COMFY, { source: 'civitai', modelId: 501, versionId: 5011, title: 'x', file: 'a.safetensors' }, { fetch: fakeNet({ refuse: [5011] }).f });
    expect(key).toMatchObject({ ok: false, kind: 'key' });
    expect(key.ok ? '' : key.error).toMatch(/Civitai API key or purchase/);
    const down = await downloadViaLoraManager(COMFY, { source: 'civitai', modelId: 501, versionId: 5011, title: 'x', file: 'a.safetensors' }, { fetch: fakeNet({ down: true }).f });
    expect(down).toMatchObject({ ok: false, kind: 'unreachable' });
    const notes: string[] = [];
    const net = fakeNet({ hang: [5011] });
    const err = await findAndDownloadLora({ subject: 'Nidoking', family: 'illustrious', comfyUrl: COMFY, sfw: true, fetch: net.f, candidates: await candidates(net.f), listLoras: async () => [], mayUse: normal, waitMs: 2500, listWaitMs: 100, note: (t) => notes.push(t) }).catch((e: Error) => e.message);
    expect(err).toMatch(/Nidoking \(Pokemon\) Illustrious .* still downloading in ComfyUI/);
    expect(notes.some((n) => /Downloading the LoRA in ComfyUI \(LoRA Manager\): 40%/.test(n))).toBe(true);
    expect(net.posted()).toEqual([5011]); // never a second download next to it
  });

  it('a candidate that failed this turn is not tried again', async () => {
    const net = fakeNet({ exists: [5011, 5021] });
    const skip = new Set<string>();
    const o = { subject: 'Nidoking', family: 'illustrious' as const, comfyUrl: COMFY, sfw: true, fetch: net.f, candidates: await candidates(net.f), listLoras: async () => [LOCKED_A, LOCKED_B], mayUse: normal, skip };
    await expect(findAndDownloadLora(o)).rejects.toThrow(/cannot be added for normal chats/);
    await expect(findAndDownloadLora(o)).rejects.toThrow(/Already tried this turn/);
    expect(net.posted()).toEqual([5011, 5021]);
  });
});

describe('R150 — find_lora and install_lora as tools: offer, or download when asked', () => {
  const at = new Date().toISOString();
  const chat: Chat = { id: 'r150-tools', title: 'Nidoking', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at };
  const user = { id: 'r150', username: 'r150', role: 'admin' } as unknown as Parameters<typeof chatTools>[0]['user'];
  const FOUND: FoundLora[] = [
    { source: 'civitai', page: 'https://civitai.com/models/501', url: 'u1', title: 'Nidoking (Pokemon) Illustrious', file: 'nidoking_a.safetensors', family: 'illustrious', triggers: ['nidoking'], score: 50, likes: 50, downloads: 1000, modelId: 501, versionId: 5011, id: 'c1', fits: true },
    { source: 'civitai', page: 'https://civitai.com/models/502', url: 'u2', title: 'Nidoking - Pokemon', file: 'nidoking_b.safetensors', family: 'illustrious', triggers: ['nidoking'], score: 20, likes: 20, downloads: 300, modelId: 502, versionId: 5021, id: 'c2', fits: true },
  ];
  const build = (said: string, installed: LoraCandidate[] = [], fail?: string) => {
    let calls = 0;
    const tools = chatTools({
      user,
      chat,
      model: 'p/9b',
      chatPictures: [],
      scope: { text: said, ids: [], said },
      loraSearch: { find: async () => ({ list: FOUND, family: 'illustrious', tried: ['Nidoking'], errors: [] }), fromLink: async () => FOUND[1] },
      installLora: async (x) => {
        calls++;
        if (fail) throw new Error(fail);
        if (x.candidate) installed.push(x.candidate);
        return { name: `HiveMind/${x.candidate?.file ?? 'x.safetensors'}`, page: x.candidate?.page ?? '', sizeBytes: 1, triggers: ['nidoking'], family: 'illustrious', source: 'civitai' };
      },
    });
    const run = (name: string, args: Record<string, unknown>) => tools.find((t) => t.def.function.name === name)!.run(args, new AbortController().signal);
    return { run, calls: () => calls };
  };

  it('"Try a different LoRA" with none here: search, then OFFER — a button per candidate and "Go on without a LoRA", nothing downloaded', async () => {
    expect(mayDownload('Try a different LoRA')).toBe(false);
    const t = build('Make Nidoking on a beach\nTry a different LoRA');
    const r = await t.run('find_lora', { subject: 'Nidoking' });
    expect(r.event).toEqual({ type: 'ask', question: expect.stringContaining('https://civitai.com/models/501'), buttons: ['Download Nidoking (Pokemon) Illustrious', 'Download Nidoking - Pokemon', 'Go on without a LoRA'] });
    expect(r.text).toMatch(/c1\. Nidoking \(Pokemon\) Illustrious — civitai\.com — https:\/\/civitai\.com\/models\/501/);
    expect(r.text).toMatch(/fits the picture model in use: illustrious\), 195 MB|fits the picture model in use/);
    // install_lora without the user's wish offers too, it does not download.
    const i = await t.run('install_lora', { subject: 'Nidoking' });
    expect(i.event?.type).toBe('ask');
    expect(t.calls()).toBe(0);
  });

  it('the button "Download <title>" installs exactly that candidate', async () => {
    const got: LoraCandidate[] = [];
    const t = build('Try a different LoRA', got);
    await t.run('find_lora', { subject: 'Nidoking' });
    const press = build('Try a different LoRA\nDownload Nidoking - Pokemon', got);
    const r = await press.run('install_lora', { lora: 'Download Nidoking - Pokemon' });
    expect(got.map((c) => c.versionId)).toEqual([5021]);
    expect(r.text).toMatch(/Installed LoRA "HiveMind\/nidoking_b\.safetensors".*use exactly this name in make_pictures/);
  });

  it('a standing "search online if we don\'t have one" earlier in the chat: no question, it installs the best one at once', async () => {
    expect(mayDownload("make nidoking, search online for a lora if we don't have one")).toBe(true);
    expect(mayDownload('find me a Nidoking LoRA')).toBe(true);
    const t = build("Make Nidoking pictures, search online if we don't have one\nTry a different LoRA");
    const r = await t.run('find_lora', { subject: 'Nidoking' });
    expect(r.event).toBeUndefined();
    expect(r.text).toMatch(/install the best fitting one now — install_lora with lora "c1"/);
    const got: LoraCandidate[] = [];
    const i = await build("search online if we don't have one", got).run('install_lora', { lora: 'c1' });
    expect(got.map((c) => c.versionId)).toEqual([5011]);
    expect(i.link).toBe('https://civitai.com/models/501');
  });

  it('the same failed install is never repeated in one turn', async () => {
    const t = build('download a nidoking lora', [], 'I found Nidoking (Pokemon) Illustrious (https://civitai.com/models/501) but it cannot be added for normal chats.');
    await expect(t.run('install_lora', { lora: 'c1' })).rejects.toThrow(/cannot be added for normal chats/);
    const again = await t.run('install_lora', { lora: 'c1' });
    expect(again.text).toMatch(/^Already tried this turn: .*Do not try the same install again/);
    expect(t.calls()).toBe(1);
  });
});

describe('R150 — in a real turn (fake models)', () => {
  const SETTINGS: ChatModelSettings = {
    ...DEFAULT_CHAT_MODEL_SETTINGS,
    locked: { easy: 'p/4b', normal: 'p/9b', hard: 'p/8b' },
    unlocked: { easy: 'p/4b', normal: 'p/9b', hard: 'p/8b' },
    planner: { locked: 'p/plan', unlocked: 'p/plan' },
    fastStep: { locked: 'p/4b', unlocked: 'p/4b' },
  };
  const at = new Date().toISOString();
  const WAI = 'waiIllustriousSDXL_v170.safetensors';
  const msg = (text: string): ChatTurnMessage => ({ id: `u-${Math.random()}`, role: 'user', text, createdAt: at });

  it('after a download the picture job uses the exact name ComfyUI lists', async () => {
    const chat: Chat = { id: 'r150-pic', title: 'Nidoking', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at };
    const styles: { model: string; loras?: { name: string }[] }[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId) {
      yield { type: 'token', text: modelId === 'p/plan' ? '{"level":"normal","action":"images","count":1,"why":"pictures"}' : 'Here:\n\n```prompt\nnidoking, pokemon, on a beach\n```' };
      yield { type: 'done' };
    };
    const net = fakeNet();
    // LoRA Manager put it in a subfolder: the guessed name would not exist in ComfyUI.
    const LISTED = 'HiveMind/pokemon/nidoking_a.safetensors';
    const downloadLora: ChatAgentDeps['downloadLora'] = async (_owner, o) =>
      findAndDownloadLora({ ...o, comfyUrl: COMFY, fetch: net.f, listLoras: async () => [LISTED], mayUse: normal });
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      styles.push(o.style as { model: string });
      o.prompts.forEach((pr, i) => o.onImage({ path: `chats/r150-pic/picture-${(o.firstNumber ?? 1) + i}.png`, name: 'x.png', prompt: pr }));
    };
    const imageCatalog: ChatAgentDeps['imageCatalog'] = async () => ({ checkpoints: [WAI], loras: [{ name: 'HiveMind/Gengar_Illustrious.safetensors', family: 'illustrious', triggers: ['gengar'] }] });
    const evs: ChatEvent[] = [];
    for await (const ev of chatAgentTurn({ ownerId: 'u1', chat, history: [msg("If there is no LoRA for something, download one")], message: msg("Make a picture of Nidoking, the pokemon, on a beach, anime style"), attachments: [], signal: new AbortController().signal }, { settings: () => SETTINGS, stream, makeImages, imageCatalog, downloadLora }))
      evs.push(ev);
    expect(net.posted(), JSON.stringify(evs.filter((e) => e.type === 'watch'))).toEqual([5011]);
    expect(styles.length).toBeGreaterThan(0);
    expect(styles[0].loras?.map((l) => l.name)).toContain(LISTED);
  });

  it('find_lora with candidates ends the turn with the question and its buttons', async () => {
    const chat: Chat = { id: 'r150-ask', title: 'Nidoking', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at };
    let step = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId) {
      if (modelId === 'p/plan') yield { type: 'token', text: '{"level":"normal","action":"answer","intents":["picture"]}' };
      else if (step++ === 0) yield { type: 'tool_call', index: 0, id: 't1', name: 'find_lora', arguments: JSON.stringify({ subject: 'Nidoking' }) };
      else yield { type: 'token', text: 'Something else.' };
      yield { type: 'done' };
    };
    const user = { id: 'u1', username: 'u1', role: 'admin' } as unknown as Parameters<typeof chatTools>[0]['user'];
    const list: FoundLora[] = [{ source: 'civitai', page: 'https://civitai.com/models/502', url: 'u', title: 'Nidoking - Pokemon', file: 'b.safetensors', family: 'illustrious', triggers: [], score: 1, id: 'c1', fits: true }];
    const tools: ChatAgentDeps['tools'] = (o) =>
      chatTools({ user, chat: o.chat, model: o.model, chatPictures: [], ...(o.scope && { scope: o.scope }), loraSearch: { find: async () => ({ list, family: 'illustrious', tried: [], errors: [] }), fromLink: async () => list[0] } });
    const evs: ChatEvent[] = [];
    const history = [msg('Make a picture of Nidoking on a beach')];
    for await (const ev of chatAgentTurn({ ownerId: 'u1', chat, history, message: msg('Try a different LoRA'), attachments: [], signal: new AbortController().signal }, { settings: () => SETTINGS, stream, tools, pollMs: 5 }))
      evs.push(ev);
    const ask = evs.find((e): e is Extract<ChatEvent, { type: 'ask' }> => e.type === 'ask');
    expect(ask?.buttons).toEqual(['Download Nidoking - Pokemon', 'Go on without a LoRA']);
    expect(ask?.question).toMatch(/https:\/\/civitai\.com\/models\/502/);
    expect(step).toBe(1); // the turn ended at the offer
  });
});
