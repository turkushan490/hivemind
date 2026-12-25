import { describe, expect, it } from 'vitest';
import { nightText } from './NightLine';
import type { Night } from './types';

const base: Night = { known: true, bench: { tested: 3 }, agent: { total: 40, done: 40, passed: 22, finished: true }, oldLeft: 56, freshLeft: 0, nightsLeft: 6, tonight: { from: '05:00', to: '09:00', open: false, testsEndText: '07:54', agentMin: 66, benchOn: true, agentOn: true } };

describe('the nights in one glance', () => {
  it('last night, what is left, the times', () => {
    expect(nightText(base)).toEqual(['Last night: 3 models tested, agent test 22 of 40.', '56 models still have an old score: about 6 nights left.', 'Every night 05:00–09:00: models until 07:54, then the agent test.']);
  });
  it('says when nothing ran, and nothing when it is not known', () => {
    expect(nightText({ ...base, bench: undefined, agent: undefined })[0]).toBe('Last night: no tests ran.');
    expect(nightText({ ...base, known: false, bench: undefined, agent: undefined })[0]).toContain('56 models');
  });
  it('switched off', () => {
    expect(nightText({ ...base, oldLeft: 0, tonight: { ...base.tonight, benchOn: false, agentOn: false } }).at(-1)).toBe('The nightly tests are off.');
  });
});
