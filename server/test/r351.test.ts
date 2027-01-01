import { expect, it } from 'vitest';
import { checkArgs } from '../src/agent/agentLoop.js';

it('R351: an optional argument given as null counts as left out; a required one is missing', () => {
  const def = { type: 'function' as const, function: { name: 'run_skill', description: '', parameters: { type: 'object', properties: { job: { type: 'string' }, picture: { type: 'string' } }, required: ['job'] } } };
  expect(checkArgs(def, { job: 'a', picture: null })).toEqual({ args: { job: 'a' } });
  expect(checkArgs(def, { job: null }).error).toMatch(/"job" is missing/);
});
