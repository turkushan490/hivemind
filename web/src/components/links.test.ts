import { describe, expect, it } from 'vitest';
import { externalLinks, linkParts } from './links';

describe('linkParts', () => {
  it('makes bare URLs clickable without the sentence punctuation', () => {
    expect(linkParts('Get it at https://civitai.com/models/123. Then load it')).toEqual([
      { text: 'Get it at ' },
      { text: 'https://civitai.com/models/123', href: 'https://civitai.com/models/123' },
      { text: '. Then load it' },
    ]);
    expect(linkParts('(https://huggingface.co/a/b)')[1]).toEqual({ text: 'https://huggingface.co/a/b', href: 'https://huggingface.co/a/b' });
  });

  it('turns markdown links into their label', () => {
    expect(linkParts('see [the LoRA](https://civitai.com/x) now')).toEqual([{ text: 'see ' }, { text: 'the LoRA', href: 'https://civitai.com/x' }, { text: ' now' }]);
  });

  it('leaves other schemes as text', () => {
    expect(linkParts('[x](javascript:alert(1)) file:///etc/passwd')).toEqual([{ text: '[x](javascript:alert(1)) file:///etc/passwd' }]);
  });
});

describe('externalLinks', () => {
  it('opens web links in a new tab and leaves the rest', () => {
    expect(externalLinks('<a href="https://civitai.com/x">x</a>')).toBe('<a href="https://civitai.com/x" target="_blank" rel="noopener noreferrer">x</a>');
    expect(externalLinks('<a href="/api/files/raw?path=a">a</a>')).toBe('<a href="/api/files/raw?path=a">a</a>');
    expect(externalLinks('<pre><code>https://x.y</code></pre>')).toBe('<pre><code>https://x.y</code></pre>');
  });
  it('links bare domains as https (R5: "docs.comfy.org/changelog" was not clickable)', () => {
    const parts = linkParts('See docs.comfy.org/changelog and modeldrops.com/x. Mail me@x.com');
    expect(parts.filter((p) => p.href).map((p) => p.href)).toEqual(['https://docs.comfy.org/changelog', 'https://modeldrops.com/x']);
    expect(linkParts('version 1.2.3 is out').some((p) => p.href)).toBe(false);
  });
});
