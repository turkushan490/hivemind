import type { FastifyInstance } from 'fastify';
import { speaking } from '../services/speaking.js';
import { logError } from '../errors.js';
import { saveVoiceSettings, speak, speakable, transcribe, TtsNotConfigured, UnreadableAudio, voiceSettings } from '../services/voice.js';
import { requireAdmin, requireUser } from './auth.js';
import { KOKORO_VOICES, kokoroAvailable } from '../services/kokoro.js';
import { listClonedVoices, previousVoice, saveVoiceEngineSettings, voiceEngineAvailable, voiceEngineSettings } from '../services/voiceTraining.js';
import { deleteWhisperModel, downloadWhisperModel, stopWhisperDownload, WHISPER_MODELS, whisperStatus } from '../services/whisper.js';
import { deleteFastWhisperModel, downloadFastWhisperModel, stopFastWhisperDownload, FAST_WHISPER_MODELS, fastWhisperStatus } from '../services/fastWhisper.js';
import { deviceOf, withSpeaker } from '../services/voiceId.js';
import { speakerRoutes } from './speakers.js';
import { listPiperVoices } from '../services/piper.js';
import { piperVoiceRoutes } from './piperVoices.js';
import { voiceLabRoutes } from './voiceLab.js';

const MAX_AUDIO = 25 * 1024 * 1024;
const MAX_SPEAK = 4096;

