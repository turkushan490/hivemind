import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { existsSync } from 'node:fs';
import { logError } from '../errors.js';
import { findDataset, updateDataset } from '../lab/datasets.js';
import { ownPath, writeUnique, type FileUser } from '../services/files.js';
import { PIPER_BASES, startPiperTrain } from '../services/piperTrain.js';
import { saveVoiceSettings, transcribe, voiceSettings } from '../services/voice.js';
import {
  cancelMakeJob,
  deleteClonedVoice,
  getMakeJob,
  listMakeJobs,
  markInterruptedJobs,
  renameClonedVoice,
  startMakeVoice,
  TEST_SENTENCE,
  voiceSources,
  type MakeDeps,
} from '../services/voiceMake.js';
import { addToVoiceDataset, buildVoice, listClonedVoices, prepAudio, speakClone, voiceEngineAvailable, voiceEngineSettings, voiceName } from '../services/voiceTraining.js';
import { requireAdmin, requireUser, type User } from './auth.js';
import { MEDIA, piperTrainDepsFor, voiceDatasetOf } from './piperVoices.js';

/**
 * Lab → Voices → "Voices that can speak" (R183): make a cloned voice without a workflow, make it better, use it,
 * rename, delete, and start a Piper training from its recordings. Registered by voiceRoutes (it shares the audio body
 * parser). Cloned voices are shared by the whole server and use the voice engine, so changing them needs an admin's
 * full login (never a limited API token); everyone may see the list.
 */

/** The voice engine's steps, as this person (their files, their speech to text). */
export function makeDepsFor(user: User): MakeDeps {
  const fileUser = user as FileUser;
  return {
    prep: (files, name) => prepAudio(fileUser, files, name),
    dataset: (name, clips, progress, signal) => addToVoiceDataset(fileUser, voiceDatasetOf(name), name, clips, (audio) => transcribe(audio, 'audio/wav', user.id), progress, signal),
    build: (name) => buildVoice(fileUser, voiceDatasetOf(name), name),
    async test(name, text) {
      const out = await speakClone(text, `clone:${name}`);
      return writeUnique(`outputs/voice-test-${name}.wav`, out.audio, user.id);
    },
  };
}

/** Where a cloned voice is used: the default voice, or app / character names in Voices for apps. */
export function usedFor(name: string): string[] {
  const id = `clone:${name}`.toLowerCase();
  const s = voiceSettings();
  const out: string[] = [];
  if ((s.ttsVoice ?? '').toLowerCase() === id) out.push('the default voice (chat)');
  for (const [k, v] of Object.entries(s.appVoices ?? {})) if (v.toLowerCase() === id) out.push(`"${k}"`);
  return out;
}

const fullAdmin = async (req: FastifyRequest, reply: FastifyReply) => {
  if (req.user!.scope || req.user!.tokenId) return reply.code(403).send({ error: 'Only an admin logged in on the HiveMind page can change voices' });
};
const fail = (reply: FastifyReply, err: unknown) => reply.code((err as { statusCode?: number }).statusCode ?? 400).send({ error: (err as Error).message });
const nameParam = (req: FastifyRequest) => voiceName((req.params as { name: string }).name);

