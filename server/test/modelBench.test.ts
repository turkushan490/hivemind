import { describe, expect, it } from 'vitest';
import { extractCode, longContext, runCodeTests, TOOL_TASKS } from '../src/agent/modelBench.js';

describe('Model test', () => {
  it('runs the model code against the tests in a sandbox', () => {
    const good = extractCode('Here:\n```js\nexport function add(a, b) { return a + b; }\n```');
    expect(runCodeTests(good, 'add', [[[1, 2], 3], [[2, 2], 4]])).toEqual({ passed: 2, total: 2 });
    const bad = runCodeTests('function add(a, b) { return a - b; }', 'add', [[[1, 2], 3]]);
    expect(bad.passed).toBe(0);
    // No escape from the sandbox, and an endless loop is cut off.
    expect(runCodeTests('function f() { return typeof process; }', 'f', [[[], 'undefined']]).passed).toBe(1);
    expect(runCodeTests('function f() { while (true) {} }', 'f', [[[], 1]]).error).toMatch(/timed out/i);
  });

  it('puts the fact at the start of a long context of about the asked size', () => {
    const { text, code } = longContext(3000);
    expect(text.startsWith('Note for later')).toBe(true);
    expect(text).toContain(code);
    expect(text.length).toBeGreaterThan(11_000);
  });

  it('scores tool calls by the right tool and arguments', () => {
    expect(TOOL_TASKS.normal.check([{ name: 'read_file', args: { path: 'notes/todo.md' } }])).toBe(1);
    expect(TOOL_TASKS.normal.check([{ name: 'write_file', args: { path: 'notes/todo.md' } }])).toBe(0);
    expect(TOOL_TASKS.hard.check([
      { name: 'write_file', args: { path: 'src/a.js', content: 'export const a = 1;' } },
      { name: 'write_file', args: { path: 'src/b.js', content: 'export const b = 2;' } },
    ])).toBe(1);
  });
});
