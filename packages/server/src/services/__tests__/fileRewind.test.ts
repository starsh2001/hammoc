/**
 * fileRewind Tests (Epic 32 — Story 32.5)
 *
 * Unit-tests the shared billing-neutral file-rewind helper directly against a
 * mocked SDK `query`. This is the mechanism BOTH engines delegate to, extracted
 * from Story 32.3's ChatService.rewindFiles. The 32.3 `chatService.test.ts >
 * rewindFiles (standalone)` suite stays as-is (it now exercises the delegation);
 * these add helper-level coverage incl. the `--session-id`+`--resume` footgun guard,
 * the message-less input (RU-01.1.2 v2 verify21 신규-A) and the upgrade cleanup of
 * sessions an older rewind left behind.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { rewindSessionFiles } from '../fileRewind.js';
import { SessionService } from '../sessionService.js';

// Mock the SDK query function (only `query` is a runtime import; types erase).
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));
// RU-02 v2 #7: every SDK query() names the bundled engine — a fixed path makes that observable.
vi.mock('../../utils/bundledBinaryModelSupport.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/bundledBinaryModelSupport.js')>()),
  resolveBundledBinaryPath: () => '/bundled/claude',
}));
// Quiet logger (matches the cliChatEngine test convention).
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), verbose: vi.fn() }),
}));

const PENDING = Symbol('pending');
type Step = IteratorResult<SDKUserMessage> | typeof PENDING;
/** Resolve to the iterator's next step, or PENDING if it has not produced one yet. */
function peek(next: Promise<IteratorResult<SDKUserMessage>>): Promise<Step> {
  return Promise.race([next, new Promise<typeof PENDING>((r) => setTimeout(() => r(PENDING), 20))]);
}
function promptOf(query: unknown): unknown {
  return (query as { mock: { calls: Array<[{ prompt: unknown }]> } }).mock.calls[0][0].prompt;
}

