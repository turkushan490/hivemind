// R158: the 3D card says what size was asked against what was made, what code did not check, when the size is an
// assumption, and that the STL is in mm. Older cards (R157, none of these fields) render as before.
import type { Model3dCard as Card } from '@hivemind/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { cardFacts } from './model3d';
import { Model3dCard } from './Model3dCard';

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

describe('R158: the 3D card with sizes', () => {
  it('asked vs made, the details code did not check, and the STL in mm', () => {
    const f = cardFacts(
      card({
        sizes: [
          { what: 'height', asked: 90, made: 90, ok: true },
          { what: 'width', asked: 80, made: 84, ok: false },
        ],
        unchecked: ['wall 2 mm', 'handle: 30 mm high'],
        stlMm: true,
      }),
    );
    expect(f.size).toBe('105 × 80 × 90 mm');
    expect(f.asked).toBe('Asked vs made: 90 mm high → 90 ✓ · 80 mm wide → 84 ✕');
    expect(f.unchecked).toBe('Not checked by code: wall 2 mm · handle: 30 mm high');
    expect(f.downloads.find((d) => d.label === 'STL')?.title).toBe('Download mug.stl (in mm)');
    expect(f.downloads.find((d) => d.label === 'GLB')?.title).toBe('Download mug.glb');
    expect(f.assumed).toBe(false);
  });

  it('renders the line (amber when a size is off, green when all fit) and the assumption note', () => {
    const off = renderToStaticMarkup(<Model3dCard model={card({ sizes: [{ what: 'height', asked: 90, made: 84, ok: false }], stlMm: true })} own />);
    expect(off).toContain('Asked vs made: 90 mm high → 84 ✕');
    expect(off).toMatch(/text-amber-300"[^>]*data-testid="model3d-asked"/);
    expect(off).toContain('title="Download mug.stl (in mm)"');
    const ok = renderToStaticMarkup(<Model3dCard model={card({ sizes: [{ what: 'height', asked: 90, made: 90, ok: true }] })} own />);
    expect(ok).toMatch(/text-emerald-300"[^>]*data-testid="model3d-asked"/);
    const assumed = renderToStaticMarkup(<Model3dCard model={card({ sizeAssumed: true })} own />);
    expect(assumed).toContain('this size is an assumption');
  });

  it('an older card (no R158 fields) renders as before: no asked line, no "in mm" claim', () => {
    const html = renderToStaticMarkup(<Model3dCard model={card()} own />);
    expect(html).toContain('105 × 80 × 90 mm');
    expect(html).not.toContain('Asked vs made');
    expect(html).not.toContain('(in mm)');
    expect(html).not.toContain('assumption');
    const odd = cardFacts({ ...card(), sizes: 'x', unchecked: 5 } as unknown as Card);
    expect(odd).toMatchObject({ asked: '', unchecked: '', assumed: false });
    // A share page (not own): the facts, no downloads.
    const shared = renderToStaticMarkup(<Model3dCard model={card({ sizes: [{ what: 'height', asked: 90, made: 90, ok: true }] })} />);
    expect(shared).toContain('Asked vs made');
    expect(shared).not.toContain('Download');
  });
});
