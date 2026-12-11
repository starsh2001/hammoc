/**
 * RU-01.2.1 v2 #26: the strict sessions-index read chat:send's resume guard uses — a
 * missing index is "no record", an unreadable or malformed one is an error, never "no
 * record". The default (lenient) read keeps reading every failure as absent.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { SessionService } from '../sessionService.js';

describe('SessionService.getSessionIndexEntry — strict read', () => {
  let root: string;
  let svc: SessionService;
  const slug = 'strict-index-project';
  const writeIndex = (content: string) => {
    mkdirSync(path.join(root, slug), { recursive: true });
    writeFileSync(path.join(root, slug, 'sessions-index.json'), content);
  };

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'hammoc-strict-index-'));
    svc = new SessionService({ claudeProjectsDir: root });
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('a missing index is no record, in both modes', async () => {
    await expect(svc.getSessionIndexEntry(slug, 'sid')).resolves.toBeNull();
    await expect(svc.getSessionIndexEntry(slug, 'sid', { strict: true })).resolves.toBeNull();
  });

  it('an unparsable index throws in strict mode (and reads as absent in the lenient one)', async () => {
    writeIndex('{"entries": [');
    await expect(svc.getSessionIndexEntry(slug, 'sid')).resolves.toBeNull();
    await expect(svc.getSessionIndexEntry(slug, 'sid', { strict: true })).rejects.toThrow();
  });

  it('a malformed index throws in strict mode', async () => {
    writeIndex('{"version": 1}');
    await expect(svc.getSessionIndexEntry(slug, 'sid', { strict: true })).rejects.toThrow(/Malformed sessions index/);
  });

  it('a readable index returns the entry in strict mode', async () => {
    writeIndex(JSON.stringify({ version: 1, entries: [{ sessionId: 'sid', provider: 'codex' }] }));
    await expect(svc.getSessionIndexEntry(slug, 'sid', { strict: true })).resolves.toMatchObject({ sessionId: 'sid', provider: 'codex' });
  });
});
