import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { db } from '../db/index.js';
import { logError } from '../errors.js';
import { getRobot } from '../services/robots.js';
import { UnreadableAudio } from '../services/voice.js';
import { burstTranscribe, burstWorkerStatus, warmBurst } from '../services/voiceBurst.js';
import {
  cancelLearning,
  checkRecording,
  closeEnrolWindow,
  decodeRecording,
  deviceOf,
  embedFeats,
  enrolAccess,
  ENROL_MINUTES,
  finishLearning,
  forgetSpeaker,
  initVoiceId,
  isAdminLogin,
  lastChecks,
  listSpeakers,
  openEnrolWindow,
  pendingSamples,
  addSample,
  saveVoiceIdSettings,
  speakerName,
  voiceIdAvailable,
  VoiceIdError,
  voiceIdSettings,
  voiceIdStatus,
  withSpeaker,
} from '../services/voiceId.js';
import { deleteVoiceIdModel, ensureVoiceIdModel, voiceIdModelStatus } from '../services/voiceIdModel.js';
import { startSelfPrints, stopSelfPrints } from '../services/voiceIdSelf.js';
import { requireUser } from './auth.js';

/**
 * Voice ID (HiveBot S1-S4): learning, listing and forgetting voices, the check alone, the settings, and the quick
 * transcription for interrupting. Registered by voiceRoutes (it shares the audio body parser).
 *
 * Who may do what: settings, opening learning and forgetting need an admin's web login (never an API token). Adding
 * samples needs an admin login, or a robot token while learning is open for that robot, or the user's other API token
 * (the Windows app) while learning is open for the PC. A token can never forget a voice.
 */

