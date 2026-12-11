/**
 * Story 55.1 (Task 2.6): runner-instance watch registry — registration,
 * claim/restore atomicity, TTL expiry take, project scoping, and the hygiene
 * bound's honest rejection (the 46.2 session-watch discipline, targets
 * changed to runner instances).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_RUNNER_WATCH_ENTRIES,
  claimRunnerWatch,
  listRunnerWatches,
  registerRunnerWatch,
  relocateRunnerWatches,
  resetRunnerWatchRegistry,
  restoreRunnerWatch,
  runnerWatchesForProject,
  takeExpiredRunnerWatches,
  updateRunnerWatchRegistrantMode,
} from '../runnerWatchRegistry.js';

afterEach(() => resetRunnerWatchRegistry());

function register(overrides: Partial<Parameters<typeof registerRunnerWatch>[0]> = {}) {
  return registerRunnerWatch({
    registrantSessionId: 'sess-1',
    projectSlug: 'proj',
    workingDirectory: '/abs/proj',
    targets: ['i1', 'i2'],
    ttlMs: 60_000,
    ...overrides,
  });
}

describe('runnerWatchRegistry — registration', () => {
  it('registers with deduped targets and a unique id', () => {
    const res = register({ targets: ['i1', 'i2', 'i1'] });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.entry.targets).toEqual(['i1', 'i2']);
    expect(res.entry.id).toMatch(/^runner-watch-/);
    const second = register();
    expect(second.ok && second.entry.id !== res.entry.id).toBe(true);
  });

  it('REJECTS at the hygiene bound instead of evicting a live watch', () => {
    for (let i = 0; i < MAX_RUNNER_WATCH_ENTRIES; i++) {
      expect(register().ok).toBe(true);
    }
    const overflow = register();
    expect(overflow).toEqual({ ok: false, reason: 'registry-full' });
    expect(listRunnerWatches()).toHaveLength(MAX_RUNNER_WATCH_ENTRIES);
  });

  it('a restore of a claimed entry is cap-exempt (undoes a claim, not growth)', () => {
    const first = register();
    if (!first.ok) throw new Error('unexpected');
    for (let i = 1; i < MAX_RUNNER_WATCH_ENTRIES; i++) register();
    const claimed = claimRunnerWatch(first.entry.id)!;
    expect(listRunnerWatches()).toHaveLength(MAX_RUNNER_WATCH_ENTRIES - 1);
    restoreRunnerWatch(claimed);
    expect(listRunnerWatches()).toHaveLength(MAX_RUNNER_WATCH_ENTRIES);
  });
});

describe('runnerWatchRegistry — claim / project scope', () => {
  it('claim is remove-then-return: the second claimant sees undefined', () => {
    const res = register();
    if (!res.ok) throw new Error('unexpected');
    expect(claimRunnerWatch(res.entry.id)?.id).toBe(res.entry.id);
    expect(claimRunnerWatch(res.entry.id)).toBeUndefined();
  });

  it('runnerWatchesForProject scopes by project slug', () => {
    register({ projectSlug: 'a' });
    register({ projectSlug: 'a' });
    register({ projectSlug: 'b' });
    expect(runnerWatchesForProject('a')).toHaveLength(2);
    expect(runnerWatchesForProject('b')).toHaveLength(1);
    expect(runnerWatchesForProject('c')).toHaveLength(0);
  });
});

describe('runnerWatchRegistry — TTL expiry', () => {
  it('takeExpired removes and returns entries whose TTL elapsed (boundary inclusive)', () => {
    const short = register({ ttlMs: 1_000 });
    const long = register({ ttlMs: 120_000 });
    if (!short.ok || !long.ok) throw new Error('unexpected');
    const now = short.entry.registeredAt + 1_000;
    const expired = takeExpiredRunnerWatches(now);
    expect(expired.map((e) => e.id)).toEqual([short.entry.id]);
    expect(listRunnerWatches().map((e) => e.id)).toEqual([long.entry.id]);
    // A second take at the same time finds nothing (already removed).
    expect(takeExpiredRunnerWatches(now)).toHaveLength(0);
  });
});

describe('RU-05 #10 / SR-B #1 — 키 접기와 모드 저장', () => {
  it.runIf(process.platform === 'win32')(
    '바인딩 케이싱이 달라도 같은 프로젝트의 워치가 평가 범위에 잡힌다',
    () => {
      const reg = register({ projectSlug: 'd--case-proj' });
      if (!reg.ok) throw new Error('unexpected');
      expect(runnerWatchesForProject('D--case-proj').map((e) => e.id)).toContain(reg.entry.id);
      claimRunnerWatch(reg.entry.id);
    },
  );

  it('등록 시 permissionMode 가 엔트리에 실리고, 없으면 필드 자체가 없다 (SR-B #1)', () => {
    const withMode = register({ permissionMode: 'plan' });
    const without = register({});
    if (!withMode.ok || !without.ok) throw new Error('unexpected');
    expect(withMode.entry.permissionMode).toBe('plan');
    expect('permissionMode' in without.entry).toBe(false);
    claimRunnerWatch(withMode.entry.id);
    claimRunnerWatch(without.entry.id);
  });

  it('세션 모드 변경이 그 세션의 엔트리 모드를 동기화한다 (검증 라운드 신규-2)', () => {
    const mine = register({ registrantSessionId: 'sess-a', permissionMode: 'bypassPermissions' });
    const modeless = register({ registrantSessionId: 'sess-a' });
    const other = register({ registrantSessionId: 'sess-b', permissionMode: 'bypassPermissions' });
    if (!mine.ok || !modeless.ok || !other.ok) throw new Error('unexpected');
    const updated = updateRunnerWatchRegistrantMode('sess-a', 'plan');
    expect(updated).toBe(2);
    expect(mine.entry.permissionMode).toBe('plan');
    expect(modeless.entry.permissionMode).toBe('plan');
    expect(other.entry.permissionMode).toBe('bypassPermissions');
  });
});

describe('Story 60.2 — the crossProject mark', () => {
  it('rides the entry when set, is absent otherwise, and survives a claim/restore', () => {
    const cross = register({ projectSlug: 'other-proj', crossProject: true });
    const same = register({});
    if (!cross.ok || !same.ok) throw new Error('unexpected');
    expect(cross.entry.crossProject).toBe(true);
    expect('crossProject' in same.entry).toBe(false);
    const claimed = claimRunnerWatch(cross.entry.id)!;
    restoreRunnerWatch(claimed);
    expect(runnerWatchesForProject('other-proj')[0]).toMatchObject({ crossProject: true, workingDirectory: '/abs/proj' });
  });
});

describe('RU-05.2 v2 #1·#4 — the codex cap rides the entry; a relocation moves the entries', () => {
  it('#1 stores the registrant Codex policy cap', () => {
    resetRunnerWatchRegistry();
    const cap = { approvalPolicy: 'untrusted' as const, sandboxPolicy: 'read-only' as const };
    const reg = registerRunnerWatch({ registrantSessionId: 's', projectSlug: 'p', workingDirectory: '/w', targets: ['i'], ttlMs: 1000, permissionMode: 'auto', codexPolicyCap: cap });
    expect(reg.ok && reg.entry.codexPolicyCap).toEqual(cap);
    resetRunnerWatchRegistry();
  });

  it('#4 rewrites the registrant folder and the target slug of the moved project only', () => {
    resetRunnerWatchRegistry();
    const from = path.resolve('/repo/a');
    const to = path.resolve('/repo/b');
    const reporter = registerRunnerWatch({ registrantSessionId: 's1', projectSlug: 'other', workingDirectory: from, targets: ['i'], ttlMs: 1000 });
    const onRuns = registerRunnerWatch({ registrantSessionId: 's2', projectSlug: 'old-slug', workingDirectory: path.resolve('/repo/c'), targets: ['j'], ttlMs: 1000 });
    const untouched = registerRunnerWatch({ registrantSessionId: 's3', projectSlug: 'other', workingDirectory: path.resolve('/repo/ab'), targets: ['k'], ttlMs: 1000 });
    if (!reporter.ok || !onRuns.ok || !untouched.ok) throw new Error('registration failed');
    expect(relocateRunnerWatches({ fromSlug: 'old-slug', toSlug: 'new-slug', fromPath: from, toPath: to })).toBe(2);
    const byId = new Map(listRunnerWatches().map((e) => [e.id, e]));
    expect(byId.get(reporter.entry.id)!.workingDirectory).toBe(to);
    expect(byId.get(onRuns.entry.id)!.projectSlug).toBe('new-slug');
    expect(byId.get(untouched.entry.id)!.workingDirectory).toBe(path.resolve('/repo/ab'));
    expect(runnerWatchesForProject('new-slug').map((e) => e.id)).toEqual([onRuns.entry.id]);
    resetRunnerWatchRegistry();
  });

  it('#43 a watch registered under the real path follows a move of the project spelled through a link', () => {
    const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'watch-link-')));
    const place = path.join(base, 'place');
    const via = path.join(base, 'via');
    const to = path.join(base, 'moved');
    fs.mkdirSync(path.join(place, 'App', 'sub'), { recursive: true });
    fs.symlinkSync(place, via, 'junction');
    try {
      const watch = registerRunnerWatch({ registrantSessionId: 's1', projectSlug: 'other', workingDirectory: path.join(place, 'App', 'sub'), targets: ['i'], ttlMs: 1000 });
      if (!watch.ok) throw new Error('registration failed');
      fs.renameSync(path.join(place, 'App'), to);
      expect(relocateRunnerWatches({ fromSlug: 'old-slug', toSlug: 'new-slug', fromPath: path.join(via, 'App'), toPath: to })).toBe(1);
      expect(listRunnerWatches()[0].workingDirectory).toBe(path.join(to, 'sub'));
    } finally {
      fs.rmSync(via, { force: true, recursive: false });
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
