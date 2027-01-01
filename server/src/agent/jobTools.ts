// R338: music, and a model file for ComfyUI, in a chat.
import { existsSync, readdirSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatEvent } from '@hivemind/shared';
import { config } from '../config.js';
import { makeSong, MAX_SECONDS, musicWish } from '../services/music.js';
import { addJob, downloadsOf, gb, modelFromLink, type ModelFile } from '../services/outsideJobs.js';
import { B, boxTool as t, fileKit, type KitOpts, nameFrom, num, S } from './boxKit.js';
import type { AgentTool } from './chatAgent.js';

export const YES_DOWNLOAD = 'Yes, download it';
const NO_DOWNLOAD = 'No, leave it';
/** What was shown to the user in this chat and waits for their yes. */
const offers = new Map<string, ModelFile & { link: string }>();
/** Room that stays free on the disk. */
const SPARE = 10e9;

export interface JobToolOpts extends KitOpts {
  /** The user's newest message, their own words. */
  now?: string;
  onEvent?: (e: ChatEvent) => void;
  /** Tests pass stand-ins. */
  song?: typeof makeSong;
  modelsDir?: string;
  look?: typeof modelFromLink;
}

export function jobTools(o: JobToolOpts): AgentTool[] {
  const { save } = fileKit(o);
  const modelsDir = o.modelsDir ?? (config.comfyDir ? join(config.comfyDir, 'models') : '');
  return [
    t(
      'make_music',
      'make a song or background music from a description; can loop',
      'Makes music (no singing) and saves it as a sound file the user can play and download. Write description in English as short words: style, instruments, mood, use. loop: true when it must repeat without a gap (game or video background). Not for short sound effects like a hit or a click: say that HiveMind cannot make those well.',
      { description: { type: 'string', description: 'For example "heroic orchestral battle music, brass, big drums, video game"' }, seconds: { type: 'number', description: `10 to ${MAX_SECONDS}, default 60` }, bpm: { type: 'number', description: 'Speed, 40 to 220, default 120' }, key: { type: 'string', description: 'For example "D minor"' }, loop: B, versions: { type: 'number', description: '1 to 4, default 1' }, name: S },
      ['description'],
      () => 'Making music',
      async (a, signal) => {
        const w = musicWish(a);
        const versions = a.versions === undefined || a.versions === '' ? 1 : Math.round(num(a.versions, 'versions'));
        if (versions < 1 || versions > 4) throw new Error('versions goes from 1 to 4');
        const said: string[] = [];
        let link: string | undefined;
        for (let i = 1; i <= versions; i++) {
          const s = await (o.song ?? makeSong)(o.user, w, { signal, keepLoaded: i < versions, onStatus: (text) => o.onEvent?.({ type: 'status', text }) });
          const f = save(`${nameFrom(a.name || w.description.split(',')[0], 'music')}${versions > 1 ? `-${i}` : ''}.${s.ext}`, s.data);
          said.push(`${f.said}, ${Math.round(s.seconds)} seconds${w.loop ? ', repeats without a gap (whole bars, so the length can differ a few seconds from what was asked: say that)' : ''}.`);
          link ??= f.link;
        }
        return { text: `${said.join('\n')}\nGive the user every link. You cannot hear it: do not say how it sounds.`, link };
      },
    ),
    t(
      'download_model',
      'download a model file for ComfyUI from a Hugging Face link, or see how far a download is',
      'Downloads one model file (.safetensors or .gguf) from huggingface.co into a model folder of ComfyUI. With link and folder it shows name, size, licence and free space, and asks the user; after their yes call it again with the same link. Without link: how far the downloads are.',
      { link: { type: 'string', description: 'The Hugging Face link of the page or the file' }, folder: { type: 'string', description: 'Model folder, for example checkpoints, loras, vae, diffusion_models, text_encoders' } },
      [],
      (a) => (a.link ? 'Looking at a model file' : 'Looking at the downloads'),
      async (a, signal) => {
        if (o.user.role !== 'admin') throw new Error('Only the admin of this HiveMind may download models');
        if (!modelsDir || !existsSync(modelsDir)) throw new Error("HiveMind cannot reach ComfyUI's model folder");
        const link = String(a.link ?? '').trim();
        if (!link) {
          const all = downloadsOf(o.user.id);
          return { text: all.map((r) => `${(JSON.parse(r.input) as ModelFile).file}: ${r.status}${r.note ? `, ${r.note}` : ''}${r.error ? `: ${r.error}` : ''}`).join('\n') || 'No model was downloaded through HiveMind yet.' };
        }
        // The yes is the user's own message after the question; what the model says does not count.
        const now = (o.now ?? '').trim();
        const yes = /^(?:yes|yeah|yep|ok|okay|sure|do it|download it|ja|jep|doe maar|prima)\b(?!.*\b(?:not|don'?t|niet|geen|wait|wacht)\b)/is.test(now);
        const offer = offers.get(o.chat.id);
        if (offer?.link === link && yes) {
          offers.delete(o.chat.id);
          addJob(o.user, 'download', { ...offer }, { client: 'Chat' });
          return { text: `The download of ${offer.file} (${gb(offer.size)}) has started. It goes on in the background, also after a restart. Tell the user they can ask how far it is.` };
        }
        const folder = String(a.folder || 'checkpoints').trim();
        const m = await (o.look ?? modelFromLink)(link, folder, modelsDir, signal).catch((e: Error) => {
          if (!/no model folder/.test(e.message)) throw e;
          throw new Error(`${e.message}. It has: ${readdirSync(modelsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).join(', ')}`);
        });
        if (existsSync(m.dest)) return { text: `${m.file} is already in ComfyUI's ${m.folder} folder. Nothing was downloaded.` };
        const disk = statfsSync(modelsDir);
        const free = disk.bavail * disk.bsize;
        if (free < m.size + SPARE) throw new Error(`${m.file} is ${gb(m.size)} and there is ${gb(free)} free: too little room`);
        offers.set(o.chat.id, { ...m, link });
        return {
          text: 'Nothing is downloaded yet: the user is asked with buttons. Stop now.',
          event: { type: 'ask' as const, question: `Download **${m.file}**?\n\n- Size: ${gb(m.size)}\n- Licence: ${m.licence}\n- From: ${m.page}\n- Goes into: ComfyUI, folder ${m.folder}\n- Free space now: ${gb(free)}`, buttons: [YES_DOWNLOAD, NO_DOWNLOAD] },
        };
      },
    ),
  ];
}