describe('rewindSessionFiles (shared file-rewind helper)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('spins up a throwaway resume query with checkpointing (no sessionId footgun) and delegates', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockClose = vi.fn();
    const mockRewindFiles = vi.fn().mockResolvedValue({
      canRewind: true,
      filesChanged: ['src/index.ts', 'src/utils.ts'],
      insertions: 10,
      deletions: 5,
    });
    vi.mocked(query).mockReturnValue(
      { rewindFiles: mockRewindFiles, close: mockClose } as unknown as ReturnType<typeof query>,
    );

    const result = await rewindSessionFiles(
      { sessionId: 'session-abc', messageUuid: 'msg-123', dryRun: true },
      '/test/path',
    );

    // Throwaway query: resume + project cwd + checkpointing, and crucially NO
    // `sessionId` option (CLI rejects --session-id with --resume).
    expect(query).toHaveBeenCalledWith({
      prompt: expect.anything(),
      options: { resume: 'session-abc', cwd: '/test/path', enableFileCheckpointing: true, pathToClaudeCodeExecutable: '/bundled/claude' },
    });
    const passedOptions = vi.mocked(query).mock.calls[0][0].options as Record<string, unknown>;
    expect(passedOptions).not.toHaveProperty('sessionId'); // footgun guard, explicit
    // Delegates to the SDK rewind with positional uuid + dryRun flag.
    expect(mockRewindFiles).toHaveBeenCalledWith('msg-123', { dryRun: true });
    // Returns the RewindFilesResult verbatim.
    expect(result).toEqual({
      canRewind: true,
      filesChanged: ['src/index.ts', 'src/utils.ts'],
      insertions: 10,
      deletions: 5,
    });
    expect(mockClose).toHaveBeenCalled();
  });

  // RU-01.1.2 v2 verify21 신규-A: the SDK writes a string prompt to the engine as a user
  // message at query() time, so `prompt: ''` ran a real (billed) model turn per preview /
  // apply and appended an empty user record + the reply to the JSONL. The input must send
  // no message while the rewind runs, and finish once it is done.
  it('drives the rewind with an input that sends no message until the rewind ends', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    let duringRewind: Step | undefined;
    let pendingNext: Promise<IteratorResult<SDKUserMessage>> | undefined;
    const mockRewindFiles = vi.fn().mockImplementation(async () => {
      const prompt = promptOf(query);
      expect(typeof prompt).not.toBe('string');
      const iter = (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
      pendingNext = iter.next();
      duringRewind = await peek(pendingNext);
      return { canRewind: true };
    });
    vi.mocked(query).mockReturnValue(
      { rewindFiles: mockRewindFiles, close: vi.fn() } as unknown as ReturnType<typeof query>,
    );

    await rewindSessionFiles({ sessionId: 'session-abc', messageUuid: 'msg-123', dryRun: true }, '/test/path');

    expect(duringRewind).toBe(PENDING); // nothing yielded (and the input still open) mid-rewind
    // After the rewind the input ends without ever having yielded a message.
    await expect(peek(pendingNext!)).resolves.toEqual({ value: undefined, done: true });
  });

  it('defaults dryRun to false and returns a canRewind:false result verbatim', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockClose = vi.fn();
    const mockRewindFiles = vi.fn().mockResolvedValue({
      canRewind: false,
      error: 'No checkpoint available for this message',
    });
    vi.mocked(query).mockReturnValue(
      { rewindFiles: mockRewindFiles, close: mockClose } as unknown as ReturnType<typeof query>,
    );

    const result = await rewindSessionFiles({ sessionId: 'session-abc', messageUuid: 'msg-123' }, '/test/path');

    expect(result.canRewind).toBe(false);
    expect(result.error).toBe('No checkpoint available for this message');
    // dryRun omitted → SDK called with { dryRun: false }.
    expect(mockRewindFiles).toHaveBeenCalledWith('msg-123', { dryRun: false });
    expect(mockClose).toHaveBeenCalled();
  });

  it('still ends the input + closes when the SDK rewind rejects, then propagates', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockClose = vi.fn();
    const mockRewindFiles = vi.fn().mockRejectedValue(new Error('rewind boom'));
    vi.mocked(query).mockReturnValue(
      { rewindFiles: mockRewindFiles, close: mockClose } as unknown as ReturnType<typeof query>,
    );

    await expect(
      rewindSessionFiles({ sessionId: 'session-abc', messageUuid: 'msg-123', dryRun: false }, '/test/path'),
    ).rejects.toThrow('rewind boom');

    // finally ran despite the rejection.
    expect(mockClose).toHaveBeenCalled();
    const prompt = promptOf(query) as AsyncIterable<SDKUserMessage>;
    await expect(peek(prompt[Symbol.asyncIterator]().next())).resolves.toEqual({ value: undefined, done: true });
  });

  it('still closes when cwd is undefined', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockClose = vi.fn();
    const mockRewindFiles = vi.fn().mockResolvedValue({ canRewind: true });
    vi.mocked(query).mockReturnValue(
      { rewindFiles: mockRewindFiles, close: mockClose } as unknown as ReturnType<typeof query>,
    );

    const result = await rewindSessionFiles({ sessionId: 'session-abc', messageUuid: 'msg-123' }, undefined);

    expect(result.canRewind).toBe(true);
    expect(query).toHaveBeenCalledWith({
      prompt: expect.anything(),
      options: { resume: 'session-abc', cwd: undefined, enableFileCheckpointing: true, pathToClaudeCodeExecutable: '/bundled/claude' },
    });
    expect(mockClose).toHaveBeenCalled();
  });
});

