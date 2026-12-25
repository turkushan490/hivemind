// R186: picture → 3D with TRELLIS.2 / Pixal3D on ComfyUI. The graph is checked against the REAL node specs of the
// owner's ComfyUI (test/fixtures/object_info_3d.json, cut from its /object_info: only these nodes, only the 3D files):
// every node exists, every required input is there (also the inputs of a chosen dynamic option), every value is allowed,
// every link points at a real output of the right type. A fake ComfyUI runs the whole job end to end, and a stop takes
// only our job out. The GLB is measured by code (closed, loose pieces, flat base) and the STL is in mm at the asked
// height. "Improve" keeps the new version only when the vision model says it is better.
import type { Chat, Model3dCard } from '@hivemind/shared';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp } from './helpers.js';

const INFO = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'object_info_3d.json'), 'utf8')) as Record<string, any>;

let svc: typeof import('../src/services/mesh3d.js');
let glbm: typeof import('../src/services/mesh3dGlb.js');
let tool: typeof import('../src/agent/mesh3dTool.js');
let store: typeof import('../src/services/chatStore.js');
let folder: typeof import('../src/services/chatFolder.js');

beforeAll(async () => {
  await testApp('r186', [['m1', 'user']]);
  svc = await import('../src/services/mesh3d.js');
  glbm = await import('../src/services/mesh3dGlb.js');
  tool = await import('../src/agent/mesh3dTool.js');
  store = await import('../src/services/chatStore.js');
  folder = await import('../src/services/chatFolder.js');
});

/** A GLB with closed boxes (Y-up): each box is [min, max] plus an optional node translation. */
function boxesGlb(boxes: { min: number[]; max: number[]; at?: number[] }[]): Buffer {
  const nodes: unknown[] = [];
  const meshes: unknown[] = [];
  const accessors: unknown[] = [];
  const views: unknown[] = [];
  let bin = Buffer.alloc(0);
  const FACES = [0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6, 0, 4, 5, 0, 5, 1, 3, 2, 6, 3, 6, 7, 0, 3, 7, 0, 7, 4, 1, 5, 6, 1, 6, 2];
  boxes.forEach((b, i) => {
    const [x0, y0, z0] = b.min;
    const [x1, y1, z1] = b.max;
    const p = new Float32Array([x0, y0, z0, x1, y0, z0, x1, y0, z1, x0, y0, z1, x0, y1, z0, x1, y1, z0, x1, y1, z1, x0, y1, z1]);
    const pb = Buffer.from(p.buffer);
    const ib = Buffer.from(new Uint16Array(FACES).buffer);
    views.push({ buffer: 0, byteOffset: bin.length, byteLength: pb.length });
    bin = Buffer.concat([bin, pb]);
    views.push({ buffer: 0, byteOffset: bin.length, byteLength: ib.length });
    bin = Buffer.concat([bin, ib, Buffer.alloc((4 - (ib.length % 4)) % 4)]);
    accessors.push({ bufferView: i * 2, componentType: 5126, count: 8, type: 'VEC3' }, { bufferView: i * 2 + 1, componentType: 5123, count: 36, type: 'SCALAR' });
    meshes.push({ primitives: [{ attributes: { POSITION: i * 2 }, indices: i * 2 + 1 }] });
    nodes.push({ mesh: i, ...(b.at && { translation: b.at }) });
  });
  const json = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes, meshes, accessors, bufferViews: views, buffers: [{ byteLength: bin.length }] }));
  const jpad = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const head = Buffer.alloc(12);
  head.writeUInt32LE(0x46546c67, 0);
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(12 + 8 + jpad.length + 8 + bin.length, 8);
  const ch = (len: number, type: number) => {
    const b = Buffer.alloc(8);
    b.writeUInt32LE(len, 0);
    b.writeUInt32LE(type, 4);
    return b;
  };
  return Buffer.concat([head, ch(jpad.length, 0x4e4f534a), jpad, ch(bin.length, 0x004e4942), bin]);
}
const CUBE = () => boxesGlb([{ min: [-0.5, 0, -0.5], max: [0.5, 2, 0.5] }]);
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

