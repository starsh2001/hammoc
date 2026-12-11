/**
 * representative routes tests (Story 60.1)
 *
 * POST /api/representative/open answers the residence's slug/path, its latest
 * conversation and whether this call created it; a failure uses the shared
 * error shape. Authentication is the app-wide middleware (the route is not in
 * its public list).
 *
 * Story 60.5: GET /summary answers the row summary. Story 63.2 retired POST
 * /seen (404 now) and added the Hami news routes: the list, one item's
 * preview, and reading items (checked request shapes).
 *
 * BS-47: with the assistant turned off, /open refuses before touching the residence.
 *
 * Story 63.5: POST /conversations starts a background Hami conversation — the residence
 * ensured first, then a person's turn under the residence's resolved run settings.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';

const mockOpen = vi.fn();
const mockEnsureResidence = vi.fn();
vi.mock('../../services/representativeService.js', () => ({
  representativeService: {
    open: (...args: unknown[]) => mockOpen(...args),
    ensureResidence: (...args: unknown[]) => mockEnsureResidence(...args),
  },
}));

const mockSpawn = vi.fn();
vi.mock('../../handlers/websocket.js', () => ({
  spawnSessionTurn: (...args: unknown[]) => mockSpawn(...args),
}));

const mockProvider = vi.fn();
const mockPermission = vi.fn();
const mockClaudeDefaults = vi.fn();
const mockCodexDefaults = vi.fn();
vi.mock('../../services/projectService.js', () => ({
  projectService: {
    getEffectiveProvider: (...args: unknown[]) => mockProvider(...args),
    getEffectivePermissionMode: (...args: unknown[]) => mockPermission(...args),
    getEffectiveClaudeDefaults: (...args: unknown[]) => mockClaudeDefaults(...args),
    getEffectiveCodexDefaults: (...args: unknown[]) => mockCodexDefaults(...args),
  },
}));

const mockSummary = vi.fn();
vi.mock('../../services/representativeSummaryService.js', () => ({
  getRepresentativeSummary: (...args: unknown[]) => mockSummary(...args),
}));

const mockNewsList = vi.fn();
const mockNewsPreview = vi.fn();
const mockNewsRead = vi.fn();
vi.mock('../../services/representativeNewsService.js', () => ({
  representativeNewsService: {
    list: (...args: unknown[]) => mockNewsList(...args),
    preview: (...args: unknown[]) => mockNewsPreview(...args),
    markRead: (...args: unknown[]) => mockNewsRead(...args),
  },
}));

const mockReadPreferences = vi.fn();
vi.mock('../../services/preferencesService.js', () => ({
  preferencesService: { readPreferences: (...args: unknown[]) => mockReadPreferences(...args) },
}));

import representativeRoutes from '../representative.js';
import { authMiddlewareWithExclusions } from '../../middleware/auth.js';

function makeApp(withAuth = false) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.t = ((key: string) => key) as never;
    next();
  });
  if (withAuth) {
    app.use((req, _res, next) => {
      (req as unknown as { session: Record<string, unknown> }).session = {};
      next();
    });
    app.use(authMiddlewareWithExclusions);
  }
  app.use('/api/representative', representativeRoutes);
  return app;
}

describe('POST /api/representative/open', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockReadPreferences.mockResolvedValue({});
  });

  it('BS-47: refuses while the assistant is turned off — the residence is never touched', async () => {
    mockReadPreferences.mockResolvedValue({ assistantEnabled: false });

    const res = await request(makeApp()).post('/api/representative/open');

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      error: { code: 'REPRESENTATIVE_DISABLED', message: 'representative.error.disabled' },
    });
    expect(mockOpen).not.toHaveBeenCalled();
  });

  it('returns the residence and its latest conversation', async () => {
    const body = { projectSlug: 'res', projectPath: '/h/.hammoc/representative', latestSessionId: 's1', created: false };
    mockOpen.mockResolvedValue(body);

    const res = await request(makeApp()).post('/api/representative/open');

    expect(res.status).toBe(200);
    expect(res.body).toEqual(body);
  });

  it('answers a creation failure with the shared error shape', async () => {
    mockOpen.mockRejectedValue(Object.assign(new Error('relocating'), { code: 'PROJECT_RELOCATING' }));

    const res = await request(makeApp()).post('/api/representative/open');

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: { code: 'REPRESENTATIVE_OPEN_FAILED', message: 'representative.error.openFailed' },
    });
  });

  it('requires authentication', async () => {
    const res = await request(makeApp(true)).post('/api/representative/open');

    expect(res.status).toBe(401);
    expect(mockOpen).not.toHaveBeenCalled();
  });
});

describe('Story 60.5 — GET /api/representative/summary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('answers the summary', async () => {
    const body = { decisions: 1, inProgress: 0, unread: 0, latest: { kind: 'decision', projectSlug: 'p', title: 'fix', at: 1 } };
    mockSummary.mockResolvedValue(body);

    const res = await request(makeApp()).get('/api/representative/summary');

    expect(res.status).toBe(200);
    expect(res.body).toEqual(body);
  });

  it('answers a failure with the shared error shape', async () => {
    mockSummary.mockRejectedValue(new Error('boom'));

    const res = await request(makeApp()).get('/api/representative/summary');

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: { code: 'REPRESENTATIVE_SUMMARY_FAILED', message: 'representative.error.summaryFailed' },
    });
  });

  it('requires authentication', async () => {
    const res = await request(makeApp(true)).get('/api/representative/summary');

    expect(res.status).toBe(401);
    expect(mockSummary).not.toHaveBeenCalled();
  });
});

describe('Story 63.2 — the retired POST /api/representative/seen', () => {
  it('is gone (404)', async () => {
    const res = await request(makeApp()).post('/api/representative/seen');
    expect(res.status).toBe(404);
  });
});

describe('Story 63.2 — Hami news routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('GET /news answers the list with its asOf', async () => {
    const body = { items: [{ id: 'c|p|s', kind: 'conversation', projectSlug: 'p', at: 5, sessionId: 's', outcome: 'success' }], omitted: 0, asOf: 9 };
    mockNewsList.mockResolvedValue(body);

    const res = await request(makeApp()).get('/api/representative/news');

    expect(res.status).toBe(200);
    expect(res.body).toEqual(body);
  });

  it('GET /news answers a failure with the shared error shape', async () => {
    mockNewsList.mockRejectedValue(new Error('boom'));

    const res = await request(makeApp()).get('/api/representative/news');

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: 'REPRESENTATIVE_NEWS_FAILED', message: 'representative.error.newsFailed' } });
  });

  it('GET /news/preview needs an id, answers the preview, 404 for an item that is gone', async () => {
    expect((await request(makeApp()).get('/api/representative/news/preview')).status).toBe(400);
    expect(mockNewsPreview).not.toHaveBeenCalled();

    mockNewsPreview.mockResolvedValueOnce({ id: 'x', text: 'done', truncated: false });
    const ok = await request(makeApp()).get('/api/representative/news/preview').query({ id: 'x' });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ id: 'x', text: 'done', truncated: false });
    expect(mockNewsPreview).toHaveBeenCalledWith('x');

    mockNewsPreview.mockResolvedValueOnce(null);
    const gone = await request(makeApp()).get('/api/representative/news/preview').query({ id: 'y' });
    expect(gone.status).toBe(404);
    expect(gone.body).toEqual({ error: { code: 'REPRESENTATIVE_NEWS_NOT_FOUND', message: 'representative.error.newsNotFound' } });
  });

  it('POST /news/read takes items with the time seen, or all up to a list asOf', async () => {
    mockNewsRead.mockResolvedValue({ read: ['a'], refused: ['b'] });

    const items = await request(makeApp()).post('/api/representative/news/read').send({ items: [{ id: 'a', at: 1 }, { id: 'b', at: 2 }] });
    expect(items.status).toBe(200);
    expect(items.body).toEqual({ read: ['a'], refused: ['b'] });
    expect(mockNewsRead).toHaveBeenLastCalledWith({ items: [{ id: 'a', at: 1 }, { id: 'b', at: 2 }] });

    const all = await request(makeApp()).post('/api/representative/news/read').send({ all: true, upTo: 99 });
    expect(all.status).toBe(200);
    expect(mockNewsRead).toHaveBeenLastCalledWith({ all: true, upTo: 99 });
  });

  it('POST /news/read refuses malformed bodies before reading anything', async () => {
    for (const body of [{}, { items: [] }, { items: [{ id: 'a' }] }, { all: true }, { all: false, upTo: 1 }, { items: [{ id: 'a', at: 1 }], all: true, upTo: 1 }, { items: [{ id: 'a', at: 'x' }] }]) {
      const res = await request(makeApp()).post('/api/representative/news/read').send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe('INVALID_REQUEST');
    }
    expect(mockNewsRead).not.toHaveBeenCalled();
  });

  it('POST /news/read answers a failure with the shared error shape', async () => {
    mockNewsRead.mockRejectedValue(new Error('EACCES'));

    const res = await request(makeApp()).post('/api/representative/news/read').send({ all: true, upTo: 1 });

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: 'REPRESENTATIVE_NEWS_READ_FAILED', message: 'representative.error.newsReadFailed' } });
  });

  it('every news route requires authentication', async () => {
    expect((await request(makeApp(true)).get('/api/representative/news')).status).toBe(401);
    expect((await request(makeApp(true)).get('/api/representative/news/preview').query({ id: 'x' })).status).toBe(401);
    expect((await request(makeApp(true)).post('/api/representative/news/read').send({ all: true, upTo: 1 })).status).toBe(401);
    expect(mockNewsList).not.toHaveBeenCalled();
    expect(mockNewsPreview).not.toHaveBeenCalled();
    expect(mockNewsRead).not.toHaveBeenCalled();
  });
});

describe('Story 63.5 — POST /api/representative/conversations', () => {
  const residence = { projectSlug: 'res', projectPath: '/h/.hammoc/representative', created: false };

  beforeEach(() => {
    vi.clearAllMocks();
    mockReadPreferences.mockResolvedValue({});
    mockEnsureResidence.mockResolvedValue(residence);
    mockProvider.mockResolvedValue('claude');
    mockPermission.mockResolvedValue('auto');
    mockClaudeDefaults.mockResolvedValue({ model: 'opus', effort: 'high' });
    mockCodexDefaults.mockResolvedValue({ model: 'gpt-5', approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' });
    mockSpawn.mockResolvedValue({ ok: true, sessionId: 'new-1' });
  });

  const post = (body: unknown) => request(makeApp()).post('/api/representative/conversations').send(body as object);

  it('refuses while the assistant is turned off — nothing is created or started', async () => {
    mockReadPreferences.mockResolvedValue({ assistantEnabled: false });
    const res = await post({ content: 'hello' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('REPRESENTATIVE_DISABLED');
    expect(mockEnsureResidence).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('refuses a blank, missing or malformed message', async () => {
    for (const body of [{ content: '' }, { content: '  \n\t ' }, {}, { content: 3 }, { content: 'x', extra: 1 }]) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_REQUEST');
    }
    expect(mockEnsureResidence).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('ensures the residence, then starts a person-sent Claude turn there with the resolved settings', async () => {
    const res = await post({ content: 'look at @p' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ projectSlug: 'res', sessionId: 'new-1', created: false });
    expect(mockEnsureResidence.mock.invocationCallOrder[0]).toBeLessThan(mockProvider.mock.invocationCallOrder[0]);
    expect(mockProvider).toHaveBeenCalledWith(residence.projectPath);
    expect(mockSpawn).toHaveBeenCalledWith({
      prompt: 'look at @p',
      workingDirectory: residence.projectPath,
      projectSlug: 'res',
      provider: 'claude',
      permissionMode: 'auto',
      model: 'opus',
      effort: 'high',
      lang: 'en',
      personTurn: true,
      forkIdTimeoutMs: Number.POSITIVE_INFINITY,
    });
    expect(mockCodexDefaults).not.toHaveBeenCalled();
  });

  it('a Codex residence carries the Codex defaults (no Claude model or mode)', async () => {
    mockProvider.mockResolvedValue('codex');
    await post({ content: 'hi' });
    expect(mockSpawn).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'codex',
      permissionMode: 'default',
      codexDefaults: { model: 'gpt-5', approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' },
      personTurn: true,
    }));
    expect(mockSpawn.mock.calls[0][0]).not.toHaveProperty('model');
    expect(mockClaudeDefaults).not.toHaveBeenCalled();
  });

  it('answers created: true when this request made the residence', async () => {
    mockEnsureResidence.mockResolvedValue({ ...residence, created: true });
    const res = await post({ content: 'hi' });
    expect(res.body.created).toBe(true);
  });

  it('a moving project → 409, an engine that did not start → 502, a thrown failure → 500', async () => {
    mockSpawn.mockResolvedValueOnce({ ok: false, kind: 'relocating' });
    let res = await post({ content: 'hi' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PROJECT_RELOCATING');

    mockSpawn.mockResolvedValueOnce({ ok: false, kind: 'engine-error', message: 'boom' });
    res = await post({ content: 'hi' });
    expect(res.status).toBe(502);
    expect(res.body.error).toEqual({ code: 'REPRESENTATIVE_START_FAILED', message: 'representative.error.startFailed' });

    mockSpawn.mockResolvedValueOnce({ ok: false, kind: 'id-timeout' });
    expect((await post({ content: 'hi' })).status).toBe(502);

    mockEnsureResidence.mockRejectedValueOnce(new Error('disk'));
    res = await post({ content: 'hi' });
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('REPRESENTATIVE_START_FAILED');
  });

  it('SR-B v2 #12: a slow Codex start is waited out, and a message the fallback moved answers with that conversation', async () => {
    // A Codex start past the 30 s id wait used to answer 502 while its turn ran on, and a turn
    // that failed before its id answered 502 while the fallback had already moved the message —
    // either way the person sent it again and Hami had two conversations.
    mockProvider.mockResolvedValue('codex');
    await post({ content: 'hi' });
    expect(mockSpawn).toHaveBeenCalledWith(expect.objectContaining({ forkIdTimeoutMs: Number.POSITIVE_INFINITY }));

    mockSpawn.mockResolvedValueOnce({ ok: false, kind: 'engine-error', message: 'limit', movedTo: 'claude-new' });
    const res = await post({ content: 'hi' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ projectSlug: 'res', sessionId: 'claude-new', created: false });
  });

  it('requires authentication', async () => {
    const res = await request(makeApp(true)).post('/api/representative/conversations').send({ content: 'hi' });
    expect(res.status).toBe(401);
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});
