import { fill, type NodeContext, type NodeDefinition } from './index.js';
import { commonTags, judgeLocal, verdictLine } from '../agent/pictureVerdict.js';

/** Picture paths in text: hm-file:<path> links (what the Image block writes), or plain picture paths one per line. */
export function picturePaths(text: string): string[] {
  const links = [...text.matchAll(/hm-file:([^\s)]+)/g)].map((m) => m[1]);
  const plain = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[^\s:]+\.(?:png|jpe?g|webp)$/i.test(l));
  return [...new Set([...links, ...plain])];
}

/**
 * Check picture: the local picture check inside HiveMind (OpenCLIP bigG similarity, WD14 Danbooru tags, a JoyCaption
 * caption; uncensored, no cloud) for ALL pictures wired in, in one batch — one load, then always unloaded. With
 * reference pictures it gives each picture a score and a verdict; without, it describes them (tags + caption).
 */
export const PICTURE_NODES: Record<'checkPicture', NodeDefinition> = {
  checkPicture: {
    usesModel: false,
    async execute(ctx: NodeContext) {
      const pc = ctx.services.pictureCheck;
      if (!pc) throw new Error('Check picture needs the person who runs the workflow (not a viewer or a limited API token)');
      const pictures = picturePaths(ctx.inputs.map((i) => i.text).join('\n'));
      if (!pictures.length) throw new Error('No pictures came in: wire an Image block (or a block that lists picture paths) into this one');
      const refs = picturePaths(ctx.node.config.folder ? fill(ctx.node.config.folder, ctx) : '');
      const text = ctx.node.config.prompt ? fill(ctx.node.config.prompt, ctx).slice(0, 300) : '';
      ctx.progress(`Checking ${pictures.length} picture${pictures.length > 1 ? 's' : ''} in one batch${refs.length ? ` against ${refs.length} reference${refs.length > 1 ? 's' : ''}` : ''}…`);
      const out = await pc({ pictures, refs, ...(text && { text }) }, { signal: ctx.signal ?? new AbortController().signal, note: (t) => ctx.progress(t) });
      if ('busy' in out) throw new Error(`GPU busy: ${out.busy}`);
      const t = out.timing;
      const per = t.perPictureS.length ? t.perPictureS.reduce((a, b) => a + b, 0) / t.perPictureS.length : 0;
      ctx.progress(`Done on the ${t.device === 'cuda' ? 'GPU' : 'CPU'}: load ${t.loadS}s, ${per.toFixed(1)}s per picture, unloaded`);
      const scored = refs.length || text;
      const lines = out.results.map((r, i) => {
        const tags = Object.keys(r.tags ?? {}).slice(0, 25).join(', ');
        const head = scored ? verdictLine(i + 1, judgeLocal(r, { ...ctx.services.pictureBands?.() })) : `Picture ${i + 1}`;
        return `${head} — ${pictures[i]}\nTags: ${tags}${r.rating ? ` (rating: ${r.rating})` : ''}${r.caption ? `\nCaption: ${r.caption}` : ''}`;
      });
      const common = commonTags(out.results)
        .slice(0, 20)
        .map((c) => c.tag)
        .join(', ');
      return `${lines.join('\n\n')}${out.results.length > 1 ? `\n\nTags they share: ${common}` : ''}`;
    },
  },
};
