import type { ChatEvent } from '@hivemind/shared';
import { describe, expect, it } from 'vitest';
import { nowLine } from './live';

describe('what the agent is doing while pictures are made', () => {
  const load = [{ type: 'agent', phase: 'loading', step: 13, at: 5 }] as ChatEvent[];
  const job = (status: 'running' | 'done') => ({ type: 'job', id: 'job2', name: '2 pictures', status, at: 1 }) as ChatEvent;
  it('says that the pictures use the graphics card', () => {
    expect(nowLine([job('running'), ...load])?.why).toMatch(/making pictures on the same graphics card/);
    expect(nowLine([job('running'), job('done'), ...load])?.why).toBe('it was not in memory yet');
  });
});
