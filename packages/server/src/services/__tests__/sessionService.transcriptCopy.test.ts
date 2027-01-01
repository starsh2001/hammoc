/**
 * Story 66.2 (AC 4): every way the session service deletes or rewrites a Claude transcript
 * takes the transcript's on-disk copy with it — the three deletes (one, many, the phantom
 * cleanup) and the three rewrites (the rewind cleanup, the parent-chain repair, the thinking
 * strip before a resume). A copy left behind would stand for the old transcript after the next
 * restart. Real files; the transcript cache writes a copy at any size (threshold 0).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const h = vi.hoisted(() => ({ root: '' }));

vi.mock('../claudeTranscriptCache.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../claudeTranscriptCache.js')>();
  return { ...mod, claudeTranscriptCache: new mod.ClaudeTranscriptCache({ copyThresholdBytes: 0, recordsRoot: () => h.root }) };
});

import { SessionService } from '../sessionService.js';
import { claudeTranscriptCache } from '../claudeTranscriptCache.js';

const PROJECT = path.join(os.tmpdir(), 'hammoc-66-2-copy-project');
let svc: SessionService;
let slug: string;

let tsCounter = 0;
const ts = () => new Date(Date.UTC(2026, 11, 31, 0, 0, tsCounter++)).toISOString();
const user = (uuid: string, parent: string | null, content: unknown) =>
  JSON.stringify({ uuid, parentUuid: parent, type: 'user', timestamp: ts(), message: { role: 'user', content } });
const assistant = (uuid: string, parent: string, content: unknown[]) =>
  JSON.stringify({ uuid, parentUuid: parent, type: 'assistant', timestamp: ts(), message: { role: 'assistant', content } });
const lines = (...ls: string[]) => ls.map((l) => `${l}\n`).join('');
const conversation = (id: string) => lines(user(`${id}-u1`, null, 'question'), assistant(`${id}-a1`, `${id}-u1`, [{ type: 'text', text: 'answer' }]));

const transcript = (id: string) => path.join(h.root, slug, `${id}.jsonl`);
const copyFiles = (id: string) => ['claude-records', 'claude-meta'].map((ext) => path.join(h.root, slug, 'history-cache', `${id}.${ext}`));
const exists = (p: string) => fs.stat(p).then(() => true, () => false);

/** Writes the transcript and reads it once, so its copy is on disk. */
async function withCopy(id: string, body: string): Promise<void> {
  await fs.mkdir(path.join(h.root, slug), { recursive: true });
  await fs.writeFile(transcript(id), body);
  await claudeTranscriptCache.getRecords(transcript(id));
  await claudeTranscriptCache.settlePersists();
  for (const file of copyFiles(id)) expect(await exists(file)).toBe(true);
}

/**
 * The callers do not wait for the removal (it runs on the transcript's lock, ahead of the next
 * read of it) — so the test waits until the pair is gone.
 */
async function expectCopyGone(id: string): Promise<void> {
  await vi.waitFor(async () => {
    for (const file of copyFiles(id)) expect(await exists(file)).toBe(false);
  });
}

beforeEach(async () => {
  h.root = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-66-2-svc-'));
  svc = new SessionService({ claudeProjectsDir: h.root, codexSessionsDir: path.join(h.root, '.codex-sessions') });
  slug = svc.encodeProjectPath(PROJECT);
});

afterEach(async () => {
  await claudeTranscriptCache.settlePersists();
  await claudeTranscriptCache.invalidateDirectory(h.root);
  await fs.rm(h.root, { recursive: true, force: true });
});

describe('Story 66.2 — a deleted or rewritten transcript takes its copy with it', () => {
  it('deleting one conversation; another conversation\'s copy stays', async () => {
    await withCopy('one', conversation('one'));
    await withCopy('other', conversation('other'));
    await svc.deleteSession(slug, 'one');
    await expectCopyGone('one');
    for (const file of copyFiles('other')) expect(await exists(file)).toBe(true);
  });

  it('deleting several at once', async () => {
    await withCopy('a', conversation('a'));
    await withCopy('b', conversation('b'));
    const result = await svc.deleteSessions(slug, ['a', 'b']);
    expect(result.deletedIds.sort()).toEqual(['a', 'b']);
    await expectCopyGone('a');
    await expectCopyGone('b');
  });

  it('the phantom cleanup (a transcript with no conversation in it)', async () => {
    await withCopy('phantom', lines(JSON.stringify({ type: 'summary', summary: 'nothing sent', leafUuid: 'x' })));
    await withCopy('real', conversation('real'));
    expect(await svc.cleanupPhantomSessions(slug)).toEqual(['phantom']);
    await expectCopyGone('phantom');
    for (const file of copyFiles('real')) expect(await exists(file)).toBe(true);
  });

  it('the rewind cleanup rewriting the transcript', async () => {
    await withCopy('rw', lines(
      user('rw-u1', null, 'question'),
      assistant('rw-a1', 'rw-u1', [{ type: 'text', text: 'answer' }]),
      user('rw-u2', 'rw-a1', [{ type: 'text', text: '' }]),
    ));
    await fs.writeFile(path.join(h.root, slug, 'rw.rewind-dirty'), '');
    expect(svc.cleanRewindDirty(PROJECT, 'rw')).toBe(true);
    await expectCopyGone('rw');
    expect((await claudeTranscriptCache.getRecords(transcript('rw'))).map((r) => r.uuid)).toEqual(['rw-u1', 'rw-a1']);
  });

  it('the parent-chain repair rewriting the transcript', async () => {
    await withCopy('rl', lines(
      user('rl-u1', null, 'question'),
      assistant('rl-a1', 'rl-u1', [{ type: 'text', text: 'answer' }]),
      user('rl-u2', 'missing-parent', 'next question'),
    ));
    expect(await svc.relinkOrphanedRecords(PROJECT, 'rl')).toBe(1);
    await expectCopyGone('rl');
    const records = await claudeTranscriptCache.getRecords(transcript('rl'));
    expect(records.find((r) => r.uuid === 'rl-u2')?.parentUuid).toBe('rl-a1');
  });

  it('the thinking strip before a resume', async () => {
    await withCopy('th', lines(
      user('th-u1', null, 'question'),
      assistant('th-a1', 'th-u1', [{ type: 'thinking', thinking: 'hmm', signature: 'sig' }, { type: 'text', text: 'answer' }]),
    ));
    expect(svc.stripThinkingForResume(PROJECT, 'th')).toBe(true);
    await expectCopyGone('th');
    const records = await claudeTranscriptCache.getRecords(transcript('th'));
    const content = (records.find((r) => r.uuid === 'th-a1')?.message as { content?: Array<{ type: string }> } | undefined)?.content;
    expect(content?.map((b) => b.type)).toEqual(['text']);
  });
});
