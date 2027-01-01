/**
 * Story 41.3 (Tasks 8 + 9) — provider-aware SessionService: fileless codex
 * index entries (list fast/full/search), phantom-cleanup exemption, delete
 * paths, provider lookup back-compat, rollout location, and codex history
 * routing. Uses a real temp directory (no fs mocks) — the rollout fixture is
 * a redacted real capture (fixtures/codex/rollout-snippet.jsonl).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs/promises';
import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, unlinkSync, utimesSync } from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import zlib from 'zlib';
import type { ReadStream } from 'fs';
import { SessionService, rolloutWalkErrorProvesAbsence } from '../sessionService.js';
import { parseCodexRollout, rolloutContainsConversationText, resolveCodexForkAncestry } from '../codexHistoryParser.js';
import type { SessionsIndex } from '@hammoc/shared';

// Pass-through createReadStream that records each stream, so the BS-37
// early-exit test can observe the rollout read being cut short and closed.
const openedStreams: ReadStream[] = vi.hoisted(() => []);
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const createReadStream = ((...args: Parameters<typeof actual.createReadStream>) => {
    const stream = actual.createReadStream(...args);
    openedStreams.push(stream);
    return stream;
  }) as typeof actual.createReadStream;
  return { ...actual, default: { ...actual, createReadStream }, createReadStream };
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROLLOUT_FIXTURE = path.join(__dirname, 'fixtures', 'codex', 'rollout-snippet.jsonl');
const THREAD_ID = '019f5a56-47ac-7743-8d4d-bd5bf4874e0a';
const SLUG = 'D-test-project';
const zstdOk = typeof (zlib as { zstdCompressSync?: unknown }).zstdCompressSync === 'function';

let tmpRoot: string;
let projectsDir: string;
let codexDir: string;
let service: SessionService;

function writeIndex(entries: SessionsIndex['entries']): void {
  const dir = path.join(projectsDir, SLUG);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'sessions-index.json'), JSON.stringify({ version: 1, entries }, null, 2));
  // The index caches a Claude transcript's mtime, and the list dates a Claude session by its
  // file (RU-09.1.2 v2 #52): keep the fixture's transcripts at their entries' times.
  for (const e of entries) {
    const file = path.join(dir, `${e.sessionId}.jsonl`);
    if (e.provider !== 'codex' && e.modified && existsSync(file)) utimesSync(file, new Date(e.modified), new Date(e.modified));
  }
}

function readIndex(): SessionsIndex {
  return JSON.parse(readFileSync(path.join(projectsDir, SLUG, 'sessions-index.json'), 'utf8')) as SessionsIndex;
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

/** Place the rollout fixture into the codex store layout for THREAD_ID. */
function installRolloutFixture(): string {
  const dayDir = path.join(codexDir, '2026', '07', '13');
  mkdirSync(dayDir, { recursive: true });
  const target = path.join(dayDir, `rollout-2026-07-13T16-17-11-${THREAD_ID}.jsonl`);
  writeFileSync(target, readFileSync(ROLLOUT_FIXTURE, 'utf8'));
  return target;
}

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-codex-test-'));
  projectsDir = path.join(tmpRoot, 'claude-projects');
  codexDir = path.join(tmpRoot, 'codex-sessions');
  mkdirSync(projectsDir, { recursive: true });
  mkdirSync(codexDir, { recursive: true });
  service = new SessionService({ claudeProjectsDir: projectsDir, codexSessionsDir: codexDir });
});

afterEach(async () => {
  // Codex history reads persist their cache in the background (fire-and-forget) —
  // let those writes land before the temp root goes, or the removal races them
  // (ENOTEMPTY / EBUSY on history-cache).
  const { codexRolloutCache } = await import('../codexRolloutCache.js');
  await codexRolloutCache.settlePersists();
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('provider lookup (Task 8.3)', () => {
  it('returns claude for absent entries and absent provider fields (back-compat)', async () => {
    writeIndex([
      { sessionId: 'legacy-1', firstPrompt: 'old', messageCount: 2, created: '2026-01-01T00:00:00Z', modified: '2026-01-01T00:00:00Z' },
    ]);
    expect(await service.getSessionProvider(SLUG, 'legacy-1')).toBe('claude');
    expect(await service.getSessionProvider(SLUG, 'nonexistent')).toBe('claude');
  });

  it('returns codex for provider:codex entries', async () => {
    writeIndex([
      { sessionId: THREAD_ID, firstPrompt: 'hi codex', messageCount: 1, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z', provider: 'codex' },
    ]);
    expect(await service.getSessionProvider(SLUG, THREAD_ID)).toBe('codex');
  });
});

// The session list's placeholder merge asks "does this running session have a row
// yet?". For codex that question is answered by the INDEX, not by file existence —
// otherwise a streaming codex session gets a duplicate provider-less placeholder.
describe('fileless record lookup (session-list placeholder merge)', () => {
  it('reports only provider:codex entries as fileless', async () => {
    writeIndex([
      { sessionId: THREAD_ID, firstPrompt: 'hi codex', messageCount: 1, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z', provider: 'codex' },
      { sessionId: 'claude-1', firstPrompt: 'hi claude', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z' },
    ]);
    writeClaudeJsonl('claude-1');

    const fileless = await service.listFilelessSessionIds(SLUG);

    expect(fileless).toEqual(new Set([THREAD_ID]));
    // The codex entry is the record even though no JSONL will ever exist for it
    expect(service.sessionFileExists(SLUG, THREAD_ID)).toBe(false);
    expect(service.sessionFileExists(SLUG, 'claude-1')).toBe(true);
  });

  it('honors the listing empties filter — a promptless codex record is not "already listed"', async () => {
    writeIndex([
      { sessionId: THREAD_ID, firstPrompt: '', messageCount: 0, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z', provider: 'codex' },
    ]);
    expect(await service.listFilelessSessionIds(SLUG)).toEqual(new Set());
    expect(await service.listFilelessSessionIds(SLUG, { includeEmpty: true })).toEqual(new Set([THREAD_ID]));
  });

  it('returns an empty set for a missing or corrupt index', async () => {
    expect(await service.listFilelessSessionIds(SLUG)).toEqual(new Set());
    mkdirSync(path.join(projectsDir, SLUG), { recursive: true });
    writeFileSync(path.join(projectsDir, SLUG, 'sessions-index.json'), '{ not json');
    expect(await service.listFilelessSessionIds(SLUG)).toEqual(new Set());
  });
});

describe('codex record writes (Tasks 7.5 / 8.3 — single writer)', () => {
  it('restores legacy policies and actual settings before a tool-output line larger than the old tail cap', async () => {
    const rolloutPath = installRolloutFixture();
    writeIndex([{ sessionId: THREAD_ID, provider: 'codex', firstPrompt: 'old', messageCount: 2, created: '', modified: '', codexModel: 'old-model', codexEffort: 'low', codexServiceTier: 'priority' }]);
    writeFileSync(rolloutPath, [
      JSON.stringify({ type: 'turn_context', payload: { model: 'older', effort: 'low', approval_policy: 'on-request', sandbox_policy: { type: 'workspace-write' } } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4', effort: 'high', approval_policy: 'never', sandbox_policy: { type: 'danger-full-access' } } }),
      JSON.stringify({ type: 'response_item', payload: { output: 'x'.repeat(17 * 1024 * 1024) } }),
      '{"type":"turn_context","payload":',
    ].join('\n'));
    expect(await service.getCodexSessionSettings(SLUG, THREAD_ID)).toEqual({
      model: 'gpt-5.4', effort: 'high', serviceTier: 'priority', approvalPolicy: 'never', sandboxPolicy: 'danger-full-access',
      // RU-08 v2 #48: an old record's picks come from its explicit-selection fields
      selected: { model: 'old-model', effort: 'low' },
    });
  });

  it('restores an auto-reviewed turn as Hammoc auto, a person-reviewed one as on-request, and rejects a raw auto (BS-44)', async () => {
    const rolloutPath = installRolloutFixture();
    writeIndex([{ sessionId: THREAD_ID, provider: 'codex', firstPrompt: 'old', messageCount: 2, created: '', modified: '' }]);
    const context = (approval_policy: string, approvals_reviewer?: string) =>
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4', approval_policy, ...(approvals_reviewer && { approvals_reviewer }), sandbox_policy: { type: 'workspace-write' } } });
    const restored = async (line: string) => {
      writeFileSync(rolloutPath, line + '\n');
      return (await service.getCodexSessionSettings(SLUG, THREAD_ID))?.approvalPolicy;
    };
    // run19: turn_context carries approvals_reviewer
    expect(await restored(context('on-request', 'auto_review'))).toBe('auto');
    expect(await restored(context('on-request', 'guardian_subagent'))).toBe('auto');
    expect(await restored(context('on-request', 'user'))).toBe('on-request');
    expect(await restored(context('on-request'))).toBe('on-request');
    expect(await restored(context('auto'))).toBeUndefined();
  });

  it('uses the persisted snapshot without reading a rollout and keeps cleared Fast explicit', async () => {
    const codexSettings = { model: 'gpt-5.4', effort: 'high', serviceTier: '', approvalPolicy: 'never' as const, sandboxPolicy: 'danger-full-access' as const };
    writeIndex([{ sessionId: THREAD_ID, provider: 'codex', firstPrompt: '', messageCount: 1, created: '', modified: '', codexServiceTier: 'priority', codexSettings }]);
    expect(await service.getCodexSessionSettings(SLUG, THREAD_ID)).toEqual({ ...codexSettings, selected: {} });
  });

  // RU-08 v2 #48: the selector re-seeds from `selected`, never from the ran model / level.
  it('serves a snapshot\'s own picks, and fills a pre-#48 snapshot\'s from the explicit-selection fields', async () => {
    const ran = { model: 'gpt-6.1-sol', effort: 'low', serviceTier: '', approvalPolicy: 'never' as const, sandboxPolicy: 'danger-full-access' as const };
    writeIndex([{ sessionId: THREAD_ID, provider: 'codex', firstPrompt: '', messageCount: 1, created: '', modified: '', codexModel: 'gpt-6.1-sol', codexSettings: { ...ran, selected: {} } }]);
    expect((await service.getCodexSessionSettings(SLUG, THREAD_ID))?.selected).toEqual({});
    writeIndex([{ sessionId: THREAD_ID, provider: 'codex', firstPrompt: '', messageCount: 1, created: '', modified: '', codexModel: 'gpt-6.1-sol', codexSettings: ran }]);
    expect((await service.getCodexSessionSettings(SLUG, THREAD_ID))?.selected).toEqual({ model: 'gpt-6.1-sol' });
    writeIndex([{ sessionId: THREAD_ID, provider: 'codex', firstPrompt: '', messageCount: 1, created: '', modified: '', codexSettings: ran }]);
    expect((await service.getCodexSessionSettings(SLUG, THREAD_ID))?.selected).toEqual({});
  });

  it('does not infer legacy policies without a recorded turn context', async () => {
    writeIndex([{ sessionId: THREAD_ID, provider: 'codex', firstPrompt: '', messageCount: 1, created: '', modified: '' }]);
    expect(await service.getCodexSessionSettings(SLUG, THREAD_ID)).toBeUndefined();
  });
  it('records actual settings and replaces them when a later turn clears Fast and changes policies', async () => {
    const settings = { model: 'gpt-5.4', effort: 'high', serviceTier: 'priority', approvalPolicy: 'never' as const, sandboxPolicy: 'danger-full-access' as const };
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'birth', undefined, undefined, 'priority', settings);
    expect(readIndex().entries[0].codexSettings).toEqual(settings);
    const next = { ...settings, serviceTier: '', approvalPolicy: 'on-request' as const, sandboxPolicy: 'workspace-write' as const };
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'resume', undefined, undefined, undefined, next);
    expect(readIndex().entries[0].codexSettings).toEqual(next);
    expect(readIndex().entries[0]).not.toHaveProperty('codexServiceTier');
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'legacy turn', 'other-model', 'low', 'priority');
    expect(readIndex().entries[0]).not.toHaveProperty('codexSettings');
  });
  it('records the tier the engine applied, not the one selected (RU-08 v2 #31)', async () => {
    const applied = { model: 'gpt-5-mock', serviceTier: '', approvalPolicy: 'never' as const, sandboxPolicy: 'danger-full-access' as const };
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'birth', undefined, undefined, 'priority', applied);
    expect(readIndex().entries[0]).not.toHaveProperty('codexServiceTier');
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'r1', undefined, undefined, 'priority', { ...applied, serviceTier: 'priority' });
    expect(readIndex().entries[0].codexServiceTier).toBe('priority');
  });
  it('upsert creates the entry at onSessionInit with messageCount 1', async () => {
    mkdirSync(path.join(projectsDir, SLUG), { recursive: true });
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'first codex prompt');
    const index = readIndex();
    expect(index.entries).toHaveLength(1);
    expect(index.entries[0]).toMatchObject({
      sessionId: THREAD_ID,
      firstPrompt: 'first codex prompt',
      messageCount: 1,
      provider: 'codex',
    });
  });

  it('upsert on resume touches modified and +1 messageCount, keeping the birth firstPrompt', async () => {
    writeIndex([
      { sessionId: THREAD_ID, firstPrompt: 'birth prompt', messageCount: 2, created: '2026-07-01T00:00:00Z', modified: '2026-07-01T00:00:00Z', provider: 'codex' },
    ]);
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'resume prompt');
    const entry = readIndex().entries[0];
    expect(entry.firstPrompt).toBe('birth prompt');
    expect(entry.messageCount).toBe(3);
    expect(new Date(entry.modified).getTime()).toBeGreaterThan(new Date('2026-07-01T00:00:00Z').getTime());
  });

  it('upsert records the explicit model and a default-model turn deletes it (RU-08 v2 #48)', async () => {
    mkdirSync(path.join(projectsDir, SLUG), { recursive: true });
    // Birth turn with an explicit selection → recorded
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'birth', 'gpt-5.4');
    expect(readIndex().entries[0].codexModel).toBe('gpt-5.4');
    // Resume turn WITHOUT a selection (sent at Default) → the old pick is gone, so
    // the conversation reopens at Default
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'resume');
    expect('codexModel' in readIndex().entries[0]).toBe(false);
    // Resume turn with a NEW selection → recorded
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'resume2', 'gpt-5.4-mini');
    expect(readIndex().entries[0].codexModel).toBe('gpt-5.4-mini');
  });

  it('upsert records the explicit effort and a default-effort turn deletes it (BS-13, RU-08 v2 #48)', async () => {
    mkdirSync(path.join(projectsDir, SLUG), { recursive: true });
    // Birth turn with an explicit level → recorded
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'birth', undefined, 'low');
    expect(readIndex().entries[0].codexEffort).toBe('low');
    expect(readIndex().entries[0].codexModel).toBeUndefined();
    // Resume turn WITHOUT a level (sent at Default) → the old pick is gone
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'resume');
    expect('codexEffort' in readIndex().entries[0]).toBe(false);
    // Resume turn with a NEW level → overwritten
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'resume2', undefined, 'xhigh');
    expect(readIndex().entries[0].codexEffort).toBe('xhigh');
  });

  it('upsert records model and effort independently on mixed turns (BS-13)', async () => {
    mkdirSync(path.join(projectsDir, SLUG), { recursive: true });
    // Turn 1: both explicit
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'birth', 'gpt-5.6-sol', 'ultra');
    expect(readIndex().entries[0]).toMatchObject({ codexModel: 'gpt-5.6-sol', codexEffort: 'ultra' });
    // Turn 2: a model pick with the level at Default — each axis records its own turn
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'r1', 'gpt-5.4');
    expect(readIndex().entries[0]).toMatchObject({ codexModel: 'gpt-5.4' });
    expect('codexEffort' in readIndex().entries[0]).toBe(false);
    // Turn 3: a level pick with the model at Default
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'r2', undefined, 'medium');
    expect(readIndex().entries[0]).toMatchObject({ codexEffort: 'medium' });
    expect('codexModel' in readIndex().entries[0]).toBe(false);
  });

  it('upsert records the service tier by the LAST-TURN rule — a tier-less turn deletes it (BS-31)', async () => {
    mkdirSync(path.join(projectsDir, SLUG), { recursive: true });
    // Birth turn sent with a tier → recorded
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'birth', 'gpt-6-astra', 'high', 'priority');
    expect(readIndex().entries[0]).toMatchObject({ codexModel: 'gpt-6-astra', codexEffort: 'high', codexServiceTier: 'priority' });
    // Next tier with a new value → overwritten
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'r1', 'gpt-6-astra', 'high', 'ultrafast');
    expect(readIndex().entries[0].codexServiceTier).toBe('ultrafast');
    // Tier-less turn (user cleared to 기본) → record deleted; the picks sent with it stay
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'r2', 'gpt-6-astra', 'high');
    const entry = readIndex().entries[0];
    expect('codexServiceTier' in entry).toBe(false);
    expect(entry).toMatchObject({ codexModel: 'gpt-6-astra', codexEffort: 'high' });
  });

  it('a new entry without a tier omits the key (BS-31)', async () => {
    mkdirSync(path.join(projectsDir, SLUG), { recursive: true });
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'birth', 'gpt-5.4');
    expect('codexServiceTier' in readIndex().entries[0]).toBe(false);
  });

  it('turn-end update adds the assistant message and caches the rollout path', async () => {
    writeIndex([
      { sessionId: THREAD_ID, firstPrompt: 'p', messageCount: 1, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z', provider: 'codex' },
    ]);
    await service.updateCodexSessionTurnEnd(SLUG, THREAD_ID, { codexRolloutPath: 'C:\\x\\rollout.jsonl' });
    const entry = readIndex().entries[0];
    expect(entry.messageCount).toBe(2);
    expect(entry.codexRolloutPath).toBe('C:\\x\\rollout.jsonl');
  });

  it('turn-end update SKIPS when the entry is gone (delete-vs-async-update race must not resurrect ghosts)', async () => {
    writeIndex([]); // session was deleted between turn end and this async update
    await service.updateCodexSessionTurnEnd(SLUG, THREAD_ID, { codexRolloutPath: 'C:\\x\\rollout.jsonl' });
    expect(readIndex().entries).toHaveLength(0);
  });
});