/** Checks a graph against the node specs: what ComfyUI's own validation checks before it runs anything. */
function validate(graph: Record<string, { class_type: string; inputs: Record<string, unknown> }>): string[] {
  const errors: string[] = [];
  for (const [id, node] of Object.entries(graph)) {
    const spec = INFO[node.class_type];
    if (!spec) {
      errors.push(`${id}: no node ${node.class_type}`);
      continue;
    }
    const check = (name: string, s: any[], required: boolean): void => {
      const v = node.inputs[name];
      if (v === undefined) {
        if (required) errors.push(`${id} ${node.class_type}: missing ${name}`);
        return;
      }
      const [type, opts = {}] = s;
      if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'number') {
        const from = graph[v[0]];
        if (!from) {
          errors.push(`${id}.${name}: link to missing node ${v[0]}`);
          return;
        }
        const out = INFO[from.class_type]?.output?.[v[1]];
        if (!out) errors.push(`${id}.${name}: ${from.class_type} has no output ${v[1]}`);
        else if (typeof type === 'string' && !type.split(',').includes(out) && type !== '*') errors.push(`${id}.${name}: wants ${type}, gets ${out} from ${from.class_type}`);
        return;
      }
      if (type === 'COMFY_DYNAMICCOMBO_V3') {
        const chosen = (opts.options as any[]).find((o) => o.key === v);
        if (!chosen) {
          errors.push(`${id}.${name}: "${String(v)}" is no option`);
          return;
        }
        for (const [child, cs] of Object.entries(chosen.inputs?.required ?? {})) check(`${name}.${child}`, cs as any[], true);
        return;
      }
      // LoadImage lists the input folder: a file just uploaded is in it on the real ComfyUI.
      const options = node.class_type === 'LoadImage' && name === 'image' ? undefined : Array.isArray(type) ? type : opts.options;
      if (Array.isArray(options) && options.length && !options.includes(v)) errors.push(`${id}.${name}: "${String(v)}" is not one of ${options.slice(0, 6).join(', ')}`);
      if ((type === 'INT' || type === 'FLOAT') && typeof v === 'number') {
        if (opts.min !== undefined && v < opts.min) errors.push(`${id}.${name}: ${v} < ${opts.min}`);
        if (opts.max !== undefined && v > opts.max) errors.push(`${id}.${name}: ${v} > ${opts.max}`);
        if (type === 'INT' && !Number.isInteger(v)) errors.push(`${id}.${name}: ${v} is no whole number`);
      }
      if ((type === 'INT' || type === 'FLOAT') && typeof v !== 'number') errors.push(`${id}.${name}: not a number`);
      if (type === 'BOOLEAN' && typeof v !== 'boolean') errors.push(`${id}.${name}: not true/false`);
      if ((type === 'STRING' || type === 'COLOR') && typeof v !== 'string') errors.push(`${id}.${name}: not text`);
    };
    for (const [name, s] of Object.entries(spec.input?.required ?? {})) check(name, s as any[], true);
    for (const [name, s] of Object.entries(spec.input?.optional ?? {})) check(name, s as any[], false);
    const known = new Set([...Object.keys(spec.input?.required ?? {}), ...Object.keys(spec.input?.optional ?? {})]);
    for (const name of Object.keys(node.inputs)) if (!known.has(name) && !known.has(name.split('.')[0])) errors.push(`${id} ${node.class_type}: unknown input ${name}`);
  }
  return errors;
}

