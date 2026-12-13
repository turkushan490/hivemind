// R74: the LoRA card — a LoRA's Civitai page read through the API (both sites), with fake answers only (no network).
import { describe, expect, it } from 'vitest';
import {
  buildLoraCard,
  cardLookTags,
  cardNote,
  cardTriggers,
  civitaiGet,
  dropClashes,
  exampleSettings,
  fixFromCard,
  htmlToText,
  loraManagerInfo,
  recommendedWeight,
  styleWithCards,
  type LoraCard,
} from '../src/agent/loraCard.js';
import { runPictureJob, type JobPicture, type Verdict } from '../src/agent/picturePlan.js';
import { searchCivitai } from '../src/agent/loraDownload.js';
import { listCards, loraCardFor, setCardTriggers, storedCard } from '../src/agent/loraCardStore.js';
import { db } from '../src/db/index.js';
import type { PictureStyle } from '../src/agent/chatImages.js';

const VERSION = {
  id: 77,
  modelId: 7,
  name: 'v1',
  baseModel: 'Illustrious',
  trainedWords: ['mira, 1girl, short hair, orange hair, yellow jacket', 'mira, long hair, school uniform', 'official style'],
  description: '<p>Initial version.</p>',
  model: { name: 'Mira (OC)', nsfw: false },
  files: [{ name: 'mira_il.safetensors' }],
  images: [
    { nsfwLevel: 1, stats: { likeCount: 5 }, meta: { prompt: 'masterpiece, mira, 1girl, short hair, orange hair, yellow jacket, park, <lora:mira_il:0.8>', negativePrompt: 'lowres, bad hands', sampler: 'Euler a', steps: 28, cfgScale: 6 } },
    { nsfwLevel: 16, stats: { likeCount: 50 }, meta: { prompt: 'nsfw example', steps: 30, cfgScale: 7 } },
  ],
};
const MODEL = { id: 7, name: 'Mira (OC)', description: '<p>Use <b>weight 0.7</b> &amp; the first trigger group.</p><ul><li>Works with WAI</li></ul>' };
const IMAGES = {
  items: [
    { nsfwLevel: 'None', stats: { likeCount: 20, heartCount: 3 }, meta: { prompt: 'mira, 1girl, short hair, orange hair, yellow jacket, smile', sampler: 'Euler a', steps: 30, cfgScale: 5, civitaiResources: [{ type: 'lora', weight: 0.8, modelVersionId: 77 }] } },
    { nsfwLevel: 'None', stats: { likeCount: 1 }, meta: null },
    { nsfwLevel: 'X', stats: { likeCount: 99 }, meta: { prompt: 'x rated', steps: 20, cfgScale: 4 } },
  ],
};

