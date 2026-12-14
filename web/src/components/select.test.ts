import { createElement as h, Fragment } from 'react';
import { describe, expect, it } from 'vitest';
import { matchOptions, optionsOf } from './Select';

describe('R95 searchable Select', () => {
  const children = [
    h('option', { key: 'a', value: '' }, 'Pick a model…'),
    h(Fragment, { key: 'f' }, [h('option', { key: 'b', value: 'qwen3-coder:latest' }, 'qwen3-coder:latest', ' · 31B')]),
    h('optgroup', { key: 'g', label: 'GPU' }, h('option', { value: 'huihui_ai/qwen3-abliterated:4b', disabled: true }, 'huihui_ai/qwen3-abliterated:4b')),
  ];

  it('reads options from option, fragment and optgroup children', () => {
    expect(optionsOf(children)).toEqual([
      { value: '', label: 'Pick a model…', disabled: false, group: undefined },
      { value: 'qwen3-coder:latest', label: 'qwen3-coder:latest · 31B', disabled: false, group: undefined },
      { value: 'huihui_ai/qwen3-abliterated:4b', label: 'huihui_ai/qwen3-abliterated:4b', disabled: true, group: 'GPU' },
    ]);
  });

  it('matches every typed word, any order, case ignored', () => {
    const o = optionsOf(children);
    expect(matchOptions(o, 'QWEN 4b').map((x) => x.value)).toEqual(['huihui_ai/qwen3-abliterated:4b']);
    expect(matchOptions(o, 'coder qwen').map((x) => x.value)).toEqual(['qwen3-coder:latest']);
    expect(matchOptions(o, 'gpu').length).toBe(1);
    expect(matchOptions(o, '  ').length).toBe(3);
    expect(matchOptions(o, 'llama').length).toBe(0);
  });
});