// RU-01.1.2 v2 verify21 신규-A (곁): a session an older rewind left behind holds an empty
// user record, the model turn it ran under it, and a rewind-dirty marker. The cleanup used
// to drop only the empty record — its reply lost its parent and the engine, walking back
// from the leaf, stopped there: the model lost the whole pre-rewind conversation.
describe('SessionService.cleanRewindDirty (upgrade cleanup of an older rewind)', () => {
  type Rec = { type: string; uuid: string; parentUuid: string | null; message?: unknown; isMeta?: boolean };
  const userText = (uuid: string, parentUuid: string | null, text: string): Rec =>
    ({ type: 'user', uuid, parentUuid, message: { role: 'user', content: [{ type: 'text', text }] } });
  const assistant = (uuid: string, parentUuid: string | null, text: string): Rec =>
    ({ type: 'assistant', uuid, parentUuid, message: { role: 'assistant', content: [{ type: 'text', text }] } });
  const toolResult = (uuid: string, parentUuid: string): Rec =>
    ({ type: 'user', uuid, parentUuid, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'x' }] } });

  let root: string;
  let svc: SessionService;
  let projectPath: string;
  let sessionsDir: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-rewind-clean-'));
    svc = new SessionService({ claudeProjectsDir: root });
    projectPath = path.join(root, 'work');
    sessionsDir = svc.getSessionsDir(projectPath);
    await fs.mkdir(sessionsDir, { recursive: true });
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  async function runCleanup(records: Rec[]): Promise<Rec[]> {
    const jsonl = path.join(sessionsDir, 'sid.jsonl');
    await fs.writeFile(jsonl, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    await fs.writeFile(path.join(sessionsDir, 'sid.rewind-dirty'), '');
    expect(svc.cleanRewindDirty(projectPath, 'sid')).toBe(true);
    await expect(fs.access(path.join(sessionsDir, 'sid.rewind-dirty'))).rejects.toThrow();
    return (await fs.readFile(jsonl, 'utf8')).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as Rec);
  }
  const expectChainIntact = (recs: Rec[]): void => {
    const uuids = new Set(recs.map((r) => r.uuid));
    for (const r of recs) if (r.parentUuid) expect(uuids.has(r.parentUuid), `parent of ${r.uuid}`).toBe(true);
  };

  it('drops the rewind turns (empty user record + reply) of a preview → apply pair and keeps the chain', async () => {
    const out = await runCleanup([
      userText('u1', null, 'hello'),
      assistant('a1', 'u1', 'hi'),
      // preview: empty user + the model's reply (two assistant lines + a tool round trip)
      userText('e1', 'a1', ''),
      assistant('r1', 'e1', 'OK'),
      assistant('r1b', 'r1', 'more'),
      toolResult('tr1', 'r1b'),
      assistant('r1c', 'tr1', 'done'),
      // apply: another empty user record resumed from the previous leaf + its reply
      userText('e2', 'r1c', ''),
      assistant('r2', 'e2', 'OK'),
    ]);

    expect(out.map((r) => r.uuid)).toEqual(['u1', 'a1']);
    expectChainIntact(out);
  });

  it('keeps a real user message sent after the rewind and rewires it to the surviving ancestor', async () => {
    const out = await runCleanup([
      userText('u1', null, 'hello'),
      assistant('a1', 'u1', 'hi'),
      userText('e1', 'a1', ''),
      assistant('r1', 'e1', 'OK'),
      // a message the user sent afterwards (e.g. through the CLI engine, which does not clean)
      userText('u2', 'r1', 'next question'),
      assistant('a2', 'u2', 'answer'),
    ]);

    expect(out.map((r) => r.uuid)).toEqual(['u1', 'a1', 'u2', 'a2']);
    expect(out.find((r) => r.uuid === 'u2')!.parentUuid).toBe('a1');
    expectChainIntact(out);
    // The leaf walks back through the whole pre-rewind conversation.
    const byId = new Map(out.map((r) => [r.uuid, r]));
    const walk: string[] = [];
    for (let cur: Rec | undefined = byId.get('a2'); cur; cur = cur.parentUuid ? byId.get(cur.parentUuid) : undefined) walk.push(cur.uuid);
    expect(walk).toEqual(['a2', 'u2', 'a1', 'u1']);
  });

  it('leaves a session without empty user records untouched', async () => {
    const recs = [userText('u1', null, 'hello'), assistant('a1', 'u1', 'hi')];
    const jsonl = path.join(sessionsDir, 'sid.jsonl');
    const raw = recs.map((r) => JSON.stringify(r)).join('\n') + '\n';
    await fs.writeFile(jsonl, raw);
    await fs.writeFile(path.join(sessionsDir, 'sid.rewind-dirty'), '');

    expect(svc.cleanRewindDirty(projectPath, 'sid')).toBe(true);
    expect(await fs.readFile(jsonl, 'utf8')).toBe(raw);
  });

  it('returns false without a marker', () => {
    expect(svc.cleanRewindDirty(projectPath, 'sid')).toBe(false);
  });
});

