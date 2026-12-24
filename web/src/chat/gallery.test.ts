// R50-R51 (v1.0.88): the pictures as ONE gallery card (no second verdict list, no old "**Pictures**" lines), and the
// closing shown after the card.
import type { ChatEvent, ChatTurnMessage } from '@hivemind/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GalleryCard, madeAt } from './GalleryCard';
import { VerdictLine } from './Timing';
import { dropPictureLines, shape, turnGallery, withoutClosing } from './TurnView';

const img = (n: number, prompt: string): ChatEvent => ({ type: 'image', path: `chats/c/picture-${n}.png`, name: `picture-${n}.png`, prompt, recipe: { model: 'realgood/waiIllustriousSDXL_v170.safetensors', loras: [{ name: 'char/XLBlastoiseV2.safetensors' }] } });
const verdict = (n: number, ok: boolean, score: number, problems: string[] = [], next = ok ? 'kept' : 'made again with a better prompt'): ChatEvent => ({ type: 'verdict', n, path: `chats/c/picture-${n}.png`, ok, score, problems, next });

/** An answer saved by v1.0.87: the per-picture lines in the text, the pictures as events. */
function oldTurn(): ChatEvent[] {
  const text =
    '```prompt\nBlastoise on a rock\n```\n\n**Pictures** (checked against the references; ✓ = passed the check):\n- Picture 1 — 97%, ✓ good _(waiIllustriousSDXL_v170 (illustrious checkpoint + LoRA XLBlastoiseV2))_\n- Picture 2 — 72%, ✕ wrong: missing "shell" _(waiIllustriousSDXL_v170 (illustrious checkpoint + LoRA XLBlastoiseV2))_\n- Picture 3 — 88%, ✓ good _(waiIllustriousSDXL_v170 (illustrious checkpoint + LoRA XLBlastoiseV2))_\n**Use:** pictures 1, 3.';
  const message: ChatTurnMessage = { id: 'a', role: 'assistant', text, createdAt: '', images: [1, 2, 3].map((n) => `chats/c/picture-${n}.png`) };
  return [img(1, 'Blastoise on a rock'), verdict(1, true, 97), img(2, 'Blastoise in a pond'), verdict(2, false, 72, ['missing "shell"']), img(3, 'Blastoise in a pond, solo'), verdict(3, true, 88), { type: 'done', message }];
}

describe('R50: one gallery card', () => {
  it('an old answer: the per-picture lines leave the text, the card has them (sorted, recipe once, #2 folded under #3)', () => {
    const evs = oldTurn();
    const s = shape(evs);
    expect(s.text).not.toMatch(/\*\*Pictures\*\*|- Picture \d —/);
    expect(s.text).toMatch(/\*\*Use:\*\* pictures 1, 3\./);
    const g = turnGallery(evs, s)!;
    expect(g.recipe).toBe('waiIllustriousSDXL_v170 + XLBlastoiseV2');
    expect(g.rows.map((r) => r.n)).toEqual([1, 3]);
    expect(g.rows[1].replaced.map((r) => r.n)).toEqual([2]);
  });

  it('a "list the pictures" answer shows the card it was sent', () => {
    const gallery = { rows: [{ n: 4, path: 'p4.png', name: 'picture-4.png', ok: true, score: 90, replaced: [] }] };
    const s = shape([{ type: 'gallery', gallery }, { type: 'done', message: { id: 'x', role: 'assistant', text: 'The 1 picture made in this chat:', createdAt: '' } }]);
    expect(turnGallery([], s)).toBe(gallery);
  });

  it('the card: thumbnails with #, score, ✓/✕, the why only when wrong, the recipe once, 2 columns on a phone', () => {
    const evs = oldTurn();
    const g = turnGallery(evs, shape(evs))!;
    const html = renderToStaticMarkup(createElement(GalleryCard, { gallery: g }));
    expect(html).toContain('grid-cols-2');
    expect(html.match(/data-testid="gallery-row"/g)).toHaveLength(2);
    expect(html).toContain('#1');
    expect(html).toMatch(/✓(?:<!-- -->)? 97%/);
    expect(html).toMatch(/remake of #(?:<!-- -->)?2/);
    expect(html.match(/waiIllustriousSDXL_v170 \+ XLBlastoiseV2/g)).toHaveLength(1);
    expect(dropPictureLines('Done.')).toBe('Done.');
  });

  it('the date: the time today, the day and time before', () => {
    const now = new Date(2026, 11, 12, 9, 0).getTime();
    expect(madeAt(new Date(2026, 11, 12, 6, 44).getTime(), now)).toMatch(/06:44|6:44/);
    expect(madeAt(new Date(2026, 11, 10, 6, 44).getTime(), now)).toMatch(/10/);
    expect(madeAt(undefined, now)).toBe('');
  });
});

describe('R51: the closing comes after the card', () => {
  it('the closing leaves the answer text and is shown on its own; never twice', () => {
    const closing = 'Done: 2 Blastoise pictures, the best is #1.\nWant more, another style, or a fix on one of them?';
    const evs: ChatEvent[] = [img(1, 'a'), verdict(1, true, 97), { type: 'closing', text: closing }, { type: 'done', message: { id: 'a', role: 'assistant', text: `Here you go.\n\n${closing}`, createdAt: '' } }];
    const s = shape(evs);
    expect(s.closing).toBe(closing);
    expect(s.text).toBe('Here you go.');
    expect(withoutClosing('abc', undefined)).toBe('abc');
  });
});

describe('R168: "not sure" is not "not checked"', () => {
  it('the card and the line under a picture say not sure, with the reason', () => {
    const v = { type: 'verdict', n: 1, path: 'chats/c/picture-1.png', problems: ['not sure: two tails?'], unsure: true, next: 'not sure about the details' } as const;
    const evs = [img(1, 'x'), { ...v, problems: [...v.problems] }] as ChatEvent[];
    const card = renderToStaticMarkup(createElement(GalleryCard, { gallery: turnGallery(evs, shape(evs))! }));
    expect(card).toContain('not sure');
    expect(card).toContain('two tails?');
    expect(card).not.toContain('not checked');
    const line = renderToStaticMarkup(createElement(VerdictLine, { v: { ...v, problems: [...v.problems] } }));
    expect(line).toContain('? not sure');
    expect(line).not.toContain('not checked');
  });
});
