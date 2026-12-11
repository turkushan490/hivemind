// Round 4 (v1.0.76): R20 — a ▶ Continue showed a bare "Stopped." after 3.3 s (2026-12-11): every stop now says who and when.
import { describe, expect, it } from 'vitest';
import { stopReason } from '../src/api/chats.js';

describe('R20 — a stop always says why', () => {
  it('the Stop button, with the device and how long after the start', () => {
    expect(stopReason('user', { ms: 3300, phone: true })).toBe('Stopped by you (the Stop button on a phone) after 3.3 s.');
  });
  it('a new message, and a shared link cut-off, name themselves', () => {
    expect(stopReason('new-message', { ms: 1200 })).toMatch(/^Stopped after 1\.2 s: a new message came in/);
    expect(stopReason('link')).toBe('Stopped: the shared link was stopped.');
  });
  it('never the bare "Stopped."', () => {
    for (const by of ['user', 'new-message', 'link'] as const) expect(stopReason(by)).not.toBe('Stopped.');
  });
});