describe('fileless listing (Task 8.1)', () => {
  const codexEntry = {
    sessionId: THREAD_ID,
    firstPrompt: 'codex secret prompt',
    messageCount: 2,
    created: '2026-07-13T02:00:00Z',
    modified: '2026-07-13T02:00:00Z',
    provider: 'codex' as const,
  };

  it('fast path (limit>0) includes fileless codex entries with entry timestamps + provider', async () => {
    writeClaudeJsonl('claude-1');
    writeIndex([
      { sessionId: 'claude-1', firstPrompt: 'claude prompt', messageCount: 2, created: '2026-07-13T01:00:00Z', modified: '2026-07-13T01:00:00Z' },
      codexEntry,
    ]);

    const result = await service.listSessionsBySlug(SLUG, { limit: 10 });
    expect(result).not.toBeNull();
    const ids = result!.sessions.map((s) => s.sessionId);
    expect(ids).toContain(THREAD_ID);
    expect(ids).toContain('claude-1');
    const codexItem = result!.sessions.find((s) => s.sessionId === THREAD_ID)!;
    expect(codexItem.provider).toBe('codex');
    expect(codexItem.created).toBe('2026-07-13T02:00:00Z'); // entry timestamps, not fs.stat
    expect(codexItem.firstPrompt).toBe('codex secret prompt');
    // codex (02:00) modified after claude (01:00) → sorted first
    expect(ids.indexOf(THREAD_ID)).toBeLessThan(ids.indexOf('claude-1'));
    const claudeItem = result!.sessions.find((s) => s.sessionId === 'claude-1')!;
    expect(claudeItem.provider).toBeUndefined(); // absent for claude — additive
  });

  it('full path (limit=0) keeps fileless codex entries (no file-existence drop)', async () => {
    writeClaudeJsonl('claude-1');
    writeIndex([
      { sessionId: 'claude-1', firstPrompt: 'claude prompt', messageCount: 2, created: '2026-07-13T01:00:00Z', modified: '2026-07-13T01:00:00Z' },
      codexEntry,
    ]);

    const result = await service.listSessionsBySlug(SLUG, {});
    const codexItem = result!.sessions.find((s) => s.sessionId === THREAD_ID);
    expect(codexItem).toBeDefined();
    expect(codexItem!.provider).toBe('codex');
  });

  it('metadata search matches codex entries; a content search without a rollout hit returns nothing (both paths)', async () => {
    writeClaudeJsonl('claude-1');
    writeIndex([
      { sessionId: 'claude-1', firstPrompt: 'claude prompt', messageCount: 2, created: '2026-07-13T01:00:00Z', modified: '2026-07-13T01:00:00Z' },
      codexEntry,
    ]);

    // Metadata match on the codex firstPrompt — fast path
    const fast = await service.listSessionsBySlug(SLUG, { limit: 10, query: 'secret' });
    expect(fast!.sessions.map((s) => s.sessionId)).toEqual([THREAD_ID]);

    // Metadata match — full path
    const full = await service.listSessionsBySlug(SLUG, { query: 'secret' });
    expect(full!.sessions.map((s) => s.sessionId)).toEqual([THREAD_ID]);

    // Content search: no crash on the fileless entry whose rollout is absent
    const fastContent = await service.listSessionsBySlug(SLUG, { limit: 10, query: 'zzz-no-match', searchContent: true });
    expect(fastContent!.sessions).toEqual([]);
    const fullContent = await service.listSessionsBySlug(SLUG, { query: 'zzz-no-match', searchContent: true });
    expect(fullContent!.sessions).toEqual([]);
  });
});

/** Rollout line builders mirroring the real capture's shapes (rollout-snippet.jsonl). */
const TS = '2026-07-13T07:17:18.191Z';
const rl = (type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: TS, type, payload });
const userMsg = (...texts: string[]) =>
  rl('response_item', { type: 'message', role: 'user', content: texts.map((text) => ({ type: 'input_text', text })) });
