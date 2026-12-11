/**
 * Story BS-35 (AC14/AC16): the per-service helpers the relocation's success cleanup and
 * failure resync call — the Claude transcript cache dropped under the old folder, the
 * parked codex index records re-homed, the runner auto-resume dedupe carried over, and
 * the runner registry bucket (with its ledger locks) unloaded.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeTranscriptCache } from '../claudeTranscriptCache.js';
import { SessionService } from '../sessionService.js';
import { RunnerLimitResumeObserver } from '../runnerLimitResumeObserver.js';
import { ScriptRunnerRegistry } from '../scriptRunner/scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../scriptRunner/sessionOwnership.js';
import { CheckpointStore } from '../scriptRunner/checkpointStore.js';

describe('relocation cleanup helpers', () => {
  it('drops every Claude transcript cache entry under a folder', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs35-cache-'));
    const inside = path.join(dir, 'old', 's1.jsonl');
    const outside = path.join(dir, 'other', 's2.jsonl');
    for (const f of [inside, outside]) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, `${JSON.stringify({ type: 'user', uuid: 'u', message: { role: 'user', content: 'x' } })}\n`);
    }
    const cache = new ClaudeTranscriptCache();
    await cache.getRecords(inside);
    await cache.getRecords(outside);
    expect(cache.size).toBe(2);
    cache.invalidateDirectory(path.join(dir, 'old'));
    expect(cache.size).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('re-homes parked codex records under the new slug with their paths rewritten', () => {
    const projects = path.resolve('/home/u/.claude/projects');
    const pending = (SessionService as unknown as { pendingCodexEntries: Map<string, Record<string, unknown>> }).pendingCodexEntries;
    const fromPath = path.resolve('/old/proj');
    const toPath = path.resolve('/new/proj');
    pending.set(`${path.join(projects, 'old-slug')}\nsid-1`, { sessionId: 'sid-1', projectPath: fromPath, fullPath: path.join(fromPath, 'x') });
    SessionService.relocatePendingCodexEntries(projects, { fromSlug: 'old-slug', toSlug: 'new-slug', fromPath, toPath });
    expect(pending.has(`${path.join(projects, 'old-slug')}\nsid-1`)).toBe(false);
    expect(pending.get(`${path.join(projects, 'new-slug')}\nsid-1`)).toEqual({ sessionId: 'sid-1', projectPath: toPath, fullPath: path.join(toPath, 'x') });
    pending.clear();
  });

  it('a parked record\'s text is not a path, wherever the server runs', () => {
    const projects = path.resolve('/home/u/.claude/projects');
    const pending = (SessionService as unknown as { pendingCodexEntries: Map<string, Record<string, unknown>> }).pendingCodexEntries;
    pending.set(`${path.join(projects, 'old-slug')}\nsid-3`, { sessionId: 'sid-3', summary: 'notes' });
    SessionService.relocatePendingCodexEntries(projects, { fromSlug: 'old-slug', toSlug: 'new-slug', fromPath: process.cwd(), toPath: path.resolve('/new/proj') });
    expect(pending.get(`${path.join(projects, 'new-slug')}\nsid-3`)).toEqual({ sessionId: 'sid-3', summary: 'notes' });
    pending.clear();
  });

  it('#43 a parked record naming the real path follows a move of the project spelled through a link', () => {
    const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pending-link-')));
    const place = path.join(base, 'place');
    const via = path.join(base, 'via');
    const toPath = path.join(base, 'moved');
    const projects = path.join(base, 'projects');
    fs.mkdirSync(path.join(place, 'App'), { recursive: true });
    fs.symlinkSync(place, via, 'junction');
    const pending = (SessionService as unknown as { pendingCodexEntries: Map<string, Record<string, unknown>> }).pendingCodexEntries;
    try {
      pending.set(`${path.join(projects, 'old-slug')}\nsid-2`, { sessionId: 'sid-2', summary: 'not a path', projectPath: path.join(place, 'App'), fullPath: path.join(place, 'App', 'x') });
      fs.renameSync(path.join(place, 'App'), toPath);
      SessionService.relocatePendingCodexEntries(projects, { fromSlug: 'old-slug', toSlug: 'new-slug', fromPath: path.join(via, 'App'), toPath });
      expect(pending.get(`${path.join(projects, 'new-slug')}\nsid-2`)).toEqual({ sessionId: 'sid-2', summary: 'not a path', projectPath: toPath, fullPath: path.join(toPath, 'x') });
    } finally {
      pending.clear();
      fs.rmSync(via, { force: true, recursive: false });
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('carries the runner auto-resume dedupe over to the new slug (no re-booking)', () => {
    const errorPaused: string[] = [];
    let rows = [{ instanceId: 'i1', state: 'error-paused' as const, stateReason: 'limit' }];
    const observer = new RunnerLimitResumeObserver({
      listInstances: () => rows,
      resolveProject: async () => null,
      trigger: async () => { errorPaused.push('trigger'); return { decision: 'skip' }; },
      noteSuccess: () => {},
    } as unknown as ConstructorParameters<typeof RunnerLimitResumeObserver>[0]);
    observer.evaluateProject('old');
    const before = (observer as unknown as { lastStates: Map<string, string> }).lastStates;
    expect(before.get('old:i1')).toBe('error-paused');
    observer.relocateProject('old', 'new');
    expect(before.has('old:i1')).toBe(false);
    expect(before.get('new:i1')).toBe('error-paused');
    rows = [{ instanceId: 'i1', state: 'error-paused', stateReason: 'limit' }];
    observer.evaluateProject('new'); // same state under the new slug — no transition
    expect(before.get('new:i1')).toBe('error-paused');
  });

  it('unloads a project from the registry together with the ledger locks held in its name', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bs35-reg-'));
    const registry = new ScriptRunnerRegistry(root);
    const ledger = new SessionOwnershipLedger();
    const store = new CheckpointStore('proj', 'i1', root);
    store.init({ scriptName: null, displayName: 'ad-hoc #1', createdAt: new Date().toISOString(), state: 'created', initialSource: 'x' });
    store.updateState('paused');
    registry.restore('proj', ledger);
    expect(registry.list('proj')).toHaveLength(1);
    ledger.own('s1', { instanceId: 'i1', memberInstanceId: 'i1', projectSlug: 'proj', hooks: { pendingRequestId: () => undefined } });
    ledger.own('s2', { instanceId: 'other', projectSlug: 'elsewhere', hooks: { pendingRequestId: () => undefined } });

    registry.unloadProject('proj', ledger);
    expect(registry.list('proj')).toEqual([]);
    expect(ledger.isOwned('s1')).toBe(false);
    expect(ledger.isOwned('s2')).toBe(true);
    registry.restore('proj', ledger); // loads again from disk
    expect(registry.list('proj').map((d) => d.state)).toEqual(['paused']);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
