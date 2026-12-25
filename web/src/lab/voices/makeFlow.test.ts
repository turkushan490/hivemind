import { describe, expect, it } from 'vitest';
import { personSummary, teachProgress, type Check, type Person } from '../../pages/WhoIsTalking';
import { cleanVoiceName, jobHeadline, levelHint, levelOf, stepLine, whyNotStart, type MakeJob } from './makeFlow';

describe('Lab → Voices: make a new voice (R183)', () => {
  const ok = { name: 'My Voice', files: ['uploads/me.mp3'], consent: true };
  const o = { busy: false, names: ['jarvis'], better: false };

  it('Start waits for a name, recordings and the consent box', () => {
    expect(cleanVoiceName('  My Voice! ')).toBe('my-voice');
    expect(whyNotStart(ok, o)).toBeUndefined();
    expect(whyNotStart({ ...ok, name: '!!' }, o)).toMatch(/name/);
    expect(whyNotStart({ ...ok, files: [] }, o)).toMatch(/recording/);
    expect(whyNotStart({ ...ok, files: ['notes.txt'] }, o)).toMatch(/audio or video/);
    expect(whyNotStart({ ...ok, consent: false }, o)).toMatch(/permission/);
    expect(whyNotStart(ok, { ...o, busy: true })).toMatch(/being made/);
  });

  it('a name that exists only works as "Make it better"', () => {
    expect(whyNotStart({ ...ok, name: 'Jarvis' }, o)).toMatch(/already a voice/);
    expect(whyNotStart({ ...ok, name: 'Jarvis' }, { ...o, better: true })).toBeUndefined();
  });

  it('shows the job steps and its state in plain words', () => {
    const job: MakeJob = {
      id: 'j',
      voice: 'me',
      files: [],
      better: false,
      state: 'running',
      note: 'Making the voice',
      startedAt: '',
      steps: [
        { id: 'prep', label: 'Cutting', state: 'done', note: '4 clips' },
        { id: 'build', label: 'Making the voice', state: 'doing' },
      ],
    };
    expect(job.steps.map(stepLine)).toEqual(['✓ Cutting (4 clips)', '◐ Making the voice']);
    expect(jobHeadline(job)).toBe('Making me: Making the voice…');
    expect(jobHeadline({ ...job, state: 'done', minutes: 2.5 })).toBe('me is ready (2.5 min of speech).');
    expect(jobHeadline({ ...job, state: 'error' })).toBe('Making me failed.');
  });

  it('the level meter says too quiet, good or too loud', () => {
    expect(levelOf(new Uint8Array(64).fill(128))).toBe(0);
    expect(levelHint(levelOf(new Uint8Array(64).fill(128)))).toMatch(/quiet/);
    const mid = Uint8Array.from({ length: 64 }, (_, i) => (i % 2 ? 150 : 106));
    expect(levelHint(levelOf(mid))).toBe('Good level');
    expect(levelHint(levelOf(Uint8Array.from({ length: 64 }, (_, i) => (i % 2 ? 255 : 0))))).toMatch(/loud/);
  });
});

describe('Lab → Voices: recognise who is talking (R183)', () => {
  it('adding a person: progress needs both sentences and seconds of speech', () => {
    expect(teachProgress(0, 0)).toBe(0);
    expect(teachProgress(5, 4)).toBe(40);
    expect(teachProgress(2, 30)).toBe(40);
    expect(teachProgress(6, 12)).toBe(100);
  });

  it('a card shows taught or not, and the last check of that person', () => {
    const sam: Person = { name: 'sam', role: 'known', devices: [{ device: 'browser', samples: 5, learned: 0, speechSeconds: 12, createdAt: '2026-01-01' }] };
    const checks: Check[] = [
      { decision: 'owner', at: '2026-01-03T10:00:00Z', device: 'browser', score: 0.7 },
      { decision: 'known', name: 'sam', at: '2026-01-02T10:00:00Z', device: 'browser', score: 0.55 },
    ];
    expect(personSummary(sam, checks)).toEqual({ taught: true, lastHeard: '2026-01-02T10:00:00Z', lastScore: 0.55 });
    expect(personSummary({ ...sam, name: 'owner', role: 'owner' }, checks).lastScore).toBe(0.7);
    expect(personSummary({ ...sam, devices: [{ ...sam.devices[0], samples: 0, learned: 2 }] }, [])).toEqual({ taught: false });
  });
});