const assistantMsg = (text: string) =>
  rl('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const developerMsg = (text: string) =>
  rl('response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text }] });
const userEvent = (message: string) => rl('event_msg', { type: 'user_message', message, images: [] });

/** Write a rollout for `threadId` into the codex store layout. */
function installRollout(threadId: string, lines: string[]): string {
  const dayDir = path.join(codexDir, '2026', '07', '13');
  mkdirSync(dayDir, { recursive: true });
  const target = path.join(dayDir, `rollout-2026-07-13T16-17-11-${threadId}.jsonl`);
  writeFileSync(target, lines.join('\n') + '\n');
  return target;
}

function codexIndexEntry(sessionId: string, modified: string, firstPrompt = 'first codex prompt') {
  return { sessionId, firstPrompt, messageCount: 4, created: modified, modified, provider: 'codex' as const };
}

const AGENTS_WRAPPER = '# AGENTS.md instructions for D:\\proj\n\n<INSTRUCTIONS>\nkeyword-wrapper\n</INSTRUCTIONS>';
const ENV_WRAPPER = '<environment_context>\n  <cwd>D:\\proj</cwd>\n  <note>keyword-env</note>\n</environment_context>';

describe('codex rollout content search (BS-37)', () => {
  const SECOND_TURN = 'aaaaaaaa-0000-4000-8000-000000000001';
  const IN_REPLY = 'aaaaaaaa-0000-4000-8000-000000000002';
  const NON_TARGET = 'aaaaaaaa-0000-4000-8000-000000000003';

  beforeEach(() => {
    installRollout(SECOND_TURN, [
      userMsg(AGENTS_WRAPPER, ENV_WRAPPER),
      userEvent('first codex prompt'),
      userMsg('first codex prompt'),
      assistantMsg('first reply'),
      userEvent('now about the Kumquat migration'),
      userMsg('now about the Kumquat migration'),
      assistantMsg('ok'),
    ]);
    installRollout(IN_REPLY, [
      userMsg('first codex prompt'),
      assistantMsg('The fix lives in kumquat-loader.'),
    ]);
    installRollout(NON_TARGET, [
      developerMsg('<permissions instructions>kumquat</permissions instructions>'),
      userMsg(AGENTS_WRAPPER.replace('keyword-wrapper', 'kumquat'), ENV_WRAPPER),
      userMsg('first codex prompt'),
      rl('response_item', { type: 'reasoning', summary: [{ type: 'summary_text', text: 'kumquat' }], content: null }),
      rl('response_item', { type: 'function_call', name: 'shell', arguments: '{"command":"grep kumquat"}', call_id: 'c1' }),
      rl('response_item', { type: 'function_call_output', call_id: 'c1', output: 'kumquat everywhere' }),
      assistantMsg('nothing relevant'),
    ]);
    writeClaudeJsonl('claude-1');
    writeIndex([
      { sessionId: 'claude-1', firstPrompt: 'claude prompt', messageCount: 2, created: '2026-07-13T01:00:00Z', modified: '2026-07-13T01:00:00Z' },
      codexIndexEntry(SECOND_TURN, '2026-07-13T04:00:00Z'),
      codexIndexEntry(IN_REPLY, '2026-07-13T03:00:00Z'),
      codexIndexEntry(NON_TARGET, '2026-07-13T02:00:00Z'),
    ]);
    // A rollout is written before its record's turn-end time; the list takes the later of the
    // two (RU-09.1.2 v2 #52) once a search has cached the rollout path — keep them in step.
    for (const [id, at] of [[SECOND_TURN, '2026-07-13T04:00:00Z'], [IN_REPLY, '2026-07-13T03:00:00Z'], [NON_TARGET, '2026-07-13T02:00:00Z']]) {
      const file = path.join(codexDir, '2026', '07', '13', `rollout-2026-07-13T16-17-11-${id}.jsonl`);
      utimesSync(file, new Date(at), new Date(at));
    }
  });

  it('matches a later-turn prompt and an assistant reply, never wrappers/developer/reasoning/tools (both paths)', async () => {
    const fast = await service.listSessionsBySlug(SLUG, { limit: 10, query: 'kumquat', searchContent: true });
    expect(fast!.sessions.map((s) => s.sessionId)).toEqual([SECOND_TURN, IN_REPLY]);
    const full = await service.listSessionsBySlug(SLUG, { query: 'kumquat', searchContent: true });
    expect(full!.sessions.map((s) => s.sessionId)).toEqual([SECOND_TURN, IN_REPLY]);
  });

  it('does not content-match injected wrapper text', async () => {
    const result = await service.listSessionsBySlug(SLUG, { limit: 10, query: 'keyword-wrapper', searchContent: true });
    expect(result!.sessions).toEqual([]);
  });

  it('matches case-insensitively and on decoded text (quotes, backslashes, newlines, Korean)', async () => {
    const id = 'aaaaaaaa-0000-4000-8000-000000000004';
    installRollout(id, [userMsg('first codex prompt'), assistantMsg('경로는 "C:\\work\\로그"\n두 번째 줄 HELLO')]);
    writeIndex([
      { sessionId: 'claude-1', firstPrompt: 'claude prompt', messageCount: 2, created: '2026-07-13T01:00:00Z', modified: '2026-07-13T01:00:00Z' },
      codexIndexEntry(id, '2026-07-13T05:00:00Z'),
    ]);

    for (const query of ['"c:\\work\\로그"\n두 번째', 'hello', 'HeLLo']) {
      const fast = await service.listSessionsBySlug(SLUG, { limit: 10, query, searchContent: true });
      expect(fast!.sessions.map((s) => s.sessionId)).toEqual([id]);
      const full = await service.listSessionsBySlug(SLUG, { query, searchContent: true });
      expect(full!.sessions.map((s) => s.sessionId)).toEqual([id]);
    }
  });

  it('treats a codex entry without a rollout as a non-match and keeps searching Claude sessions', async () => {
    const missing = 'aaaaaaaa-0000-4000-8000-000000000005';
    writeClaudeJsonl('claude-2', 'tell me about kumquat');
    writeIndex([
      { sessionId: 'claude-1', firstPrompt: 'claude prompt', messageCount: 2, created: '2026-07-13T01:00:00Z', modified: '2026-07-13T01:00:00Z' },
      { sessionId: 'claude-2', firstPrompt: 'unrelated', messageCount: 2, created: '2026-07-13T01:30:00Z', modified: '2026-07-13T01:30:00Z' },
      codexIndexEntry(missing, '2026-07-13T06:00:00Z'),
    ]);

    const fast = await service.listSessionsBySlug(SLUG, { limit: 10, query: 'kumquat', searchContent: true });
    expect(fast!.sessions.map((s) => s.sessionId)).toEqual(['claude-2']);
    expect(fast!.contentScan).toEqual({ scanned: 3, scannable: 3 });
    const full = await service.listSessionsBySlug(SLUG, { query: 'kumquat', searchContent: true });
    expect(full!.sessions.map((s) => s.sessionId)).toEqual(['claude-2']);
  });

  it('counts codex sessions in contentScan and applies contentScanLimit across both engines', async () => {
    // Four unmatched candidates (3 codex + claude-1), newest first; cap at 1 → only SECOND_TURN is opened.
    const fast = await service.listSessionsBySlug(SLUG, { limit: 10, query: 'kumquat', searchContent: true, contentScanLimit: 1 });
    expect(fast!.sessions.map((s) => s.sessionId)).toEqual([SECOND_TURN]);
    expect(fast!.contentScan).toEqual({ scanned: 1, scannable: 4 });
    const full = await service.listSessionsBySlug(SLUG, { query: 'kumquat', searchContent: true, contentScanLimit: 1 });
    expect(full!.sessions.map((s) => s.sessionId)).toEqual([SECOND_TURN]);
    expect(full!.contentScan).toEqual({ scanned: 1, scannable: 4 });
  });
});

describe('rolloutContainsConversationText (BS-37)', () => {
  it('stops reading at the first match and closes the stream', async () => {
    const giant = rl('response_item', { type: 'function_call_output', call_id: 'c1', output: 'x'.repeat(600 * 1024) });
    const file = installRollout('aaaaaaaa-0000-4000-8000-000000000006', [
      assistantMsg('needle here'),
      giant, giant, giant, giant,
      assistantMsg('needle again'),
    ]);
    const size = (await fs.stat(file)).size;
    openedStreams.length = 0;

    expect(await rolloutContainsConversationText(file, 'needle')).toBe(true);
    expect(openedStreams).toHaveLength(1);
    expect(openedStreams[0].destroyed).toBe(true);
    expect(openedStreams[0].bytesRead).toBeLessThan(size / 2);
  });

  it('reads to the end when there is no match', async () => {
    const file = installRollout('aaaaaaaa-0000-4000-8000-000000000007', [userMsg('alpha'), assistantMsg('beta')]);
    expect(await rolloutContainsConversationText(file, 'gamma')).toBe(false);
    expect(await rolloutContainsConversationText(file, 'beta')).toBe(true);
  });
});

describe('record-loss guards (Task 8.2)', () => {
  it('cleanupPhantomSessions does NOT drop fileless codex entries', async () => {
    // A phantom claude JSONL (no conversation) + a codex entry
    const dir = path.join(projectsDir, SLUG);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'phantom-1.jsonl'), JSON.stringify({ type: 'file-history-snapshot' }) + '\n');
    writeIndex([
      { sessionId: 'phantom-1', firstPrompt: '', messageCount: 0, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z' },
      { sessionId: THREAD_ID, firstPrompt: 'codex', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z', provider: 'codex' },
    ]);

    const deleted = await service.cleanupPhantomSessions(SLUG);
    expect(deleted).toEqual(['phantom-1']); // the phantom file
    const index = readIndex();
    expect(index.entries.map((e) => e.sessionId)).toEqual([THREAD_ID]); // codex entry survives
  });

  it('deleteSession removes the codex index entry + rollout file, tolerating the missing .jsonl', async () => {
    const rolloutPath = installRolloutFixture();
    writeIndex([
      { sessionId: THREAD_ID, firstPrompt: 'codex', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z', provider: 'codex' },
    ]);

    await service.deleteSession(SLUG, THREAD_ID);
    expect(readIndex().entries).toHaveLength(0);
    expect(existsSync(rolloutPath)).toBe(false); // rollout removed — no resurface in Codex's picker
  });

  it.each(['single', 'batch'])('removes persisted Codex history caches on %s deletion', async (mode) => {
    const rolloutPath = installRolloutFixture();
    writeIndex([{ sessionId: THREAD_ID, firstPrompt: 'codex', messageCount: 2, created: 't', modified: 't', provider: 'codex' }]);
    const projectDir = path.join(projectsDir, SLUG);
    const cacheDir = path.join(projectDir, 'history-cache');
    mkdirSync(cacheDir, { recursive: true });
    const cachePath = path.join(cacheDir, `${THREAD_ID}.json`);
    writeFileSync(cachePath, JSON.stringify({ messages: [{ content: 'private cached prompt' }] }));

    if (mode === 'single') await service.deleteSession(SLUG, THREAD_ID);
    else expect(await service.deleteSessions(SLUG, [THREAD_ID])).toEqual({ deleted: 1, failed: 0, deletedIds: [THREAD_ID] });

    expect(existsSync(cachePath)).toBe(false);
    expect(existsSync(rolloutPath)).toBe(false);
    expect(readIndex().entries).toHaveLength(0);
  });

  // RU-09.1.2 v2 #42: the list shows a Claude session before its transcript exists (opened,
  // nothing sent) — there is nothing on disk to unlink, and the rest of the delete runs.
  it.each(['single', 'batch'])('a %s delete of a claude session without a transcript succeeds and still clears the rest', async (mode) => {
    writeIndex([
      { sessionId: 'claude-x', firstPrompt: 'c', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z' },
    ]);
    const sessionFolder = path.join(projectsDir, SLUG, 'claude-x');
    mkdirSync(sessionFolder, { recursive: true });
    if (mode === 'single') await service.deleteSession(SLUG, 'claude-x');
    else expect(await service.deleteSessions(SLUG, ['claude-x'])).toEqual({ deleted: 1, failed: 0, deletedIds: ['claude-x'] });
    expect(readIndex().entries).toHaveLength(0);
    expect(existsSync(sessionFolder)).toBe(false);
  });

  it.each(['single', 'batch'])('a %s delete of a never-recorded claude id (no transcript, no index entry) succeeds', async (mode) => {
    mkdirSync(path.join(projectsDir, SLUG), { recursive: true });
    if (mode === 'single') await expect(service.deleteSession(SLUG, 'unsaved')).resolves.toBeUndefined();
    else expect(await service.deleteSessions(SLUG, ['unsaved'])).toEqual({ deleted: 1, failed: 0, deletedIds: ['unsaved'] });
  });

  it('a transcript that cannot be removed for another reason is still the delete failing', async () => {
    writeIndex([
      { sessionId: 'claude-x', firstPrompt: 'c', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z' },
    ]);
    mkdirSync(path.join(projectsDir, SLUG, 'claude-x.jsonl')); // a folder: unlink fails, not ENOENT
    await expect(service.deleteSession(SLUG, 'claude-x')).rejects.toThrow();
    expect(await service.deleteSessions(SLUG, ['claude-x'])).toEqual({ deleted: 0, failed: 1, deletedIds: [] });
    expect(readIndex().entries).toHaveLength(1);
  });

  it('deleteSessions batch handles mixed claude + codex ids', async () => {
    writeClaudeJsonl('claude-1');
    installRolloutFixture();
    writeIndex([
      { sessionId: 'claude-1', firstPrompt: 'c', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z' },
      { sessionId: THREAD_ID, firstPrompt: 'x', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z', provider: 'codex' },
    ]);

    const result = await service.deleteSessions(SLUG, ['claude-1', THREAD_ID]);
    expect(result).toEqual({ deleted: 2, failed: 0, deletedIds: ['claude-1', THREAD_ID] });
    expect(readIndex().entries).toHaveLength(0);
    expect(existsSync(path.join(projectsDir, SLUG, 'claude-1.jsonl'))).toBe(false);
  });

  it('deleteSessions leaves a session the delete-time judgment refuses untouched (RU-05.3 v2 #6)', async () => {
    writeClaudeJsonl('claude-1');
    writeClaudeJsonl('claude-2');
    writeIndex([
      { sessionId: 'claude-1', firstPrompt: 'c', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z' },
      { sessionId: 'claude-2', firstPrompt: 'd', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z' },
    ]);

    const result = await service.deleteSessions(SLUG, ['claude-1', 'claude-2'], (id) => id !== 'claude-1');
    expect(result).toEqual({ deleted: 1, failed: 0, skipped: ['claude-1'], deletedIds: ['claude-2'] });
    expect(existsSync(path.join(projectsDir, SLUG, 'claude-1.jsonl'))).toBe(true);
    expect(existsSync(path.join(projectsDir, SLUG, 'claude-2.jsonl'))).toBe(false);
    expect(readIndex().entries.map((e: { sessionId: string }) => e.sessionId)).toEqual(['claude-1']);
  });
});

// 2026-10-07: a codex session vanished for good. Its birth write's rename was
// refused (Windows EPERM — another handle had the index open), the entry
// survived only in the leftover temp file, and the turn end read "absent" as
// "deleted" and skipped.
describe('index writes survive a refused rename (2026-10-07 lost codex record)', () => {
  const tempLeftovers = () => readdirSync(path.join(projectsDir, SLUG)).filter((f) => f.includes('.tmp.'));
  const renameError = (code: string) => Object.assign(new Error(`${code}: rename refused`), { code });

  it('retries a refused rename until it lands', async () => {
    writeIndex([]);
    const realRename = fs.rename.bind(fs);
    let refusals = 2;
    const spy = vi.spyOn(fs, 'rename').mockImplementation((async (...args: unknown[]) => {
      if (refusals-- > 0) throw renameError('EPERM');
      return (realRename as (...a: unknown[]) => Promise<void>)(...args);
    }) as typeof fs.rename);
    let attempts = 0;
    try {
      await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'birth');
      attempts = spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
    expect(attempts).toBe(3);
    expect(readIndex().entries).toEqual([expect.objectContaining({ sessionId: THREAD_ID, provider: 'codex', firstPrompt: 'birth' })]);
    expect(tempLeftovers()).toEqual([]);
  });

  // The cause itself, unmocked: an open read handle — what Hammoc's own
  // unlocked index readers hold for a moment — refuses the rename on Windows.
  it.runIf(process.platform === 'win32')('lands once a real read handle on the index closes (Windows)', async () => {
    writeIndex([]);
    const spy = vi.spyOn(fs, 'rename');
    let attempts = 0;
    try {
      const reader = await fs.open(path.join(projectsDir, SLUG, 'sessions-index.json'), 'r');
      const write = service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'birth');
      await new Promise((resolve) => setTimeout(resolve, 150));
      await reader.close();
      await write;
      attempts = spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
    expect(attempts).toBeGreaterThan(1);
    expect(readIndex().entries.map((e) => e.sessionId)).toEqual([THREAD_ID]);
    expect(tempLeftovers()).toEqual([]);
  });

  it('a birth write that fails for good leaves no temp file, and the turn end still creates the record', async () => {
    writeIndex([]);
    const spy = vi.spyOn(fs, 'rename').mockRejectedValue(renameError('EPERM'));
    let initError: unknown;
    let attempts = 0;
    try {
      await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'birth prompt', 'gpt-5.4').catch((err) => { initError = err; });
      attempts = spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
    expect((initError as NodeJS.ErrnoException).code).toBe('EPERM');
    expect(attempts).toBeGreaterThan(1); // retried before giving up
    expect(readIndex().entries).toEqual([]);
    expect(tempLeftovers()).toEqual([]);

    await service.updateCodexSessionTurnEnd(SLUG, THREAD_ID, { codexRolloutPath: 'C:\\x\\rollout.jsonl' });
    expect(readIndex().entries).toEqual([expect.objectContaining({
      sessionId: THREAD_ID, provider: 'codex', firstPrompt: 'birth prompt', messageCount: 2,
      codexModel: 'gpt-5.4', codexRolloutPath: 'C:\\x\\rollout.jsonl',
    })]);
  }, 15_000);

  it('a parked record survives a failed turn-end write and lands with the next write', async () => {
    writeIndex([]);
    // Not a transient refusal — each write fails at once.
    const spy = vi.spyOn(fs, 'rename').mockRejectedValue(renameError('EIO'));
    try {
      await expect(service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'birth prompt')).rejects.toThrow();
      await expect(service.updateCodexSessionTurnEnd(SLUG, THREAD_ID)).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(tempLeftovers()).toEqual([]);

    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'second prompt');
    expect(readIndex().entries).toEqual([expect.objectContaining({ sessionId: THREAD_ID, firstPrompt: 'birth prompt', messageCount: 3 })]);
  });

  it('an unreadable index is left alone, but the record is parked for the turn end', async () => {
    const indexPath = path.join(projectsDir, SLUG, 'sessions-index.json');
    mkdirSync(path.join(projectsDir, SLUG), { recursive: true });
    writeFileSync(indexPath, '{ not json');
    await expect(service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'birth prompt')).rejects.toThrow(/unreadable/);
    expect(readFileSync(indexPath, 'utf8')).toBe('{ not json');

    writeIndex([]); // the index reads again by the turn end
    await service.updateCodexSessionTurnEnd(SLUG, THREAD_ID);
    expect(readIndex().entries).toEqual([expect.objectContaining({ sessionId: THREAD_ID, firstPrompt: 'birth prompt', messageCount: 2 })]);
  });

  it('a session deleted before the turn-end write is not written back', async () => {
    writeIndex([]);
    await service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'birth');
    await service.deleteSession(SLUG, THREAD_ID);
    await service.updateCodexSessionTurnEnd(SLUG, THREAD_ID);
    expect(readIndex().entries).toEqual([]);
  });

  it('a session deleted while its record is still parked is not written back either', async () => {
    writeIndex([]);
    const spy = vi.spyOn(fs, 'rename').mockRejectedValue(renameError('EIO'));
    try {
      await expect(service.upsertCodexSessionEntry(SLUG, THREAD_ID, 'birth')).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    // Known as codex through its park, so the missing .jsonl is no error.
    await service.deleteSession(SLUG, THREAD_ID);
    await service.updateCodexSessionTurnEnd(SLUG, THREAD_ID);
    expect(readIndex().entries).toEqual([]);
  });
});

describe('rollout location (Task 8.4)', () => {
  it('locates the rollout by threadId walk and caches the path on the entry', async () => {
    const rolloutPath = installRolloutFixture();
    writeIndex([
      { sessionId: THREAD_ID, firstPrompt: 'x', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z', provider: 'codex' },
    ]);

    const located = await service.getCodexRolloutPath(SLUG, THREAD_ID);
    expect(located).toBe(rolloutPath);
    expect(readIndex().entries[0].codexRolloutPath).toBe(rolloutPath); // cache refreshed
  });

  it('re-globs on a stale cached path (stale-able cache, never authoritative)', async () => {
    const rolloutPath = installRolloutFixture();
    writeIndex([
      { sessionId: THREAD_ID, firstPrompt: 'x', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z', provider: 'codex', codexRolloutPath: path.join(codexDir, 'gone', 'rollout-x.jsonl') },
    ]);

    const located = await service.getCodexRolloutPath(SLUG, THREAD_ID);
    expect(located).toBe(rolloutPath);
  });

  it('returns null when no rollout exists', async () => {
    writeIndex([
      { sessionId: THREAD_ID, firstPrompt: 'x', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z', provider: 'codex' },
    ]);
    expect(await service.getCodexRolloutPath(SLUG, THREAD_ID)).toBeNull();
  });

  // RU-14 14회차 #7 (+ 검증 신규-1) — null 은 "증명된 부재"여야 한다: 스토어
  // 읽기 실패를 부재로 접으면 러너 복구 판정이 완료된 턴을 미전달(①)로
  // 오판해 재전송한다. 단 "디렉터리가 아닌 항목"(macOS `.DS_Store` 류)은
  // 롤아웃이 그 아래 있을 수 없으므로 부재 증명을 깨지 않는다 — 이를 읽기
  // 실패로 치면 그 파일이 지워질 때까지 부재 확정이 영구히 막힌다(신규-1).
  it('a stray non-directory entry in the store is SKIPPED — absence stays provable (verify 신규-1)', async () => {
    writeIndex([
      { sessionId: THREAD_ID, firstPrompt: 'x', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z', provider: 'codex' },
    ]);
    // A FILE where a year directory belongs → readdir fails ENOTDIR — a
    // benign shape, not an unreadable store.
    writeFileSync(path.join(codexDir, '2026'), 'not a directory');
    expect(await service.getCodexRolloutPath(SLUG, THREAD_ID)).toBeNull();
  });

  it('a rollout FOUND despite a stray sibling entry is still returned (a hit is a hit)', async () => {
    const rolloutPath = installRolloutFixture();
    writeIndex([
      { sessionId: THREAD_ID, firstPrompt: 'x', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z', provider: 'codex' },
    ]);
    // Sorted-desc walk visits the stray (newer-named) entry first.
    writeFileSync(path.join(codexDir, '2027'), 'not a directory');
    expect(await service.getCodexRolloutPath(SLUG, THREAD_ID)).toBe(rolloutPath);
  });

  // The unproven side (EPERM/EBUSY — a held directory) is not reproducible
  // with real files cross-platform, so the classification itself is pinned:
  // the walk throws exactly when this helper says absence is unproven.
  // 2차 검증 부기: the walk's THROW path needs a behavior test, not just the
  // classifier — a held directory (EBUSY) must surface as a throw when
  // nothing was found, and never mask a hit elsewhere.
  it('a held (EBUSY) store level makes an otherwise-empty walk THROW — absence unproven', async () => {
    writeIndex([
      { sessionId: THREAD_ID, firstPrompt: 'x', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z', provider: 'codex' },
    ]);
    mkdirSync(path.join(codexDir, '2026'), { recursive: true });
    const realReaddir = fs.readdir.bind(fs);
    const spy = vi.spyOn(fs, 'readdir').mockImplementation((async (dir: unknown, ...rest: unknown[]) => {
      if (String(dir).endsWith(`${path.sep}2026`)) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      return (realReaddir as (...a: unknown[]) => Promise<unknown>)(dir, ...rest);
    }) as typeof fs.readdir);
    try {
      await expect(service.getCodexRolloutPath(SLUG, THREAD_ID)).rejects.toThrow(/unreadable/);
    } finally {
      spy.mockRestore();
    }
  });

  it('rolloutWalkErrorProvesAbsence: ENOENT/ENOTDIR prove absence; EPERM/EBUSY/EIO do not', () => {
    expect(rolloutWalkErrorProvesAbsence('ENOENT')).toBe(true);
    expect(rolloutWalkErrorProvesAbsence('ENOTDIR')).toBe(true);
    expect(rolloutWalkErrorProvesAbsence('EPERM')).toBe(false);
    expect(rolloutWalkErrorProvesAbsence('EACCES')).toBe(false);
    expect(rolloutWalkErrorProvesAbsence('EBUSY')).toBe(false);
    expect(rolloutWalkErrorProvesAbsence('EIO')).toBe(false);
    expect(rolloutWalkErrorProvesAbsence(undefined)).toBe(false);
  });
});

describe('codexHistoryParser (Task 9.1) — against the real redacted rollout snippet', () => {
  it('transforms user/assistant/tool lines, merging results by call_id, skipping reasoning + injected context', async () => {
    const messages = await parseCodexRollout(ROLLOUT_FIXTURE, THREAD_ID);

    // Real user prompts only — injected AGENTS.md/permissions wrappers skipped
    const users = messages.filter((m) => m.type === 'user');
    expect(users).toHaveLength(2);
    expect(users[0].content).toContain('HAMMOC_RESUME_XYZZY');
    expect(users[1].content).toContain('Two tasks');

    // Assistant messages present
    const assistants = messages.filter((m) => m.type === 'assistant');
    expect(assistants.length).toBeGreaterThanOrEqual(2);
    expect(assistants[0].content).toBe('OK');

    // Tool call: standalone tool_use message, id = call_id, result merged by call_id
    const tools = messages.filter((m) => m.type === 'tool_use');
    expect(tools).toHaveLength(1);
    expect(tools[0].id).toBe('call_kJGpC3FhQFqJ0z0N7Ax1Byql');
    expect(tools[0].toolName).toBe('shell_command');
    expect(tools[0].toolInput).toMatchObject({ command: 'node -p process.cwd()' });
    expect(tools[0].toolResult).toMatchObject({ success: true });
    expect(tools[0].toolResult!.output).toContain('Exit code: 0');

    // Reasoning skipped — no placeholder messages
    expect(messages.every((m) => m.content !== '' || m.type === 'tool_use')).toBe(true);
    // Linear order: first user before first assistant
    expect(messages.findIndex((m) => m.type === 'user')).toBeLessThan(messages.findIndex((m) => m.type === 'assistant'));
  });

  it('parses custom_tool_call/custom_tool_call_output (apply_patch file edits — Story 41.4 [observed])', async () => {
    // File edits ride a DIFFERENT record shape than shell calls: raw patch
    // string input + JSON-envelope output ({output, metadata.exit_code}).
    const dir = path.join(tmpRoot, 'custom-tool');
    mkdirSync(dir, { recursive: true });
    const rollout = path.join(dir, 'rollout-custom.jsonl');
    const lines = [
      JSON.stringify({
        timestamp: '2026-07-15T13:35:20.000Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          status: 'completed',
          call_id: 'call_ZHJ70INq2SdOm5rdGq0Ecb6d',
          name: 'apply_patch',
          input: '*** Begin Patch\n*** Add File: e2e-fc.txt\n+E2E_FC_414\n*** End Patch\n',
        },
      }),
      JSON.stringify({
        timestamp: '2026-07-15T13:35:21.000Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call_ZHJ70INq2SdOm5rdGq0Ecb6d',
          output: '{"output":"Success. Updated the following files:\\nA e2e-fc.txt\\n","metadata":{"exit_code":0,"duration_seconds":0.4}}',
        },
      }),
    ];
    writeFileSync(rollout, lines.join('\n') + '\n');

    const messages = await parseCodexRollout(rollout, THREAD_ID);

    const tools = messages.filter((m) => m.type === 'tool_use');
    expect(tools).toHaveLength(1);
    expect(tools[0].id).toBe('call_ZHJ70INq2SdOm5rdGq0Ecb6d');
    expect(tools[0].toolName).toBe('apply_patch');
    expect(tools[0].toolInput).toMatchObject({ input: expect.stringContaining('*** Add File: e2e-fc.txt') });
    expect(tools[0].toolResult).toMatchObject({ success: true });
    expect(tools[0].toolResult!.output).toContain('Success. Updated the following files');
  });

  it('Story 44.6: the developerInstructions injection wrapper never surfaces as a user message (run14 [observed] shape)', async () => {
    // The selected injection path (thread/start {developerInstructions}) lands the
    // Hammoc identity INSIDE codex's own composite developer message — one
    // input_text block between the <permissions instructions> and
    // <skills_instructions> blocks. developer-role response_items are skipped
    // wholesale, so NO parser change was needed; this fixture pins that the
    // 0.144.5 rollout shape (incl. the new world_state / event_msg:task_*
    // line types) restores clean.
    const dir = path.join(tmpRoot, 'ctx-injection');
    mkdirSync(dir, { recursive: true });
    const rollout = path.join(dir, 'rollout-446-injection.jsonl');
    const hammocIdentity =
      '# Hammoc Context\n\nYou are running inside Hammoc, a web-based IDE for AI-driven development workflows.\n\n## Manual Reference\n  C:\\Users\\u\\.hammoc\\docs\\manual\\INDEX.md';
    const realPrompt = 'What is the Hammoc manual index path? Reply with the exact path only.';
    const lines = [
      JSON.stringify({ timestamp: '2026-07-22T03:34:14.000Z', type: 'session_meta', payload: { id: THREAD_ID, cwd: 'C:\\w' } }),
      JSON.stringify({ timestamp: '2026-07-22T03:34:14.100Z', type: 'event_msg', payload: { type: 'task_started' } }),
      JSON.stringify({
        timestamp: '2026-07-22T03:34:14.751Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [
            { type: 'input_text', text: '<permissions instructions>\nFilesystem sandboxing defines which files can be read or written.\n</permissions instructions>' },
            { type: 'input_text', text: hammocIdentity },
            { type: 'input_text', text: '<skills_instructions>\n## Skills\nA skill is a set of instructions.\n</skills_instructions>' },
          ],
        },
      }),
      JSON.stringify({
        timestamp: '2026-07-22T03:34:14.800Z',
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n<cwd>C:\\w</cwd>\n</environment_context>' }] },
      }),
      JSON.stringify({ timestamp: '2026-07-22T03:34:14.900Z', type: 'world_state', payload: { files: [] } }),
      JSON.stringify({ timestamp: '2026-07-22T03:34:15.000Z', type: 'turn_context', payload: { model: 'gpt-5.4', effort: 'low' } }),
      JSON.stringify({
        timestamp: '2026-07-22T03:34:15.100Z',
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: realPrompt }] },
      }),
      JSON.stringify({ timestamp: '2026-07-22T03:34:15.200Z', type: 'event_msg', payload: { type: 'user_message', message: realPrompt } }),
      JSON.stringify({ timestamp: '2026-07-22T03:34:18.000Z', type: 'event_msg', payload: { type: 'agent_message', message: 'Q7ZX/INDEX.md' } }),
      JSON.stringify({
        timestamp: '2026-07-22T03:34:18.100Z',
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Q7ZX/INDEX.md' }] },
      }),
      JSON.stringify({ timestamp: '2026-07-22T03:34:18.200Z', type: 'event_msg', payload: { type: 'token_count' } }),
      JSON.stringify({ timestamp: '2026-07-22T03:34:18.300Z', type: 'event_msg', payload: { type: 'task_complete' } }),
    ];
    writeFileSync(rollout, lines.join('\n') + '\n');

    const messages = await parseCodexRollout(rollout, THREAD_ID);

    // Exactly ONE user message — the real prompt; the developer-borne identity
    // and the environment_context user-role wrapper never surface.
    const users = messages.filter((m) => m.type === 'user');
    expect(users).toHaveLength(1);
    expect(users[0].content).toBe(realPrompt);
    expect(messages.some((m) => m.content.includes('Hammoc Context'))).toBe(false);
    expect(messages.some((m) => m.content.includes('permissions instructions'))).toBe(false);
    // Assistant reply restores; the new 0.144.5 line types are silently ignored.
    const assistants = messages.filter((m) => m.type === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0].content).toBe('Q7ZX/INDEX.md');
  });
});

describe('BS-14: attachment-bearing user-message restore ([observed] rollout shape)', () => {
  // 1x1 red PNG — a real decodable image so the hash filename is meaningful
  const RED_1PX =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const PROMPT = 'Look at the attached image. Reply with exactly one lowercase word: its dominant color.';

  /** Rollout with one localImage-bearing turn in the measured wire shape:
   *  prompt input_text + `<image …>` marker + input_image (data URL) + `</image>`,
   *  and the event_msg carrying the PURE prompt + local_images[] separately. */
  function writeImageRollout(dir: string): string {
    mkdirSync(dir, { recursive: true });
    const rollout = path.join(dir, 'rollout-bs14-image.jsonl');
    const lines = [
      JSON.stringify({
        timestamp: '2026-07-17T14:00:00.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: PROMPT, images: [], local_images: ['C:\\store\\shot.png'], text_elements: [] },
      }),
      JSON.stringify({
        timestamp: '2026-07-17T14:00:00.100Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: PROMPT },
            { type: 'input_text', text: '<image name=[Image #1] path="C:\\store\\shot.png">' },
            { type: 'input_image', image_url: `data:image/png;base64,${RED_1PX}`, detail: 'high' },
            { type: 'input_text', text: '</image>' },
          ],
        },
      }),
      JSON.stringify({
        timestamp: '2026-07-17T14:00:05.000Z',
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'red' }] },
      }),
    ];
    writeFileSync(rollout, lines.join('\n') + '\n');
    return rollout;
  }

  it('restores the pure prompt text (markers stripped) + an ImageRef deduping against the send-time file', async () => {
    const { buildImageFilename, buildThumbnailFilename, getImageDir } = await import('../../utils/imageUtils.js');
    const rollout = writeImageRollout(path.join(tmpRoot, 'bs14'));
    const projectDir = path.join(projectsDir, SLUG);
    // Simulate the send-time store: imageStorageService already wrote the hash
    // file AND its thumbnail — the parser must schedule NO backfill writes
    // (deterministic: no async write racing the temp-dir cleanup).
    const filename = buildImageFilename(RED_1PX, 'image/png')!;
    const thumbFilename = buildThumbnailFilename(RED_1PX, 'image/png')!;
    const imageDir = getImageDir(projectDir, THREAD_ID);
    mkdirSync(imageDir, { recursive: true });
    writeFileSync(path.join(imageDir, filename), Buffer.from(RED_1PX, 'base64'));
    writeFileSync(path.join(imageDir, thumbFilename), Buffer.from(RED_1PX, 'base64'));

    const messages = await parseCodexRollout(rollout, THREAD_ID, { projectSlug: SLUG, projectDir });

    const users = messages.filter((m) => m.type === 'user');
    expect(users).toHaveLength(1);
    // Exact-text filter survived the attachment markers
    expect(users[0].content).toBe(PROMPT);
    // Image ref rebuilt on the same hash-deterministic URL scheme as the live broadcast
    expect(users[0].images).toEqual([
      {
        url: `/api/projects/${SLUG}/sessions/${THREAD_ID}/images/${filename}`,
        thumbnailUrl: `/api/projects/${SLUG}/sessions/${THREAD_ID}/images/${thumbFilename}`,
        mimeType: 'image/png',
        name: 'shot.png', // display name from the wrapper path basename
      },
    ]);
    expect(messages.filter((m) => m.type === 'assistant')).toHaveLength(1);
  });

  it('without imageContext the text still restores and image refs are skipped', async () => {
    const rollout = writeImageRollout(path.join(tmpRoot, 'bs14-noctx'));
    const messages = await parseCodexRollout(rollout, THREAD_ID);
    const users = messages.filter((m) => m.type === 'user');
    expect(users).toHaveLength(1);
    expect(users[0].content).toBe(PROMPT);
    expect(users[0].images).toBeUndefined();
  });

  it('strips in-wrapper substitution text (the PDF silent-drop shape) so the message still restores', async () => {
    const dir = path.join(tmpRoot, 'bs14-pdf');
    mkdirSync(dir, { recursive: true });
    const rollout = path.join(dir, 'rollout-bs14-pdf.jsonl');
    const q = 'What does the attached document say?';
    writeFileSync(
      rollout,
      [
        JSON.stringify({
          timestamp: '2026-07-17T14:10:00.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: q, images: [], local_images: ['C:\\store\\doc.pdf'], text_elements: [] },
        }),
        JSON.stringify({
          timestamp: '2026-07-17T14:10:00.100Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: q },
              { type: 'input_text', text: '<image name=[Image #1] path="C:\\store\\doc.pdf">' },
              { type: 'input_text', text: 'image content omitted because it could not be processed' },
              { type: 'input_text', text: '</image>' },
            ],
          },
        }),
      ].join('\n') + '\n'
    );

    const messages = await parseCodexRollout(rollout, THREAD_ID, {
      projectSlug: SLUG,
      projectDir: path.join(projectsDir, SLUG),
    });
    const users = messages.filter((m) => m.type === 'user');
    expect(users).toHaveLength(1);
    expect(users[0].content).toBe(q);
    // No input_image block — the engine never read it. The path is outside the
    // project's image root, so it is never opened: a name-only chip, marked unread.
    expect(users[0].images).toEqual([
      { url: '', mimeType: 'application/pdf', name: 'doc.pdf', unreadableByEngine: true },
    ]);
  });

  describe('RU-08 v2 #28: an attachment the engine dropped unread keeps its chip', () => {
    const PRE_ALLOCATED = 'pre-allocated-send-session';

    function writeDroppedRollout(dir: string, wrapperPath: string): string {
      mkdirSync(dir, { recursive: true });
      const rollout = path.join(dir, 'rollout-dropped.jsonl');
      writeFileSync(
        rollout,
        [
          JSON.stringify({
            timestamp: '2026-11-04T10:00:00.000Z',
            type: 'event_msg',
            payload: { type: 'user_message', message: PROMPT, images: [], local_images: [wrapperPath], text_elements: [] },
          }),
          JSON.stringify({
            timestamp: '2026-11-04T10:00:00.100Z',
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'user',
              content: [
                { type: 'input_text', text: PROMPT },
                { type: 'input_text', text: `<image name=[Image #1] path="${wrapperPath}">` },
                { type: 'input_text', text: 'image content omitted because it could not be processed' },
                { type: 'input_text', text: '</image>' },
              ],
            },
          }),
        ].join('\n') + '\n'
      );
      return rollout;
    }

    it('restores the stored send-time file (pre-allocated session dir) as a chip marked unread', async () => {
      const { buildImageFilename, buildThumbnailFilename, getImageDir } = await import('../../utils/imageUtils.js');
      const projectDir = path.join(projectsDir, SLUG);
      const filename = buildImageFilename(RED_1PX, 'image/png')!;
      const thumbFilename = buildThumbnailFilename(RED_1PX, 'image/png')!;
      // Send time stored the attachment under the session id allocated before the thread existed.
      const sendDir = getImageDir(projectDir, PRE_ALLOCATED);
      mkdirSync(sendDir, { recursive: true });
      writeFileSync(path.join(sendDir, filename), Buffer.from(RED_1PX, 'base64'));
      // Thumbnail already in the thread's dir — no async backfill racing the cleanup.
      const threadDir = getImageDir(projectDir, THREAD_ID);
      mkdirSync(threadDir, { recursive: true });
      writeFileSync(path.join(threadDir, thumbFilename), Buffer.from(RED_1PX, 'base64'));

      const rollout = writeDroppedRollout(path.join(tmpRoot, 'dropped'), path.join(sendDir, filename));
      const messages = await parseCodexRollout(rollout, THREAD_ID, { projectSlug: SLUG, projectDir });

      const users = messages.filter((m) => m.type === 'user');
      expect(users).toHaveLength(1);
      expect(users[0].content).toBe(PROMPT); // substitution text still stripped
      expect(users[0].images).toEqual([
        {
          url: `/api/projects/${SLUG}/sessions/${THREAD_ID}/images/${filename}`,
          thumbnailUrl: `/api/projects/${SLUG}/sessions/${THREAD_ID}/images/${thumbFilename}`,
          mimeType: 'image/png',
          name: filename,
          unreadableByEngine: true,
        },
      ]);
      expect(existsSync(path.join(threadDir, filename))).toBe(true);
    });

    it('never reads a wrapper path outside the project image root — name-only chip, marked unread', async () => {
      const outside = path.join(tmpRoot, 'elsewhere', 'secret.png');
      mkdirSync(path.dirname(outside), { recursive: true });
      writeFileSync(outside, Buffer.from(RED_1PX, 'base64'));
      const rollout = writeDroppedRollout(path.join(tmpRoot, 'dropped-outside'), outside);
      const messages = await parseCodexRollout(rollout, THREAD_ID, {
        projectSlug: SLUG,
        projectDir: path.join(projectsDir, SLUG),
      });
      const users = messages.filter((m) => m.type === 'user');
      expect(users[0].images).toEqual([{ url: '', mimeType: 'image/png', name: 'secret.png', unreadableByEngine: true }]);
    });

    it('a wrapper the engine did read (input_image inside) carries no unread mark', async () => {
      const { buildThumbnailFilename, getImageDir } = await import('../../utils/imageUtils.js');
      const projectDir = path.join(projectsDir, SLUG);
      const threadDir = getImageDir(projectDir, THREAD_ID);
      mkdirSync(threadDir, { recursive: true });
      writeFileSync(path.join(threadDir, buildThumbnailFilename(RED_1PX, 'image/png')!), Buffer.from(RED_1PX, 'base64'));
      const rollout = writeImageRollout(path.join(tmpRoot, 'read-ok'));
      const messages = await parseCodexRollout(rollout, THREAD_ID, { projectSlug: SLUG, projectDir });
      const users = messages.filter((m) => m.type === 'user');
      expect(users[0].images).toHaveLength(1);
      expect(users[0].images![0].unreadableByEngine).toBeUndefined();
    });
  });

  it('restores a bare data-URL send (image{url} carrier — no wrapper markers) with a fallback name', async () => {
    const dir = path.join(tmpRoot, 'bs14-dataurl');
    mkdirSync(dir, { recursive: true });
    const rollout = path.join(dir, 'rollout-bs14-dataurl.jsonl');
    const q = 'Dominant color?';
    writeFileSync(
      rollout,
      [
        JSON.stringify({
          timestamp: '2026-07-17T14:20:00.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: q, images: [`data:image/png;base64,${RED_1PX}`], local_images: [], text_elements: [] },
        }),
        JSON.stringify({
          timestamp: '2026-07-17T14:20:00.100Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: q },
              { type: 'input_image', image_url: `data:image/png;base64,${RED_1PX}` },
            ],
          },
        }),
      ].join('\n') + '\n'
    );

    const { buildImageFilename, buildThumbnailFilename, getImageDir } = await import('../../utils/imageUtils.js');
    const projectDir = path.join(projectsDir, SLUG);
    const messages = await parseCodexRollout(rollout, THREAD_ID, {
      projectSlug: SLUG,
      projectDir,
    });
    const users = messages.filter((m) => m.type === 'user');
    expect(users).toHaveLength(1);
    expect(users[0].content).toBe(q);
    expect(users[0].images).toHaveLength(1);
    expect(users[0].images![0].name).toBe('image-1');
    expect(users[0].images![0].url).toMatch(/\/images\/[a-f0-9]{16}\.png$/);

    // The lazy backfill (fire-and-forget) must actually materialize the file
    // and thumbnail — wait for it so the assertion is real AND no async write
    // races the afterEach temp-dir removal.
    const imageDir = getImageDir(projectDir, THREAD_ID);
    const filePath = path.join(imageDir, buildImageFilename(RED_1PX, 'image/png')!);
    const thumbPath = path.join(imageDir, buildThumbnailFilename(RED_1PX, 'image/png')!);
    const deadline = Date.now() + 5000;
    while ((!existsSync(filePath) || !existsSync(thumbPath)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(existsSync(filePath)).toBe(true);
    expect(existsSync(thumbPath)).toBe(true);
  });
});

