// R73: 👍/👎 under every picture (the user decides, not the check).
import type { ChatEvent } from '@hivemind/shared';
import { pictureGallery } from '@hivemind/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GalleryCard, VoteBar } from './GalleryCard';

const img = (n: number): ChatEvent => ({ type: 'image', path: `chats/c/picture-${n}.png`, name: `picture-${n}.png`, prompt: 'Snorlax', remakeOf: n === 2 ? 1 : undefined });
const verdict = (n: number, ok: boolean): ChatEvent => ({ type: 'verdict', n, path: `chats/c/picture-${n}.png`, ok, score: ok ? 91 : 40, problems: ok ? [] : ['wrong character'], next: ok ? 'kept' : 'made again' });

describe('R73: 👍/👎 on the pictures', () => {
  it('every shown picture gets the vote bar when the chat can vote (a folded wrong one shows its bar when opened)', () => {
    const g = pictureGallery([img(1), verdict(1, false), img(2), verdict(2, true), img(3), verdict(3, true)]);
    const html = renderToStaticMarkup(createElement(GalleryCard, { gallery: g, onVote: () => {} }));
    expect(g.rows.map((r) => r.n)).toEqual([2, 3]);
    expect(html.match(/data-testid="vote-bar"/g)).toHaveLength(2);
    expect(html).toContain('👍');
    expect(html).toContain('👎');
  });

  it('the chat\'s votes show on the card (pressed), with what was wrong; no bar without a vote or a way to vote', () => {
    const g = pictureGallery([img(3), verdict(3, true)]);
    const votes = new Map([['chats/c/picture-3.png', { vote: 'down' as const, why: 'Wrong style' }]]);
    const html = renderToStaticMarkup(createElement(GalleryCard, { gallery: g, votes, onVote: () => {} }));
    expect(html).toMatch(/aria-pressed="true"[^>]*>👎/);
    expect(html).toContain('Wrong style');
    expect(renderToStaticMarkup(createElement(VoteBar, { path: 'x' }))).toBe('');
  });
});