const EXT: Record<string, string> = { 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/mpeg': 'mp3', 'audio/flac': 'flac' };

export function voiceLabRoutes(app: FastifyInstance, maxAudio: number) {
  try {
    markInterruptedJobs();
  } catch (err) {
    logError({ source: 'voice', message: `Voice lab: checking old jobs failed: ${(err as Error).message}` });
  }
  const admin = { preHandler: [requireAdmin, fullAdmin] };

  /** The cloned voices (with where they are used), the engine's state, and this admin's jobs. */
  app.get('/api/voice/lab', { preHandler: requireUser }, async (req) => {
    const canManage = req.user!.role === 'admin' && !req.user!.scope && !req.user!.tokenId;
    return {
      canManage,
      engine: { available: voiceEngineAvailable(), enabled: voiceEngineSettings().enabled },
      testSentence: TEST_SENTENCE,
      voices: listClonedVoices().map((v) => ({ ...v, usedFor: usedFor(v.name), recordings: voiceSources(v.name)?.files.length ?? 0 })),
      jobs: canManage ? listMakeJobs(req.user!.id) : [],
    };
  });

  /** Body: one recording made in the browser (raw audio). Saved in the admin's Files under voices/<name>/recordings/. */
  app.post('/api/voice/lab/recordings', { ...admin, bodyLimit: maxAudio }, async (req, reply) => {
    if (!Buffer.isBuffer(req.body) || req.body.length < 100) return reply.code(415).send({ error: 'Send the recording as audio/* (raw bytes)' });
    try {
      const name = voiceName(String((req.query as { name?: string } | undefined)?.name ?? ''));
      const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      const ext = EXT[type] ?? 'webm';
      return { path: writeUnique(`voices/${name}/recordings/recording.${ext}`, req.body, req.user!.id) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  /** Body: {name, files: [paths in Files], consent: true, better?}. Starts the job. */
  app.post('/api/voice/lab/make', { ...admin, bodyLimit: 64 * 1024 }, async (req, reply) => {
    const b = (req.body ?? {}) as { name?: unknown; files?: unknown; consent?: unknown; better?: unknown };
    if (b.consent !== true) return reply.code(400).send({ error: 'Tick "This is my own voice, or I have permission from this person" first', code: 'consent_required' });
    const files = Array.isArray(b.files) ? b.files.map(String).slice(0, 50) : [];
    const bad = files.find((f) => !MEDIA.test(f));
    if (bad) return reply.code(400).send({ error: `${bad} is not an audio or video file (mp3, wav, m4a, flac, ogg, mp4, mkv, webm, mov)` });
    try {
      // Only the admin's own files (hidden files of others stay out): ownPath throws for the rest.
      for (const f of files) if (!existsSync(ownPath(req.user! as FileUser, f))) return reply.code(404).send({ error: `${f} is not in Files` });
      return startMakeVoice(req.user!.id, { name: String(b.name ?? ''), files, consent: b.consent, better: b.better === true }, makeDepsFor(req.user!));
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get('/api/voice/lab/jobs/:id', admin, async (req, reply) => getMakeJob((req.params as { id: string }).id, req.user!.id) ?? reply.code(404).send({ error: 'Job not found' }));

  app.post('/api/voice/lab/jobs/:id/cancel', admin, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!getMakeJob(id, req.user!.id)) return reply.code(404).send({ error: 'Job not found' });
    if (!cancelMakeJob(id, req.user!.id)) return reply.code(409).send({ error: 'This job is not running' });
    return { ok: true };
  });

  /** Body: {for: "default"} (the chat and every app without its own voice) or {for: "character", character: "<name>"}. */
  app.post('/api/voice/lab/voices/:name/use', { ...admin, bodyLimit: 16 * 1024 }, async (req, reply) => {
    try {
      const name = nameParam(req);
      if (!listClonedVoices().some((v) => v.name === name)) return reply.code(404).send({ error: `There is no voice "${name}"` });
      const b = (req.body ?? {}) as { for?: unknown; character?: unknown };
      if (b.for === 'default') saveVoiceSettings({ ttsVoice: `clone:${name}` });
      else if (b.for === 'character' && typeof b.character === 'string' && b.character.trim())
        saveVoiceSettings({ appVoices: { ...voiceSettings().appVoices, [b.character.trim().toLowerCase()]: `clone:${name}` } });
      else return reply.code(400).send({ error: 'Say where to use it: {for: "default"} or {for: "character", character: "<name>"}' });
      return { ok: true, usedFor: usedFor(name) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  /** Body: {to}. Only when nothing uses the voice yet (otherwise those places would lose it). */
  app.post('/api/voice/lab/voices/:name/rename', { ...admin, bodyLimit: 16 * 1024 }, async (req, reply) => {
    try {
      const from = nameParam(req);
      const to = voiceName(String((req.body as { to?: unknown } | undefined)?.to ?? ''));
      const used = usedFor(from);
      if (used.length) return reply.code(409).send({ error: `It is in use as ${used.join(', ')}. Pick another voice there first, then rename.` });
      renameClonedVoice(from, to);
      // Its clips stay together: the voice dataset follows the new name (when there is no dataset by that name yet).
      const ds = findDataset(req.user!.id, voiceDatasetOf(from));
      if (ds && !findDataset(req.user!.id, voiceDatasetOf(to))) updateDataset(req.user!.id, ds.id, { name: voiceDatasetOf(to) });
      return { ok: true, name: to };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.delete('/api/voice/lab/voices/:name', admin, async (req, reply) => {
    try {
      deleteClonedVoice(nameParam(req));
      return { ok: true };
    } catch (err) {
      return fail(reply, err);
    }
  });

  /** A Piper (CPU) voice trained from the recordings this cloned voice was made from. Body: {base?, device?}. */
  app.post('/api/voice/lab/voices/:name/piper', { ...admin, bodyLimit: 16 * 1024 }, async (req, reply) => {
    try {
      const name = nameParam(req);
      const files = (voiceSources(name)?.files ?? []).filter((f) => {
        try {
          return existsSync(ownPath(req.user! as FileUser, f));
        } catch {
          return false;
        }
      });
      if (!files.length) return reply.code(400).send({ error: 'The recordings of this voice are no longer in Files (or it was made in a workflow). Use "Train a Piper voice" below with your files.' });
      const b = (req.body ?? {}) as { base?: unknown; device?: unknown };
      return startPiperTrain(
        req.user!.id,
        { voice: name, files, base: typeof b.base === 'string' ? b.base : PIPER_BASES[0].id, device: b.device === 'cpu' ? 'cpu' : 'gpu' },
        piperTrainDepsFor(req.user!),
      );
    } catch (err) {
      return fail(reply, err);
    }
  });
}
