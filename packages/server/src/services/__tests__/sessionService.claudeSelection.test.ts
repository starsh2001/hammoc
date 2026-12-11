/**
 * Claude explicit-selection record (claudeModel/claudeEffort) — the claude
 * mirror of the codex selector re-seed pair. A pick parked in
 * sessionSelectionLedger must ride the turn-end updateSessionIndex rebuild,
 * and an already-recorded pick must survive later rebuilds that carry no park
 * (the JSONL re-parse cannot recompute it — same rule as `origin`).
 * Real temp directory, no fs mocks (sessionService.codex.test.ts harness).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import { mkdirSync, writeFileSync, readFileSync } from 'fs';
import path from 'path';
import os from 'os';
import { SessionService } from '../sessionService.js';
import {
  noteSessionSelection,
  peekSessionSelection,
  clearSessionSelection,
  pendingSelectionCount,
  resetSessionSelectionLedger,
} from '../../utils/sessionSelectionLedger.js';
import type { SessionsIndex } from '@hammoc/shared';

const SLUG = 'D-test-project';
const SESSION_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

let tmpRoot: string;
let projectsDir: string;
let service: SessionService;

function readIndex(): SessionsIndex {
  return JSON.parse(readFileSync(path.join(projectsDir, SLUG, 'sessions-index.json'), 'utf8')) as SessionsIndex;
}

function writeIndex(entries: SessionsIndex['entries']): void {
  const dir = path.join(projectsDir, SLUG);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'sessions-index.json'), JSON.stringify({ version: 1, entries }, null, 2));
}

/** Minimal valid claude session JSONL (one user + one assistant line). */
function writeClaudeJsonl(sessionId: string, prompt = 'claude prompt'): void {
  const dir = path.join(projectsDir, SLUG);
  mkdirSync(dir, { recursive: true });
  const lines = [
    JSON.stringify({ uuid: 'u1', type: 'user', parentUuid: null, timestamp: '2026-07-13T00:00:00Z', message: { role: 'user', content: prompt } }),
    JSON.stringify({ uuid: 'a1', type: 'assistant', parentUuid: 'u1', timestamp: '2026-07-13T00:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] } }),
  ];
  writeFileSync(path.join(dir, `${sessionId}.jsonl`), lines.join('\n') + '\n');
}

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-claude-sel-test-'));
  projectsDir = path.join(tmpRoot, 'claude-projects');
  mkdirSync(projectsDir, { recursive: true });
  service = new SessionService({ claudeProjectsDir: projectsDir });
  resetSessionSelectionLedger();
});