/**
 * A tool output is not always a string. `imagegen` answers with a content-block
 * ARRAY carrying the picture inline as a data URL; stringifying it put megabytes
 * of base64 into the restored transcript, where the card rendered a wall of
 * gibberish instead of the image.
 */
describe('tool outputs delivered as content-block arrays (imagegen restore)', () => {
  const RED_1PX =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const SAVED_NOTE = 'Generated images are saved to C:\\Users\\me\\.codex\\generated_images\\t as call_1.png by default.';

  function writeImagegenRollout(dir: string): string {
    mkdirSync(dir, { recursive: true });
    const rollout = path.join(dir, 'rollout-imagegen.jsonl');
    writeFileSync(
      rollout,
      [
        JSON.stringify({
          timestamp: '2026-08-19T09:09:00.000Z',
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'imagegen',
            namespace: 'image_gen',
            call_id: 'call_1',
            arguments: JSON.stringify({ prompt: 'a flat red circle' }),
          },
        }),
        JSON.stringify({
          timestamp: '2026-08-19T09:09:36.000Z',
          type: 'response_item',
          payload: {
            type: 'function_call_output',
            call_id: 'call_1',
            output: [
              { type: 'input_image', image_url: `data:image/png;base64,${RED_1PX}`, detail: 'high' },
              { type: 'input_text', text: SAVED_NOTE },
            ],
          },
        }),
      ].join('\n') + '\n'
    );
    return rollout;
  }

  it('splits the array into readable text + a stored image ref, never inline base64', async () => {
    const rollout = writeImagegenRollout(path.join(tmpRoot, 'imagegen'));
    const projectDir = path.join(projectsDir, SLUG);

    const messages = await parseCodexRollout(rollout, THREAD_ID, { projectSlug: SLUG, projectDir });

    const tool = messages.find((m) => m.type === 'tool_use');
    expect(tool).toBeDefined();
    expect(tool!.toolName).toBe('imagegen');
    expect(tool!.toolInput).toEqual({ prompt: 'a flat red circle' });
    expect(tool!.toolResult?.success).toBe(true);
    expect(tool!.toolResult?.output).toBe(SAVED_NOTE);
    expect(tool!.toolResult?.output).not.toContain(RED_1PX);
    expect(tool!.toolResult?.images).toHaveLength(1);
    expect(tool!.toolResult!.images![0].url).toMatch(/\/images\/[a-f0-9]{16}\.png$/);
    // The materialized file is what the URL resolves to. The write is
    // synchronous (the live emit must not outrun it); only the thumbnail is
    // best-effort — wait for it so no stray write races the temp-dir cleanup.
    const { buildImageFilename, buildThumbnailFilename, getImageDir } = await import('../../utils/imageUtils.js');
    const imageDir = getImageDir(projectDir, THREAD_ID);
    const filePath = path.join(imageDir, buildImageFilename(RED_1PX, 'image/png')!);
    expect(existsSync(filePath)).toBe(true);

    const thumbPath = path.join(imageDir, buildThumbnailFilename(RED_1PX, 'image/png')!);
    const deadline = Date.now() + 5000;
    while (!existsSync(thumbPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(existsSync(thumbPath)).toBe(true);
  });

  it('without an image context the note still restores and the picture is dropped, not inlined', async () => {
    const rollout = writeImagegenRollout(path.join(tmpRoot, 'imagegen-noctx'));

    const messages = await parseCodexRollout(rollout, THREAD_ID);

    const tool = messages.find((m) => m.type === 'tool_use');
    expect(tool!.toolResult?.output).toBe(SAVED_NOTE);
    expect(tool!.toolResult?.images).toBeUndefined();
  });
});

// ISSUE-198: Codex swaps an idle thread's rollout for `<name>.jsonl.zst` (and back on resume).
describe.skipIf(!zstdOk)('compressed rollouts (ISSUE-198)', () => {
  const compress = (plain: string): string => {
    const zst = `${plain}.zst`;
    writeFileSync(zst, zlib.zstdCompressSync(readFileSync(plain)));
    unlinkSync(plain);
    return zst;
  };
  const entry = (extra: Partial<SessionsIndex['entries'][number]> = {}) => ({
    sessionId: THREAD_ID, firstPrompt: 'x', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z', provider: 'codex' as const, ...extra,
  });

  it('finds a compressed rollout and restores, searches and reads settings from it as from the plain one', async () => {
    const plain = installRolloutFixture();
    const expected = await parseCodexRollout(plain, THREAD_ID);
    const word = expected.find((m) => m.type === 'assistant' && typeof m.content === 'string' && m.content.length > 8)!.content as string;
    const zst = compress(plain);
    writeIndex([entry()]);

    expect(await service.getCodexRolloutPath(SLUG, THREAD_ID)).toBe(zst);
    const restored = await service.getSessionMessages(SLUG, THREAD_ID, { limit: 100, offset: 0 });
    expect(restored!.messages.map((m) => [m.type, m.content])).toEqual(expected.map((m) => [m.type, m.content]));
    const hits = await service.listSessionsBySlug(SLUG, { query: word.slice(0, 8), searchContent: true });
    expect(hits!.sessions.map((s) => s.sessionId)).toEqual([THREAD_ID]);
  });

  it('follows the swap both ways from the cached path and refreshes the cache', async () => {
    const plain = installRolloutFixture();
    writeIndex([entry({ codexRolloutPath: plain })]);
    const zst = compress(plain);
    expect(await service.getCodexRolloutPath(SLUG, THREAD_ID)).toBe(zst);
    expect(readIndex().entries[0].codexRolloutPath).toBe(zst);

    writeFileSync(plain, zlib.zstdDecompressSync(readFileSync(zst)));
    unlinkSync(zst);
    expect(await service.getCodexRolloutPath(SLUG, THREAD_ID)).toBe(plain);
    expect(readIndex().entries[0].codexRolloutPath).toBe(plain);
  });

  it('reads the latest settings from a compressed rollout, newest first', async () => {
    const plain = installRolloutFixture();
    writeIndex([entry()]);
    writeFileSync(plain, [
      JSON.stringify({ type: 'turn_context', payload: { model: 'older', effort: 'low', approval_policy: 'on-request', sandbox_policy: { type: 'workspace-write' } } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4', effort: 'high', approval_policy: 'never', sandbox_policy: { type: 'danger-full-access' } } }),
      '',
    ].join('\n'));
    compress(plain);
    expect(await service.getCodexSessionSettings(SLUG, THREAD_ID)).toMatchObject({ model: 'gpt-5.4', effort: 'high', approvalPolicy: 'never' });
  });
});

describe('getSessionMessages codex routing (Task 9.2)', () => {
  it('routes codex sessions to the rollout parser with tail pagination and empty branchPoints', async () => {
    installRolloutFixture();
    writeIndex([
      { sessionId: THREAD_ID, firstPrompt: 'x', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z', provider: 'codex' },
    ]);

    const result = await service.getSessionMessages(SLUG, THREAD_ID, { limit: 2, offset: 0 });
    expect(result).not.toBeNull();
    expect(result!.branchPoints).toEqual({});
    expect(result!.lastAgentCommand).toBeNull();
    expect(result!.messages).toHaveLength(2); // tail slice
    expect(result!.pagination.hasMore).toBe(true);
    // Tail = the most recent messages
    const all = await service.getSessionMessages(SLUG, THREAD_ID, { limit: 100, offset: 0 });
    expect(result!.messages).toEqual(all!.messages.slice(-2));
  });

  it('hands out copies — a later in-place output merge never rewrites messages already returned (Story 57.2)', async () => {
    const rolloutPath = installRolloutFixture();
    writeIndex([
      { sessionId: THREAD_ID, firstPrompt: 'x', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z', provider: 'codex' },
    ]);
    // Split the fixture between the tool call and its output: the first read sees
    // the call only, the append then merges the output onto the cached call message.
    const lines = readFileSync(ROLLOUT_FIXTURE, 'utf8').split('\n').filter(Boolean);
    const outputIdx = lines.findIndex((l) => l.includes('"function_call_output"'));
    writeFileSync(rolloutPath, lines.slice(0, outputIdx).join('\n') + '\n');

    const first = await service.getSessionMessages(SLUG, THREAD_ID, { limit: 100, offset: 0 });
    const callBefore = first!.messages.find((m) => m.type === 'tool_use')!;
    expect(callBefore.toolResult).toBeUndefined();

    writeFileSync(rolloutPath, lines.join('\n') + '\n');
    const second = await service.getSessionMessages(SLUG, THREAD_ID, { limit: 100, offset: 0 });
    const callAfter = second!.messages.find((m) => m.id === callBefore.id)!;
    expect(callAfter.toolResult).toBeDefined();
    // The earlier result is untouched — a canonical already sent stays as sent.
    expect(callBefore.toolResult).toBeUndefined();
    expect(callAfter).not.toBe(callBefore);
  });

  it('returns null for a codex session whose rollout cannot be located', async () => {
    writeIndex([
      { sessionId: THREAD_ID, firstPrompt: 'x', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z', provider: 'codex' },
    ]);
    expect(await service.getSessionMessages(SLUG, THREAD_ID, {})).toBeNull();
  });

  it('claude sessions keep the existing JSONL path (regression)', async () => {
    writeClaudeJsonl('claude-1', 'hello there');
    writeIndex([
      { sessionId: 'claude-1', firstPrompt: 'hello there', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z' },
    ]);
    const result = await service.getSessionMessages(SLUG, 'claude-1', {});
    expect(result).not.toBeNull();
    expect(result!.messages.some((m) => m.type === 'user' && m.content.includes('hello there'))).toBe(true);
  });
});

describe('getLastContextUsage (ring seed on session re-entry, 2026-09-10)', () => {
  const CODEX_ID = '019f5a56-0000-7743-8d4d-bd5bf4874e0b';

  function writeCodexRollout(lines: string[]): void {
    const dayDir = path.join(codexDir, '2026', '09', '10');
    mkdirSync(dayDir, { recursive: true });
    writeFileSync(path.join(dayDir, `rollout-2026-09-10T00-00-00-${CODEX_ID}.jsonl`), lines.join('\n') + '\n');
  }

  const tokenCountLine = (input: number, cached: number, output: number, window: number) =>
    JSON.stringify({ timestamp: 't', type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output }, model_context_window: window } } });

  it('claude: seeds from the LAST assistant line usage, window derived from the model', async () => {
    const dir = path.join(projectsDir, SLUG);
    mkdirSync(dir, { recursive: true });
    const lines = [
      JSON.stringify({ uuid: 'u1', type: 'user', message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ uuid: 'a1', type: 'assistant', message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [], usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 } } }),
      JSON.stringify({ uuid: 'a2', type: 'assistant', message: { role: 'assistant', model: 'claude-opus-4-8', content: [], usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 20, cache_creation_input_tokens: 10 } } }),
    ];
    writeFileSync(path.join(dir, 'seed-c1.jsonl'), lines.join('\n') + '\n');

    const seed = await service.getLastContextUsage(SLUG, 'seed-c1');
    expect(seed).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadInputTokens: 20,
      cacheCreationInputTokens: 10,
      // The transcript records no cost: a placeholder flagged unknown, not $0 (RU-09.1.2 v2 #50).
      totalCostUSD: 0,
      costUnknown: true,
      contextWindow: 1_000_000, // opus auto-1M
      model: 'claude-opus-4-8',
    });
  });

  it('claude: a compact_boundary AFTER the last usage seeds zeros (stale pre-compact numbers)', async () => {
    const dir = path.join(projectsDir, SLUG);
    mkdirSync(dir, { recursive: true });
    const lines = [
      JSON.stringify({ uuid: 'a1', type: 'assistant', message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [], usage: { input_tokens: 180_000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }),
      JSON.stringify({ uuid: 'cb1', type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual', preTokens: 180_500 } }),
    ];
    writeFileSync(path.join(dir, 'seed-c2.jsonl'), lines.join('\n') + '\n');

    const seed = await service.getLastContextUsage(SLUG, 'seed-c2');
    expect(seed).toMatchObject({ inputTokens: 0, outputTokens: 0, contextWindow: 200_000, costUnknown: true });
  });

  it('claude: usage exceeding the derived window promotes it to 1M (explicit [1m] runs are bare in JSONL)', async () => {
    const dir = path.join(projectsDir, SLUG);
    mkdirSync(dir, { recursive: true });
    const lines = [
      JSON.stringify({ uuid: 'a1', type: 'assistant', message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [], usage: { input_tokens: 400_000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }),
    ];
    writeFileSync(path.join(dir, 'seed-c3.jsonl'), lines.join('\n') + '\n');

    const seed = await service.getLastContextUsage(SLUG, 'seed-c3');
    expect(seed!.contextWindow).toBe(1_000_000);
  });

  it('codex: seeds from the last token_count (split into uncached + cached; window as reported)', async () => {
    writeIndex([
      { sessionId: CODEX_ID, firstPrompt: 'hi', messageCount: 1, created: 't', modified: 't', provider: 'codex' },
    ]);
    writeCodexRollout([
      tokenCountLine(10_000, 8_000, 100, 258_400),
      tokenCountLine(68_617, 68_224, 184, 258_400),
    ]);

    const seed = await service.getLastContextUsage(SLUG, CODEX_ID);
    expect(seed).toEqual({
      inputTokens: 68_617 - 68_224,
      outputTokens: 184,
      cacheReadInputTokens: 68_224,
      cacheCreationInputTokens: 0,
      totalCostUSD: 0,
      contextWindow: 258_400,
    });
    // Codex's 0 is the live design value (subscription pool), not an unknown (RU-09.1.2 v2 #50).
    expect(seed).not.toHaveProperty('costUnknown');
  });

  it('codex: a trailing compacted event seeds zeros; info:null token_counts are skipped', async () => {
    writeIndex([
      { sessionId: CODEX_ID, firstPrompt: 'hi', messageCount: 1, created: 't', modified: 't', provider: 'codex' },
    ]);
    writeCodexRollout([
      tokenCountLine(200_000, 190_000, 300, 258_400),
      JSON.stringify({ timestamp: 't', type: 'compacted', payload: { message: '', replacement_history: [] } }),
      // real capture shape: token_count can carry info:null — must be skipped, not crash
      JSON.stringify({ timestamp: 't', type: 'event_msg', payload: { type: 'token_count', info: null } }),
    ]);

    const seed = await service.getLastContextUsage(SLUG, CODEX_ID);
    expect(seed).toMatchObject({ inputTokens: 0, outputTokens: 0, contextWindow: 258_400 });
  });

  it.each([false, true])('codex: restores usage before a 17MiB output with trailing compaction=%s', async (compacted) => {
    writeIndex([{ sessionId: CODEX_ID, firstPrompt: 'hi', messageCount: 1, created: 't', modified: 't', provider: 'codex' }]);
    writeCodexRollout([
      tokenCountLine(50_000, 10_000, 1000, 258_400),
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'huge', output: 'x'.repeat(17 * 1024 * 1024) } }),
      ...(compacted ? [JSON.stringify({ type: 'compacted', payload: { message: '', replacement_history: [] } })] : []),
    ]);
    expect(await service.getLastContextUsage(SLUG, CODEX_ID)).toMatchObject({
      inputTokens: compacted ? 0 : 40_000, cacheReadInputTokens: compacted ? 0 : 10_000,
      outputTokens: compacted ? 0 : 1000, contextWindow: 258_400,
    });
  });

  it('returns null when there is nothing to seed from (missing file / no usage lines)', async () => {
    expect(await service.getLastContextUsage(SLUG, 'nonexistent-session')).toBeNull();
  });
});

