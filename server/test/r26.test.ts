import { describe, expect, it } from 'vitest';
import { checkAnswerLinks, heuristicPlan, linkKind, picturesForWork } from '../src/agent/chatAgent.js';
import { copyTarget, filesUnder, pictureNumbers } from '../src/agent/chatTools.js';
import { judgeLocal } from '../src/agent/pictureVerdict.js';

describe('R26: a site with pictures is a tool job, and only working links are shown', () => {
  it('"a small website about blastoise with 5 pictures" is never a picture-only turn', () => {
    const t = 'Make a small website about blastoise with 5 pictures of blastoise.';
    expect(picturesForWork(t)).toBe(true);
    expect(heuristicPlan(t, false).action).toBe('answer');
    expect(heuristicPlan(t, false).why).toBe('pictures for the work');
    // A plain picture request stays a picture turn.
    expect(heuristicPlan('Make 5 pictures of Blastoise', false).action).toBe('images');
  });

  it('sorts links: made-up hosts are fake, HiveMind site links are checked, outside links stay', () => {
    expect(linkKind('https://your-hive-mind-server.com/projects/y68dbUokqG1n').kind).toBe('fake');
    expect(linkKind('https://example.com/site').kind).toBe('fake');
    expect(linkKind('/projects/blastoise-website').kind).toBe('fake');
    expect(linkKind('/api/projects/site/y68dbUokqG1n/')).toEqual({ kind: 'hivemind', path: '/api/projects/site/y68dbUokqG1n/', project: 'y68dbUokqG1n' });
    expect(linkKind('/api/projects/preview/y68dbUokqG1n.1797049863.abc/index.html')).toMatchObject({ kind: 'hivemind', project: 'y68dbUokqG1n' });
    expect(linkKind('https://civitai.com/models/123').kind).toBe('outside');
  });

  it('replaces a made-up link with the checked site link, and adds it only after HTTP 200', async () => {
    const asked: string[] = [];
    const ok = async (path: string) => (asked.push(path), path.startsWith('/api/projects/site/y68dbUokqG1n/') ? 200 : 404);
    const text = 'Done!\n👉 [https://your-hive-mind-server.com/projects/y68dbUokqG1n](https://your-hive-mind-server.com/projects/y68dbUokqG1n)\nSee https://civitai.com/models/1.';
    const out = await checkAnswerLinks(text, ['y68dbUokqG1n'], ok);
    expect(out).not.toContain('your-hive-mind-server');
    expect(out).toContain('[/api/projects/site/y68dbUokqG1n/](/api/projects/site/y68dbUokqG1n/)');
    expect(out).toContain('https://civitai.com/models/1');
    expect(asked).toContain('/api/projects/site/y68dbUokqG1n/');
  });

  it('no project behind it (the first Blastoise run): the fake link is removed, nothing invented', async () => {
    const out = await checkAnswerLinks('You can now view the website at:\n👉 [https://your-hive-mind-server.com/projects/blastoise-website](https://your-hive-mind-server.com/projects/blastoise-website)', [], async () => 200);
    expect(out).not.toMatch(/https?:\/\//);
    expect(out).toContain('(no working link)');
    expect(out).not.toContain('Open the site');
  });

  it('a site link that does not load is not shown, and the answer says why', async () => {
    const out = await checkAnswerLinks('Here it is: /api/projects/site/abc123/', ['abc123'], async () => 404);
    expect(out).not.toContain('/api/projects/site/abc123/');
    expect(out).toMatch(/did not load \(HTTP 404\)/);
  });
});

describe('R27: copying existing files, never retyping them', () => {
  it('reads picture lists', () => {
    expect(pictureNumbers('all', [1, 2, 3])).toEqual([1, 2, 3]);
    expect(pictureNumbers('1,3', [1, 2, 3])).toEqual([1, 3]);
    expect(pictureNumbers('2-4', [])).toEqual([2, 3, 4]);
    expect(pictureNumbers(undefined, [1])).toBeUndefined();
  });
  it('picks the files to copy and where they land', () => {
    const all = ['index.html', 'styles.css', 'images/picture-1.png', 'images/picture-2.png'];
    expect(filesUnder(all, '')).toEqual(all);
    expect(filesUnder(all, 'images/')).toEqual(['images/picture-1.png', 'images/picture-2.png']);
    expect(filesUnder(all, 'index.html')).toEqual(['index.html']);
    expect(copyTarget('images/picture-1.png', 'images', '')).toBe('images/picture-1.png');
    expect(copyTarget('images/picture-1.png', 'images', 'pics')).toBe('pics/picture-1.png');
    expect(copyTarget('index.html', 'index.html', 'old')).toBe('old/index.html');
    expect(copyTarget('index.html', '', 'v1')).toBe('v1/index.html');
  });
});

describe('R28: the picture check uses the bands from Settings', () => {
  const r = { clipRefs: [0.75, 0.75, 0.75], tags: {} };
  it('75% is in doubt with the defaults, but wrong under a bar of 80/85', () => {
    const v = judgeLocal(r, {});
    expect(v.score).toBe(75);
    expect(v.doubt).toBe(true);
    expect(judgeLocal(r, { pass: 85, doubt: 80 }).ok).toBe(false);
  });
});