describe('R186 graph against the real ComfyUI node specs', () => {
  it('finds every node and file by file name, in their subfolders', () => {
    const s = svc.mesh3dSupport(INFO);
    expect(s.missing).toEqual([]);
    expect(s.ok).toBe(true);
    expect(s.files).toEqual({
      unet: '3d/trellis_2_int8_convrot.safetensors',
      clip: '3d/dino_v3_L_naf_fp32.safetensors',
      shapeVae: '3d/trellis_2_shape_vae_bf16.safetensors',
      textureVae: '3d/trellis_2_texture_vae_bf16.safetensors',
      bg: 'birefnet.safetensors',
      pixal: '3d/pixal3d_multiview_int8_convrot.safetensors',
    });
    expect(s.multi).toBe(true);
  });

  it('builds a valid TRELLIS.2 graph for both qualities (every required input, right enum values, right links)', () => {
    const files = svc.mesh3dSupport(INFO).files!;
    for (const quality of ['draft', 'good'] as const) {
      const g = svc.mesh3dGraph({ input: { image: 'example.png' }, files, quality, seed: 42, prefix: 'hivemind3d/t' });
      expect(validate(g)).toEqual([]);
      expect(g.cond.class_type).toBe('Trellis2Conditioning');
      expect(g.unet.inputs.unet_name).toBe(files.unet);
      expect(g.upsample.inputs.target_resolution).toBe(svc.QUALITY[quality].upsample);
      expect(g.crop_image.inputs.pad_factor).toBe(1);
      expect(Object.values(g).filter((n) => n.class_type === 'SaveGLB')).toHaveLength(1);
      expect(Object.keys(g).filter((k) => k.startsWith('view_'))).toHaveLength(svc.VIEWS.length);
    }
  });

  it('a card under 14 GB gets the 1024 step (1536 ran out of memory on a 10 GB card), a 16 GB card the full one', () => {
    const GB = 1024 ** 3;
    expect(svc.upsampleFor('good', 9.65 * GB)).toBe(1024);
    expect(svc.upsampleFor('good', undefined)).toBe(1024);
    expect(svc.upsampleFor('good', 15.8 * GB)).toBe(1536);
    expect(svc.upsampleFor('draft', 15.8 * GB)).toBe(1024);
  });

  it('builds a valid Pixal3D graph from several views', () => {
    const files = svc.mesh3dSupport(INFO).files!;
    const g = svc.mesh3dGraph({ input: { views: { front: 'example.png', back: 'example.png', left: 'example.png' } }, files, quality: 'draft', seed: 7, prefix: 'p' });
    expect(validate(g)).toEqual([]);
    expect(g.cond.class_type).toBe('Pixal3DMultiViewConditioning');
    expect(g.cond.inputs).toMatchObject({ front: ['crop_front', 0], back: ['crop_back', 0], left: ['crop_left', 0] });
    expect(g.cond.inputs.right).toBeUndefined();
    expect(g.unet.inputs.unet_name).toBe(files.pixal);
    expect(g.crop_front.inputs.pad_factor).toBe(1.1);
  });

  it('missing files or nodes: the route is not offered, and says what is missing', () => {
    const noUnet = structuredClone(INFO);
    noUnet.UNETLoader.input.required.unet_name[0] = ['3d/pixal3d_multiview_int8_convrot.safetensors'];
    const a = svc.mesh3dSupport(noUnet);
    expect(a.ok).toBe(false);
    expect(a.missing.join(' ')).toMatch(/TRELLIS\.2 model/);
    const noNode = structuredClone(INFO);
    delete noNode.Trellis2Conditioning;
    expect(svc.mesh3dSupport(noNode)).toMatchObject({ ok: false, multi: false });
    const noVae = structuredClone(INFO);
    noVae.VAELoader.input.required.vae_name[0] = [];
    expect(svc.mesh3dSupport(noVae).missing.join(' ')).toMatch(/shape VAE.*texture VAE/);
    // A file in another subfolder still counts (matched by file name).
    const moved = structuredClone(INFO);
    moved.UNETLoader.input.required.unet_name[0] = ['other/trellis_2_int8_convrot.safetensors'];
    expect(svc.mesh3dSupport(moved).files?.unet).toBe('other/trellis_2_int8_convrot.safetensors');
  });

  it('reads the GLB and the views from history outputs', () => {
    const r = svc.resultFiles({ save: { '3d': [{ filename: 'm_00001_.glb', subfolder: 'hivemind3d', type: 'output' }] }, view_front: { images: [{ filename: 'f.png', type: 'temp' }] }, view_bogus: { images: [{ filename: 'x.png' }] } });
    expect(r.glb?.filename).toBe('m_00001_.glb');
    expect(Object.keys(r.views)).toEqual(['front']);
  });
});

