import { describe, expect, it } from 'vitest';
import { agoToDate, hfRepoOf, ollamaNameOf, tagsFromText, typeTagsOf } from '../src/services/modelTypeTags.js';

describe('model type tags', () => {
  it('reads tags from names and metadata', () => {
    expect(tagsFromText('qwen3-coder:30b')).toContain('code');
    expect(tagsFromText('JEV-27B-VL-Uncensored-GGUF')).toEqual(expect.arrayContaining(['vision', 'uncensored']));
    expect(tagsFromText('nomic-embed-text')).toContain('embedding');
    const t = typeTagsOf({ providerId: 'ollama', model: 'gemma4:e2b', info: { name: 'gemma4:e2b', vision: true, tools: true, sizeBytes: 2e9 } }, {});
    expect(t).toEqual(expect.arrayContaining(['vision', 'tools', 'chat', 'small', 'fast']));
    expect(typeTagsOf({ providerId: 'colibri-decisions', model: 'flint-q4', preset: 'colibri-decisions' }, {})).toContain('decision');
    expect(typeTagsOf({ providerId: 'ollama', model: 'big', info: { name: 'big', sizeBytes: 40e9 } }, {})).toContain('large');
  });

  it('finds where to look a model up online', () => {
    expect(hfRepoOf('hf.co/mradermacher/TwIL-8B-GGUF:Q4_K_M')).toBe('mradermacher/TwIL-8B-GGUF');
    expect(hfRepoOf('qwen3-coder:30b')).toBeUndefined();
    expect(ollamaNameOf('qwen3-coder:30b')).toBe('qwen3-coder');
    const now = Date.parse('2026-12-10T00:00:00Z');
    expect(agoToDate('3 weeks ago', now)).toBe(new Date(now - 3 * 6048e5).toISOString());
    expect(agoToDate('a year ago', now)).toBe(new Date(now - 31536e6).toISOString());
  });
});
