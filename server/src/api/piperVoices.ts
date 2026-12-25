import type { FastifyInstance, FastifyReply } from 'fastify';
import { existsSync } from 'node:fs';
import { db } from '../db/index.js';
import { logError } from '../errors.js';
import { ensureDataset } from '../lab/datasets.js';
import { ownPath, safePath, writeUnique, type FileUser } from '../services/files.js';
import { deletePiperVoice, installPiperVoice, listPiperVoices, piperAvailable, piperName, savePiperVoiceSettings, warmPiper } from '../services/piper.js';
import {
  cancelPiperJob,
  getPiperJob,
  GOOD_MINUTES,
  listPiperJobs,
  MIN_MINUTES,
  pausePiperJob,
  PIPER_BASES,
  piperTrainSettings,
  resumePiperJob,
  resumePiperJobs,
  savePiperTrainSettings,
  startPiperTrain,
  type PiperTrainDeps,
} from '../services/piperTrain.js';
import { transcribe, voiceSettings } from '../services/voice.js';
import { addToVoiceDataset, prepAudio } from '../services/voiceTraining.js';
import { requireAdmin, requireUser, type User } from './auth.js';
import { trainDepsFor } from './providers.js';

/** Audio and video files a voice can be trained from. */
export const MEDIA = /\.(mp3|mp4|m4a|wav|ogg|flac|webm|aac|mov|mkv)$/i;

/** The voice dataset of a character: the same one the Voice trainer (Voice dataset block) fills, so clips are shared. */
export const voiceDatasetOf = (voice: string) => `hivebot-voice-${voice}`;

/** Everything a voice training job of this person uses, as this person (their files, their providers). */
export function piperTrainDepsFor(user: User): PiperTrainDeps {
  const fileUser = user as FileUser;
  return {
    prep: (files, name) => prepAudio(fileUser, files, name),
    dataset: (name, clips, progress, signal) => addToVoiceDataset(fileUser, voiceDatasetOf(name), name, clips, (audio) => transcribe(audio, 'audio/wav', user.id), progress, signal),
    rows(dataset) {
      const ds = ensureDataset(user.id, dataset, 'voice');
      const rows = db.prepare("SELECT input, files, meta FROM dataset_items WHERE dataset_id = ? AND (review IS NULL OR review = 'accepted')").all(ds.id) as { input: string; files: string | null; meta: string | null }[];
      return rows.flatMap((r) => {
        const rel = (JSON.parse(r.files ?? '[]') as string[])[0];
        if (!rel) return [];
        try {
          return [{ file: safePath(rel), text: r.input, seconds: Number((JSON.parse(r.meta ?? '{}') as { seconds?: number }).seconds ?? 0) }];
        } catch {
          return [];
        }
      });
    },
    async hostKey(providerId) {
      const d = trainDepsFor(user);
      const id = providerId || d.defaultTarget();
      return id ? (await d.resolve(id)).hostKey : undefined;
    },
    freeGpu: (hostKey) => trainDepsFor(user).freeGpu(hostKey),
    saveAudio: (name, audio) => writeUnique(`outputs/${name.replace(/[^a-z0-9_.-]+/gi, '-')}`, audio, user.id),
  };
}

const fail = (reply: FastifyReply, err: unknown) => reply.code((err as { statusCode?: number }).statusCode ?? 400).send({ error: (err as Error).message });

