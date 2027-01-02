/**
 * Prices of paid cloud models, in USD per 1M tokens, for providers whose model list has no prices
 * (OpenAI, Anthropic). OpenRouter sends its own prices with the model list, which win over this table;
 * free models (Ollama, ":free", free-tier presets) always count as 0.
 *
 * Matching: the model id (without a "vendor/" prefix) is compared with each key; the longest key
 * that the id starts with wins, so "gpt-4o-mini-2024-07-18" gets "gpt-4o-mini", not "gpt-4o".
 * Prices change: edit this table when they do.
 */
export const PRICES: Record<string, { input: number; output: number }> = {
  // OpenAI
  'gpt-5': { input: 1.25, output: 10 },
  'gpt-5-mini': { input: 0.25, output: 2 },
  'gpt-5-nano': { input: 0.05, output: 0.4 },
  'gpt-4.1': { input: 2, output: 8 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6 },
  'gpt-4.1-nano': { input: 0.1, output: 0.4 },
  'gpt-4o': { input: 2.5, output: 10 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'gpt-4-turbo': { input: 10, output: 30 },
  'gpt-3.5-turbo': { input: 0.5, output: 1.5 },
  o1: { input: 15, output: 60 },
  'o1-mini': { input: 1.1, output: 4.4 },
  o3: { input: 2, output: 8 },
  'o3-mini': { input: 1.1, output: 4.4 },
  'o4-mini': { input: 1.1, output: 4.4 },
  // Anthropic (platform.claude.com/docs pricing, 2027-01-01)
  'claude-opus-5-6': { input: 4, output: 20 },
  'claude-sonnet-5-6': { input: 2, output: 10 },
  // Prompts over 100,000 tokens cost five times this.
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'claude-fable-5-2': { input: 8, output: 40 },
  'claude-opus-4-5': { input: 5, output: 25 },
  'claude-opus-4-1': { input: 15, output: 75 },
  'claude-opus-4': { input: 15, output: 75 },
  'claude-sonnet-4': { input: 3, output: 15 },
  'claude-haiku-4-5': { input: 1, output: 5 },
  'claude-3-7-sonnet': { input: 3, output: 15 },
  'claude-3-5-sonnet': { input: 3, output: 15 },
  'claude-3-5-haiku': { input: 0.8, output: 4 },
  'claude-3-opus': { input: 15, output: 75 },
  'claude-3-haiku': { input: 0.25, output: 1.25 },
  // The model used most here, rented online (openrouter.ai, 2027-01-01)
  'qwen3.6-35b-a3b': { input: 0.12, output: 0.9 },
  // TypeSafe Jev (decision model): input tokens only, output is free
  jev: { input: 0.042, output: 0 },
};

/** R334: "what would this have cost" on the Stats page; the first is the default. */
export const COMPARE = [
  { id: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
  { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
  { id: 'qwen3.6-35b-a3b', label: 'Qwen3.6 35B rented online' },
].map((c) => ({ ...c, ...PRICES[c.id] }));
/** shortcut: the ECB rate of 2026-12-31, good enough for an estimate; update it with the prices. */
export const EUR_PER_USD = 0.945;
/** R356: USD for the same thing made online (bfl.ai FLUX.2 klein 9B, fal.ai Trellis 2 at 1024 and background removal, 2027-01-02). Music and video: no price found. */
export const COMFY_PRICE = { picture: 0.015, cutout: 0.01, model3d: 0.3 };
/** shortcut: the 3080 at its power limit and a usual Dutch price; a setting when somebody wants their own. */
export const GPU_WATTS = 370;
export const EUR_PER_KWH = 0.27;

const KEYS = Object.keys(PRICES).sort((a, b) => b.length - a.length);

/** The table price for a model id, or undefined when unknown. */
export function knownPrice(model: string): { input: number; output: number } | undefined {
  const id = model.toLowerCase().split('/').pop()!;
  const key = KEYS.find((k) => id === k || id.startsWith(`${k}-`) || id.startsWith(`${k}:`) || id.startsWith(`${k}.`));
  return key ? PRICES[key] : undefined;
}

/** USD for one call, or undefined when the price is unknown. */
export function callCost(info: { free?: boolean; price?: { input: number; output: number } } | undefined, model: string, inputTokens: number, outputTokens: number): number | undefined {
  if (info?.free) return 0;
  const price = info?.price ?? knownPrice(model);
  return price ? (inputTokens * price.input + outputTokens * price.output) / 1e6 : undefined;
}
