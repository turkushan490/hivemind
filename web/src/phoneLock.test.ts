import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The lock was hidden on phones with nothing in its place: hidden memory and unlocked chats could not be reached there.
describe('the unlock button in the top bar', () => {
  const src = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');
  it('is there on a phone too', () => {
    // R225: always for a user, also before the state is loaded, and asked again after a login.
    expect(src).toContain("{(unlock.allowed || me.role !== 'viewer') && (");
    expect(src).toMatch(/void loadUnlock\(\);[\s\S]{0,160}\[me\?\.username\]/);
    expect(src).not.toMatch(/opacity-40 hover:opacity-100'\}`\}\s*title=\{unlock/);
    expect(src).not.toMatch(/!phone && unlock\.allowed/);
  });
  it('no list on a phone covers it', () => {
    expect(src).toMatch(/hm-header sticky top-0 z-\[45\]/);
    for (const f of ['./pages/ChatPage.tsx', './pages/HiveBotPage.tsx']) expect(readFileSync(new URL(f, import.meta.url), 'utf8')).not.toMatch(/fixed inset-0 z-40/);
  });
});