/**
 * RU-08 v2 #1 / ISSUE-171 — a forked thread's rollout (cli 0.159.3+) holds only
 * its own turns plus a cut (`history_base`) into the source file; restore,
 * search and export prepend the source prefix. Line shapes follow the real
 * 0.164.0 fork rollouts (ordinal on every line, the fork's ordinals continue
 * from the cut).
 */
describe('forked codex threads restore their source history (RU-08 v2 #1)', () => {
  const SRC = 'bbbbbbbb-0000-4000-8000-000000000001';
  const FORK = 'bbbbbbbb-0000-4000-8000-000000000002';
  const FORK2 = 'bbbbbbbb-0000-4000-8000-000000000003';
  const line = (ordinal: number, type: string, payload: Record<string, unknown>) =>
    JSON.stringify({ timestamp: TS, ordinal, type, payload }) + '\n';
  const meta = (ordinal: number, id: string, fork?: { from: string; cut: number; endByte: number }) =>
    line(ordinal, 'session_meta', {
      id,
      ...(fork && {
        forked_from_id: fork.from,
        forked_from_ordinal_exclusive: fork.cut,
        history_mode: 'paginated',
        history_base: { thread_id: fork.from, end_ordinal_exclusive: fork.cut, end_byte_offset: fork.endByte },
      }),
    });
  const exchange = (ordinal: number, n: number) =>
    line(ordinal, 'event_msg', { type: 'user_message', message: `prompt ${n}` }) +
    line(ordinal + 1, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: `prompt ${n}` }] }) +
    line(ordinal + 2, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `answer ${n}` }] });
  const write = (threadId: string, content: string) => {
    const dayDir = path.join(codexDir, '2026', '10', '24');
    mkdirSync(dayDir, { recursive: true });
    const target = path.join(dayDir, `rollout-2026-10-24T13-36-11-${threadId}.jsonl`);
    writeFileSync(target, content);
    return target;
  };
  const indexAll = (...ids: string[]) =>
    writeIndex(ids.map((sessionId) => ({
      sessionId, firstPrompt: 'x', messageCount: 2, created: '2026-10-24T00:00:00Z', modified: '2026-10-24T00:00:00Z', provider: 'codex' as const,
    })));
  const contents = async (sessionId: string) =>
    (await service.getSessionMessages(SLUG, sessionId, { limit: 100, offset: 0 }))!.messages.map((m) => m.content);
  /** Source: two exchanges, the fork's cut, then a third exchange made AFTER the fork. */
  function forkScenario() {
    const before = meta(0, SRC) + exchange(1, 1) + exchange(4, 2);
    const cut = Buffer.byteLength(before);
    write(SRC, before + exchange(7, 3));
    write(FORK, meta(7, FORK, { from: SRC, cut: 7, endByte: cut }) + exchange(8, 9));
    return { cut };
  }

  it('restores the source prefix up to the cut, then the fork turns', async () => {
    forkScenario();
    indexAll(SRC, FORK);
    expect(await contents(FORK)).toEqual(['prompt 1', 'answer 1', 'prompt 2', 'answer 2', 'prompt 9', 'answer 9']);
    // The source itself is unchanged — its post-fork turn stays its own.
    expect(await contents(SRC)).toEqual(['prompt 1', 'answer 1', 'prompt 2', 'answer 2', 'prompt 3', 'answer 3']);
  });

  it('follows a fork of a fork back to the root', async () => {
    forkScenario();
    const fork1 = readFileSync(path.join(codexDir, '2026', '10', '24', `rollout-2026-10-24T13-36-11-${FORK}.jsonl`), 'utf8');
    write(FORK2, meta(11, FORK2, { from: FORK, cut: 11, endByte: Buffer.byteLength(fork1) }) + exchange(12, 10));
    indexAll(SRC, FORK, FORK2);
    expect(await contents(FORK2)).toEqual([
      'prompt 1', 'answer 1', 'prompt 2', 'answer 2', 'prompt 9', 'answer 9', 'prompt 10', 'answer 10',
    ]);
  });

  it('the full-file parse (export path) takes the same inherited prefix', async () => {
    forkScenario();
    indexAll(SRC, FORK);
    const forkPath = (await service.getCodexRolloutPath(SLUG, FORK))!;
    const ancestry = await resolveCodexForkAncestry(forkPath, service.codexRolloutLocator(SLUG));
    expect((await parseCodexRollout(forkPath, FORK, undefined, ancestry)).map((m) => m.content)).toEqual([
      'prompt 1', 'answer 1', 'prompt 2', 'answer 2', 'prompt 9', 'answer 9',
    ]);
  });

  it('restores only the fork turns when the source rollout is gone', async () => {
    write(FORK, meta(7, FORK, { from: SRC, cut: 7, endByte: 500 }) + exchange(8, 9));
    indexAll(FORK);
    expect(await contents(FORK)).toEqual(['prompt 9', 'answer 9']);
  });

  it('does not prepend anything to a fork that carries its copied history inline (no cut)', async () => {
    // 0.107-era fork / engine-spawned sub-agent: forked_from_id without history_base.
    write(SRC, meta(0, SRC) + exchange(1, 1));
    write(FORK, line(0, 'session_meta', { id: FORK, forked_from_id: SRC }) + exchange(1, 1) + exchange(4, 9));
    indexAll(SRC, FORK);
    expect(await contents(FORK)).toEqual(['prompt 1', 'answer 1', 'prompt 9', 'answer 9']);
  });

  it('content search on a fork covers the inherited history, not the source turns after the cut', async () => {
    forkScenario();
    indexAll(SRC, FORK);
    const hits = async (q: string) =>
      (await service.listSessionsBySlug(SLUG, { query: q, searchContent: true }))!.sessions.map((s) => s.sessionId).sort();
    expect(await hits('answer 2')).toEqual([SRC, FORK].sort());
    expect(await hits('answer 3')).toEqual([SRC]);
  });
});

