import { describe, expect, it } from 'vitest';
import type { ChatAttachment } from '@hivemind/shared';
import { leadingWays, slashAt, slashItems, wayFor, waysOn, withWay } from './slashWords';

describe('R218: the "/" menu', () => {
  it('"/" alone shows the ways of working first (each with a hint), then what can be attached, then the commands', () => {
    const items = slashItems('');
    const ways = items.filter((i) => i.type === 'way').map((i) => (i.type === 'way' ? i.way.label : ''));
    expect(ways).toEqual(['Plan', 'Deep thinking', 'Fast', 'Ultra', 'Prompt', 'Picture prompt', 'Skill maker', 'Builder']);
    expect(items.every((i) => (i.type === 'way' ? i.way.hint : i.type === 'kind' ? i.kind.hint : i.cmd.hint).length > 5)).toBe(true);
    const types = items.map((i) => i.type);
    expect(types.indexOf('kind')).toBe(8);
    expect(types.lastIndexOf('way')).toBeLessThan(types.indexOf('kind'));
    expect(types.lastIndexOf('kind')).toBeLessThan(types.indexOf('cmd'));
    expect(items.filter((i) => i.type === 'kind').map((i) => (i.type === 'kind' ? i.kind.word : ''))).toEqual(['skill', 'project', 'memory', 'file', 'workflow', 'model']);
    expect(items.filter((i) => i.type === 'cmd').map((i) => (i.type === 'cmd' ? i.cmd.word : ''))).toEqual(['compact', 'md', 'zip']);
    expect(slashAt('/')).toEqual({ start: 0, search: '' });
  });

  it('"/skill" keeps Skill (attach) on top and also shows Skill maker; "/skill " opens the skill list', () => {
    const items = slashItems('skill');
    expect(items[0]).toMatchObject({ type: 'kind', kind: { word: 'skill' } });
    expect(items.some((i) => i.type === 'way' && i.way.word === 'skill-maker')).toBe(true);
    expect(slashAt('/skill')).toEqual({ start: 0, search: 'skill' });
    expect(slashAt('/skill sfw')).toEqual({ start: 0, kind: 'skill', search: 'sfw' });
    expect(slashAt('/skill-maker')).toEqual({ start: 0, search: 'skill-maker' });
  });

  it('"/picture" finds Picture prompt; "/think" is Deep thinking', () => {
    expect(wayFor('picture')?.attachment).toEqual({ kind: 'work', id: 'picturePrompt', name: 'Picture prompt' });
    expect(wayFor('picture-prompt')?.attachment.id).toBe('picturePrompt');
    expect(slashItems('pic')[0]).toMatchObject({ type: 'way', way: { word: 'picture-prompt' } });
    expect(wayFor('think')?.attachment).toMatchObject({ kind: 'mode', id: 'deep' });
    expect(wayFor('plan')?.attachment).toMatchObject({ kind: 'behavior', id: 'plan' });
  });

  it('a path, a web address or an unknown word never opens the menu', () => {
    for (const t of ['look in /usr/bin', '/usr/bin/env', 'open src/app/main.ts', 'see https://example.com/plan', 'C:/Users/x', 'cd /etc', '/foo bar', 'a/plan', '/zz']) expect(slashAt(t), t).toBeUndefined();
  });

  it('"/plan make a website" shows Plan while typing; "/auto" and "/normal" still open the mode list', () => {
    expect(slashAt('/plan make a website')).toEqual({ start: 0, search: 'plan' });
    expect(slashAt('hello /pro')).toEqual({ start: 6, search: 'pro' });
    expect(slashAt('/auto')).toMatchObject({ kind: 'mode', search: 'auto' });
    expect(slashAt('/compact')).toEqual({ start: 0, search: 'compact' });
  });
});

describe('R218: "/word text" typed in one go', () => {
  it('picks the way and sends the rest', () => {
    const r = leadingWays('/plan make a website');
    expect(r.ways.map((w) => w.word)).toEqual(['plan']);
    expect(r.rest).toBe('make a website');
    expect(leadingWays('  /Prompt a short poem').ways[0].attachment).toMatchObject({ kind: 'work', id: 'prompt' });
    expect(leadingWays('/builder\nmake a canvas').rest).toBe('make a canvas');
  });

  it('a mode and a way of working together', () => {
    const r = leadingWays('/deep /picture-prompt a red fox');
    expect(r.ways.map((w) => w.attachment.id)).toEqual(['deep', 'picturePrompt']);
    expect(r.rest).toBe('a red fox');
  });

  it('only the word alone: the way, nothing to send', () => {
    expect(leadingWays('/ultra')).toMatchObject({ rest: '' });
    expect(leadingWays('/ultra').ways).toHaveLength(1);
  });

  it('unknown words, paths, URLs and words in the middle stay in the text', () => {
    for (const t of ['/foo bar', '/usr/bin/env node', '/plan/x', 'https://x.com/plan', 'please /plan this', '/skill sfw', '/compact']) {
      expect(leadingWays(t), t).toEqual({ ways: [], rest: t });
    }
  });
});

describe('R218: one way of working at a time, chips', () => {
  it('a new way of working replaces the old one; it goes together with a mode and Plan', () => {
    let a: ChatAttachment[] = [{ kind: 'skill', id: 's', name: 'S' }];
    a = withWay(a, wayFor('prompt')!);
    a = withWay(a, wayFor('deep')!);
    a = withWay(a, wayFor('builder')!);
    a = withWay(a, wayFor('plan')!);
    expect(a.filter((x) => x.kind === 'work')).toEqual([{ kind: 'work', id: 'builder', name: 'Builder' }]);
    expect(a.map((x) => x.kind).sort()).toEqual(['behavior', 'mode', 'skill', 'work']);
    expect(waysOn(a).map((w) => w.way.label)).toEqual(['Plan', 'Deep thinking', 'Builder']);
    expect(waysOn([{ kind: 'mode', id: 'auto', name: 'Auto' }, { kind: 'behavior', id: 'auto', name: 'Auto' }])).toEqual([]);
  });
});