const firstAdmin = () => (db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1").get() as { id: string } | undefined)?.id;

/** Voice ID is on: HiveBot's own voices are learned in the background and the quick model is loaded. */
function startBackground() {
  if (!voiceIdSettings().enabled || !voiceIdAvailable()) return;
  const admin = firstAdmin();
  if (admin) startSelfPrints(admin, embedFeats);
  warmBurst();
}

const adminLoginOnly = async (req: FastifyRequest, reply: FastifyReply) => {
  if (!isAdminLogin(req.user)) return reply.code(403).send({ error: 'Only an admin, logged in on the HiveMind page (not with an API token), can do this', code: 'admin_login_only' });
};

function sendError(reply: FastifyReply, err: unknown, userId: string) {
  if (err instanceof VoiceIdError) return reply.code(err.status).send({ error: err.message, code: err.code, ...err.detail });
  const problemId = logError({ source: 'voice', message: `Voice ID: ${(err as Error).message}`, userId });
  return reply.code(500).send({ error: (err as Error).message, problemId });
}

/** The person in the address, or a 400 (names are letters, digits, - and _; "owner" is the owner). */
function nameOf(req: FastifyRequest, reply: FastifyReply): string | undefined {
  const name = speakerName((req.params as { name: string }).name);
  if (!name) void reply.code(400).send({ error: 'A voice name is letters, digits, - and _ (the owner is "owner")', code: 'bad_name' });
  return name;
}

/** Speech to text's own errors, the same answers as /api/voice/transcribe. */
function sttError(reply: FastifyReply, err: unknown, userId: string) {
  const message = `Speech to text failed: ${(err as Error).message}`;
  const problemId = logError({ source: 'voice', message, userId });
  if (err instanceof UnreadableAudio || /Could not convert the recording|could not read the recording|not a WAV file/i.test((err as Error).message))
    return reply.code(422).send({ error: 'The server could not read this recording. Record it again, or use another recorder app (m4a, mp3, ogg, wav and webm work).', code: 'unreadable_audio', problemId });
  return reply.code(502).send({ error: message, problemId });
}

export function speakerRoutes(app: FastifyInstance, maxAudio: number) {
  initVoiceId();
  startBackground();
  const audioBody = (req: FastifyRequest, reply: FastifyReply) => {
    if (Buffer.isBuffer(req.body) && req.body.length >= 100) return req.body;
    void reply.code(415).send({ error: 'Send the recording as audio/* (raw bytes)' });
    return undefined;
  };

  // ---- settings (Settings → Voice → Who is talking) ----

  app.get('/api/settings/voice-id', { preHandler: requireUser }, async (req) => ({ ...voiceIdStatus(req.user!.id), burst: burstWorkerStatus() }));

  /** Body: {enabled?, threshold?, learn?}. Switching on downloads and checks the model, then loads it. */
  app.put('/api/settings/voice-id', { preHandler: [requireUser, adminLoginOnly] }, async (req, reply) => {
    const b = (req.body ?? {}) as { enabled?: unknown; threshold?: unknown; learn?: unknown };
    if (b.enabled === true && !voiceIdAvailable()) return reply.code(400).send({ error: 'This HiveMind can not run voice ID (it needs the Docker image, which has the model runtime)', code: 'not_available' });
    if (b.threshold !== undefined && !(typeof b.threshold === 'number' && Number.isFinite(b.threshold))) return reply.code(400).send({ error: 'threshold must be a number between 0.05 and 0.95' });
    const s = saveVoiceIdSettings(b);
    if (s.enabled) startBackground();
    else stopSelfPrints();
    return { ...voiceIdStatus(req.user!.id), burst: burstWorkerStatus() };
  });

  /** Try the model download again (after an error). */
  app.post('/api/settings/voice-id/model', { preHandler: [requireUser, adminLoginOnly] }, async () => {
    ensureVoiceIdModel().catch(() => {}); // the failure shows on the settings page
    return { started: true };
  });

  /** Delete what a failed download left. A model that works or is coming in stays. */
  app.delete('/api/settings/voice-id/model', { preHandler: [requireUser, adminLoginOnly] }, async (_req, reply) => {
    if (voiceIdModelStatus().state !== 'error') return reply.code(409).send({ error: 'Only what a failed download left can be deleted here' });
    deleteVoiceIdModel();
    return { ok: true };
  });

  // ---- learning windows for the robot and the Windows app ----

  /** Body: {robot: "<robot id>"} or {device: "pc"}. Learning stays open 10 minutes. */
  app.post('/api/voice/speakers/enrol/open', { preHandler: [requireUser, adminLoginOnly] }, async (req, reply) => {
    const b = (req.body ?? {}) as { robot?: unknown; device?: unknown };
    if (typeof b.robot === 'string' && b.robot) {
      try {
        getRobot(req.user!.id, b.robot);
      } catch {
        return reply.code(404).send({ error: 'No such robot' });
      }
      return { open: true, robot: b.robot, device: 'robot', minutes: ENROL_MINUTES, until: new Date(openEnrolWindow(req.user!.id, { robot: b.robot })).toISOString() };
    }
    if (b.device === 'pc') return { open: true, device: 'pc', minutes: ENROL_MINUTES, until: new Date(openEnrolWindow(req.user!.id, {})).toISOString() };
    return reply.code(400).send({ error: 'Send {robot: "<robot id>"} or {device: "pc"}' });
  });

  app.post('/api/voice/speakers/enrol/close', { preHandler: [requireUser, adminLoginOnly] }, async (req) => {
    const b = (req.body ?? {}) as { robot?: unknown };
    closeEnrolWindow(req.user!.id, typeof b.robot === 'string' && b.robot ? { robot: b.robot } : {});
    return { open: false };
  });

  // ---- voices ----

  /** The people and their devices (never a voiceprint), and learning in progress. */
  app.get('/api/voice/speakers', { preHandler: requireUser }, async (req) => ({ enabled: voiceIdSettings().enabled, speakers: listSpeakers(req.user!.id), pending: pendingSamples(req.user!.id) }));

  /** The last 20 checks: time, device, decision, score (no audio, no text). */
  app.get('/api/voice/speakers/history', { preHandler: requireUser }, async (req) => ({ checks: lastChecks(req.user!.id) }));

  /** Body: one recording (a sentence). Answers {speechSeconds, usable, reason?} and the progress for this device. */
  app.post('/api/voice/speakers/:name/samples', { preHandler: requireUser, bodyLimit: maxAudio }, async (req, reply) => {
    const name = nameOf(req, reply);
    if (!name) return;
    const access = enrolAccess(req.user!, (req.query as { device?: string } | undefined)?.device);
    if (!access.ok) return reply.code(access.status).send({ error: access.error, code: access.code });
    const audio = audioBody(req, reply);
    if (!audio) return;
    try {
      return await addSample(req.user!.id, name, access.device, audio);
    } catch (err) {
      return sendError(reply, err, req.user!.id);
    }
  });

  /** Makes the voiceprints from the samples (and deletes the samples). */
  app.post('/api/voice/speakers/:name/finish', { preHandler: requireUser }, async (req, reply) => {
    const name = nameOf(req, reply);
    if (!name) return;
    const access = enrolAccess(req.user!, (req.query as { device?: string } | undefined)?.device);
    if (!access.ok) return reply.code(access.status).send({ error: access.error, code: access.code });
    try {
      // An app finishes only its own device; an admin login everything that was recorded.
      const r = await finishLearning(req.user!.id, name, req.user!.tokenId ? [access.device] : undefined);
      if (req.user!.tokenId) closeEnrolWindow(req.user!.id, req.user!.scope?.robot ? { robot: req.user!.scope.robot } : {});
      return { ok: true, ...r };
    } catch (err) {
      return sendError(reply, err, req.user!.id);
    }
  });

  /** Stops learning: the samples are deleted. */
  app.post('/api/voice/speakers/:name/cancel', { preHandler: requireUser }, async (req, reply) => {
    const name = nameOf(req, reply);
    if (!name) return;
    const access = enrolAccess(req.user!, (req.query as { device?: string } | undefined)?.device);
    if (!access.ok) return reply.code(access.status).send({ error: access.error, code: access.code });
    return { ok: true, deleted: cancelLearning(req.user!.id, name, req.user!.tokenId ? access.device : undefined) };
  });

  /** Forgets a voice for real (voiceprints and samples). Only an admin's web login; a token never. */
  app.delete('/api/voice/speakers/:name', { preHandler: [requireUser, adminLoginOnly] }, async (req, reply) => {
    const name = nameOf(req, reply);
    if (!name) return;
    return { ok: true, deleted: forgetSpeaker(req.user!.id, name) };
  });

  /** Body: a recording. Answers only the speaker object (no transcription). */
  app.post('/api/voice/speakers/check', { preHandler: requireUser, bodyLimit: maxAudio }, async (req, reply) => {
    if (!voiceIdSettings().enabled) return reply.code(409).send({ error: 'Voice ID is off (Settings → Voice → Who is talking)', code: 'voice_id_off' });
    const audio = audioBody(req, reply);
    if (!audio) return;
    return checkRecording(req.user!.id, audio, deviceOf(req.user!, (req.query as { device?: string } | undefined)?.device));
  });

  // ---- S4: interrupting ----

  /** Body: 0.8-2 s of sound. Answers {text, speaker?} from the smallest Whisper model, kept loaded on the CPU. */
  app.post('/api/voice/burst', { preHandler: requireUser, bodyLimit: maxAudio }, async (req, reply) => {
    const audio = audioBody(req, reply);
    if (!audio) return;
    const q = (req.query ?? {}) as { lang?: string; device?: string };
    const user = req.user!;
    let decoded: { wav: Buffer; samples: Float32Array };
    try {
      decoded = await decodeRecording(audio);
    } catch (err) {
      return sttError(reply, new UnreadableAudio((err as Error).message), user.id);
    }
    try {
      const r = await withSpeaker(user.id, deviceOf(user, q.device), decoded.wav, 'audio/wav', (wav) => burstTranscribe(wav, decoded.samples, user.id, q.lang));
      if (!r.text) return reply.code(422).send({ error: 'No speech heard in the recording', code: 'no_speech' });
      return r;
    } catch (err) {
      return sttError(reply, err, user.id);
    }
  });
}