export function voiceRoutes(app: FastifyInstance) {
  // Recordings arrive as raw audio (audio/webm from Chrome/Firefox, audio/mp4 from Safari, any file from a phone).
  app.addContentTypeParser(/^(audio|video)\//, { parseAs: 'buffer', bodyLimit: MAX_AUDIO }, (_req, body, done) => done(null, body));

  app.get('/api/settings/voice', { preHandler: requireUser }, async () => ({ ...voiceSettings(), voiceEngine: { available: voiceEngineAvailable(), ...voiceEngineSettings() } }));

  /** Every voice there is: the built-in ones (Kokoro), the cloned ones (Voice trainer) and the Piper ones (CPU). */
  app.get('/api/voice/voices', { preHandler: requireUser }, async () => ({
    builtin: kokoroAvailable() ? KOKORO_VOICES.map((id) => ({ id, engine: 'kokoro' })) : [],
    cloned: listClonedVoices(),
    piper: listPiperVoices().map(({ id, name, created, minutes, quality }) => ({ id, name, created, minutes: minutes ?? null, quality: quality ?? null })),
  }));

  /** Settings → Voice → Voice engine (on/off, CPU or GPU when free, keep loaded). */
  app.put('/api/settings/voice-engine', { preHandler: requireAdmin }, async (req) => {
    const b = (req.body ?? {}) as { enabled?: boolean; device?: 'auto' | 'cpu'; keepMin?: number };
    return saveVoiceEngineSettings(b);
  });

  /** Goes back to the voice before the last build ("Use previous voice"). */
  app.post('/api/voice/voices/:name/previous', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      return previousVoice((req.params as { name: string }).name);
    } catch (err) {
      return reply.code(404).send({ error: (err as Error).message });
    }
  });

  app.put('/api/settings/voice', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      saveVoiceSettings((req.body ?? {}) as Parameters<typeof saveVoiceSettings>[0]);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    return voiceSettings();
  });

  /** The built-in Whisper engine: whether it ships here, each model's size / downloaded / progress, and the chosen one. */
  app.get('/api/voice/whisper', { preHandler: requireUser }, async () => whisperStatus(voiceSettings().whisperModel));

  /** Start downloading a Whisper model (runs in the background; the page polls GET /api/voice/whisper for progress). */
  app.post('/api/voice/whisper/:id/download', { preHandler: requireAdmin }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!WHISPER_MODELS.some((m) => m.id === id)) return reply.code(404).send({ error: 'No such Whisper model' });
    downloadWhisperModel(id).catch((err) => logError({ source: 'voice', message: `Whisper download (${id}): ${(err as Error).message}` }));
    return { started: true };
  });

  /** Stop a download; what is there stays, to go on later. */
  app.post('/api/voice/whisper/:id/stop', { preHandler: requireAdmin }, async (req) => {
    await stopWhisperDownload((req.params as { id: string }).id);
    return { ok: true };
  });

  /** Delete a Whisper model, or what a download of it left. */
  app.delete('/api/voice/whisper/:id', { preHandler: requireAdmin }, async (req) => {
    await deleteWhisperModel((req.params as { id: string }).id);
    return { ok: true };
  });

  /** The fast engine (faster-whisper): whether it ships here, each model's size / downloaded / progress, and the chosen one. */
  app.get('/api/voice/fast-whisper', { preHandler: requireUser }, async () => fastWhisperStatus(voiceSettings().fastWhisperModel ?? 'large-v3-turbo'));

  app.post('/api/voice/fast-whisper/:id/download', { preHandler: requireAdmin }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!FAST_WHISPER_MODELS.some((m) => m.id === id)) return reply.code(404).send({ error: 'No such fast Whisper model' });
    downloadFastWhisperModel(id).catch((err) => logError({ source: 'voice', message: `Fast Whisper download (${id}): ${(err as Error).message}` }));
    return { started: true };
  });

  app.post('/api/voice/fast-whisper/:id/stop', { preHandler: requireAdmin }, async (req) => {
    await stopFastWhisperDownload((req.params as { id: string }).id);
    return { ok: true };
  });

  app.delete('/api/voice/fast-whisper/:id', { preHandler: requireAdmin }, async (req) => {
    await deleteFastWhisperModel((req.params as { id: string }).id);
    return { ok: true };
  });

  /** Body: the recording (audio/* or application/octet-stream). `?lang=nl` overrides the saved language. Answers { text }. */
  app.post('/api/voice/transcribe', { preHandler: requireUser, bodyLimit: MAX_AUDIO }, async (req, reply) => {
    if (!Buffer.isBuffer(req.body)) return reply.code(415).send({ error: 'Send the recording as audio/* (raw bytes)' });
    const q = (req.query ?? {}) as { lang?: string; device?: string };
    const user = req.user!;
    try {
      // Voice ID (R174): `speaker` beside the text when it is on and someone is enrolled; otherwise exactly as before.
      const r = await withSpeaker(user.id, deviceOf(user, q.device), req.body, String(req.headers['content-type'] ?? 'audio/webm'), (audio, mime) => transcribe(audio, mime, user.id, q.lang));
      if (!r.text) return reply.code(422).send({ error: 'No speech heard in the recording', code: 'no_speech' });
      return r;
    } catch (err) {
      const message = `Speech to text failed: ${(err as Error).message}`;
      // The recording itself is the problem (empty, or a format nothing here can decode): 422 with a plain message, so
      // the phone says "record again" instead of a server error. The details still go to Problems.
      if (err instanceof UnreadableAudio || /Could not convert the recording|could not read the recording|not a WAV file/i.test((err as Error).message)) {
        const problemId = logError({ source: 'voice', message, userId: req.user!.id });
        return reply.code(422).send({ error: 'The server could not read this recording. Record it again, or use another recorder app (m4a, mp3, ogg, wav and webm work).', code: 'unreadable_audio', problemId });
      }
      const problemId = logError({ source: 'voice', message, userId: req.user!.id });
      return reply.code(502).send({ error: message, problemId });
    }
  });

  /** Body: { text }. Answers with the audio (mp3) from the text-to-speech server. */
  /** Body: {text, voice?, model?, speed?, format?: "mp3" | "wav"}; voice may be a name from Settings → Voice → Voices for apps. */
  app.post('/api/voice/speak', { preHandler: requireUser }, async (req, reply) => {
    const b = (req.body ?? {}) as { text?: unknown; voice?: unknown; model?: unknown; speed?: unknown; format?: unknown };
    const text = speakable(String(b.text ?? '')).slice(0, MAX_SPEAK);
    if (!text) return reply.code(400).send({ error: 'Nothing to say' });
    try {
      const { audio, type, note } = await speaking(req.user!.id, () => speak(text, req.user!.id, {
        ...(typeof b.voice === 'string' && { voice: b.voice.slice(0, 100) }),
        ...(typeof b.model === 'string' && { model: b.model.slice(0, 100) }),
        ...(typeof b.speed === 'number' && { speed: b.speed }),
        format: b.format === 'wav' ? 'wav' : 'mp3',
        // An app with an API token (a robot) has no browser to speak with.
        app: !!req.user!.tokenId,
      }));
      if (note) reply.header('x-voice-note', encodeURIComponent(note));
      return reply.header('content-type', type).header('cache-control', 'no-store').send(audio);
    } catch (err) {
      if (err instanceof TtsNotConfigured) return reply.code(502).send({ error: err.message, code: err.code });
      const message = `Text to speech failed: ${(err as Error).message}`;
      const problemId = logError({ source: 'voice', message, userId: req.user!.id });
      return reply.code(502).send({ error: message, problemId });
    }
  });

  // Voice ID: learning, forgetting, the check, its settings and the quick transcription for interrupting (R174).
  speakerRoutes(app, MAX_AUDIO);
  // Piper voices on the CPU and their training (Lab → Voices).
  piperVoiceRoutes(app);
  // Lab → Voices: make a cloned voice without a workflow (R183).
  voiceLabRoutes(app, MAX_AUDIO);
}
