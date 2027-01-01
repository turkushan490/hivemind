import { expect, it } from 'vitest';
import { nightText } from './NightButton';

it('R333: says what a click does, and how to undo it', () => {
  expect(nightText({ show: true, job: 'Model test', startsAt: '05:00' }, false)).toMatchObject({ label: '🌙 No night work today', title: expect.stringContaining('Model test starts at 05:00') });
  expect(nightText({ show: true, off: '12:00' }, false).label).toContain('until 12:00');
  expect(nightText({ show: true, off: '12:00' }, true).label).toBe('🌙 Off');
});
