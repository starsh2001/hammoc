/**
 * RU-15.1 v2 verify13 신규-A regressions: a runner refusal the server writes
 * itself reaches the person in the request's language, without the English
 * sentence, instance ids or project slugs the hub and the runner write for the
 * log and the MCP tools. The client shows the server's `message` as-is in its
 * toasts. Runs the real i18n middleware against the real server locales; the
 * hub is mocked (it rejects with the real error classes) so the controller's
 * wording is what is under test.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { SUPPORTED_LANGUAGES } from '@hammoc/shared';

const hub = vi.hoisted(() => ({
  resolveLaunchRunLevel: vi.fn(async (_slug: string, requested?: string) => requested ?? 'auto'),
  create: vi.fn(),
  pause: vi.fn(),
  resumeDetailed: vi.fn(),
  deleteInstance: vi.fn(),
  releaseSession: vi.fn(),
  releaseRestoreFailureLocks: vi.fn(),
}));

vi.mock('../../services/scriptRunnerHubService.js', async () => {
  const actual = await vi.importActual<typeof import('../../services/scriptRunnerHubService.js')>(
    '../../services/scriptRunnerHubService.js',
  );
  return { HUB_ERRORS: actual.HUB_ERRORS, HubError: actual.HubError, scriptRunnerHub: hub };
});
vi.mock('../../services/preferencesService.js', () => ({
  preferencesService: { readPreferences: vi.fn().mockResolvedValue({ language: null }) },
}));

import scriptRunnerRoutes from '../scriptRunner.js';
import { i18nMiddleware, invalidateI18nCache } from '../../middleware/i18n.js';
import { HUB_ERRORS, HubError } from '../../services/scriptRunnerHubService.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from '../../services/scriptRunner/errors.js';

const BASE = '/api/projects/proj/runner';
const ID = '11111111-2222-3333-4444-555555555555';
const SLUG = '-root-Zb5bmad-long-project-slug';
const LOCALES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'locales');

type Runner = { error: Record<string, unknown>; state: Record<string, string> };
function runnerLocale(lang: string): Runner {
  return JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, lang, 'server.json'), 'utf-8')).runner;
}
/** Every leaf key under an object, dotted. */
function leafKeys(o: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(o).flatMap(([k, v]) =>
    v !== null && typeof v === 'object' ? leafKeys(v as Record<string, unknown>, `${prefix}${k}.`) : [`${prefix}${k}`],
  );
}

const ko = runnerLocale('ko');
const koRefusal = ko.error.refusal as Record<string, string>;
const koArgs = ko.error.args as Record<string, string>;