describe('SessionService.relinkOrphanedRecords (pre-resume repair of a chain cut with no marker)', () => {
  type Rec = { type: string; uuid?: string; parentUuid?: string | null; isSidechain?: boolean; message?: unknown };
  const rec = (type: string, uuid: string, parentUuid: string | null, extra: Partial<Rec> = {}): Rec =>
    ({ type, uuid, parentUuid, message: { role: type === 'assistant' ? 'assistant' : 'user', content: [{ type: 'text', text: uuid }] }, ...extra });

  let root: string;
  let svc: SessionService;
  let projectPath: string;
  let jsonl: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-relink-'));
    svc = new SessionService({ claudeProjectsDir: root });
    projectPath = path.join(root, 'work');
    const sessionsDir = svc.getSessionsDir(projectPath);
    await fs.mkdir(sessionsDir, { recursive: true });
    jsonl = path.join(sessionsDir, 'sid.jsonl');
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const read = async (): Promise<Rec[]> =>
    (await fs.readFile(jsonl, 'utf8')).split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l) as Rec; } catch { return { type: '?' }; } });
  const walkFrom = (recs: Rec[], leaf: string): string[] => {
    const byId = new Map(recs.filter((r) => r.uuid).map((r) => [r.uuid!, r]));
    const out: string[] = [];
    const seen = new Set<string>();
    for (let cur = byId.get(leaf); cur && !seen.has(cur.uuid!); cur = cur.parentUuid ? byId.get(cur.parentUuid) : undefined) {
      seen.add(cur.uuid!);
      out.push(cur.uuid!);
    }
    return out;
  };

  it('re-attaches the reply a 1.9.x rewind cleanup orphaned, so the leaf walks back to the first message', async () => {
    // 1.9.x: the cleanup dropped the empty user record `e1` and its marker, but kept
    // what hung under it (attachments + reply) — their parent is gone from the file.
    const lines = [
      rec('user', 'u1', null),
      rec('assistant', 'a1', 'u1'),
      rec('system', 's1', 'a1'),
      { type: 'file-history-snapshot', messageId: 'x' }, // metadata, no uuid — never a parent
      rec('attachment', 'at1', 'e1'),
      rec('attachment', 'at2', 'e1'),
      rec('assistant', 'r1', 'e1'),
      rec('progress', 'p1', 'r1'), // a progress tick is not a chain record
      rec('user', 'u2', 'r1'),
      rec('assistant', 'a2', 'u2'),
    ];
    await fs.writeFile(jsonl, lines.map((r) => JSON.stringify(r)).join('\n') + '\n');

    expect(await svc.relinkOrphanedRecords(projectPath, 'sid')).toBe(3);

    const out = await read();
    const parent = (u: string) => out.find((r) => r.uuid === u)!.parentUuid;
    expect(parent('at1')).toBe('s1');
    expect(parent('at2')).toBe('at1');
    expect(parent('r1')).toBe('at2');
    expect(walkFrom(out, 'a2')).toEqual(['a2', 'u2', 'r1', 'at2', 'at1', 's1', 'a1', 'u1']);
    // A second resume finds nothing to do.
    expect(await svc.relinkOrphanedRecords(projectPath, 'sid')).toBe(0);
  });

  it('copies every other line byte for byte (spacing, CRLF, a torn line, no trailing newline)', async () => {
    const raw = [
      '{"type": "user", "uuid": "u1", "parentUuid": null}\r',
      '{"type":"assistant","uuid":"a1","parentUuid":"u1"}',
      '{"type":"user","uuid":"u2","parentUuid":"gone"}\r',
      '{"type":"assistant","uuid":"to', // torn write
      '{"type":"assistant","uuid":"a2","parentUuid":"u2","note":"é"}',
    ].join('\n');
    await fs.writeFile(jsonl, raw);

    expect(await svc.relinkOrphanedRecords(projectPath, 'sid')).toBe(1);

    const after = (await fs.readFile(jsonl, 'utf8')).split('\n');
    const before = raw.split('\n');
    expect(after).toHaveLength(before.length);
    expect(after[2]).toBe('{"type":"user","uuid":"u2","parentUuid":"a1"}\r');
    for (const i of [0, 1, 3, 4]) expect(after[i]).toBe(before[i]);
  });

  it('leaves a healthy session untouched and keeps a main-chain orphan off the sidechain', async () => {
    const healthy = [rec('user', 'u1', null), rec('assistant', 'a1', 'u1')].map((r) => JSON.stringify(r)).join('\n') + '\n';
    await fs.writeFile(jsonl, healthy);
    expect(await svc.relinkOrphanedRecords(projectPath, 'sid')).toBe(0);
    expect(await fs.readFile(jsonl, 'utf8')).toBe(healthy);

    await fs.writeFile(jsonl, [
      rec('user', 'u1', null),
      rec('assistant', 'a1', 'u1'),
      rec('user', 'sc1', null, { isSidechain: true }),
      rec('assistant', 'sc2', 'sc1', { isSidechain: true }),
      rec('user', 'u2', 'gone'),
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    expect(await svc.relinkOrphanedRecords(projectPath, 'sid')).toBe(1);
    expect((await read()).find((r) => r.uuid === 'u2')!.parentUuid).toBe('a1');
  });

  it('leaves an orphan with no record before it as is, and a missing file is a no-op', async () => {
    const raw = [rec('user', 'u1', 'gone'), rec('assistant', 'a1', 'u1')].map((r) => JSON.stringify(r)).join('\n') + '\n';
    await fs.writeFile(jsonl, raw);
    expect(await svc.relinkOrphanedRecords(projectPath, 'sid')).toBe(0);
    expect(await fs.readFile(jsonl, 'utf8')).toBe(raw);
    expect(await svc.relinkOrphanedRecords(projectPath, 'nope')).toBe(0);
  });
});