describe('R186 measuring the mesh', () => {
  it('turns the GLB Z-up, scales it to the asked height in mm, and says it is closed, one piece, on a flat base', () => {
    const f = glbm.meshFacts(CUBE(), 100, 'cube');
    expect(f.size.map((x) => Math.round(x))).toEqual([50, 50, 100]);
    expect(f.box.min[2]).toBeCloseTo(0, 5);
    expect(f.closed).toBe(true);
    expect(f.pieces?.count).toBe(1);
    expect(f.pieces?.floating).toEqual([]);
    expect(f.base.touchMm2).toBeCloseTo(2500, 0);
    const lines = glbm.printLines(f).join(' ');
    expect(lines).toMatch(/closed/);
    expect(lines).toMatch(/flat base of 25\.0 cm²/);
    expect(f.stl.readUInt32LE(80)).toBe(12);
  });

  it('a piece in the air (node translation) is found; an open surface is said', () => {
    const f = glbm.meshFacts(boxesGlb([{ min: [-0.5, 0, -0.5], max: [0.5, 2, 0.5] }, { min: [0, 0, 0], max: [0.3, 0.3, 0.3], at: [3, 3, 0] }]), 100);
    expect(f.pieces?.floating.length).toBe(1);
    expect(glbm.printLines(f).join(' ')).toMatch(/in the air: not ready/);
    const tris = glbm.glbTriangles(CUBE());
    expect(glbm.openEdges(tris.slice(0, tris.length - 9))).toBeGreaterThan(0);
    expect(() => glbm.glbTriangles(Buffer.from('not a glb at all, really'))).toThrow(/GLB/);
  });
});

/** A fake ComfyUI: object_info, upload, prompt, history (done after `after` polls, or never), view, queue, free. */
function fakeComfy(o: { after?: number; never?: boolean; error?: boolean } = {}) {
  const log: { method: string; url: string; body?: string }[] = [];
  let polls = 0;
  let graph: any;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (d: Buffer) => (body += d.toString('latin1')));
    req.on('end', () => {
      log.push({ method: req.method!, url: req.url!, ...(body && { body: body.slice(0, 4000) }) });
      const send = (code: number, data: unknown, type = 'application/json') => {
        res.writeHead(code, { 'content-type': type });
        res.end(Buffer.isBuffer(data) ? data : JSON.stringify(data));
      };
      const url = req.url!;
      if (url === '/object_info') return send(200, INFO);
      if (url === '/upload/image') return send(200, { name: `up-${log.length}.png`, subfolder: '', type: 'input' });
      if (url === '/prompt') {
        graph = JSON.parse(body).prompt;
        return send(200, { prompt_id: 'p-186', number: 1 });
      }
      if (url.startsWith('/history/')) {
        polls++;
        if (o.error && polls >= 2) return send(200, { 'p-186': { status: { status_str: 'error', messages: [['execution_error', { exception_message: 'CUDA out of memory', node_type: 'Trellis2UpsampleStage' }]] } } });
        if (o.never || polls < (o.after ?? 2)) return send(200, {});
        return send(200, {
          'p-186': {
            status: { status_str: 'success', completed: true },
            outputs: { save: { '3d': [{ filename: 'm_00001_.glb', subfolder: 'hivemind3d', type: 'output' }] }, view_front: { images: [{ filename: 'front.png', subfolder: '', type: 'temp' }] }, view_three_quarter: { images: [{ filename: 'tq.png', subfolder: '', type: 'temp' }] } },
          },
        });
      }
      if (url.startsWith('/view?')) return send(200, new URLSearchParams(url.slice(6)).get('filename')!.endsWith('.glb') ? CUBE() : PNG, 'application/octet-stream');
      if (url === '/queue' && req.method === 'GET') return send(200, { queue_running: [[1, 'p-186', {}, { client_id: 'hivemind-3d' }]], queue_pending: [] });
      return send(200, {});
    });
  });
  return {
    log,
    graph: () => graph,
    start: () => new Promise<string>((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))),
    stop: () => new Promise<void>((r) => server.close(() => r())),
  };
}