describe('rolloutContainsConversationText — wrapper-shaped prompts (RU-08 v2 #18)', () => {
  const WRAPPER = '<environment_context>\n<cwd>D:/kumquat-dir</cwd>\n</environment_context>';

  it('finds a wrapper-shaped prompt a prompt event confirms (the restore shows it)', async () => {
    const file = installRollout('aaaaaaaa-0000-4000-8000-000000000018', [userEvent(WRAPPER), userMsg(WRAPPER), assistantMsg('ok')]);
    expect((await parseCodexRollout(file, 'x')).map((m) => m.content)).toContain(WRAPPER);
    expect(await rolloutContainsConversationText(file, 'kumquat-dir')).toBe(true);
  });

  it('still skips an unconfirmed injected wrapper', async () => {
    const file = installRollout('aaaaaaaa-0000-4000-8000-000000000019', [userMsg(WRAPPER), assistantMsg('ok')]);
    expect(await rolloutContainsConversationText(file, 'kumquat-dir')).toBe(false);
  });
});

// RU-09.1.2 v2 #43: a codex delete asks the engine to delete the thread from its own store
// (rollout, state rows, auto-review threads); the rollout unlink is only the fallback.
describe('codex delete goes through the engine (RU-09.1.2 v2 #43)', () => {
  const entryOf = (sessionId: string, provider?: 'codex') => ({
    sessionId, firstPrompt: 'x', messageCount: 2, created: '2026-07-13T00:00:00Z', modified: '2026-07-13T00:00:00Z', ...(provider && { provider }),
  });
  function engineService(answer: (ids: readonly string[]) => Promise<ReadonlySet<string>>) {
    const deleter = vi.fn(async (ids: readonly string[]) => ({ deleted: await answer(ids), stillReferenced: new Set<string>() }));
    return { deleter, svc: new SessionService({ claudeProjectsDir: projectsDir, codexSessionsDir: codexDir, codexThreadDeleter: deleter }) };
  }

  it('a single delete hands the thread to the engine and leaves its store to it', async () => {
    const rolloutPath = installRolloutFixture();
    writeIndex([entryOf(THREAD_ID, 'codex')]);
    const { deleter, svc } = engineService(async (ids) => new Set(ids));

    await svc.deleteSession(SLUG, THREAD_ID);

    expect(deleter).toHaveBeenCalledWith([THREAD_ID]);
    expect(existsSync(rolloutPath)).toBe(true); // the engine's delete owns it (the fake does nothing)
    expect(readIndex().entries).toHaveLength(0);
  });

  it.each([
    ['answers without the thread', async () => new Set<string>()],
    ['fails', async () => { throw new Error('engine down'); }],
  ])('when the engine %s, the rollout is unlinked and the delete still succeeds', async (_label, answer) => {
    const rolloutPath = installRolloutFixture();
    writeIndex([entryOf(THREAD_ID, 'codex')]);
    const { svc } = engineService(answer as never);

    await svc.deleteSession(SLUG, THREAD_ID);

    expect(existsSync(rolloutPath)).toBe(false);
    expect(readIndex().entries).toHaveLength(0);
  });

  it('a batch hands all its codex threads to one engine call and none of its claude sessions', async () => {
    installRolloutFixture();
    writeClaudeJsonl('claude-1');
    writeIndex([entryOf('claude-1'), entryOf(THREAD_ID, 'codex'), entryOf('codex-2', 'codex')]);
    const { deleter, svc } = engineService(async (ids) => new Set(ids));

    expect(await svc.deleteSessions(SLUG, ['claude-1', THREAD_ID, 'codex-2'])).toEqual({
      deleted: 3, failed: 0, deletedIds: ['claude-1', THREAD_ID, 'codex-2'],
    });
    expect(deleter).toHaveBeenCalledTimes(1);
    expect(deleter).toHaveBeenCalledWith([THREAD_ID, 'codex-2']);
  });

  it('a claude delete never asks the engine', async () => {
    writeClaudeJsonl('claude-1');
    writeIndex([entryOf('claude-1')]);
    const { deleter, svc } = engineService(async (ids) => new Set(ids));

    await svc.deleteSession(SLUG, 'claude-1');
    expect(deleter).not.toHaveBeenCalled();
  });

  it('a project delete hands its codex sessions to the engine, falling back for the ones it did not delete', async () => {
    const rolloutPath = installRolloutFixture();
    const { deleter, svc } = engineService(async () => new Set(['codex-2']));

    await svc.forgetDeletedProjectSessions(SLUG, [
      { sessionId: 'claude-1', codex: false },
      { sessionId: THREAD_ID, codex: true, codexRolloutPath: rolloutPath },
      { sessionId: 'codex-2', codex: true },
    ]);

    expect(deleter).toHaveBeenCalledTimes(1);
    expect(deleter).toHaveBeenCalledWith([THREAD_ID, 'codex-2']);
    expect(existsSync(rolloutPath)).toBe(false); // THREAD_ID was not deleted by the engine
  });
});

