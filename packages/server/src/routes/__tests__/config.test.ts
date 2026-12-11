/**
 * config routes tests (Story 44.4 Task 6.3)
 *
 * POST /api/config/api-key is the 4th unavailable→available transition point:
 * a successful save must broadcast claude:status-changed (gate refetch
 * trigger) after injecting the key into process.env. Runs against a temp
 * home (os.homedir spy precedent) so the real ~/.hammoc/config.json is
 * never touched.
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import express from 'express';
import * as path from 'node:path';
import * as fs from 'node:fs';

// Hoisted so the node:os mock factory can close over it (node: builtins reject
// vi.spyOn — "Cannot redefine property" — so the whole module is mocked instead).
const { tmpHome } = vi.hoisted(() => ({
  tmpHome: `${process.env.TEMP || process.env.TMPDIR || '/tmp'}/hammoc-config-route-test-${process.pid}`,
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => tmpHome };
});

const ioEmit = vi.fn();
const getIOMock = vi.fn(() => ({ emit: ioEmit }));

vi.mock('../../handlers/websocket.js', () => ({
  getIO: () => getIOMock(),
}));

import configRoutes from '../config.js';

const originalApiKey = process.env.ANTHROPIC_API_KEY;

describe('POST /api/config/api-key (Story 44.4 availability broadcast)', () => {
  let app: express.Application;

  beforeAll(() => {
    fs.mkdirSync(tmpHome, { recursive: true });
  });

  afterAll(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    if (originalApiKey === undefined) {
      delete process.env.ANTHROPIC_API_KEY;
    } else {
      process.env.ANTHROPIC_API_KEY = originalApiKey;
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    getIOMock.mockImplementation(() => ({ emit: ioEmit }));
    app = express();
    app.use(express.json());
    app.use('/api/config', configRoutes);
  });

  it('persists the key, injects it into env, and broadcasts claude:status-changed', async () => {
    const res = await request(app)
      .post('/api/config/api-key')
      .send({ apiKey: 'sk-ant-test-44-4' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(process.env.ANTHROPIC_API_KEY).toBe('sk-ant-test-44-4');
    const saved = JSON.parse(
      fs.readFileSync(path.join(tmpHome, '.hammoc', 'config.json'), 'utf-8'),
    );
    expect(saved.anthropicApiKey).toBe('sk-ant-test-44-4');
    expect(ioEmit).toHaveBeenCalledWith('claude:status-changed');
  });

  it('rejects an empty key without broadcasting', async () => {
    const res = await request(app).post('/api/config/api-key').send({ apiKey: '   ' });

    expect(res.status).toBe(400);
    expect(ioEmit).not.toHaveBeenCalled();
  });

  it('refuses to save over a config.json it cannot parse, leaving the file intact (RU-06.1 v2 #10)', async () => {
    // A damaged config used to read as `{}`, so the save wrote `{ anthropicApiKey }` alone over
    // it — erasing the password hash and session key still recoverable from the damaged file.
    const configPath = path.join(tmpHome, '.hammoc', 'config.json');
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const damaged = '{"passwordHash":"$2b$10$keepme","sessionSecret":"abc"';
    fs.writeFileSync(configPath, damaged);
    try {
      const res = await request(app)
        .post('/api/config/api-key')
        .send({ apiKey: 'sk-ant-test-damaged' });

      expect(res.status).toBe(500);
      expect(fs.readFileSync(configPath, 'utf-8')).toBe(damaged);
      expect(ioEmit).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(configPath, { force: true });
    }
  });

  it('still succeeds over REST when io is not initialized (try/catch idiom)', async () => {
    getIOMock.mockImplementation(() => {
      throw new Error('io not initialized');
    });

    const res = await request(app)
      .post('/api/config/api-key')
      .send({ apiKey: 'sk-ant-test-io-down' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
  });
});
