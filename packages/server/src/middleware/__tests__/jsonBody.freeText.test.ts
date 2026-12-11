/**
 * RU-09.1.2 v2 verify2 #29, new-B, new-C: routes carrying user-written free text (prompt
 * history and draft, board issue description, prompt reservation, Hami conversation, runner
 * script source, MCP tool call) had no parser of their own, so the app-wide 100KB default
 * refused them with Express's HTML 413 before any handler ran. They now size their own body
 * (`freeTextJsonParser`, 5MB), and a body over any limit answers JSON naming the limit.
 *
 * The real route files are mounted behind the real global parser; only the handlers are stubs.
 */
import { describe, it, expect, vi } from 'vitest';
import express, { type Request, type Response } from 'express';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { echo, stubController, writePromptHistory } = vi.hoisted(() => {
  const echo = (req: { body?: unknown }, res: { json: (v: unknown) => void }) =>
    res.json({ size: JSON.stringify(req.body ?? null).length });
  const stubController = () => new Proxy({}, { get: () => echo });
  return { echo, stubController, writePromptHistory: vi.fn(async () => {}) };
});

vi.mock('../../controllers/sessionController.js', () => ({ sessionController: stubController() }));
vi.mock('../../controllers/backgroundTaskController.js', () => ({ backgroundTaskController: stubController() }));
vi.mock('../../services/projectService.js', () => ({
  projectService: { writePromptHistoryBySlug: writePromptHistory, readPromptHistoryBySlug: vi.fn() },
}));
vi.mock('../../controllers/boardController.js', () => ({
  boardController: stubController(),
  attachmentUpload: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('../../controllers/promptScheduleController.js', () => ({ promptScheduleController: stubController() }));
vi.mock('../../controllers/representativeController.js', () => ({ representativeController: stubController() }));
vi.mock('../../controllers/scriptRunnerController.js', () => ({ scriptRunnerController: stubController() }));

import { freeTextJsonParser, globalJsonParser, payloadTooLargeHandler } from '../jsonBody.js';
import sessionsRoutes from '../../routes/sessions.js';
import boardRoutes from '../../routes/board.js';
import promptScheduleRoutes from '../../routes/promptSchedule.js';
import representativeRoutes from '../../routes/representative.js';
import scriptRunnerRoutes from '../../routes/scriptRunner.js';

const SERVER_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p: string[]) => readFileSync(path.join(SERVER_SRC, ...p), 'utf-8');

/** app.ts's order: global parser, the routers, the MCP mount, then the 413 handler last. */
function makeApp() {
  const app = express();
  app.use(globalJsonParser);
  app.post('/mcp', freeTextJsonParser, (req: Request, res: Response) => echo(req, res));
  app.use('/api/projects', sessionsRoutes);
  app.use('/api/projects', boardRoutes);
  app.use('/api/projects', scriptRunnerRoutes);
  app.use('/api/prompt-schedules', promptScheduleRoutes);
  app.use('/api/representative', representativeRoutes);
  app.post('/api/other', (req: Request, res: Response) => echo(req, res));
  app.use(payloadTooLargeHandler);
  return app;
}

const text = (kb: number) => 'x'.repeat(kb * 1024);

describe('free-text routes size their own JSON body', () => {
  it('prompt history + draft over 100KB is saved (#29)', async () => {
    writePromptHistory.mockClear();
    const body = { history: ['hi', text(150)], draft: '가'.repeat(40_000) };
    const res = await request(makeApp()).put('/api/projects/p1/sessions/s1/prompt-history').send(body);
    expect(res.status).toBe(200);
    expect(writePromptHistory).toHaveBeenCalledWith('p1', 's1', body);
  });

  it('every other free-text route takes a 150KB body to its handler (new-B, new-C)', async () => {
    const app = makeApp();
    for (const [method, url, body] of [
      ['post', '/api/projects/p1/board/issues', { title: 't', description: text(150) }],
      ['patch', '/api/projects/p1/board/issues/ISSUE-1', { description: text(150) }],
      ['post', '/api/prompt-schedules', { prompt: text(150) }],
      ['post', '/api/representative/conversations', { content: text(150) }],
      ['post', '/api/projects/p1/runner/scripts', { name: 'a', source: text(150) }],
      ['put', '/api/projects/p1/runner/scripts/a', { source: text(150) }],
      ['post', '/api/projects/p1/runner/instances', { source: text(150) }],
      ['post', '/api/projects/p1/runner/dry-run', { source: text(150) }],
      ['post', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { arguments: { content: text(100) } } }],
    ] as const) {
      const res = await request(app)[method](url).send(body);
      expect(res.status, url).toBe(200);
      expect(res.body.size, url).toBeGreaterThan(100 * 1024);
    }
  });

  it('small-body routes on the same routers keep the 100KB default', async () => {
    const app = makeApp();
    expect((await request(app).post('/api/prompt-schedules/r1/cancel').send({ x: text(150) })).status).toBe(413);
    expect((await request(app).post('/api/projects/p1/board/issues-migrate').send({ x: text(150) })).status).toBe(413);
    expect((await request(app).post('/api/projects/p1/runner/instances/i1/pause').send({ x: text(150) })).status).toBe(413);
  });

  it('a body over a limit answers JSON naming the limit, not an HTML page', async () => {
    const app = makeApp();
    const over = await request(app).post('/api/projects/p1/board/issues').send({ description: text(5 * 1024 + 10) });
    expect(over.status).toBe(413);
    expect(over.headers['content-type']).toMatch(/application\/json/);
    expect(over.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(over.body.error.message).toContain('5 MB');

    const global = await request(app).post('/api/other').set('Accept-Language', 'ko').send({ x: text(150) });
    expect(global.status).toBe(413);
    expect(global.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(global.body.error.message).toContain('100 KB');
    expect(global.body.error.message).toContain('요청이 너무 큽니다');
  });

  it('other errors still reach the default handler', async () => {
    const res = await request(makeApp()).post('/api/other').set('Content-Type', 'application/json').send('{bad');
    expect(res.status).toBe(400);
    expect(res.body.error).toBeUndefined();
  });

  it('app.ts sizes the MCP POST with the free-text parser and mounts the 413 handler last', () => {
    const app = read('app.ts');
    expect(app).toMatch(/app\.post\(HAMMOC_MCP_ROUTE, freeTextJsonParser,/);
    const handlerAt = app.indexOf('app.use(payloadTooLargeHandler)');
    expect(handlerAt).toBeGreaterThan(app.lastIndexOf("app.get('*'"));
    expect(app.slice(handlerAt).match(/app\.(use|get|post|put|patch|delete)\(/g)).toHaveLength(1);
    // The global parser's exemption is a literal '/mcp' — pinned to the route constant.
    expect(read('services', 'hammocMcpService.ts')).toMatch(/export const HAMMOC_MCP_ROUTE = '\/mcp';/);
  });
});
