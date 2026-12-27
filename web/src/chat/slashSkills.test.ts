import { describe, expect, it } from 'vitest';
import { leadingWays, skillWay, slashAt, slashItems, withWay } from './slashWords';

const S = ['image-prompt', 'video-prompt-triple', 'frontend-design', 'My Notes'].map((name) => skillWay({ id: `id-${name}`, name }));

describe('R229: your own skills after "/"', () => {
  it('"/image-prompt a fox" attaches the skill and sends the rest', () => {
    const r = leadingWays('/image-prompt a red fox', S);
    expect(r.ways.map((w) => w.attachment)).toEqual([{ kind: 'skill', id: 'id-image-prompt', name: 'image-prompt' }]);
    expect(r.rest).toBe('a red fox');
    expect(leadingWays('/skill video-prompt-triple a fox', S)).toMatchObject({ rest: 'a fox', ways: [{ word: 'video-prompt-triple' }] });
    expect(leadingWays('/my-notes hi', S).ways[0].attachment.name).toBe('My Notes');
    expect(leadingWays('/unknown a fox', S)).toEqual({ ways: [], rest: '/unknown a fox' });
  });
  it('typing "/image" finds it, on top of nothing else', () => {
    expect(slashItems('image', S)[0]).toMatchObject({ type: 'way', way: { word: 'image-prompt' } });
    expect(slashAt('/image-prompt a red fox', S)).toEqual({ start: 0, search: 'image-prompt' });
    expect(slashAt('/image-prompt', [])).toBeUndefined();
  });
  it('skills add up, a second prompt skill takes the place of the first', () => {
    let a = withWay([], S[0]);
    a = withWay(a, S[2]);
    a = withWay(a, S[1]);
    expect(a.map((x) => x.name)).toEqual(['frontend-design', 'video-prompt-triple']);
  });
});
