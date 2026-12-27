// R210: the user's own pictures are measured before a 3D model is built, and a named fault gets a second look.
import { describe, expect, it } from 'vitest';
import { CONFIRM_QUESTION, confirmed, sidesFrom, slicesOf, slicesText } from '../src/agent/picture3d.js';

/** A made-up figure on white: two blue legs, a wide red body, a small green head. */
function drawing(w = 100, h = 120) {
  const px = new Uint8Array(w * h * 4).fill(255);
  const rect = (x0: number, x1: number, y0: number, y1: number, c: number[]) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) px.set([...c, 255], (y * w + x) * 4);
  };
  rect(40, 60, 10, 30, [0, 160, 0]);
  rect(25, 75, 30, 80, [200, 0, 0]);
  rect(30, 42, 80, 110, [0, 0, 200]);
  rect(58, 70, 80, 110, [0, 0, 200]);
  return { px, w, h };
}

describe('R210: measuring a picture', () => {
  it('gives width, separate pieces and colours per slice', () => {
    const { px, w, h } = drawing();
    const r = slicesOf(px, w, h)!;
    expect(r.ratio).toBeCloseTo(0.5, 2);
    expect(r.slices).toHaveLength(10);
    expect(r.slices[0]).toMatchObject({ pieces: 2, colours: ['#0000c8'] });
    expect(r.slices[5].right - r.slices[5].left).toBeCloseTo(0.5, 2);
    expect(r.slices[5].colours).toEqual(['#c80000']);
    expect(r.slices[9].right - r.slices[9].left).toBeCloseTo(0.2, 2);
    expect(slicesText('front', r)).toContain('0-10%: 0.40 wide, edges -0.20 to +0.20, 2 separate pieces, colours #0000c8');
  });
  it('gives no numbers when nothing can be cut out', () => {
    expect(slicesOf(new Uint8Array(60 * 60 * 4).fill(255), 60, 60)).toBeUndefined();
  });
  it('reads the sides, and calls an unclear one an angle', () => {
    expect(sidesFrom('1: front\n**2**: Faces-right\nPicture 3: faces left\n4: side', 4)).toEqual(['front', 'left', 'right', 'angle']);
  });
  it('drops only the faults the second look calls false', () => {
    const f = ['teeth: missing', 'tail: too short', 'horn: too small'];
    expect(confirmed(f, '1: false\n2: true')).toEqual(['tail: too short', 'horn: too small']);
    expect(confirmed(f, '')).toEqual(f);
    expect(CONFIRM_QUESTION(f, 1)).toContain('2. tail: too short');
  });
});
