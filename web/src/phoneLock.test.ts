import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The lock was hidden on phones with nothing in its place: hidden memory and unlocked chats could not be reached there.
describe('the unlock button in the top bar', () => {
  const src = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');
  it('is there on a phone too', () => {
    expect(src).toMatch(/\{unlock\.allowed && \(/);
    expect(src).not.toMatch(/!phone && unlock\.allowed/);
  });
});