/** Lab → Voices: Piper voices (V1a) and their training (V1b, behind the "not tested yet" switch). */
export function piperVoiceRoutes(app: FastifyInstance) {
  try {
    resumePiperJobs((ownerId) => piperTrainDepsFor((db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(ownerId) as unknown as User) ?? { id: ownerId, username: '?', role: 'admin' }));
  } catch (err) {
    logError({ source: 'voice', message: `Piper training: resuming jobs failed: ${(err as Error).message}` });
  }
  // The Piper voices apps use (Voices for apps, or a character's own voice) are loaded shortly after the start, so the
  // first sentence of the day is as quick as the rest. Only when there are Piper voices (it costs CPU RAM, no GPU).
  if (!process.env.VITEST)
    setTimeout(() => {
      const voices = listPiperVoices();
      if (!voices.length) return;
      const pinned = Object.values(voiceSettings().appVoices ?? {}).filter((v) => /^piper:/i.test(v));
      void warmPiper([...pinned, ...voices.map((v) => v.name)]).catch(() => {});
    }, 20_000).unref();

  app.get('/api/voice/piper', { preHandler: requireUser }, async (req) => ({
    available: piperAvailable(),
    voices: listPiperVoices(),
    training: {
      ...piperTrainSettings(),
      installed: existsSync(process.env.PIPER_TRAIN_PYTHON || '/opt/piper-train-venv/bin/python'),
      bases: PIPER_BASES.map(({ id, name, note }) => ({ id, name, note })),
      minMinutes: MIN_MINUTES,
      goodMinutes: GOOD_MINUTES,
    },
    // Installing, changing and training voices: admins with a full login.
    canManage: req.user!.role === 'admin' && !req.user!.scope,
    jobs: req.user!.role === 'admin' && !req.user!.scope ? listPiperJobs(req.user!.id) : [],
  }));

  /** Speed and variation of one voice. */
  app.put('/api/voice/piper/:name', { preHandler: requireAdmin, bodyLimit: 16 * 1024 }, async (req, reply) => {
    if (req.user!.scope) return reply.code(403).send({ error: 'Not with a limited API token' });
    try {
      return savePiperVoiceSettings((req.params as { name: string }).name, (req.body ?? {}) as Record<string, unknown>);
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.delete('/api/voice/piper/:name', { preHandler: requireAdmin }, async (req, reply) => {
    if (req.user!.scope) return reply.code(403).send({ error: 'Not with a limited API token' });
    try {
      return { ok: deletePiperVoice((req.params as { name: string }).name) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  /** A Piper voice someone already has (.onnx + .onnx.json in Files, e.g. downloaded): into /data/voices/piper. */
  app.post('/api/voice/piper/import', { preHandler: requireAdmin, bodyLimit: 64 * 1024 }, async (req, reply) => {
    if (req.user!.scope) return reply.code(403).send({ error: 'Not with a limited API token' });
    const b = (req.body ?? {}) as { name?: unknown; onnx?: unknown; json?: unknown };
    try {
      const onnx = String(b.onnx ?? '');
      const json = String(b.json ?? '') || `${onnx}.json`;
      if (!/\.onnx$/i.test(onnx) || !/\.json$/i.test(json)) return reply.code(400).send({ error: 'Pick the voice .onnx file (and its .onnx.json) in Files' });
      const name = piperName(String(b.name || onnx.split('/').pop()!.replace(/\.onnx$/i, '')));
      // Only the person's own files (an admin may use any); locked files stay locked.
      return installPiperVoice(name, ownPath(req.user! as FileUser, onnx), ownPath(req.user! as FileUser, json));
    } catch (err) {
      return fail(reply, err);
    }
  });

  /** The "not tested yet" switch for Piper training. */
  app.put('/api/voice/piper-training', { preHandler: requireAdmin, bodyLimit: 16 * 1024 }, async (req, reply) =>
    req.user!.scope ? reply.code(403).send({ error: 'Not with a limited API token' }) : savePiperTrainSettings((req.body ?? {}) as { enabled?: unknown }),
  );

  app.post('/api/voice/piper/train', { preHandler: requireAdmin, bodyLimit: 64 * 1024 }, async (req, reply) => {
    if (req.user!.scope) return reply.code(403).send({ error: 'Not with a limited API token' });
    if (!piperTrainSettings().enabled) return reply.code(403).send({ error: 'Piper training is not switched on (Lab → Voices → "Piper training (not tested yet)")' });
    const b = (req.body ?? {}) as { voice?: unknown; files?: unknown; base?: unknown; providerId?: unknown; device?: unknown; epochs?: unknown };
    const files = Array.isArray(b.files) ? b.files.map(String).slice(0, 50) : [];
    const bad = files.find((f) => !MEDIA.test(f));
    if (bad) return reply.code(400).send({ error: `${bad} is not an audio or video file (mp3, wav, m4a, flac, ogg, mp4, mkv, webm, mov)` });
    try {
      for (const f of files) ownPath(req.user! as FileUser, f);
      return startPiperTrain(
        req.user!.id,
        {
          voice: String(b.voice ?? ''),
          files,
          ...(typeof b.base === 'string' && { base: b.base }),
          ...(typeof b.providerId === 'string' && b.providerId && { providerId: b.providerId }),
          device: b.device === 'cpu' ? 'cpu' : 'gpu',
          ...(typeof b.epochs === 'number' && { epochs: b.epochs }),
        },
        piperTrainDepsFor(req.user!),
      );
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get('/api/voice/piper/train/:id', { preHandler: requireAdmin }, async (req, reply) => getPiperJob((req.params as { id: string }).id, req.user!.id) ?? reply.code(404).send({ error: 'Job not found' }));

  app.post('/api/voice/piper/train/:id/:action', { preHandler: requireAdmin }, async (req, reply) => {
    if (req.user!.scope) return reply.code(403).send({ error: 'Not with a limited API token' });
    const { id, action } = req.params as { id: string; action: string };
    const ok =
      action === 'pause' ? pausePiperJob(id, req.user!.id) : action === 'resume' ? resumePiperJob(id, req.user!.id, piperTrainDepsFor(req.user!)) : action === 'cancel' ? cancelPiperJob(id, req.user!.id) : undefined;
    if (ok === undefined) return reply.code(404).send({ error: 'Unknown action' });
    if (!ok) return reply.code(409).send({ error: `This job can't ${action} now` });
    return getPiperJob(id, req.user!.id);
  });
}
