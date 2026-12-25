// R179: the vault as the browser's SecretSource (R175's use_page login). The model names a saved login or none; this
// finds a login whose site fits the page's real origin, checks the owner allowed it for this chat or site (else a card
// asks him: Once / This chat / Always for this site), and hands the browser code the username and password. Missing:
// an ask_secret card with fields. Only in a turn the owner himself started on his screen (vaultTurnOpen).
import { queueCard } from './vaultCards.js';
import type { Login, LoginNeed, SecretSource } from './secretSource.js';
import { findItem, grantFor, listItems, loadSession, markUsed, originFits, revealSecret, saveSession, takeOnceSecret, totpCode, vaultTurnOpen } from './vault.js';

const hostOf = (origin: string) => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

export const vaultSecretSource: SecretSource = {
  async loginFor({ userId, chatId, origin, item }): Promise<Login | LoginNeed> {
    if (!userId || !vaultTurnOpen(chatId, userId)) return { need: 'denied', why: 'saved logins are only used in a chat the owner runs himself on his screen (not for shared links, API tokens, HiveBot, schedules or background jobs)' };
    const host = hostOf(origin);
    // A login he typed into a card for one use.
    const once = takeOnceSecret(userId, chatId, 'login', (t) => originFits(t, origin));
    if (once?.secret.password) return { username: once.username ?? '', password: once.secret.password };
    const fitting = listItems(userId).filter((i) => i.kind === 'login' && i.sites.some((s) => originFits(s, origin)));
    let chosen = item ? findItem(userId, item, 'login') : undefined;
    if (item && !chosen) return { need: 'choose', why: `there is no saved login called "${item}"`, items: fitting.map((i) => ({ id: i.id, name: i.name })) };
    if (chosen && !chosen.sites.some((s) => originFits(s, origin))) return { need: 'denied', why: `the login "${chosen.name}" is for ${chosen.sites.join(', ')}, not for ${host}` };
    if (!chosen) {
      if (fitting.length > 1) return { need: 'choose', why: `${fitting.length} saved logins fit ${host}`, items: fitting.map((i) => ({ id: i.id, name: i.name })) };
      chosen = fitting[0];
    }
    if (!chosen) {
      queueCard(userId, chatId, { kind: 'ask_secret', secretKind: 'login', site: origin, text: `Log in on ${host}: type the login in this card (it goes to HiveMind only, never to the AI).`, why: 'there is no saved login for this site' });
      return { need: 'ask', why: 'there is no saved login for this site; a card with fields was shown to the owner' };
    }
    if (!grantFor(userId, chosen.id, chatId, host)) {
      queueCard(userId, chatId, { kind: 'consent', secretKind: 'login', itemId: chosen.id, itemName: chosen.name, site: host, text: `Use login "${chosen.name}" for ${host}?` });
      return { need: 'denied', why: `the owner must first allow login "${chosen.name}" for ${host} in the card under this answer — stop now and wait for his answer, then try again` };
    }
    const s = revealSecret(userId, chosen.id);
    if (!s.password) return { need: 'ask', why: `the saved login "${chosen.name}" has no password` };
    markUsed(userId, chosen.id, chatId);
    return { username: chosen.username ?? '', password: s.password, ...(s.totp && { totp: totpCode(s.totp) }) };
  },
  saveSession: async (userId, origin, state) => saveSession(userId, origin, state),
  loadSession: async (userId, origin) => loadSession(userId, origin),
};
