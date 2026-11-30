import { describe, expect, it } from 'vitest';
import { thinkOf } from '../src/services/v1Models.js';

describe('thinkOf: /v1 chat requests can turn thinking off (HiveBot talking mode)', () => {
  it('takes think as given', () => {
    expect(thinkOf({ think: false })).toBe(false);
    expect(thinkOf({ think: true })).toBe(true);
    expect(thinkOf({ think: 'high' })).toBe('high');
  });
  it("maps OpenAI's reasoning_effort", () => {
    expect(thinkOf({ reasoning_effort: 'none' })).toBe(false);
    expect(thinkOf({ reasoning_effort: 'minimal' })).toBe(false);
    expect(thinkOf({ reasoning_effort: 'low' })).toBe(true);
    expect(thinkOf({ reasoning_effort: 'high' })).toBe('high');
  });
  it("leaves the model's default when nothing is said", () => {
    expect(thinkOf({})).toBeUndefined();
    expect(thinkOf({ think: 'yes' })).toBeUndefined();
  });
});
