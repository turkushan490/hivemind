// R184: the chat's conversation mode as a small state machine: listen → hear the pause → transcribe → send into this
// chat → (the answer is read while it is written) → listen again. Talking through the voice stops it (barge-in). No
// browser objects: the view passes the microphone level, the recorder, the speech queue and the chat (tests use fakes).
import { talkDetector } from '../../voiceCore';

export type TalkState = 'listening' | 'hearing' | 'transcribing' | 'thinking' | 'speaking' | 'muted' | 'ended';

export interface TalkDeps {
  /** The microphone level now (0..1). */
  level: () => number;
  startRecording: () => void;
  /** The recording so far, or null when nothing usable was recorded. */
  stopRecording: () => Promise<Blob | null>;
  transcribe: (audio: Blob) => Promise<string>;
  /** Sends the text into this chat as a spoken turn. */
  send: (text: string) => void;
  /** The voice is reading something. */
  speaking: () => boolean;
  stopSpeaking: () => void;
  /** The chat is still answering. */
  answering: () => boolean;
  now: () => number;
  onState?: (s: TalkState) => void;
  /** What was heard (shown in the view). */
  onHeard?: (text: string) => void;
}

/** A pause this long ends what you say. */
export const SILENCE_MS = 1000;
/** The longest one thing said may be. */
export const MAX_SPEECH_MS = 45_000;
/** Talking through the voice must last this long to stop it (a cough or the voice's own echo does not). */
export const BARGE_MS = 250;
/** After sending, wait this long for the answer to start before listening again. */
const START_WAIT_MS = 1500;

export class TalkLoop {
  state: TalkState = 'listening';
  private detect = talkDetector({ silenceMs: SILENCE_MS, maxMs: MAX_SPEECH_MS });
  private bargeSince: number | null = null;
  private sentAt = 0;
  private wasAnswering = false;
  /** R215: started with a tap: only the next tap (or the longest time) ends it, not a pause. */
  private tappedAt: number | null = null;

  constructor(private d: TalkDeps) {}

  private set(s: TalkState) {
    if (this.state === s) return;
    this.state = s;
    this.d.onState?.(s);
  }

  /** Call every ~50 ms. */
  tick() {
    const now = this.d.now();
    const level = this.d.level();
    switch (this.state) {
      case 'listening': {
        if (this.d.speaking()) return this.set('speaking');
        if (this.detect(level, now, 'listening') === 'start') {
          this.d.startRecording();
          this.set('hearing');
        }
        return;
      }
      case 'hearing': {
        if (this.tappedAt !== null) {
          if (now - this.tappedAt > MAX_SPEECH_MS) void this.finish();
        } else if (this.detect(level, now, 'hearing') === 'finish') void this.finish();
        return;
      }
      case 'thinking': {
        const answering = this.d.answering();
        if (answering) this.wasAnswering = true;
        if (this.d.speaking()) return this.set('speaking');
        // The answer is over (or never came) and nothing is read: listen again.
        if (!answering && (this.wasAnswering || now - this.sentAt > START_WAIT_MS)) this.set('listening');
        return;
      }
      case 'speaking': {
        if (this.detect(level, now, 'speaking') === 'barge') {
          this.bargeSince ??= now;
          if (now - this.bargeSince >= BARGE_MS) {
            // Talking through it: the voice stops and what you say now is heard.
            this.bargeSince = null;
            this.d.stopSpeaking();
            this.d.startRecording();
            this.detect(level, now, 'hearing');
            this.set('hearing');
          }
          return;
        }
        this.bargeSince = null;
        if (!this.d.speaking()) this.set(this.d.answering() ? 'thinking' : 'listening');
        return;
      }
      default:
        return;
    }
  }

  /** R215: talk by hand, for a microphone too quiet to notice: tap to start, tap again to send. */
  tap() {
    if (this.state === 'hearing') return void this.finish();
    if (this.state !== 'listening' && this.state !== 'speaking') return;
    if (this.state === 'speaking') this.d.stopSpeaking();
    this.tappedAt = this.d.now();
    this.d.startRecording();
    this.set('hearing');
  }

  private async finish() {
    this.tappedAt = null;
    this.set('transcribing');
    let text = '';
    try {
      const audio = await this.d.stopRecording();
      if (audio) text = (await this.d.transcribe(audio)).trim();
    } catch {
      text = '';
    }
    if (this.state !== 'transcribing') return; // muted or ended meanwhile
    if (!text) return this.set('listening');
    this.d.onHeard?.(text);
    this.sentAt = this.d.now();
    this.wasAnswering = false;
    this.d.send(text);
    this.set('thinking');
  }

  /** Mute: the microphone is not listened to (the voice goes on); unmute listens again. */
  mute(on: boolean) {
    if (this.state === 'ended') return;
    this.tappedAt = null;
    if (on) {
      if (this.state === 'hearing') void this.d.stopRecording().catch(() => null);
      this.set('muted');
    } else if (this.state === 'muted') this.set(this.d.speaking() ? 'speaking' : 'listening');
  }

  end() {
    if (this.state === 'hearing') void this.d.stopRecording().catch(() => null);
    this.d.stopSpeaking();
    this.set('ended');
  }
}
