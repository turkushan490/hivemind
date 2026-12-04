import type { Skill } from '@hivemind/shared';
import { CHAT_PRESETS, chatPreset } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

/** Skill maker: draft + test without persisting, save only on explicit confirm; plus the preset registry. */

let app: FastifyInstance;
let maker: typeof import('../src/services/skillMaker.js');

const DRAFT_NAME = 'weekly-report';
const skillNames = async () => ((await app.inject({ method: 'GET', url: '/api/skills', headers: bearer() })).json() as Skill[]).map((s) => s.name);

beforeAll(async () => {
  ({ app } = await testApp('skillmaker'));
  maker = await import('../src/services/skillMaker.js');
  // Offline stub: the draft call (json) returns a skill, the test call returns a plain answer.
  maker.setSkillModelCall(async (_user, _messages, opts) => {
    if (opts.json) {
      return JSON.stringify({
        name: DRAFT_NAME,
        description: 'Turns raw notes into a weekly status report.',
        body: 'Read the notes and write a short weekly report with Done / Next / Blockers sections.',
        examples: ['Make a weekly report from these notes: shipped login, fixing search.'],
      });
    }
    return 'Done: shipped login.\nNext: fix search.\nBlockers: none.';
  });
});
afterAll(async () => {
  maker.resetSkillModelCall();
  await app.close();
});

describe('preset registry', () => {
  it('has all six presets with the required fields', () => {
    expect(CHAT_PRESETS).toHaveLength(6);
    expect(CHAT_PRESETS.map((p) => p.id).sort()).toEqual(['agent', 'builder', 'chat', 'picturePrompt', 'prompt', 'skillMaker'].sort());
    for (const p of CHAT_PRESETS) {
      expect(p.label).toBeTruthy();
      expect(p.description).toBeTruthy();
      expect(['locked', 'unlocked']).toContain(p.defaultLock);
      expect(p.hint).toBeTruthy();
    }
    expect(chatPreset('skillMaker')?.label).toBe('Skill maker');
  });

  it('is served by GET /api/chat/presets', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/chat/presets', headers: bearer() });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { id: string }[]).map((p) => p.id)).toContain('skillMaker');
  });
});

describe('skill maker: draft → test → save', () => {
  it('drafts and tests a skill WITHOUT persisting it', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/chat/skill-maker/draft', headers: bearer(), payload: { goal: 'help me write a weekly status report' } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { draft: { name: string; skillMd: string }; test: { ok: boolean; output: string }; saved: boolean };
    expect(body.draft.name).toBe(DRAFT_NAME);
    expect(body.draft.skillMd).toContain('name: weekly-report');
    expect(body.test.ok).toBe(true);
    expect(body.test.output).toContain('Done');
    expect(body.saved).toBe(false);
    // Nothing persisted by drafting.
    expect(await skillNames()).not.toContain(DRAFT_NAME);
  });

  it('refuses to save without an explicit confirm, and persists nothing', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/chat/skill-maker/save', headers: bearer(), payload: { name: DRAFT_NAME, body: 'x' } });
    expect(res.statusCode).toBe(400);
    expect(await skillNames()).not.toContain(DRAFT_NAME);
  });

  it('persists the skill only once the user confirms', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/chat/skill-maker/save',
      headers: bearer(),
      payload: { confirm: true, name: DRAFT_NAME, description: 'Weekly report', body: 'Write a weekly report.' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { skill: Skill; saved: boolean };
    expect(body.saved).toBe(true);
    expect(body.skill.name).toBe(DRAFT_NAME);
    expect(await skillNames()).toContain(DRAFT_NAME);
  });
});
