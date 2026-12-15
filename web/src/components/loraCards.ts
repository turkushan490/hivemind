// R74: the LoRA cards (read from Civitai) as the Models page shows them.

export interface LoraCardView {
  name: string;
  /** R103: only shown and used while unlocked. */
  locked?: boolean;
  title: string;
  page: string;
  baseModel?: string;
  weight?: number;
  triggers: string[];
  groups: string[][];
  description: string;
  examples: { prompt: string; negative?: string; sampler?: string; steps?: number; cfg?: number }[];
  edited?: boolean;
  at: string;
}

/** The trigger groups as editable text: one group per line, tags joined by ", ". */
export const groupsText = (groups: string[][]): string => groups.map((g) => g.join(', ')).join('\n');

/** The card of a LoRA file: the same name, or the same file name (the folder or ".safetensors" may differ). */
export function cardFor(cards: LoraCardView[], file: string): LoraCardView | undefined {
  const base = (n: string) => n.replace(/\\/g, '/').split('/').pop()!.toLowerCase().replace(/\.safetensors$/, '');
  return cards.find((c) => c.name === file) ?? cards.find((c) => base(c.name) === base(file));
}

/** "https://civitai.com/models/12?modelVersionId=34" → "civitai.com/models/12". */
export const shortPage = (page: string): string => page.replace(/^https?:\/\//, '').replace(/\?.*$/, '');
