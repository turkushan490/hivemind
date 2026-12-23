// R159: the 3D card says what code saw at each painted mark; its files can open in the chat's 3D view (with a separate
// download); the marks chip label; the paint store survives a re-render and resets for another mesh; the card's box
// for the axis check. Older cards (no marks, no box) render as before.
import type { Model3dCard as Card } from '@hivemind/shared';
import { marksChipLabel, marksResultLine } from '@hivemind/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { cardFacts, chatIdOfPath } from './model3d';
import { Model3dCard } from './Model3dCard';
import { cardBoxMm, cardViewFile, clearPaint, hasPaint, paintOf, versionsOf, view3dFormat } from './model3dView';

const card = (over: Partial<Card> = {}): Card => ({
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

describe('R159: the card', () => {
  it('the marks line says per mark whether its surface changed', () => {
    const html = renderToStaticMarkup(
      <Model3dCard
        own
        model={card({
          version: 2,
          marks: [
            { n: 1, color: 'red', where: 'red, front', changed: true },
            { n: 2, color: 'green', where: 'green, top of the handle', changed: false },
          ],
        })}
      />,
    );
    expect(html).toContain('data-testid="model3d-marks"');
    expect(html).toContain('Marks: 1 changed, 2 not changed');
    expect(marksResultLine(undefined)).toBe('');
  });

  it('every 3D file can be viewed; the script cannot; the download keeps its title; a share shows no files', () => {
    const f = cardFacts(card());
    expect(f.downloads.map((d) => [d.label, d.view])).toEqual([
      ['GLB', true],
      ['STL', true],
      ['Script', false],
    ]);
    const html = renderToStaticMarkup(<Model3dCard own model={card({ stlMm: true })} />);
    expect(html).toContain('title="Download mug.stl (in mm)"');
    const shared = renderToStaticMarkup(<Model3dCard model={card()} />);
    expect(shared).not.toContain('Download');
    expect(shared).not.toContain('paint');
  });

  it('an old card without marks has no marks line', () => {
    expect(renderToStaticMarkup(<Model3dCard own model={card()} />)).not.toContain('model3d-marks');
  });
});

describe('R159: the view helpers', () => {
  it('which files open, which chat a path is in, the file a card opens (GLB first), its versions', () => {
    expect(['a.stl', 'a.GLB', 'a.gltf', 'a.obj', 'a.3mf', 'a.png', 'a.sculta'].map((p) => view3dFormat(p))).toEqual(['stl', 'glb', 'gltf', 'obj', '3mf', undefined, undefined]);
    expect(chatIdOfPath('chats/c1/3d/mug-v1/mug.stl')).toBe('c1');
    expect(chatIdOfPath('projects/p/mug.stl')).toBe('');
    expect(cardViewFile(card())?.path).toBe('chats/c1/3d/mug-v1/mug.glb');
    expect(cardViewFile(card({ files: [{ format: 'stl', path: 'chats/c1/x.stl', bytes: 9 }] }))).toEqual({ path: 'chats/c1/x.stl', bytes: 9 });
    const v2 = card({ version: 2 });
    expect(versionsOf([card(), card({ name: 'vase' }), v2], v2).map((c) => c.version)).toEqual([1, 2]);
  });

  it('the paint stays for the same mesh, resets for another one, and goes when cleared', () => {
    const a = paintOf('chats/c1/m.stl', 10);
    a.colors[3] = 2;
    expect(paintOf('chats/c1/m.stl', 10).colors[3]).toBe(2);
    expect(hasPaint('chats/c1/m.stl')).toBe(true);
    expect(paintOf('chats/c1/m.stl', 12).colors[3]).toBe(0);
    clearPaint('chats/c1/m.stl');
    expect(hasPaint('chats/c1/m.stl')).toBe(false);
  });

  it('the chip label counts the colours; the box comes from the card (mm)', () => {
    const r = (color: 'red' | 'green') => ({ n: 1, color, side: 'top' as const, center: [0, 0, 0] as [number, number, number], min: [0, 0, 0] as [number, number, number], max: [0, 0, 0] as [number, number, number], normal: [0, 0, 1] as [number, number, number], area: 1, share: 0.1, points: [] });
    expect(marksChipLabel({ label: 'mug v2', regions: [r('red'), r('green'), r('green')] })).toBe('mug v2: 1 red, 2 green');
    expect(cardBoxMm(card({ box: { min: [-40, -30, 0], max: [65, 50, 90] } }))).toEqual({ min: [-40, -30, 0], max: [65, 50, 90] });
    expect(cardBoxMm(card({ unit: 'cm', size: [10, 8, 9] }))).toEqual({ size: [100, 80, 90] });
  });
});
