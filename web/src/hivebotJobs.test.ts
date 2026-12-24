import { describe, expect, it } from 'vitest';
import { jobLine, newNotices, type Job, type JobNotice } from './hivebotJobs';

const now = Date.parse('2026-01-01T12:00:00Z');
const notice = (id: string, minutesAgo: number, o: Partial<JobNotice> = {}): JobNotice => ({ id, text: id, kind: 'say', urgent: false, createdAt: new Date(now - minutesAgo * 60_000).toISOString(), ...o });

describe('job notices on the HiveBot page (H37.9)', () => {
  it('gives each new notice once, oldest first, in the voice of its job', () => {
    const jobs: Job[] = [
      { jobId: 'a', status: 'running', character: 'ultron', notices: [notice('second', 1)] },
      { jobId: 'b', status: 'running', notices: [notice('first', 2, { character: 'ghost' }), notice('handled', 3)] },
      { jobId: 'c', status: 'done' },
    ];
    expect(newNotices(jobs, new Set(['handled']), now).map((n) => [n.id, n.character, n.speak])).toEqual([
      ['first', 'ghost', true],
      ['second', 'ultron', true],
    ]);
  });

  it('does not say old lines, but does ask an old question that is still open', () => {
    const q = notice('q', 60, { kind: 'question' });
    const got = newNotices([{ jobId: 'a', status: 'running', notices: [notice('old', 60), q], question: q }], new Set(), now);
    expect(got.map((n) => [n.id, n.speak])).toEqual([
      ['old', false],
      ['q', true],
    ]);
  });

  it('says in one line what a job is doing', () => {
    expect(jobLine({ jobId: 'a', status: 'running', progress: { done: 1, total: 4, now: 'Coder', agent: { step: 3, maxSteps: null, doing: 'testing the site in the browser' }, waiting: 'owner' } })).toBe(
      'running · 1/4 blocks · step 3: testing the site in the browser · waiting for you',
    );
    expect(jobLine({ jobId: 'a', status: 'failed' })).toBe('failed');
  });
});
