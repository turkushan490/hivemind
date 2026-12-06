import { describe, expect, it } from 'vitest';
import { LoopGuard } from '../src/providers/loopGuard.js';

// Feed each chunk; return the last verdict.
function feed(g: LoopGuard, chunks: string[]) {
  let v = { loop: false } as ReturnType<LoopGuard['push']>;
  for (const c of chunks) v = g.push(c);
  return v;
}

describe('LoopGuard — streamed text', () => {
  it('normal varied prose is not flagged', () => {
    const g = new LoopGuard();
    const v = feed(g, [
      'The sun rose over the hills. ',
      'A dog barked somewhere down the lane. ',
      'She poured the coffee and opened her laptop. ',
      'There was work to finish before noon. ',
    ]);
    expect(v.loop).toBe(false);
  });

  it('flags a made-up list that keeps counting up with only the numbers changing', () => {
    const g = new LoopGuard();
    const lines: string[] = [];
    for (let i = 0; i < 6; i++) {
      const n = 21 + i * 2;
      lines.push(`## Step ${17 + i * 4}: Regenerate Picture ${n} (Yawning)\n`, `## Step ${18 + i * 4}: Regenerate Picture ${n + 1} (Playing)\n`, `## Step ${19 + i * 4}: Check Picture ${n} (Yawning)\n`, `## Step ${20 + i * 4}: Check Picture ${n + 1} (Playing)\n`);
    }
    expect(feed(g, lines)).toMatchObject({ loop: true });
  });
  it('a normal numbered list or summary is not a loop', () => {
    const g = new LoopGuard();
    expect(feed(g, ['1. Create index.html\n', '2. Write style.css\n', '3. Add the game\n', '- picture 5: ✓ checked\n', '- picture 6: ✓ checked\n', '- picture 7: ✕ wrong, extra paw\n', '- picture 8: ✓ checked\n']).loop).toBe(false);
  });
  it('flags the same sentence repeated 3× in a row', () => {
    const g = new LoopGuard();
    expect(g.push('Buy now. ').loop).toBe(false);
    expect(g.push('Buy now. ').loop).toBe(false);
    const v = g.push('Buy now. ');
    expect(v.loop).toBe(true);
    expect(v.note).toContain('Buy now');
    expect(v.note).toContain('3×');
  });

  it('flags a repeated sentence arriving in one chunk', () => {
    const g = new LoopGuard();
    const v = g.push('Please wait. Please wait. Please wait.');
    expect(v.loop).toBe(true);
    expect(v.note).toContain('Please wait');
  });

  it('flags a growing repeated tail with no sentence boundaries', () => {
    const g = new LoopGuard();
    let v = { loop: false } as ReturnType<LoopGuard['push']>;
    for (let i = 0; i < 12; i++) v = g.push('ha ');
    expect(v.loop).toBe(true);
    expect(v.note).toContain('ha');
  });

  it('does NOT flag near-duplicate but non-identical lines', () => {
    const g = new LoopGuard();
    const v = feed(g, ['The result is 1. ', 'The result is 2. ', 'The result is 3. ', 'The result is 4. ']);
    expect(v.loop).toBe(false);
  });

  it('does NOT flag a sentence repeated only twice', () => {
    const g = new LoopGuard();
    expect(g.push('Hello there. ').loop).toBe(false);
    expect(g.push('Hello there. ').loop).toBe(false);
  });
});

describe('LoopGuard — tool calls', () => {
  it('flags the same tool call 3× in a row', () => {
    const g = new LoopGuard();
    expect(g.tool('readFile', { path: 'a.txt' }).loop).toBe(false);
    expect(g.tool('readFile', { path: 'a.txt' }).loop).toBe(false);
    const v = g.tool('readFile', { path: 'a.txt' });
    expect(v.loop).toBe(true);
    expect(v.note).toContain('readFile');
  });

  it('does NOT flag interleaved different tool calls', () => {
    const g = new LoopGuard();
    expect(g.tool('readFile', { path: 'a.txt' }).loop).toBe(false);
    expect(g.tool('listDir', { path: '/' }).loop).toBe(false);
    expect(g.tool('readFile', { path: 'a.txt' }).loop).toBe(false);
    expect(g.tool('listDir', { path: '/' }).loop).toBe(false);
    expect(g.tool('readFile', { path: 'a.txt' }).loop).toBe(false);
  });

  it('does NOT flag the same tool with different arguments', () => {
    const g = new LoopGuard();
    expect(g.tool('readFile', { path: 'a.txt' }).loop).toBe(false);
    expect(g.tool('readFile', { path: 'b.txt' }).loop).toBe(false);
    expect(g.tool('readFile', { path: 'c.txt' }).loop).toBe(false);
  });
});
