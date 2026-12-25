import { describe, expect, it } from 'vitest';
import { saidBy, SENTENCES, stateText, type Status } from './WhoIsTalking';

const s: Status = { enabled: true, threshold: 0.35, available: true, model: { state: 'ready' }, worker: { running: true, starting: false }, windows: [], self: [] };
describe('who is talking', () => {
  it('names who it heard in plain words', () => {
    expect([saidBy({ decision: 'owner' }), saidBy({ decision: 'known', name: 'sam' }), saidBy({ decision: 'self', name: 'jarvis' }), saidBy({ decision: 'other' }), saidBy({ decision: 'unknown' })]).toEqual(['You', 'sam', "HiveBot's own voice (jarvis)", 'Someone else', 'Not sure']);
  });
  it('says what it is doing and what is wrong', () => {
    expect(stateText(s)).toEqual({ text: 'On and ready.' });
    expect(stateText({ ...s, enabled: false }).text).toContain('Off');
    expect(stateText({ ...s, available: false }).bad).toBe(true);
    expect(stateText({ ...s, model: { state: 'downloading', got: 13e6, total: 26e6 } }).text).toContain('50%');
    expect(stateText({ ...s, model: { state: 'error', error: 'wrong checksum' } })).toEqual({ text: 'wrong checksum', bad: true });
    expect(stateText({ ...s, worker: { running: false, starting: false, lastError: 'gone' } }).bad).toBe(true);
  });
  it('has at least five sentences to read', () => expect(new Set(SENTENCES).size).toBeGreaterThanOrEqual(5));
});
