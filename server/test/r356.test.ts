// R356: ComfyUI through HiveMind: unchanged there and back, own jobs only, counted and kept in Files.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { comfyDone } from '../src/services/comfyKind.js';
import { bearer, testApp } from './helpers.js';

const job = (graph: object, outputs: object, o: { client?: string; ms?: number; ok?: boolean; at?: number } = {}) => {
  const at = o.at ?? Date.now();
  return {
    prompt: [1, 'x', graph, { client_id: o.client }, []], outputs,
    status: { status_str: o.ok === false ? 'error' : 'success', completed: o.ok !== false, messages: [['execution_start', { timestamp: at - (o.ms ?? 17_000) }], [o.ok === false ? 'execution_error' : 'execution_success', { timestamp: at }]] },
  };
};
const FLUX = { c: { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen_3_8b.safetensors' } }, u: { class_type: 'UNETLoader', inputs: { unet_name: 'sub/flux-2-klein-9b-fp8.safetensors' } }, t: { class_type: 'CLIPTextEncode', inputs: { text: 'secret words' } }, k: { class_type: 'KSampler', inputs: {} } };
const pic = (filename: string, type = 'output') => ({ o: { images: [{ filename, subfolder: '', type }] } });

const history: Record<string, unknown> = {};
const got: { url: string; body: string; auth?: string }[] = [];
const comfy = createServer((req, res) => {
  const parts: Buffer[] = [];
  req.on('data', (d) => parts.push(d)).on('end', () => {
    got.push({ url: req.url!, body: Buffer.concat(parts).toString(), auth: req.headers.authorization });
    const path = req.url!.split('?')[0];
    const send = (v: unknown, code = 200) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (path === '/view') return res.writeHead(200, { 'content-type': 'image/png' }).end('PNGDATA');
    if (path === '/prompt' && req.method === 'POST') return Buffer.concat(parts).includes('broken') ? send({ error: { message: 'bad graph' } }, 400) : send({ prompt_id: 'mine-1', number: 1, node_errors: {} });
    if (path === '/history') return send(history);
    if (path.startsWith('/history/')) return send(history[path.slice(9)] ? { [path.slice(9)]: history[path.slice(9)] } : {});
    if (path === '/queue') return send({ queue_running: [[1, 'other', FLUX, {}, ['o']]], queue_pending: [[2, 'mine-1', FLUX, {}, ['o']]] });
    if (path === '/object_info/LoadImage') return send({ LoadImage: { input: { required: { image: [['private.png'], { image_upload: true }] } } } });
    if (path === '/models/loras') return send(['dir\\mine.safetensors', 'HiveMind/open.safetensors']);
    send({});
  });
});

let app: FastifyInstance;
let db: typeof import('../src/db/index.js').db;
let meter: typeof import('../src/services/comfyMeter.js');
const ask = (method: 'GET' | 'POST', url: string, payload?: string, headers = bearer()) => app.inject({ method, url: `/comfy${url}`, headers: { ...headers, 'x-hivemind-client': 'Claude Code', ...(payload && { 'content-type': 'application/json' }) }, ...(payload && { payload }) });
const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); expect(ok()).toBe(true); };

beforeAll(async () => {
  ({ app, db } = await testApp('r356', [['u1', 'admin'], ['u2', 'user']]));
  meter = await import('../src/services/comfyMeter.js');
  await new Promise<void>((ok) => comfy.listen(0, '127.0.0.1', ok));
  db.prepare("DELETE FROM providers WHERE kind = 'comfyui'").run();
  db.prepare("INSERT INTO providers (id, name, kind, preset, base_url, enabled, local) VALUES ('comfy-t', 'ComfyUI', 'comfyui', 'comfyui', ?, 1, 1)").run(`http://127.0.0.1:${(comfy.address() as AddressInfo).port}/`);
}, 60_000);
afterAll(() => void comfy.close());

it('reads what was made, and never the prompt', () => {
  const d = comfyDone(job(FLUX, pic('a.png')))!;
  expect(d).toMatchObject({ kind: 'picture', model: 'flux-2-klein-9b-fp8', made: 1, ms: 17_000, ok: true });
  expect(JSON.stringify(d)).not.toContain('secret');
  expect(comfyDone(job({ a: { class_type: 'RemoveBackground', inputs: {} } }, pic('m.png', 'temp')))!.kind).toBe('cutout');
  expect(comfyDone(job({ a: { class_type: 'Trellis2Conditioning', inputs: {} } }, { o: { '3d': [{ filename: 'm.glb', type: 'output' }], images: pic('v.png').o.images } }))).toMatchObject({ kind: 'model3d', made: 1 });
  expect(comfyDone(job(FLUX, {}, { ok: false }))).toMatchObject({ made: 0, ok: false });
  expect(comfyDone({ prompt: [], outputs: {}, status: { messages: [['execution_start', { timestamp: 1 }]] } })).toBeUndefined();
});

it('needs the permission of its owner', async () => {
  expect((await ask('GET', '/system_stats', undefined, {} as never)).statusCode).toBe(401);
  expect((await ask('GET', '/system_stats')).statusCode).toBe(403);
  db.prepare("UPDATE api_tokens SET may = 'comfyui' WHERE user_id = 'u1'").run();
  expect((await ask('GET', '/system_stats')).statusCode).toBe(200);
});

