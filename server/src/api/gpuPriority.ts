// R188: who gets the graphics card — the last 20 decisions with the reason (Settings → Chat and Activity), and the
// start-up wiring of services/gpuPriority.ts (settings source, the server log line, "Paused …" when a conversation
// goes ahead of a background job's next step).
import type { FastifyInstance } from 'fastify';
import { requireUser } from './auth.js';
import { isFullAdmin } from '../events/runs.js';
import { onQueueJump } from '../engine/run.js';
import { gpuPriorityFromSettings } from '../agent/chatModelSettings.js';
import { CLASS_PRIORITY, activeTalk, setVoiceRelease, gpuDecisions, gpuPrioritySettings, noteDecision, pausedNote, setGpuDecisionSink, setGpuPrioritySource } from '../services/gpuPriority.js';

let started = false;

/** Wires the GPU priority to the settings, the server log and the GPU queue (once). */
export function startGpuPriority() {
  if (started) return;
  started = true;
  setGpuPrioritySource(gpuPriorityFromSettings);
  // R188b: the voice engine (Whisper / speech) is conversation while talking and gives its memory back when idle.
  setVoiceRelease(async (bytes) => (await import('../services/voiceTraining.js')).releaseVoiceGpu(bytes));
  // R219: a move, unload or pause is normal work (a notice); a text that says something failed stays a problem.
  setGpuDecisionSink((text) => void import('../errors.js').then(({ logError }) => logError({ source: 'provider', level: /fail|could not|error/i.test(text) ? 'problem' : 'notice', message: `GPU priority: ${text}` })).catch(() => {}));
  onQueueJump((went, held) => {
    // Only a conversation going ahead is worth a line; other priority order is the normal queue.
    if (went.priority > CLASS_PRIORITY.conversation) return;
    noteDecision(pausedNote(held.label ? `"${held.label}"` : 'a background job', activeTalk() ?? went.label ?? 'a conversation'));
  });
}

export function gpuPriorityRoutes(app: FastifyInstance) {
  // Decisions name models and job labels only (no chat text); a full admin sees them, others the settings only.
  app.get('/api/gpu/priority', { preHandler: requireUser }, async (req) => ({
    settings: gpuPrioritySettings(),
    talking: !!activeTalk(),
    decisions: isFullAdmin(req.user!) ? gpuDecisions() : [],
  }));
}