describe('R186 a whole run against a fake ComfyUI', () => {
  const servers: ReturnType<typeof fakeComfy>[] = [];
  afterAll(async () => {
    for (const s of servers) await s.stop();
  });
  const up = async (o?: Parameters<typeof fakeComfy>[0]) => {
    const s = fakeComfy(o);
    servers.push(s);
    return { s, base: await s.start() };
  };

  it('uploads the picture, queues a valid graph under the GPU lock, fetches the GLB and the views, frees the GPU', async () => {
    const { s, base } = await up();
    let locked = 0;
    const status: string[] = [];
    const r = await svc.runMesh3d({
      base,
      picture: { data: PNG, ext: 'png' },
      quality: 'draft',
      seed: 99,
      signal: new AbortController().signal,
      pollMs: 5,
      onStatus: (t) => status.push(t),
      withGpu: async (fn) => {
        locked++;
        return fn();
      },
    });
    expect(locked).toBe(1);
    expect(r.glb.readUInt32LE(0)).toBe(0x46546c67);
    expect(Object.keys(r.views).sort()).toEqual(['front', 'three_quarter']);
    expect(r).toMatchObject({ seed: 99, quality: 'draft', multi: false });
    expect(validate(s.graph())).toEqual([]);
    expect(s.graph().load_image.inputs.image).toMatch(/^up-\d+\.png$/);
    expect(s.log.some((l) => l.url === '/free')).toBe(true);
    expect(s.log.some((l) => l.url === '/interrupt')).toBe(false);
    expect(status.join(' ')).toMatch(/TRELLIS\.2, draft/);
  });

  it('several views go to Pixal3D', async () => {
    const { s, base } = await up();
    const r = await svc.runMesh3d({ base, views: { front: { data: PNG, ext: 'png' }, back: { data: PNG, ext: 'png' } }, quality: 'draft', signal: new AbortController().signal, pollMs: 5 });
    expect(r.multi).toBe(true);
    expect(s.graph().cond.class_type).toBe('Pixal3DMultiViewConditioning');
    expect(s.log.filter((l) => l.url === '/upload/image')).toHaveLength(2);
  });

  it('a stop takes only our job out (interrupt only because ours runs, then deleted from the queue)', async () => {
    const { s, base } = await up({ never: true });
    const ctl = new AbortController();
    const p = svc.runMesh3d({ base, picture: { data: PNG, ext: 'png' }, quality: 'draft', signal: ctl.signal, pollMs: 5 });
    await new Promise((r) => setTimeout(r, 80));
    ctl.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(s.log.find((l) => l.url === '/interrupt')?.body).toContain('p-186');
    expect(s.log.some((l) => l.url === '/queue' && l.method === 'POST' && l.body?.includes('p-186'))).toBe(true);
  });

  it('a time limit and a ComfyUI error are clear messages', async () => {
    const { base } = await up({ never: true });
    await expect(svc.runMesh3d({ base, picture: { data: PNG, ext: 'png' }, quality: 'good', signal: new AbortController().signal, pollMs: 5, timeoutMs: 40 })).rejects.toThrow(/within \d+ minutes.*draft/);
    const bad = await up({ error: true });
    await expect(svc.runMesh3d({ base: bad.base, picture: { data: PNG, ext: 'png' }, quality: 'good', signal: new AbortController().signal, pollMs: 5 })).rejects.toThrow(/CUDA out of memory \(in Trellis2UpsampleStage\).*draft/);
  });
});

