// R162: a planner reply that starts with "{" and was cut off froze the whole server (an endless loop in lastJson).
import { describe, expect, it } from 'vitest';
import { lastJson } from '../src/agent/chatAgent.js';

describe('R162: lastJson always ends', () => {
  it('cut-off and broken JSON from position 0 gives {}, at once', () => {
    for (const t of ['{"level":"easy","steps":[{"a":1},{"b"', '{"a":{"b":1},', '{ broken }', '}', '{', '{}}{', '}{'.repeat(3000)]) {
      const t0 = Date.now();
      const v = lastJson(t);
      expect(typeof v, t.slice(0, 30)).toBe('object');
      expect(Date.now() - t0).toBeLessThan(1000);
    }
    expect(lastJson('{ broken }')).toEqual({});
  });
  it('good JSON is still found', () => {
    expect(lastJson('{"a":1}')).toEqual({ a: 1 });
    expect(lastJson('<think>{"x":0}</think> so: {"a":{"b":2}} done')).toEqual({ a: { b: 2 } });
    expect(lastJson('use ${main} then {"ok":true}')).toEqual({ ok: true });
  });
});
