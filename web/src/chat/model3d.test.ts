// R157: the 3D model card's logic: size, parts, "fit for 3D printing" only when every part is closed, a download per
// format, the 3D view only with a .glb and WebGL, stored/older turns.
import type { ChatEvent, Model3dCard } from '@hivemind/shared';
import { describe, expect, it } from 'vitest';
import { cardFacts, turnModels, webglAvailable } from './model3d';

const card = (over: Partial<Model3dCard> = {}): Model3dCard => ({
  name: 'mug',
  version: 1,
  unit: 'mm',
  size: [105, 80, 90],
  parts: [{ name: 'mug', watertight: true, faces: 804 }],
  preview: 'chats/c1/3d/mug-v1/mug-preview.png',
  files: [
    { format: 'glb', path: 'chats/c1/3d/mug-v1/mug.glb', bytes: 21_000 },
    { format: 'stl', path: 'chats/c1/3d/mug-v1/mug.stl', bytes: 40_100 },
  ],
  script: 'chats/c1/3d/mug-v1/mug.sculta',
  ...over,
});

describe('R157: the 3D model card', () => {
  it('says the size, the parts and that it is fit for 3D printing', () => {
    const f = cardFacts(card());
    expect(f.title).toBe('mug');
    expect(f.size).toBe('105 × 80 × 90 mm');
    expect(f.parts).toBe('1 part');
    // R172: an older card was never measured for loose pieces: closed, no more than that.
    expect(f.print).toMatchObject({ state: 'closed', text: 'closed (loose pieces not checked)' });
    expect(f.glb).toBe('chats/c1/3d/mug-v1/mug.glb');
    expect(f.downloads.map((d) => d.label)).toEqual(['GLB', 'STL', 'Script']);
    expect(f.downloads[0]).toMatchObject({ name: 'mug.glb', size: '20.5 KB' });
  });

  it('"fit for 3D printing" only when EVERY part is closed; versions and odd sizes', () => {
    const f = cardFacts(card({ version: 3, size: [12.345, 8, 0.05], parts: [{ name: 'a', watertight: true }, { name: 'b', watertight: false }] }));
    expect(f.print.state).toBe('open');
    expect(f.parts).toBe('2 parts');
    expect(f.title).toBe('mug · version 3');
    expect(f.size).toBe('12.3 × 8 × 0.1 mm');
    expect(cardFacts(card({ parts: [] })).print.state).toBe('open');
  });

  it('R172: fit for 3D printing only when nothing hangs in the air', () => {
    expect(cardFacts(card({ pieces: { count: 1, floating: [] } })).print).toMatchObject({ state: 'ready', text: '✓ closed, one piece, fit for 3D printing' });
    expect(cardFacts(card({ pieces: { count: 3, floating: ['arm', 'horn'] } })).print).toMatchObject({ state: 'floating', text: '⚠ 2 loose pieces in the air: not ready for 3D printing', title: 'Hanging loose: arm, horn' });
    expect(cardFacts(card({ pieces: { count: 2, floating: [], apart: 1 } })).print.state).toBe('closed');
    expect(cardFacts(card({ pieces: { count: 2, floating: [] } })).print.text).toContain('2 separate pieces, fit');
  });

  it('no .glb: no 3D view, the picture and the other downloads stay', () => {
    const f = cardFacts(card({ files: [{ format: 'step', path: 'chats/c1/3d/x-v1/x.step', bytes: 0 }] }));
    expect(f.glb).toBeUndefined();
    expect(f.downloads.map((d) => [d.label, d.size])).toEqual([
      ['STEP', ''],
      ['Script', ''],
    ]);
  });

  it('a stored or older turn: models in order, each once; a broken card is skipped, a partial one still shows', () => {
    const a = card();
    const b = card({ version: 2, script: 'chats/c1/3d/mug-v2/mug.sculta' });
    const events = [
      { type: 'token', text: 'Here' },
      { type: 'model3d', model: a },
      { type: 'model3d', model: a },
      { type: 'model3d', model: { name: 'x' } },
      { type: 'model3d', model: b },
    ] as unknown as ChatEvent[];
    expect(turnModels(events).map((m) => m.version)).toEqual([1, 2]);
    const partial = cardFacts({ name: 'old', version: 1, files: [] } as unknown as Model3dCard);
    expect(partial).toMatchObject({ title: 'old', size: '', parts: '0 parts', print: { state: 'open' }, downloads: [] });
  });

  it('WebGL: a canvas without it keeps the picture only', () => {
    const doc = (gl: unknown) => ({ createElement: () => ({ getContext: () => gl }) }) as unknown as Document;
    expect(webglAvailable(doc(null))).toBe(false);
    expect(webglAvailable(doc({}))).toBe(true);
    expect(webglAvailable(undefined)).toBe(false);
    expect(
      webglAvailable({
        createElement: () => {
          throw new Error('no');
        },
      } as unknown as Document),
    ).toBe(false);
  });
});
