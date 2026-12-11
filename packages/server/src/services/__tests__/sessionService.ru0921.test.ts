/**
 * RU-09.2.1 v2 #4 — a session file whose metadata cannot be read is not listed as an empty
 * session: "delete empty sessions" acts on what the list calls empty, and deleting is final.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { SessionService } from '../sessionService.js';

const slug = 'ru0921-project';
let root: string;
let codexRoot: string;
let svc: SessionService;

const projectDir = () => path.join(root, slug);

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'ru0921-sessions-'));
  codexRoot = mkdtempSync(path.join(os.tmpdir(), 'ru0921-codex-'));
  svc = new SessionService({ claudeProjectsDir: root, codexSessionsDir: codexRoot });
  mkdirSync(projectDir(), { recursive: true });
  writeFileSync(
    path.join(projectDir(), 'readable.jsonl'),
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } })}\n`,
  );
  // Stat succeeds but the read stream fails — the metadata reader answers null.
  mkdirSync(path.join(projectDir(), 'unreadable.jsonl'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(codexRoot, { recursive: true, force: true });
});

describe('an unreadable session file with "show empty sessions" on', () => {
  it('is not listed as an empty session by the full listing', async () => {
    const list = await svc.listSessionsBySlug(slug, { includeEmpty: true });
    expect(list!.sessions.map((s) => s.sessionId)).toEqual(['readable']);
  });

  it('is skipped by the page listing too', async () => {
    const page = await svc.listSessionsBySlug(slug, { includeEmpty: true, limit: 20 });
    expect(page!.sessions.map((s) => s.sessionId)).toEqual(['readable']);
  });
});