it('passes a job on unchanged, gives the result back, keeps the file and counts it', async () => {
  const body = `{ "prompt":  ${JSON.stringify(FLUX)}, "extra": 1 }`;
  const r = await ask('POST', '/api/prompt', body);
  expect(r.body).toContain('mine-1');
  const sent = got.find((g) => g.url === '/prompt' && g.body)!;
  expect(sent.body).toBe(body);
  expect(sent.auth).toBeUndefined();
  expect((await ask('GET', '/view?filename=a.png')).statusCode).toBe(404);
  expect((await ask('GET', '/history/mine-1')).json()).toEqual({});
  history['mine-1'] = job(FLUX, pic('a.png'));
  history.other = job(FLUX, pic('b.png'));
  expect((await ask('GET', '/history/mine-1')).json()['mine-1'].outputs).toEqual(pic('a.png'));
  expect((await ask('GET', '/view?filename=a.png&subfolder=&type=output')).body).toBe('PNGDATA');
  const { listFiles } = await import('../src/services/files.js');
  const kept = () => listFiles({ id: 'u1', role: 'admin' }).filter((f) => f.path.startsWith('comfyui/'));
  await until(() => kept().length === 1);
  expect(kept()[0]).toMatchObject({ ownerId: 'u1' });
  await ask('GET', '/history/mine-1');
  await meter.comfyMeterTick();
  expect(kept()).toHaveLength(1);
  expect((await ask('POST', '/prompt', '{"prompt": {"broken": {}}}')).statusCode).toBe(400);
});

it('shows nothing of somebody else', async () => {
  expect((await ask('GET', '/history/other')).json()).toEqual({});
  expect(Object.keys((await ask('GET', '/history')).json())).toEqual(['mine-1']);
  expect((await ask('GET', '/view?filename=b.png')).statusCode).toBe(404);
  const q = (await ask('GET', '/queue')).json();
  expect(q.queue_running[0]).toEqual([1, 'other', {}, {}, []]);
  expect(q.queue_pending[0][2]).toEqual(FLUX);
  expect((await ask('GET', '/object_info/LoadImage')).body).not.toContain('private.png');
  expect((await ask('POST', '/interrupt', '{}')).statusCode).toBe(403);
  expect((await ask('POST', '/queue', '{"clear": true}')).statusCode).toBe(403);
  expect((await ask('POST', '/queue', '{"delete": ["other"]}')).statusCode).toBe(403);
  expect((await ask('POST', '/queue', '{"delete": ["mine-1"]}')).statusCode).toBe(200);
  expect((await ask('GET', '/userdata')).statusCode).toBe(403);
  expect((await ask('GET', '/object_info/..%2fuserdata')).statusCode).toBe(403);
});

it('refuses a locked LoRA', async () => {
  const { setLoraLocked } = await import('../src/agent/loraCardStore.js');
  setLoraLocked('u1', 'dir\\mine.safetensors', true);
  setLoraLocked('u1', 'HiveMind/open.safetensors', false);
  expect((await ask('GET', '/models/loras')).json()).toEqual(['HiveMind/open.safetensors']);
  const before = got.length;
  expect((await ask('POST', '/prompt', JSON.stringify({ prompt: { l: { class_type: 'LoraLoader', inputs: { lora_name: 'dir/mine.safetensors' } } } }))).statusCode).toBe(400);
  expect(got.slice(before).some((g) => g.url === '/prompt')).toBe(false);
});

it('tells chat, API, through and direct apart, with what it is worth', async () => {
  const { comfyClient, usageOnly } = await import('../src/services/usageLog.js');
  expect(comfyClient('hivemind-chat')).toBe('hivemind-chat');
  const api = usageOnly({ kind: 'api', ownerId: 'u2', name: 'Game | x' }, () => comfyClient('hivemind-chat'));
  history.api = job(FLUX, pic('c.png'), { client: api });
  history.chat = job(FLUX, pic('d.png'), { client: 'hivemind-chat|chat|u1|' });
  history.bad = job(FLUX, {}, { ok: false });
  await meter.comfyMeterTick();
  await meter.comfyMeterTick();
  const all = meter.comfyReport({ id: 'u1', role: 'admin' }, 0, true).rows;
  const row = (s: string) => all.find((r) => r.source === s)!;
  expect(row('through')).toMatchObject({ name: 'Claude Code', made: 1, worth: 0.015, ms: 17_000 });
  expect(row('api')).toMatchObject({ name: 'Game | x', made: 1 });
  expect(row('chat').made).toBe(1);
  expect(row('direct')).toMatchObject({ jobs: 2, made: 1, failed: 1 });
  expect(meter.comfyReport({ id: 'u1', role: 'admin' }, 0, false).rows.map((r) => r.source).sort()).toEqual(['chat', 'direct', 'through']);
  expect(meter.comfyReport({ id: 'u2', role: 'user' }, 0, true).rows.map((r) => r.source)).toEqual(['api']);
});