afterEach(async () => {
  resetSessionSelectionLedger();
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('updateSessionIndex × parked claude selection', () => {
  it('folds a parked pick into the rebuilt entry and clears the park', async () => {
    writeClaudeJsonl(SESSION_ID);
    noteSessionSelection(SLUG, SESSION_ID, { model: 'claude-opus-4-8', effort: 'max' });

    await service.updateSessionIndex(SLUG, SESSION_ID);

    expect(readIndex().entries[0]).toMatchObject({
      sessionId: SESSION_ID,
      claudeModel: 'claude-opus-4-8',
      claudeEffort: 'max',
    });
    expect(pendingSelectionCount()).toBe(0);
  });

  it('preserves a recorded pick across a park-less rebuild (default-chain turn)', async () => {
    writeClaudeJsonl(SESSION_ID);
    writeIndex([
      { sessionId: SESSION_ID, firstPrompt: 'p', messageCount: 2, created: '2026-07-01T00:00:00Z', modified: '2026-07-01T00:00:00Z', claudeModel: 'claude-sonnet-4-6[1m]', claudeEffort: 'high' },
    ]);

    await service.updateSessionIndex(SLUG, SESSION_ID);

    expect(readIndex().entries[0]).toMatchObject({
      claudeModel: 'claude-sonnet-4-6[1m]',
      claudeEffort: 'high',
    });
  });

  it('a parked pick wins over the prior record, per axis independently', async () => {
    writeClaudeJsonl(SESSION_ID);
    writeIndex([
      { sessionId: SESSION_ID, firstPrompt: 'p', messageCount: 2, created: '2026-07-01T00:00:00Z', modified: '2026-07-01T00:00:00Z', claudeModel: 'claude-opus-4-8', claudeEffort: 'high' },
    ]);
    noteSessionSelection(SLUG, SESSION_ID, { model: 'claude-fable-5' });

    await service.updateSessionIndex(SLUG, SESSION_ID);

    // Model updated from the park, effort preserved from the prior record.
    expect(readIndex().entries[0]).toMatchObject({
      claudeModel: 'claude-fable-5',
      claudeEffort: 'high',
    });
  });

  // RU-01.2.1 v2 #58: a turn sent at "Default" parks a clear — the record must drop that axis,
  // or reopening restores the pick the person set back to Default.
  it('a parked "Default" (null) clears that axis of the record; the other axis stays', async () => {
    writeClaudeJsonl(SESSION_ID);
    writeIndex([
      { sessionId: SESSION_ID, firstPrompt: 'p', messageCount: 2, created: '2026-07-01T00:00:00Z', modified: '2026-07-01T00:00:00Z', claudeModel: 'claude-opus-4-8', claudeEffort: 'high' },
    ]);
    noteSessionSelection(SLUG, SESSION_ID, { model: null });

    await service.updateSessionIndex(SLUG, SESSION_ID);

    const entry = readIndex().entries[0];
    expect('claudeModel' in entry).toBe(false);
    expect(entry.claudeEffort).toBe('high');
    expect(pendingSelectionCount()).toBe(0);
  });

  it('a clear that failed to land rides the next write; a newer pick replaces it', async () => {
    noteSessionSelection(SLUG, SESSION_ID, { model: null, effort: null });
    noteSessionSelection(SLUG, SESSION_ID, { effort: 'low' });
    expect(peekSessionSelection(SLUG, SESSION_ID)).toEqual({ model: null, effort: 'low' });

    writeClaudeJsonl(SESSION_ID);
    writeIndex([
      { sessionId: SESSION_ID, firstPrompt: 'p', messageCount: 2, created: '2026-07-01T00:00:00Z', modified: '2026-07-01T00:00:00Z', claudeModel: 'claude-opus-4-8', claudeEffort: 'high' },
    ]);
    await service.updateSessionIndex(SLUG, SESSION_ID);
    const entry = readIndex().entries[0];
    expect('claudeModel' in entry).toBe(false);
    expect(entry.claudeEffort).toBe('low');
  });

  it('leaves claude fields absent when nothing was ever picked', async () => {
    writeClaudeJsonl(SESSION_ID);

    await service.updateSessionIndex(SLUG, SESSION_ID);

    const entry = readIndex().entries[0];
    expect(entry.claudeModel).toBeUndefined();
    expect(entry.claudeEffort).toBeUndefined();
  });
});

describe('sessionSelectionLedger discipline', () => {
  it('merges parks per axis (a model-only park must not drop a parked effort)', () => {
    noteSessionSelection(SLUG, SESSION_ID, { effort: 'low' });
    noteSessionSelection(SLUG, SESSION_ID, { model: 'opus' });
    expect(peekSessionSelection(SLUG, SESSION_ID)).toEqual({ model: 'opus', effort: 'low' });
  });

  it('identity-guards the clear: a newer park replacing the peeked one survives', () => {
    noteSessionSelection(SLUG, SESSION_ID, { model: 'opus' });
    const peeked = peekSessionSelection(SLUG, SESSION_ID)!;
    // A new park lands while the (simulated) index write is in flight.
    noteSessionSelection(SLUG, SESSION_ID, { model: 'sonnet' });
    clearSessionSelection(SLUG, SESSION_ID, peeked);
    expect(peekSessionSelection(SLUG, SESSION_ID)).toEqual({ model: 'sonnet' });
  });
});
