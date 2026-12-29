import { describe, expect, it } from 'vitest';
import { nightText } from './NightLine';
import type { Night } from './types';

const base: Night = { known: true, bench: { tested: 3 }, agent: { total: 40, done: 40, passed: 22, finished: true }, left: 56, newer: [], ask: [], off: [], nightsLeft: 6, tonight: { from: '05:00', to: '09:00', open: false, testsEndText: '07:54', agentMin: 66, modelMin: 60, benchOn: true, agentOn: true } };

describe('the nights in one glance', () => {
  it('last night, what is left, the times', () => {
    expect(nightText(base)).toEqual(['Last night: 3 models tested, agent test 22 of 40.', '56 models with something never tested: about 6 nights left.', 'Every night 05:00–09:00: models until 07:54 (the fastest first, at most 60 minutes each), then the agent test.']);
  });
  it('says when nothing ran, and nothing when it is not known', () => {
    expect(nightText({ ...base, bench: undefined, agent: undefined })[0]).toBe('Last night: no tests ran.');
    expect(nightText({ ...base, known: false, bench: undefined, agent: undefined })[0]).toContain('56 models');
  });
  it('nothing new: it did nothing and says so', () => {
    const t = nightText({ ...base, left: 0, nightsLeft: 0, bench: { tested: 0, nothing: true }, agent: undefined });
    expect(t[0]).toBe('Last night: nothing new to test, so no model was tested, no agent test.');
    expect(t[1]).toBe('Every model is tested: the night test has nothing to do.');
  });
  it('switched off', () => {
    expect(nightText({ ...base, left: 0, tonight: { ...base.tonight, benchOn: false, agentOn: false } }).at(-1)).toBe('The nightly tests are off.');
  });
});
