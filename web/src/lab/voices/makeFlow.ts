// Lab → Voices → "Make a new voice" (R183): the parts of the flow that are plain logic, so they can be tested.

/** Audio and video a voice can be made from (the server checks the same list). */
export const MEDIA = /\.(mp3|mp4|m4a|wav|ogg|flac|webm|aac|mov|mkv)$/i;

/** Read aloud for a new voice: varied, natural sentences (questions, numbers, long and short). */
export const READ_SENTENCES = [
  'The quick brown fox jumps over the lazy dog, and then it runs back into the forest.',
  'Good morning! I hope you slept well. The coffee is ready in the kitchen.',
  'Could you tell me how long it takes to drive from here to the station?',
  'On Saturday we planted three apple trees, two rows of carrots and a few sunflowers.',
  'I am not sure that is a good idea, but let us try it anyway and see what happens.',
  'The meeting starts at half past nine, so please bring your notes and a pen.',
  'Wow, that was fast! I did not expect the parcel to arrive before Friday.',
  'When the rain stopped, the whole street smelled of wet grass and warm stones.',
  'First switch it off, wait ten seconds, and then switch it on again.',
  'Thank you for listening. If you have any questions, just ask me at any time.',
];

/** A voice name the way the server stores it (letters, digits, - and _), or '' when nothing is left. */
export function cleanVoiceName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

export interface Draft {
  name: string;
  files: string[];
  consent: boolean;
}

/** Why "Start" can't be pressed yet (in plain words), or undefined when it can. */
export function whyNotStart(d: Draft, o: { busy: boolean; names: string[]; better: boolean }): string | undefined {
  const name = cleanVoiceName(d.name);
  if (o.busy) return 'A voice is being made right now. Wait until it is ready, or cancel it.';
  if (!name) return 'Give the voice a name.';
  if (!o.better && o.names.includes(name)) return `There is already a voice called "${name}". Pick another name, or use "Make it better" on it.`;
  if (!d.files.length) return 'Add at least one recording: record, upload, or pick from Files.';
  if (d.files.some((f) => !MEDIA.test(f))) return 'Only audio or video files can be used.';
  if (!d.consent) return 'Tick the box to confirm it is your own voice, or that you have permission.';
  return undefined;
}

export interface JobStep {
  id: string;
  label: string;
  state: 'todo' | 'doing' | 'done' | 'error' | 'skipped';
  note?: string;
}
export interface MakeJob {
  id: string;
  voice: string;
  files: string[];
  better: boolean;
  state: 'running' | 'done' | 'error' | 'cancelled';
  steps: JobStep[];
  note?: string;
  error?: string;
  warning?: string;
  test?: string;
  minutes?: number;
  clips?: number;
  startedAt: string;
  finishedAt?: string;
}

const MARK: Record<JobStep['state'], string> = { todo: '○', doing: '◐', done: '✓', error: '✕', skipped: '–' };
/** One line per step: "✓ Cutting the recordings into clean clips (12 clips)". */
export const stepLine = (s: JobStep) => `${MARK[s.state]} ${s.label}${s.note ? ` (${s.note})` : ''}`;

/** The job in one short line for its header. */
export function jobHeadline(j: MakeJob): string {
  if (j.state === 'running') return `Making ${j.voice}${j.better ? ' better' : ''}: ${j.note ?? 'working'}…`;
  if (j.state === 'done') return `${j.voice} is ready${j.minutes != null ? ` (${j.minutes} min of speech)` : ''}.`;
  if (j.state === 'cancelled') return `Making ${j.voice} was cancelled.`;
  return `Making ${j.voice} failed.`;
}

/** Loudness of one analyser frame (0–1), for the level meter. */
export function levelOf(frame: Uint8Array): number {
  if (!frame.length) return 0;
  let sum = 0;
  for (const v of frame) {
    const x = (v - 128) / 128;
    sum += x * x;
  }
  return Math.min(1, Math.sqrt(sum / frame.length) * 3);
}

/** What the level meter means, so people know whether to move closer. */
export function levelHint(level: number): string {
  if (level < 0.04) return 'Too quiet: speak up or move closer';
  if (level > 0.9) return 'Too loud: move back a little';
  return 'Good level';
}
