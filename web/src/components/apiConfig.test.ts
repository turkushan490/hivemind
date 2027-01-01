import { describe, expect, it } from 'vitest';
import { configText } from './ApiConfig';

const o = { base: 'https://hive.test/v1', key: 'hm_secret', model: 'auto', models: [{ id: 'ollama/a', name: 'A', hivemind: { tools: true, contextLength: 32000 } }, { id: 'ollama/b', hivemind: { tools: false } }] };

describe('R330: the config of an API key', () => {
  it('is filled in completely, for any program and for OpenCode', () => {
    expect(configText('any', o)).toBe('OPENAI_BASE_URL=https://hive.test/v1\nOPENAI_API_KEY=hm_secret\nOPENAI_MODEL=auto\n');
    const c = JSON.parse(configText('opencode', o));
    expect(c.model).toBe('hivemind/auto');
    expect(c.provider.hivemind.options).toEqual({ baseURL: 'https://hive.test/v1', apiKey: 'hm_secret' });
    expect(Object.keys(c.provider.hivemind.models)).toEqual(['auto', 'ollama/a']);
  });
});
