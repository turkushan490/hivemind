// R199: found reference pictures are shown, can be ticked, and are what a 3D model is compared with (details, not only colours).
import { describe, expect, it, vi } from 'vitest';
import { detailLines, detailQuestion, referencesIn, referencesNote, SHOWN_NOTE, validNumbers } from '../src/agent/referencePics.js';

const card = (subject: string, n: number) => ({ role: 'assistant', events: [{ type: 'references', subject, paths: Array.from({ length: n }, (_, i) => `chats/c/reference-${i + 1}.png`) }] });

describe('reference pictures', () => {
  it('the newest card counts, with the ticks made on it; wrong numbers fall out', () => {
    const h = [card('Fox', 4), { role: 'user', text: 'Use reference pictures 1, 2.' }, card('Dragon', 5), { role: 'user', text: 'Use reference pictures 2, 5, 9.' }];
    const r = referencesIn(h);
    expect(r.set?.subject).toBe('Dragon');
    expect(r.chosen).toEqual([2, 5]);
    expect(referencesIn(h.slice(0, 3)).chosen).toEqual([]);
    expect(referencesIn([]).set).toBeUndefined();
    expect(validNumbers('x', r.set!)).toEqual([]);
  });
  it('the AI is told the user sees them, to ask first for a 3D model, and how to use them', () => {
    expect(SHOWN_NOTE(5, true)).toMatch(/STOP here/);
    expect(SHOWN_NOTE(5, false)).not.toMatch(/3D/);
    const note = referencesNote({ subject: 'Dragon', paths: ['a', 'b'] }, [2], true);
    expect(note).toMatch(/ticked: 2/);
    expect(note).toMatch(/make_3d_from_picture takes ONE/);
    expect(referencesNote(undefined, [], true)).toBe('');
  });
  it('details are read as lines and asked back at every look', () => {
    const d = detailLines('Here:\n- horn: cone on the head, 0.1 high\n- belly plates: 5, cream\nbye');
    expect(d).toHaveLength(2);
    expect(detailQuestion('a dragon', ['body'], d)).toMatch(/belly plates/);
  });
  it('make_3d_model lists the details first (no build, no try) and asks for the numbers the AI gives', async () => {
    const run = vi.fn();
    vi.resetModules();
    vi.doMock('../src/services/blender.js', async (orig) => ({ ...(await orig<object>()), blenderAvailable: () => true, runBlender: run }));
    const { model3dTool } = await import('../src/agent/model3dTool.js');
    const references = vi.fn(() => ({ subject: 'Dragon', pics: [{ n: 2, data: Buffer.from('x'), ext: 'png' }] }));
    const lookAt = vi.fn(async () => '- horn: cone on the head\n- claws: three per foot, white');
    const t = model3dTool({ user: { id: 'u' }, chat: { id: 'c199', lock: 'locked' }, lookAt, references, request: () => 'a dragon' });
    const r = await t.run({ name: 'dragon', script: 'body = ball("body", 20)', references: [2] }, new AbortController().signal);
    expect(r.text).toMatch(/NOT BUILT YET/);
    expect(r.text).toMatch(/claws: three per foot/);
    expect(references).toHaveBeenCalledWith([2]);
    expect(run).not.toHaveBeenCalled();
    expect(t.tried()).toBe(false);
    run.mockResolvedValue({ ok: false, error: 'boom' });
    // R203: then the nearest proven example has to be read, said once.
    const ex = await t.run({ name: 'dragon', script: 'body = ball("body", 20)' }, new AbortController().signal);
    expect(ex.text).toMatch(/First read the proven example[\s\S]*- creature: /);
    expect(run).not.toHaveBeenCalled();
    expect((await t.run({ name: 'dragon', example: 'creature' }, new AbortController().signal)).text).toMatch(/blend\(/);
    await t.run({ name: 'dragon', script: 'body = ball("body", 20)' }, new AbortController().signal);
    expect(run).toHaveBeenCalled();
    expect(lookAt).toHaveBeenCalledTimes(1);
  });
});