describe('R186 make_3d_from_picture', () => {
  const sig = () => new AbortController().signal;
  const chatOf = () => store.createChat('m1', { title: 'R186 chat', lock: 'locked' }) as Chat;
  const runOk = () => async () => ({ glb: CUBE(), views: { front: PNG, three_quarter: PNG }, seed: 5, quality: 'draft' as const, multi: false, ms: 1234 });

  it('without a picture it makes one first (framed for 3D), checks it, and gives a card with GLB + STL in mm', async () => {
    const chat = chatOf();
    const prompts: string[] = [];
    let n = 0;
    const t = tool.mesh3dTool({
      user: { id: 'm1' },
      chat,
      chatPictures: () => [],
      run: runOk(),
      makePicture: async (o) => {
        prompts.push(o.prompt);
        return { path: folder.saveInChatFolder('m1', chat, `picture-${++n}.png`, PNG) };
      },
      checkPicture: async () => ({ ok: n > 1, why: 'two dragons in the picture' }),
      lookAt: async () => 'yes, it looks like the dragon in the picture; nothing clearly wrong.',
    });
    const r = await t.run({ name: 'Dragon', prompt: 'a small friendly dragon figurine', height_mm: 80 }, sig());
    expect(r.failed).toBeFalsy();
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toMatch(/one single subject.*three-quarter front view.*plain light grey background/i);
    expect(r.text).toMatch(/second one was made/);
    const card = (r.event as { model: Model3dCard }).model;
    expect(card).toMatchObject({ name: 'dragon', version: 1, unit: 'mm', stlMm: true });
    expect(card.files.map((f) => f.format)).toEqual(['glb', 'stl']);
    expect(Math.round(card.size[2])).toBe(80);
    expect(card.sizes?.[0]).toMatchObject({ what: 'height', asked: 80, ok: true });
    expect(card.sizeAssumed).toBeUndefined();
    expect(card.mesh?.picture).toMatch(/3d\/dragon-v1\/dragon-source\.png$/);
    expect(card.preview).toMatch(/dragon-preview\.png$/);
    expect(card.looked).toMatch(/^yes/);
    expect(card.script).toMatch(/dragon\.mesh\.json$/);
    expect(r.text).toMatch(/closed/);
  });

  it('a chat picture is used as it is; no height: 100 mm is said to be an assumption', async () => {
    const chat = chatOf();
    const path = folder.saveInChatFolder('m1', chat, 'picture-1.png', PNG);
    let made = 0;
    const t = tool.mesh3dTool({
      user: { id: 'm1' },
      chat,
      chatPictures: () => [{ n: 1, path }],
      run: runOk(),
      makePicture: async () => {
        made++;
        return undefined;
      },
    });
    const r = await t.run({ name: 'cat', picture: 1 }, sig());
    expect(made).toBe(0);
    const card = (r.event as { model: Model3dCard }).model;
    expect(card.sizeAssumed).toBe(true);
    expect(Math.round(card.size[2])).toBe(100);
    expect(r.text).toMatch(/100 mm is an assumption/);
    expect(r.text).toMatch(/Nobody looked/);
    expect((await t.run({ name: 'cat', picture: 7 }, sig())).text).toMatch(/no picture 7.*it has 1/);
  });

  it('improve: a new try that is not better is NOT kept (the old version stays); a better one becomes the next version', async () => {
    const chat = chatOf();
    const path = folder.saveInChatFolder('m1', chat, 'picture-1.png', PNG);
    let verdict = 'BETTER: OLD';
    const asked: string[] = [];
    const runs: string[] = [];
    const make = () =>
      tool.mesh3dTool({
        user: { id: 'm1' },
        chat,
        chatPictures: () => [{ n: 1, path }],
        run: async (o) => {
          runs.push(o.quality);
          return runOk()();
        },
        lookAt: async (_images, q) => {
          asked.push(q);
          return q.startsWith('Picture 1 is the picture a 3D model must look like') ? `1. NEW\n2. OLD\n3. OLD\n4. SAME\n5. OLD\n${verdict}` : 'yes';
        },
      });
    const first = await make().run({ name: 'fox', picture: 1 }, sig());
    expect((first.event as { model: Model3dCard }).model.version).toBe(1);
    const worse = await make().run({ name: 'fox', change_of: 'fox' }, sig());
    expect(worse.event).toBeUndefined();
    expect(worse.text).toMatch(/Not kept.*worse than fox version 1.*Version 1 stays/);
    expect(runs.at(-1)).toBe('good');
    expect(tool.lastVersion(chat.id, 'fox')).toBe(1);
    // The comparison saw the source picture, then the old renders, then the new ones.
    expect(asked.at(-1)).toMatch(/Pictures 2-3 show the OLD 3D model, pictures 4-5 the NEW one/);
    verdict = 'BETTER: NEW';
    const better = await make().run({ name: 'fox', change_of: 'fox' }, sig());
    const card = (better.event as { model: Model3dCard }).model;
    expect(card.version).toBe(2);
    expect(card.mesh?.compared).toMatch(/BETTER: NEW/);
    expect(better.text).toMatch(/found the NEW one better/);
    expect(tool.lastVersion(chat.id, 'fox')).toBe(2);
  });

  it('a named change goes into the picture first (the picture tool with the old picture as reference)', async () => {
    const chat = chatOf();
    const path = folder.saveInChatFolder('m1', chat, 'picture-1.png', PNG);
    const edits: { prompt: string; ref: boolean }[] = [];
    const t = tool.mesh3dTool({
      user: { id: 'm1' },
      chat,
      chatPictures: () => [{ n: 1, path }],
      run: runOk(),
      makePicture: async (o) => {
        edits.push({ prompt: o.prompt, ref: !!o.reference });
        return { path: folder.saveInChatFolder('m1', chat, 'picture-2.png', PNG) };
      },
    });
    await t.run({ name: 'owl', picture: 1 }, sig());
    const r = await t.run({ name: 'owl', change_of: 'owl', change: 'give it bigger ears' }, sig());
    expect(edits).toEqual([{ prompt: expect.stringMatching(/^give it bigger ears\. Keep everything else the same/), ref: true }]);
    expect(r.text).toMatch(/changed: give it bigger ears/);
    expect(r.text).toMatch(/Nobody compared it/);
    expect((r.event as { model: Model3dCard }).model.version).toBe(2);
  });

  it('a failed run is said honestly; a stop is a stop', async () => {
    const chat = chatOf();
    const path = folder.saveInChatFolder('m1', chat, 'picture-1.png', PNG);
    const failing = tool.mesh3dTool({
      user: { id: 'm1' },
      chat,
      chatPictures: () => [{ n: 1, path }],
      run: async () => {
        throw new Error('ComfyUI failed on the 3D model: CUDA out of memory');
      },
    });
    const r = await failing.run({ name: 'bear', picture: 1 }, sig());
    expect(r).toMatchObject({ failed: true });
    expect(r.text).toMatch(/could not be made: ComfyUI failed.*CUDA/);
    const ctl = new AbortController();
    const stopping = tool.mesh3dTool({
      user: { id: 'm1' },
      chat,
      chatPictures: () => [{ n: 1, path }],
      run: async () => {
        ctl.abort();
        throw Object.assign(new Error('Stopped'), { name: 'AbortError' });
      },
    });
    await expect(stopping.run({ name: 'bear', picture: 1 }, ctl.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('betterOf reads only an explicit last verdict line', () => {
    expect(tool.betterOf('1. NEW\nBETTER: NEW')).toBe('new');
    expect(tool.betterOf('the new one is better overall')).toBeUndefined();
    expect(tool.betterOf('BETTER: NEW ... wait, BETTER: **OLD**')).toBe('old');
  });
});
