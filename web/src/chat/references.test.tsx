import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ReferencesCard, useText } from './ReferencesCard';

describe('the reference pictures card', () => {
  const set = { subject: 'Dragon', paths: ['chats/c/reference-1.png', 'chats/c/reference-2.png'] };
  it('shows every picture with its number; ticks and buttons only for the owner', () => {
    const own = renderToStaticMarkup(<ReferencesCard set={set} onSay={() => undefined} />);
    expect(own.match(/<img/g)).toHaveLength(2);
    expect(own).toContain('None are right');
    expect(renderToStaticMarkup(<ReferencesCard set={set} />)).not.toContain('None are right');
  });
  it('the button text is what the server reads', () => {
    expect(useText([3, 1])).toBe('Use reference pictures 1, 3.');
    expect(useText([2])).toBe('Use reference picture 2.');
  });
});
