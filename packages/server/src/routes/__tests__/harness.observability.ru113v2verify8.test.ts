/**
 * RU-11.3 v2 #30 — the mcp-calls route takes the "recent N sessions" condition
 * and names the session choices with their user-given names.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';

vi.mock('../../services/observabilityService.js', () => ({
  observabilityService: { query: vi.fn() },
  createMcpCallRecorder: vi.fn(),
}));
vi.mock('../../services/projectService.js', () => ({
  projectService: { readSessionNamesBySlug: vi.fn() },
}));

import harnessRoutes from '../harness.js';
import { observabilityService } from '../../services/observabilityService.js';
import { projectService } from '../../services/projectService.js';

function makeApp(): express.Application {
  const app = express();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app.use((req: any, _res: any, next: any) => {
    req.t = (key: string) => key;
    req.language = 'en';
    next();
  });
  app.use('/api/harness', harnessRoutes);
  return app;
}

const answer = () => ({
  aggregates: [],
  timeline: [],
  facets: [],
  sessions: [
    { sessionId: 's1', lastCallAt: 2, callCount: 1 },
    { sessionId: 's2', lastCallAt: 1, callCount: 3 },
  ],
});

describe('RU-11.3 v2 #30 — GET …/mcp-calls session filters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('passes recentSessions to the query as a number', async () => {
    vi.mocked(observabilityService.query).mockResolvedValue(answer());
    vi.mocked(projectService.readSessionNamesBySlug).mockResolvedValue({});
    const res = await request(makeApp()).get('/api/harness/observability/proj/mcp-calls').query({ recentSessions: '5' });
    expect(res.status).toBe(200);
    expect(observabilityService.query).toHaveBeenCalledWith('proj', expect.objectContaining({ recentSessions: 5 }));
  });

  it('rejects a non-positive recentSessions', async () => {
    const res = await request(makeApp()).get('/api/harness/observability/proj/mcp-calls').query({ recentSessions: '0' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
  });

  it('names the sessions that have a user-given name', async () => {
    vi.mocked(observabilityService.query).mockResolvedValue(answer());
    vi.mocked(projectService.readSessionNamesBySlug).mockResolvedValue({ s2: 'Review run' });
    const res = await request(makeApp()).get('/api/harness/observability/proj/mcp-calls');
    expect(res.body.sessions).toEqual([
      { sessionId: 's1', lastCallAt: 2, callCount: 1 },
      { sessionId: 's2', lastCallAt: 1, callCount: 3, name: 'Review run' },
    ]);
  });

  it('a failed name read still answers the calls', async () => {
    vi.mocked(observabilityService.query).mockResolvedValue(answer());
    vi.mocked(projectService.readSessionNamesBySlug).mockRejectedValue(new Error('boom'));
    const res = await request(makeApp()).get('/api/harness/observability/proj/mcp-calls');
    expect(res.status).toBe(200);
    expect(res.body.sessions.map((s: { sessionId: string }) => s.sessionId)).toEqual(['s1', 's2']);
  });
});