// RU-09.1.2 v2 #44: a fork's rollout holds only a cut into its source's, and the engine refuses
// to delete a source while a fork of it is there (observed 0.164.0: -32600 "forked history still
// references it"). The delete keeps that source in the engine's store, puts forks first, and
// deletes the source again once its last fork is gone.
describe('codex delete keeps a fork source until its last fork goes (RU-09.1.2 v2 #44)', () => {
  const SRC = 'cccccccc-0000-4000-8000-000000000001';
  const FORK = 'cccccccc-0000-4000-8000-000000000002';
  const FORK2 = 'cccccccc-0000-4000-8000-000000000003';
  const FF = 'cccccccc-0000-4000-8000-000000000004';
  const line = (ordinal: number, type: string, payload: Record<string, unknown>) =>
    JSON.stringify({ timestamp: TS, ordinal, type, payload }) + '\n';
  const exchange = (ordinal: number, n: number) =>
    line(ordinal, 'event_msg', { type: 'user_message', message: `prompt ${n}` }) +
    line(ordinal + 1, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: `prompt ${n}` }] }) +
    line(ordinal + 2, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `answer ${n}` }] });
  const dayDir = () => path.join(codexDir, '2026', '11', '22');
  const rolloutPathOf = (threadId: string) => path.join(dayDir(), `rollout-2026-11-22T10-00-00-${threadId}.jsonl`);
  /** `threadId` with one exchange (`n`); a fork cuts its source after the source's whole file. */
  function writeThread(threadId: string, n: number, from?: string) {
    mkdirSync(dayDir(), { recursive: true });
    const meta = line(0, 'session_meta', {
      id: threadId,
      ...(from && {
        forked_from_id: from,
        history_base: { thread_id: from, end_ordinal_exclusive: 4, end_byte_offset: readFileSync(rolloutPathOf(from)).length },
      }),
    });
    writeFileSync(rolloutPathOf(threadId), meta + exchange(from ? 4 : 1, n));
  }
  const indexAll = (...ids: string[]) =>
    writeIndex(ids.map((sessionId) => ({
      sessionId, firstPrompt: 'x', messageCount: 2, created: '2026-11-22T00:00:00Z', modified: '2026-11-22T00:00:00Z', provider: 'codex' as const,
    })));
  const inStore = (id: string) => existsSync(rolloutPathOf(id));

  /** The engine's store over the rollout files: a thread a remaining thread forks from is refused. */
  function fakeEngine() {
    const calls: string[][] = [];
    const deleter = async (ids: readonly string[]) => {
      calls.push([...ids]);
      const deleted = new Set<string>();
      const stillReferenced = new Set<string>();
      for (const id of ids) {
        if (!inStore(id)) continue; // no such thread — a failure
        const referenced = readdirSync(dayDir()).some((name) => {
          const first = readFileSync(path.join(dayDir(), name), 'utf8').split('\n')[0];
          return JSON.parse(first).payload?.forked_from_id === id;
        });
        if (referenced) {
          stillReferenced.add(id);
          continue;
        }
        unlinkSync(rolloutPathOf(id));
        deleted.add(id);
      }
      return { deleted, stillReferenced };
    };
    const svc = new SessionService({ claudeProjectsDir: projectsDir, codexSessionsDir: codexDir, codexThreadDeleter: deleter });
    return { calls, svc };
  }
  const contents = async (svc: SessionService, sessionId: string) =>
    (await svc.getSessionMessages(SLUG, sessionId, { limit: 100, offset: 0 }))!.messages.map((m) => m.content);

  beforeEach(() => {
    writeThread(SRC, 1);
    writeThread(FORK, 9, SRC);
  });

  it('deleting only the source keeps it in the engine store — the fork still restores its earlier conversation', async () => {
    indexAll(SRC, FORK);
    const { calls, svc } = fakeEngine();

    await svc.deleteSession(SLUG, SRC);

    expect(calls).toEqual([[SRC]]);
    expect(inStore(SRC)).toBe(true); // refused by the engine, not unlinked by the fallback
    expect(readIndex().entries.map((e) => e.sessionId)).toEqual([FORK]); // gone from Hammoc
    expect(await contents(svc, FORK)).toEqual(['prompt 1', 'answer 1', 'prompt 9', 'answer 9']);
  });

  it.each([
    ['source first', [SRC, FORK]],
    ['fork first', [FORK, SRC]],
  ])('a batch with a source and its fork (%s) deletes both from the engine, the fork first', async (_label, ids) => {
    indexAll(SRC, FORK);
    const { calls, svc } = fakeEngine();

    expect((await svc.deleteSessions(SLUG, ids)).deleted).toBe(2);

    expect(calls[0]).toEqual([FORK, SRC]);
    expect(inStore(SRC)).toBe(false);
    expect(inStore(FORK)).toBe(false);
  });

  it('deleting the fork later deletes the source Hammoc already deleted', async () => {
    indexAll(SRC, FORK);
    const { calls, svc } = fakeEngine();

    await svc.deleteSession(SLUG, SRC);
    await svc.deleteSession(SLUG, FORK);

    expect(calls).toEqual([[SRC], [FORK], [SRC]]);
    expect(inStore(SRC)).toBe(false);
    expect(inStore(FORK)).toBe(false);
  });

  it('deleting one of two forks keeps the source for the other', async () => {
    writeThread(FORK2, 8, SRC);
    indexAll(SRC, FORK, FORK2);
    const { svc } = fakeEngine();

    await svc.deleteSession(SLUG, SRC);
    await svc.deleteSession(SLUG, FORK);

    expect(inStore(SRC)).toBe(true);
    expect(await contents(svc, FORK2)).toEqual(['prompt 1', 'answer 1', 'prompt 8', 'answer 8']);
  });

  it('never deletes a source the project still lists', async () => {
    indexAll(SRC, FORK);
    const { calls, svc } = fakeEngine();

    await svc.deleteSession(SLUG, FORK);

    expect(calls).toEqual([[FORK]]);
    expect(inStore(SRC)).toBe(true);
  });

  it('follows a fork of a fork up the chain', async () => {
    writeThread(FF, 7, FORK);
    indexAll(SRC, FORK, FF);
    const { calls, svc } = fakeEngine();

    await svc.deleteSessions(SLUG, [SRC, FORK]);
    expect(inStore(SRC) && inStore(FORK)).toBe(true); // FF still reads FORK, FORK reads SRC
    await svc.deleteSession(SLUG, FF);

    expect(calls.slice(1)).toEqual([[FF], [FORK], [SRC]]);
    expect([SRC, FORK, FF].some(inStore)).toBe(false);
  });

  it('a project delete takes a source and its fork from the engine', async () => {
    const { calls, svc } = fakeEngine();

    await svc.forgetDeletedProjectSessions(SLUG, [
      { sessionId: SRC, codex: true },
      { sessionId: FORK, codex: true },
    ]);

    expect(calls).toEqual([[FORK, SRC]]); // the engine deleted both — no rollout fallback for the source
    expect(inStore(SRC)).toBe(false);
    expect(inStore(FORK)).toBe(false);
  });

  it('without the engine, the fallback keeps a rollout a listed session forks from, and unlinks it with the last fork', async () => {
    indexAll(SRC, FORK);
    const svc = new SessionService({ claudeProjectsDir: projectsDir, codexSessionsDir: codexDir, codexThreadDeleter: null });

    await svc.deleteSession(SLUG, SRC);
    expect(inStore(SRC)).toBe(true);
    expect(await contents(svc, FORK)).toEqual(['prompt 1', 'answer 1', 'prompt 9', 'answer 9']);

    await svc.deleteSession(SLUG, FORK);
    expect(inStore(FORK)).toBe(false);
    expect(inStore(SRC)).toBe(false);
  });
});