/** A fake Civitai: civitai.com is down (502) when `comDown`, civitai.red answers. */
function fakeCivitai(o: { comDown?: boolean; calls?: string[] } = {}): typeof fetch {
  return (async (input: string | URL | Request) => {
    const u = String(input);
    o.calls?.push(u);
    if (o.comDown && u.startsWith('https://civitai.com')) return new Response('bad gateway', { status: 502 });
    const path = u.replace(/^https:\/\/civitai\.(?:com|red)/, '');
    if (path === '/api/v1/model-versions/77' || path.startsWith('/api/v1/model-versions/by-hash/ABC')) return Response.json(VERSION);
    if (path === '/api/v1/models/7') return Response.json(MODEL);
    if (path.startsWith('/api/v1/images?')) return Response.json(IMAGES);
    if (path.startsWith('/api/v1/models?')) return Response.json({ items: [] });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

describe('R74 reading a LoRA card from Civitai', () => {
  it('falls back from civitai.com to civitai.red', async () => {
    const calls: string[] = [];
    const r = await civitaiGet<{ id: number }>('/api/v1/model-versions/77', { fetch: fakeCivitai({ comDown: true, calls }) });
    expect(r.host).toBe('https://civitai.red');
    expect(r.json.id).toBe(77);
    expect(calls.map((c) => new URL(c).host)).toEqual(['civitai.com', 'civitai.red']);
    await expect(civitaiGet('/nothing', { fetch: fakeCivitai() })).rejects.toThrow(/civitai\.com: HTTP 404 \| civitai\.red: HTTP 404/);
  });

  it('sends the API key to both sites', async () => {
    const auth: (string | null)[] = [];
    const f = (async (_u: string, init?: RequestInit) => {
      auth.push(new Headers(init?.headers).get('authorization'));
      return new Response('', { status: 401 });
    }) as unknown as typeof fetch;
    await civitaiGet('/api/v1/models/1', { key: 'k1', fetch: f }).catch(() => {});
    expect(auth).toEqual(['Bearer k1', 'Bearer k1']);
  });

  it('builds the card: all trigger groups, weight, plain description, examples (SFW drops NSFW examples)', async () => {
    const card = (await buildLoraCard({ name: 'HiveMind/mira_il.safetensors', versionId: 77, sfw: true, fetch: fakeCivitai({ comDown: true }) }))!;
    expect(card.page).toBe('https://civitai.red/models/7?modelVersionId=77');
    expect(card.title).toBe('Mira (OC)');
    expect(card.family).toBe('illustrious');
    expect(card.groups).toEqual([['mira', '1girl', 'short hair', 'orange hair', 'yellow jacket'], ['mira', 'long hair', 'school uniform'], ['official style']]);
    expect(card.triggers).toEqual(['mira', '1girl', 'short hair', 'orange hair', 'yellow jacket', 'long hair', 'school uniform', 'official style']);
    expect(card.weight).toBe(0.8);
    expect(card.description).toBe('Use weight 0.7 & the first trigger group.\n• Works with WAI');
    expect(card.examples.map((e) => e.prompt)).toEqual(['mira, 1girl, short hair, orange hair, yellow jacket, smile', 'masterpiece, mira, 1girl, short hair, orange hair, yellow jacket, park, <lora:mira_il:0.8>']);
    expect(card.examples[1]).toMatchObject({ negative: 'lowres, bad hands', sampler: 'Euler a', steps: 28, cfg: 6 });
    const all = (await buildLoraCard({ name: 'x', versionId: 77, sfw: false, fetch: fakeCivitai() }))!;
    expect(all.examples.some((e) => e.nsfw)).toBe(true);
    expect(all.page.startsWith('https://civitai.com/')).toBe(true);
  });

  it('asks only for SFW example pictures in a locked chat', async () => {
    const calls: string[] = [];
    await buildLoraCard({ name: 'x', versionId: 77, sfw: true, fetch: fakeCivitai({ calls }) });
    expect(calls.find((c) => c.includes('/api/v1/images?'))).toContain('nsfw=None');
  });

  it('finds an installed LoRA by its file hash (LoRA Manager)', async () => {
    const lm = (async (u: string) => {
      expect(u).toContain('/api/lm/loras/list?');
      return Response.json({ items: [{ file_name: 'other' }, { file_name: 'mira_il', sha256: 'ABC', civitai: null }] });
    }) as unknown as typeof fetch;
    expect(await loraManagerInfo('http://comfy:8188/', 'HiveMind/mira_il.safetensors', { fetch: lm })).toEqual({ sha256: 'ABC' });
    const card = await buildLoraCard({ name: 'HiveMind/mira_il.safetensors', sha256: 'ABC', sfw: true, fetch: fakeCivitai() });
    expect(card?.versionId).toBe(77);
  });

  it('reads the weight from prompts or the description when the resources do not say', () => {
    expect(recommendedWeight({ files: ['mira_il.safetensors'], images: [{ meta: { prompt: 'a, <lora:other:1>, <lora:mira_il:0.65>' } }] })).toBe(0.65);
    expect(recommendedWeight({ images: [], description: 'Recommended strength: 0.6-0.8' })).toBe(0.6);
    expect(recommendedWeight({ images: [], description: 'Works with weights [-3, 3]' })).toBeUndefined();
  });

  it('turns HTML into short plain text', () => {
    expect(htmlToText('<p>a&nbsp;&lt;b&gt;</p><p>c</p>')).toBe('a <b>\nc');
    expect(htmlToText('x'.repeat(700), 10)).toHaveLength(10);
  });
});

const CARD: LoraCard = {
  name: 'HiveMind/mira_il.safetensors',
  title: 'Mira (OC)',
  page: 'https://civitai.com/models/7?modelVersionId=77',
  modelId: 7,
  versionId: 77,
  baseModel: 'Illustrious',
  family: 'illustrious',
  triggers: [],
  groups: [['mira', '1girl', 'short hair', 'orange hair', 'yellow jacket'], ['mira', 'long hair', 'school uniform']],
  weight: 0.8,
  description: '',
  examples: [
    { prompt: 'a', steps: 28, cfg: 6, sampler: 'Euler a' },
    { prompt: 'b', steps: 30, cfg: 5 },
    { prompt: 'c', steps: 26, cfg: 6, nsfw: true },
  ],
  at: '2026-12-13T00:00:00.000Z',
};

describe('R74 using the card in pictures', () => {
  it('puts the whole look group in (the group the request names, else the first)', () => {
    expect(cardTriggers(CARD, 'mira at the beach')).toEqual(['mira', '1girl', 'short hair', 'orange hair', 'yellow jacket']);
    expect(cardTriggers(CARD, 'mira in her school uniform')).toEqual(['mira', 'long hair', 'school uniform']);
    expect(cardNote(CARD)).toBe('LoRA card: Mira (OC) — triggers: mira, 1girl, short hair, orange hair, yellow jacket, weight 0.8, Illustrious, from civitai.com/models/7?modelVersionId=77');
  });

  it('gives the look tags to the picture check (no name, count or pose tags)', () => {
    expect(cardLookTags(CARD)).toEqual(['short_hair', 'orange_hair', 'yellow_jacket']);
    expect(cardLookTags({ groups: [['snorlax', 'closed eyes', 'pokemon \\(creature\\)', 'fangs out', 'claws']], triggers: [] })).toEqual(['fangs_out', 'claws']);
  });

  it('drops tags that fight the trigger words', () => {
    expect(dropClashes('mira, blonde hair, long hair, blue eyes, red jacket, smile', ['mira', 'short hair', 'orange hair', 'yellow jacket'])).toBe('mira, blue eyes, smile');
    expect(dropClashes('a, blonde hair', ['mira'])).toBe('a, blonde hair');
  });

  it('uses the recommended weight and borrows the examples’ steps/CFG for the same family only', () => {
    const cards = new Map([[CARD.name, CARD]]);
    const wai: PictureStyle = { model: 'waiIllustriousSDXL_v140.safetensors', loras: [{ name: CARD.name, strength: 0.9 }] };
    const r = styleWithCards(wai, cards, { sfw: true });
    expect(r.style.loras![0].strength).toBe(0.8);
    expect(r.style).toMatchObject({ steps: 30, cfg: 6 });
    expect(r.changes[0]).toBe('mira_il.safetensors weight 0.9 → 0.8 (recommended)');
    expect(styleWithCards({ ...wai, model: 'waiIllustrious_dmd2.safetensors' }, cards).style.steps).toBeUndefined();
    expect(styleWithCards({ ...wai, model: 'ponyDiffusionV6XL.safetensors' }, cards).style.cfg).toBeUndefined();
    expect(exampleSettings(CARD, false)).toEqual({ steps: 28, cfg: 6, sampler: 'Euler a' });
  });

  it('the fixer reads the card first: missing trigger words and the weight, then the usual fixes', async () => {
    expect(fixFromCard({ model: 'm', loras: [{ name: CARD.name, strength: 1.05 }] }, 'mira, 1girl, park', CARD)).toEqual({
      style: { model: 'm', loras: [{ name: CARD.name, strength: 0.8 }] },
      add: ['short hair', 'orange hair', 'yellow jacket'],
      note: 'LoRA weight 1.05 → 0.8 (its card); trigger words from its card: short hair, orange hair, yellow jacket',
    });
    expect(fixFromCard({ model: 'm', loras: [{ name: CARD.name, strength: 0.8 }] }, 'mira, 1girl, short hair, orange hair, yellow jacket', CARD)).toBeUndefined();

    // In a job: the first wrong picture is fixed from the card, the next one by the usual fixes.
    const styles: (PictureStyle | undefined)[] = [];
    const notes: string[] = [];
    let n = 0;
    const verdicts: Verdict[] = [{ ok: false, problems: ['does not look like mira'] }, { ok: false, problems: ['does not look like mira'] }, { ok: true, problems: [] }];
    await runPictureJob(
      { prompts: ['mira, park'], style: { model: 'wai.safetensors', loras: [{ name: CARD.name, strength: 1 }] }, triggers: ['mira'] },
      {
        render: async (prompt, st): Promise<JobPicture> => {
          styles.push(st);
          return { n: ++n, path: `${n}.png`, prompt };
        },
        check: async () => verdicts.shift()!,
        note: (t) => notes.push(t),
        learned: (_p, change) => notes.push(`learned: ${change}`),
        cardFix: (st, prompt) => fixFromCard(st, prompt, CARD),
        signal: new AbortController().signal,
      },
    );
    const learned = notes.filter((t) => t.startsWith('learned:'));
    expect(learned[0]).toBe('learned: LoRA card first: LoRA weight 1 → 0.8 (its card); trigger words from its card: 1girl, short hair, orange hair, yellow jacket');
    expect(learned[1]).toMatch(/^learned: character LoRA stronger \(0\.95\)/);
    expect(learned).toHaveLength(2);
    expect(styles.map((s) => s?.loras?.[0].strength)).toEqual([1, 0.8, 0.95]);
  });
});

describe('R74 the search uses both Civitai sites', () => {
  it('uses civitai.red when civitai.com is down, and keeps every trigger word', async () => {
    const f = (async (u: string) => {
      if (u.startsWith('https://civitai.com')) throw new Error('ECONNRESET');
      return Response.json({
        items: [
          {
            id: 7,
            name: 'Mira (OC)',
            stats: { thumbsUpCount: 5 },
            modelVersions: [{ id: 77, baseModel: 'Illustrious', trainedWords: VERSION.trainedWords, files: [{ name: 'mira_il.safetensors', type: 'Model', metadata: { format: 'SafeTensor' }, downloadUrl: 'https://civitai.red/api/download/models/77' }] }],
          },
        ],
      });
    }) as unknown as typeof fetch;
    const got = await searchCivitai('mira', 'illustrious', { sfw: true, fetch: f });
    expect(got[0]).toMatchObject({ page: 'https://civitai.red/models/7', versionId: 77, modelId: 7 });
    expect(got[0].triggers).toHaveLength(9);
  });
});

describe('R74 the card is kept in the app DB', () => {
  const owner = `r74-${Date.now()}`;
  db.prepare('INSERT OR IGNORE INTO users (id, username, pw_hash, role) VALUES (?, ?, ?, ?)').run(owner, `user_${owner}`, 'x', 'user');

  it('reads it once, keeps edited trigger words when read again, and remembers a LoRA without a Civitai page', async () => {
    const calls: string[] = [];
    const f = fakeCivitai({ calls });
    const lm = (async (u: string) => (u.includes('/api/lm/') ? Response.json({ items: [{ file_name: 'mira_il', civitai: { id: 77, modelId: 7 } }, { file_name: 'nopage' }] }) : f(u))) as unknown as typeof fetch;
    const card = await loraCardFor(owner, 'HiveMind/mira_il.safetensors', { comfyUrl: 'http://comfy', sfw: true, fetch: lm });
    expect(card?.versionId).toBe(77);
    const n = calls.length;
    await loraCardFor(owner, 'HiveMind/mira_il.safetensors', { comfyUrl: 'http://comfy', sfw: true, fetch: lm });
    expect(calls.length).toBe(n);
    expect(setCardTriggers(owner, 'HiveMind/mira_il.safetensors', 'mira, red hair\nofficial style')?.groups).toEqual([['mira', 'red hair'], ['official style']]);
    const again = await loraCardFor(owner, 'HiveMind/mira_il.safetensors', { comfyUrl: 'http://comfy', sfw: true, fetch: lm, refresh: true });
    expect(again).toMatchObject({ edited: true, groups: [['mira', 'red hair'], ['official style']], weight: 0.8 });
    expect(await loraCardFor(owner, 'HiveMind/nopage.safetensors', { comfyUrl: 'http://comfy', sfw: true, fetch: lm })).toBeUndefined();
    expect(storedCard(owner, 'HiveMind/nopage.safetensors')).toMatchObject({ none: true });
    expect(listCards(owner).map((c) => c.name)).toEqual(['HiveMind/mira_il.safetensors']);
  });
});
