import { createHash } from 'node:crypto';
import { db } from '../db/index.js';
import { appendLog } from '../logfile.js';
import { speak, voiceSettings } from './voice.js';
import { kokoroAvailable } from './kokoro.js';
import { isCloneVoice, listClonedVoices } from './voiceTraining.js';
import { lastWorkEndedAt, workRunningTotal } from './workTracker.js';
import { modelInput, meanPrint, readWav, resampleTo16k } from './voiceIdDsp.js';
import { decodeRecording, saveSelfPrint, voiceIdSettings } from './voiceId.js';

/**
 * HiveBot's own voices ("self"): a robot that hears itself through its microphone must not count as the owner. In the
 * background, each voice an app can speak with (Settings → Voice → Voices for apps, the cloned voices, the character
 * names) says three sentences; their voiceprint is kept. It is made again when the voice behind the name changes.
 * One voice per round, only while nothing else runs (no chat, HiveBot question, /v1 call, workflow or training, and a
 * minute after the last one), so it never takes the GPU or the CPU from real work.
 */

const SENTENCES = [
  'Good morning. The weather looks calm today, with a little sun in the afternoon.',
  'I have put that on your list, and I will remind you about it later this evening.',
  'Here is what I found: three results, and the first one looks like the best match.',
];
const CHARACTERS = ['jev', 'jarvis', 'ultron', 'vision', 'ghost'];

const hooks = {
  /** Tests: speaking without a voice engine, and "is anything else busy". */
  speak: undefined as undefined | ((voice: string, text: string) => Promise<Buffer>),
  embed: undefined as undefined | ((feats: Float32Array, frames: number) => Promise<number[]>),
  busy: undefined as undefined | (() => boolean),
};
export function configureVoiceIdSelf(o: Partial<typeof hooks>) {
  Object.assign(hooks, o);
}

/** The voices to know, each with what it is made from (a change there makes it again). */
export function selfVoices(): { voice: string; fingerprint: string }[] {
  const s = voiceSettings();
  const clones = listClonedVoices();
  const appVoices = s.appVoices ?? {};
  const names = new Set<string>([...Object.keys(appVoices), ...clones.map((c) => c.id.replace(/^(clone|ft):/i, '').toLowerCase())]);
  if (kokoroAvailable() || s.ttsUrl) for (const c of CHARACTERS) names.add(c);
  return [...names].sort().map((voice) => {
    const mapped = appVoices[voice] ?? '';
    const clone = clones.find((c) => c.id.toLowerCase() === (isCloneVoice(mapped) ? mapped.toLowerCase() : `clone:${voice}`));
    const what = { voice, mapped, clone: clone ? `${clone.id}@${clone.created}@${clone.versions}` : '', tts: `${s.ttsMode}|${s.ttsUrl ?? ''}|${s.ttsVoice ?? ''}` };
    return { voice, fingerprint: createHash('sha256').update(JSON.stringify(what)).digest('hex').slice(0, 24) };
  });
}

function busy(): boolean {
  if (hooks.busy) return hooks.busy();
  if (workRunningTotal() > 0 || Date.now() - lastWorkEndedAt() < 60_000) return true;
  try {
    return !!db.prepare('SELECT 1 FROM lab_trains WHERE finished_at IS NULL LIMIT 1').get();
  } catch {
    return false;
  }
}

let ownerForSpeech: string | undefined;
let running = false;

/** One round: makes the first missing or outdated voice. Returns the voice it made (or tried), or undefined. */
export async function selfRound(embed: (feats: Float32Array, frames: number) => Promise<number[]>): Promise<string | undefined> {
  if (running || !voiceIdSettings().enabled || busy()) return;
  const have = new Map((db.prepare('SELECT voice, fingerprint, error, created_at FROM voice_self_prints').all() as { voice: string; fingerprint: string; error: string | null; created_at: number }[]).map((r) => [r.voice, r]));
  const wanted = selfVoices();
  // Voices that are gone are forgotten.
  for (const v of have.keys()) if (!wanted.some((w) => w.voice === v)) db.prepare('DELETE FROM voice_self_prints WHERE voice = ?').run(v);
  // A voice that failed is tried again after six hours, not every round.
  const next = wanted.find((w) => {
    const h = have.get(w.voice);
    return !h || h.fingerprint !== w.fingerprint || (h.error && Date.now() - h.created_at > 6 * 3600_000);
  });
  if (!next) return;
  running = true;
  try {
    const embs: number[][] = [];
    for (const text of SENTENCES) {
      if (busy()) return; // real work started: stop, try again in a later round
      const audio = hooks.speak ? await hooks.speak(next.voice, text) : (await speak(text, ownerForSpeech ?? '', { voice: next.voice, format: 'wav', app: true })).audio;
      let samples: Float32Array;
      try {
        const w = readWav(audio);
        samples = resampleTo16k(w.samples, w.rate);
      } catch {
        samples = (await decodeRecording(audio)).samples;
      }
      const input = modelInput(samples);
      embs.push(hooks.embed ? await hooks.embed(input.feats, input.frames) : await embed(input.feats, input.frames));
    }
    saveSelfPrint(next.voice, next.fingerprint, meanPrint(embs));
    appendLog('voice', `Voice ID: made the voiceprint of HiveBot's own voice "${next.voice}"`);
  } catch (err) {
    saveSelfPrint(next.voice, next.fingerprint, undefined, (err as Error).message.slice(0, 300));
  } finally {
    running = false;
  }
  return next.voice;
}

let timer: NodeJS.Timeout | undefined;
/** Every two minutes while voice ID is on. `owner`: whose speech settings (keys) are used to speak. */
export function startSelfPrints(ownerId: string, embed: (feats: Float32Array, frames: number) => Promise<number[]>) {
  ownerForSpeech = ownerId;
  if (timer) return;
  timer = setInterval(() => void selfRound(embed).catch(() => {}), 2 * 60_000);
  timer.unref();
}
export function stopSelfPrints() {
  if (timer) clearInterval(timer);
  timer = undefined;
}
