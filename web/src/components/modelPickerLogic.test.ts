import type { ModelInfo, ProviderInfo } from '@hivemind/shared';
import { describe, expect, it } from 'vitest';
import {
  autoTagsOf,
  billionsOf,
  filterAndGroup,
  filterCounts,
  fromModelInfo,
  fromV1Items,
  matchesFilters,
  paramsOf,
  searchScore,
  tagsOf,
  withTag,
  withoutTag,
  type PickerEntry,
} from './modelPickerLogic';

// Fake providers and models only.
const prov = (id: string, preset: string, kind: ProviderInfo['kind'], local: boolean, extra: Partial<ProviderInfo> = {}): ProviderInfo => ({
  id,
  preset,
  kind,
  name: `Fake ${id}`,
  baseUrl: 'http://fake.test',
  hasKey: !local,
  enabled: true,
  local,
  parallel: false,
  cpuOnly: false,
  shared: true,
  ...extra,
});
const providers: ProviderInfo[] = [
  prov('cpu', 'ollama', 'ollama', true, { cpuOnly: true }),
  prov('gpu', 'ollama', 'ollama', true),
  prov('coli', 'colibri', 'openai', true),
  prov('zen', 'opencode-zen', 'openai', false),
  prov('claude', 'anthropic', 'anthropic', false),
  prov('router', 'openrouter', 'openai', false),
  prov('groq', 'groq', 'openai', false),
];
const m = (providerId: string, model: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({ providerId, model, name: model, free: false, ...extra });
const models: ModelInfo[] = [
  m('cpu', 'hivemind-desk-small:latest', { free: true, sizeBytes: 2.1e9 }),
  m('gpu', 'qwen3.6-35b-a3b:q4', { free: true, sizeBytes: 21e9 }),
  m('gpu', 'huihui/gemma3-abliterated:12b', { free: true, sizeBytes: 8e9 }),
  m('gpu', 'qwen2.5-coder:7b', { free: true, sizeBytes: 4.7e9 }),
  m('gpu', 'flux-schnell', { free: true, kind: 'image', sizeBytes: 12e9 }),
  m('coli', 'qwen36-397b', { free: true, sizeBytes: 220e9, params: '397B' }),
  m('zen', 'kimi-k2', { params: '1T A32B' }),
  m('claude', 'claude-sonnet-x', { name: 'Claude Sonnet X' }),
  m('router', 'meta/llama-3.1-8b-instruct:free', { free: true }),
  m('groq', 'some-70b-versatile'),
];
const entries = fromModelInfo(models, providers, { 'gpu/qwen2.5-coder:7b': ['coding', 'HiveBot'] });
const byModel = (model: string) => entries.find((e) => e.model === model)!;
const names = (list: PickerEntry[]) => list.map((e) => e.model);

describe('parameter sizes', () => {
  it('reads them from the provider or the name', () => {
    expect(paramsOf('qwen3.6-35b-a3b:q4')).toBe('35b');
    expect(paramsOf('gemma4:e2b')).toBe('e2b');
    expect(paramsOf('llama3.1:8b')).toBe('8b');
    expect(paramsOf('x', '', '397B')).toBe('397b');
    expect(paramsOf('gpt-4o-mini')).toBeUndefined();
    expect(billionsOf('e2b')).toBe(2);
    expect(billionsOf('8x7b')).toBe(56);
    expect(billionsOf('500m')).toBe(0.5);
    expect(billionsOf('1t a32b')).toBe(1000);
  });
});

describe('groups', () => {
  it('puts each model under its provider group', () => {
    expect(byModel('hivemind-desk-small:latest').group).toBe('ollama-cpu');
    expect(byModel('qwen2.5-coder:7b').group).toBe('ollama-gpu');
    expect(byModel('qwen36-397b').group).toBe('colibri');
    expect(byModel('kimi-k2').group).toBe('opencode');
    expect(byModel('claude-sonnet-x').group).toBe('anthropic');
    expect(byModel('meta/llama-3.1-8b-instruct:free').group).toBe('cloud');
  });

  it('lists groups in a fixed order with counts', () => {
    const g = filterAndGroup(entries);
    expect(g.map((x) => x.group)).toEqual(['ollama-cpu', 'ollama-gpu', 'colibri', 'opencode', 'anthropic', 'cloud']);
    expect(g.find((x) => x.group === 'ollama-gpu')!.entries).toHaveLength(3); // the image model is left out
    expect(g.find((x) => x.group === 'cloud')!.entries).toHaveLength(2);
  });

  it('shows image models only to image pickers', () => {
    expect(names(filterAndGroup(entries, { kind: 'image' }).flatMap((g) => g.entries))).toEqual(['flux-schnell']);
    expect(filterAndGroup(entries, { kind: 'any' }).flatMap((g) => g.entries)).toHaveLength(models.length);
  });
});

describe('automatic tags', () => {
  it('uncensored from the name, censored for online APIs', () => {
    expect(byModel('huihui/gemma3-abliterated:12b').autoTags).toContain('uncensored');
    expect(autoTagsOf({ providerId: 'x', model: 'heretic-9b', name: '', local: true })).toContain('uncensored');
    expect(autoTagsOf({ providerId: 'x', model: 'mistral-unlocked', name: '', local: false })).toEqual(['uncensored']);
    expect(byModel('claude-sonnet-x').autoTags).toContain('censored');
    expect(byModel('qwen2.5-coder:7b').autoTags).not.toContain('censored');
  });

  it('small under 5 GB, fast for small local models and fast providers, HiveMind for desk models', () => {
    expect(byModel('qwen2.5-coder:7b').autoTags).toEqual(expect.arrayContaining(['small', 'fast']));
    expect(byModel('qwen3.6-35b-a3b:q4').autoTags).not.toContain('small');
    expect(byModel('meta/llama-3.1-8b-instruct:free').autoTags).toContain('small'); // 8b, no size
    expect(byModel('some-70b-versatile').autoTags).toContain('fast'); // groq
    expect(byModel('hivemind-desk-small:latest').autoTags).toContain('HiveMind');
    expect(autoTagsOf({ providerId: 'x', model: 'hivebot-voice', name: '', local: true })).toContain('HiveBot');
  });

  it('adds the user tags after the automatic ones, without duplicates', () => {
    const coder = byModel('qwen2.5-coder:7b');
    expect(coder.userTags).toEqual(['coding', 'HiveBot']);
    expect(tagsOf({ ...coder, userTags: ['FAST', 'coding'] })).toEqual(['fast', 'small', 'coding']);
  });
});

describe('filter chips', () => {
  const shown = (filters: Parameters<typeof matchesFilters>[1]) => names(entries.filter((e) => (e.kind ?? 'text') === 'text' && matchesFilters(e, filters)));

  it('Local, Colibri only, Online paid, Online free', () => {
    expect(shown(['local'])).toEqual(['hivemind-desk-small:latest', 'qwen3.6-35b-a3b:q4', 'huihui/gemma3-abliterated:12b', 'qwen2.5-coder:7b', 'qwen36-397b']);
    expect(shown(['colibri'])).toEqual(['qwen36-397b']);
    expect(shown(['paid'])).toEqual(['kimi-k2', 'claude-sonnet-x', 'some-70b-versatile']);
    expect(shown(['free'])).toEqual(['meta/llama-3.1-8b-instruct:free']);
  });

  it('where-it-runs chips widen each other, Uncensored narrows', () => {
    expect(shown(['paid', 'free'])).toHaveLength(4);
    expect(shown(['uncensored'])).toEqual(['huihui/gemma3-abliterated:12b']);
    expect(shown(['uncensored', 'paid'])).toEqual([]);
    expect(shown([])).toHaveLength(9);
  });

  it('a user tag "uncensored" counts too, and the chips have counts', () => {
    const tagged = fromModelInfo(models, providers, { 'claude/claude-sonnet-x': ['uncensored'] });
    expect(filterCounts(tagged).uncensored).toBe(2);
    expect(filterCounts(entries)).toEqual({ local: 5, uncensored: 1, colibri: 1, paid: 3, free: 1 });
  });
});

describe('fuzzy search', () => {
  const find = (q: string) => names(filterAndGroup(entries, { query: q }).flatMap((g) => g.entries));

  it('matches a parameter size exactly', () => {
    expect(find('35b')).toEqual(['qwen3.6-35b-a3b:q4']);
    expect(find('8b')).toEqual(['meta/llama-3.1-8b-instruct:free']);
    expect(find('397b')).toEqual(['qwen36-397b']);
  });

  it('matches several words over name, provider and tags', () => {
    expect(find('qwen coder')).toEqual(['qwen2.5-coder:7b']);
    expect(find('uncensored gemma')).toEqual(['huihui/gemma3-abliterated:12b']);
    expect(find('coding')).toEqual(['qwen2.5-coder:7b']);
    expect(find('hivebot')).toEqual(['qwen2.5-coder:7b']);
    expect(find('claude')).toEqual(['claude-sonnet-x']);
    expect(find('colibri')).toEqual(['qwen36-397b']);
  });

  it('forgives a missing letter and ranks better matches first', () => {
    expect(find('qwn coder')).toEqual(['qwen2.5-coder:7b']);
    expect(find('qwen')[0]).toMatch(/^qwen/);
    expect(searchScore(byModel('qwen2.5-coder:7b'), 'nothing-like-this')).toBeUndefined();
  });
});

describe('/v1/models items (Chat page)', () => {
  it('keeps agents in their own group and reads the model flags', () => {
    const list = fromV1Items(
      [
        { id: 'my-canvas', name: 'My canvas' },
        { id: 'gpu/qwen2.5-coder:7b', owned_by: 'Fake gpu', hivemind: { kind: 'model', provider: 'gpu', providerKind: 'ollama', local: true, free: true, ramBytes: 5e9, loaded: true } },
        { id: 'coli/qwen36-397b', owned_by: 'Fake coli', hivemind: { kind: 'model', provider: 'coli', providerKind: 'colibri', local: true, free: true, colibri: true } },
        { id: 'claude/claude-x', owned_by: 'Fake claude', hivemind: { kind: 'model', provider: 'claude', providerKind: 'anthropic', paid: true } },
      ],
      { 'gpu/qwen2.5-coder:7b': ['coding'] },
    );
    expect(list.map((e) => e.group)).toEqual(['agents', 'ollama-gpu', 'colibri', 'anthropic']);
    expect(list[1].userTags).toEqual(['coding']);
    expect(list[1].autoTags).toContain('fast'); // loaded
    expect(matchesFilters(list[0], [])).toBe(true);
    expect(matchesFilters(list[0], ['local'])).toBe(false);
    expect(filterAndGroup(list, { query: 'canvas' })[0].group).toBe('agents');
  });
});

describe('tag editing helpers', () => {
  it('adds without case duplicates and removes case-insensitively', () => {
    expect(withTag(['coding'], '  Coding ')).toEqual(['coding']);
    expect(withTag(['coding'], 'my   tag')).toEqual(['coding', 'my tag']);
    expect(withTag([], '   ')).toEqual([]);
    expect(withoutTag(['coding', 'HiveBot'], 'hivebot')).toEqual(['coding']);
  });
});
