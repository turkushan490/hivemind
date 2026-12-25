// R179: the vault's cards in the chat. A card is a question for the owner that only he can answer on his screen:
// type a secret (ask_secret), allow an item for a site (consent), trust a host key (host_key), run a command that
// changes things (ssh_command), or move a password he typed into the vault (move_password). The card itself carries no
// secret; what he types in it goes straight to POST /api/vault/cards/:id and never into a message or to the model.
import type { VaultCard } from '@hivemind/shared';
import { newId } from '../crypto.js';

export type { VaultCard };

export interface CardState {
  card: VaultCard;
  userId: string;
  chatId: string;
  status: 'open' | 'done' | 'no';
  at: number;
  /** Data only the server needs (a host key line, the message a password is in). Never sent to the page. */
  inner?: Record<string, string | number | undefined>;
}

const CARD_TTL = 6 * 3_600_000;
const cards = new Map<string, CardState>();
/** Cards made outside a tool (the browser's login asks the vault): shown when the turn ends. */
const pending = new Map<string, VaultCard[]>();

function sweep() {
  const now = Date.now();
  for (const [k, c] of cards) if (now - c.at > CARD_TTL) cards.delete(k);
}

export function makeCard(userId: string, chatId: string, card: Omit<VaultCard, 'id'>, inner?: CardState['inner']): VaultCard {
  sweep();
  // The same open question twice in one chat is one card.
  for (const c of cards.values())
    if (c.userId === userId && c.chatId === chatId && c.status === 'open' && c.card.kind === card.kind && c.card.itemId === card.itemId && c.card.site === card.site && c.card.host === card.host && c.card.command === card.command)
      return c.card;
  const full: VaultCard = { ...card, id: newId() };
  cards.set(full.id, { card: full, userId, chatId, status: 'open', at: Date.now(), ...(inner && { inner }) });
  return full;
}

export function cardOf(userId: string, id: string): CardState | undefined {
  const c = cards.get(id);
  return c && c.userId === userId ? c : undefined;
}

export function closeCard(id: string, status: 'done' | 'no') {
  const c = cards.get(id);
  if (c) c.status = status;
}

/** A card to show at the end of this turn (made where no tool result can carry it). */
export function queueCard(userId: string, chatId: string, card: Omit<VaultCard, 'id'>, inner?: CardState['inner']): VaultCard {
  const c = makeCard(userId, chatId, card, inner);
  const list = pending.get(chatId) ?? [];
  if (!list.some((x) => x.id === c.id)) list.push(c);
  pending.set(chatId, list.slice(-5));
  return c;
}

export function takeQueuedCards(chatId: string): VaultCard[] {
  const list = pending.get(chatId) ?? [];
  pending.delete(chatId);
  return list.filter((c) => cards.get(c.id)?.status === 'open');
}

/** Tests. */
export function resetCards() {
  cards.clear();
  pending.clear();
}