describe('scriptRunnerController — RU-15.1 v2 verify13 신규-A localized refusals', () => {
  let app: express.Application;

  beforeEach(() => {
    vi.clearAllMocks();
    invalidateI18nCache();
    app = express();
    app.use(express.json());
    app.use(i18nMiddleware);
    app.use('/api/projects', scriptRunnerRoutes);
  });

  it('every supported language carries the same non-empty runner error and state keys', () => {
    const en = runnerLocale('en');
    const errorKeys = leafKeys(en.error).sort();
    const stateKeys = Object.keys(en.state).sort();
    expect(stateKeys).toEqual(['aborted', 'awaiting-children', 'completed', 'created', 'error-paused', 'paused', 'running']);
    for (const lang of SUPPORTED_LANGUAGES) {
      const table = runnerLocale(lang);
      expect(leafKeys(table.error).sort(), lang).toEqual(errorKeys);
      expect(Object.keys(table.state).sort(), lang).toEqual(stateKeys);
      for (const key of errorKeys) {
        const value = key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], table.error);
        expect(value, `${lang}.${key}`).toMatch(/\S/);
      }
    }
  });

  it('a release of a restore failure that is already gone → 409, the reason in Korean, no id, slug or English', async () => {
    hub.releaseRestoreFailureLocks.mockImplementationOnce(() => {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        `instance ${ID} is not a current restore failure of project ${SLUG} — nothing to release`,
        { reason: 'not-restore-failure' },
      );
    });
    const res = await request(app).post(`${BASE}/restore-failures/${ID}/release`).set('Accept-Language', 'ko');
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({ code: SCRIPT_RUNNER_ERRORS.INVALID_STATE, message: koRefusal.notRestoreFailure });
    expect(res.body.error.message).not.toContain(ID);
    expect(res.body.error.message).not.toContain(SLUG);
    expect(res.body.error.message).not.toMatch(/nothing to release/);
  });

  it('a pause in an ended state names the state in the request language', async () => {
    hub.pause.mockRejectedValueOnce(
      new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.INVALID_STATE, 'pause() in state completed', {
        reason: 'not-pausable',
        state: 'completed',
      }),
    );
    const res = await request(app).post(`${BASE}/instances/${ID}/pause`).set('Accept-Language', 'ko');
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe(koRefusal.notPausable.replace('{{state}}', ko.state.completed));
    expect(res.body.error.message).not.toMatch(/pause\(\)|completed/);

    // Every other supported language words it in its own table (6-language wiring).
    for (const lang of SUPPORTED_LANGUAGES) {
      const table = runnerLocale(lang);
      hub.pause.mockRejectedValueOnce(
        new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.INVALID_STATE, 'pause() in state error-paused', {
          reason: 'not-pausable',
          state: 'error-paused',
        }),
      );
      const each = await request(app).post(`${BASE}/instances/${ID}/pause`).set('Accept-Language', lang);
      expect(each.body.error.message, lang).toBe(
        (table.error.refusal as Record<string, string>).notPausable.replace('{{state}}', table.state['error-paused']),
      );
    }
  });

  it('each person-reachable refusal reason gets its own wording, never the internal sentence', async () => {
    const cases: Array<[string, 'resumeDetailed' | 'releaseSession' | 'deleteInstance', () => Promise<request.Response>, ScriptRunnerError, string]> = [
      [
        'resume',
        'resumeDetailed',
        () => request(app).post(`${BASE}/instances/${ID}/resume`).set('Accept-Language', 'ko').send({}),
        new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.INVALID_STATE, 'resume() in state running', { reason: 'not-resumable', state: 'running' }),
        koRefusal.notResumable.replace('{{state}}', ko.state.running),
      ],
      [
        'edited resume',
        'resumeDetailed',
        () => request(app).post(`${BASE}/instances/${ID}/resume`).set('Accept-Language', 'ko').send({ source: 'return 1;' }),
        new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.INVALID_STATE,
          'an edited resume needs a paused or error-paused instance (state running)',
          { reason: 'edited-resume-not-stopped', state: 'running' },
        ),
        koRefusal.editedResumeNotStopped.replace('{{state}}', ko.state.running),
      ],
      [
        'release session',
        'releaseSession',
        () => request(app).post(`${BASE}/instances/${ID}/release-session`).set('Accept-Language', 'ko').send({ sessionId: 's-1' }),
        new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.INVALID_STATE, `session s-1 is not held by the tree of instance ${ID}`, {
          reason: 'session-not-held',
        }),
        koRefusal.sessionNotHeld,
      ],
      [
        'delete',
        'deleteInstance',
        () => request(app).delete(`${BASE}/instances/${ID}`).set('Accept-Language', 'ko'),
        new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.INVALID_STATE,
          `${ID} cannot be deleted until it and all its children have ended and hold no session`,
          { reason: 'tree-not-ended' },
        ),
        koRefusal.treeNotEnded,
      ],
      [
        'delete a child',
        'deleteInstance',
        () => request(app).delete(`${BASE}/instances/${ID}`).set('Accept-Language', 'ko'),
        new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.INVALID_STATE, `${ID} is a child instance — delete its root r-1 instead`, {
          reason: 'child-not-deletable',
        }),
        koRefusal.childNotDeletable,
      ],
    ];
    for (const [name, fn, send, error, expected] of cases) {
      hub[fn].mockRejectedValueOnce(error);
      const res = await send();
      expect(res.status, name).toBe(409);
      expect(res.body.error, name).toEqual({ code: SCRIPT_RUNNER_ERRORS.INVALID_STATE, message: expected });
      expect(res.body.error.message, name).not.toContain(ID);
    }
  });

  it('a refusal without a known reason gets the generic line, not the internal sentence', async () => {
    hub.pause.mockRejectedValueOnce(new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.INVALID_STATE, `illegal instance transition running → created (${ID})`));
    const res = await request(app).post(`${BASE}/instances/${ID}/pause`).set('Accept-Language', 'ko');
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({ code: SCRIPT_RUNNER_ERRORS.INVALID_STATE, message: ko.error.invalidState });
    expect(ko.error.invalidState).not.toMatch(/\{\{/);
  });

  it('a missing argument names the parameter in the request language; a bad body drops the zod sentence', async () => {
    hub.create.mockRejectedValueOnce(
      new HubError(HUB_ERRORS.INVALID_ARGS, 'missing required parameter "story"', { reason: 'missing-parameter', name: 'story' }),
    );
    const res = await request(app).post(`${BASE}/instances`).set('Accept-Language', 'ko').send({ scriptName: 'greet', args: {} });
    expect(res.status).toBe(400);
    expect(res.body.error).toEqual({ code: HUB_ERRORS.INVALID_ARGS, message: koArgs.missingParameter.replace('{{name}}', 'story') });
    expect(res.body.error.message).not.toMatch(/missing required/);

    const bad = await request(app).post(`${BASE}/instances`).set('Accept-Language', 'ko').send({ source: 3 });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toEqual({ code: 'INVALID_REQUEST', message: ko.error.invalidRequest });
  });

  it('the conversation-held and stop-changed hub refusals get their own wording, not the arguments prefix', async () => {
    hub.create.mockRejectedValueOnce(new HubError(HUB_ERRORS.CHILD_PROJECT_MISMATCH, `held by a run of project ${SLUG}`));
    const mismatch = await request(app).post(`${BASE}/instances`).set('Accept-Language', 'ko').send({ source: 'return 1;' });
    expect(mismatch.body.error).toEqual({ code: HUB_ERRORS.CHILD_PROJECT_MISMATCH, message: ko.error.childProjectMismatch });

    hub.resumeDetailed.mockRejectedValueOnce(new HubError(HUB_ERRORS.STOP_CHANGED, `instance ${ID} is no longer in the stop`));
    const changed = await request(app).post(`${BASE}/instances/${ID}/resume`).set('Accept-Language', 'ko').send({});
    expect(changed.body.error).toEqual({ code: HUB_ERRORS.STOP_CHANGED, message: ko.error.stopChanged });
  });

  it('an isolation-unavailable refusal keeps its diagnostic text (unchanged)', async () => {
    hub.create.mockRejectedValueOnce(new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.ISOLATION_UNAVAILABLE, 'isolated-vm failed to load'));
    const res = await request(app).post(`${BASE}/instances`).set('Accept-Language', 'ko').send({ source: 'return 1;' });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe(
      (ko.error.isolationUnavailable as string).replace('{{detail}}', 'isolated-vm failed to load'),
    );
  });
});
