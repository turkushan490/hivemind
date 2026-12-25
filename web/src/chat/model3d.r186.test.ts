// R186: a card of a model made from a picture: its recipe instead of a script, GLB + STL downloads, size in mm.
import type { Model3dCard } from '@hivemind/shared';
import { describe, expect, it } from 'vitest';
import { cardFacts } from './model3d';

const card: Model3dCard = {
  name: 'dragon',
  version: 2,
  unit: 'mm',
  size: [61.2, 48, 80],
  parts: [{ name: 'dragon', watertight: true, faces: 150000 }],
  pieces: { count: 1, floating: [] },
  preview: 'chats/c1/3d/dragon-v2/dragon-preview.png',
  files: [
    { format: 'glb', path: 'chats/c1/3d/dragon-v2/dragon.glb', bytes: 4_000_000 },
    { format: 'stl', path: 'chats/c1/3d/dragon-v2/dragon.stl', bytes: 7_500_084 },
  ],
  script: 'chats/c1/3d/dragon-v2/dragon.mesh.json',
  stlMm: true,
  mesh: { picture: 'chats/c1/3d/dragon-v2/dragon-source.png', views: ['chats/c1/3d/dragon-v2/dragon-preview.png'], quality: 'good', seed: 5 },
};

describe('R186 mesh card', () => {
  it('shows the recipe (not a script), the GLB and the STL in mm, and that it is fit for printing', () => {
    const f = cardFacts(card);
    expect(f.downloads.map((d) => d.label)).toEqual(['GLB', 'STL', 'Recipe']);
    expect(f.downloads[1].title).toMatch(/in mm/);
    expect(f.size).toBe('61.2 × 48 × 80 mm');
    expect(f.print.state).toBe('ready');
    expect(f.title).toBe('dragon · version 2');
  });
  it('a Sculta card still says Script', () => {
    const { mesh: _mesh, ...sculta } = card;
    expect(cardFacts({ ...sculta, script: 'chats/c1/3d/mug-v1/mug.sculta' }).downloads.at(-1)?.label).toBe('Script');
  });
});
