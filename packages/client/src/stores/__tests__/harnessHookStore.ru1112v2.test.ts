/**
 * RU-11.1.2 v2 regression tests — hook and MCP stores: a list answer that lost the race
 * to a newer read does not land (#14).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { HarnessHookCard, HarnessHookListResponse, HarnessMcpCard, HarnessMcpListResponse } from '@hammoc/shared';
import { HARNESS_HOOK_EVENTS } from '@hammoc/shared';

vi.mock('../../services/api/harnessHooksApi', () => ({
  listHooks: vi.fn(),
  copyHook: vi.fn(),
  updateHook: vi.fn(),
}));
vi.mock('../../services/api/harnessMcpsApi', () => ({
  listMcps: vi.fn(),
  copyMcp: vi.fn(),
}));

import { copyHook, listHooks, updateHook } from '../../services/api/harnessHooksApi';
import { copyMcp, listMcps } from '../../services/api/harnessMcpsApi';
import { ApiError } from '../../services/api/client';
import { useHarnessHookStore } from '../harnessHookStore';
import { useHarnessMcpStore } from '../harnessMcpStore';

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function hookList(projectSlug: string): HarnessHookListResponse {
  const cardsByEvent = Object.fromEntries(HARNESS_HOOK_EVENTS.map((e) => [e, []])) as unknown as HarnessHookListResponse['cardsByEvent'];
  const card: HarnessHookCard = {
    scope: 'project',
    absoluteFile: `/${projectSlug}/.claude/settings.json`,
    projectSlug,
    event: 'PreToolUse',
    groupIndex: 0,
    hookIndex: 0,
    disabledByBackup: false,
    config: { type: 'command', command: `echo ${projectSlug}` },
    mtime: 'm',
    enabled: true,
  };
  cardsByEvent.PreToolUse.push(card);
  return { cardsByEvent, malformed: [], promptTypeSupport: 'supported', backupMtimeByScope: {} };
}

function mcpList(projectSlug: string): HarnessMcpListResponse {
  const card: HarnessMcpCard = {
    name: `srv-${projectSlug}`,
    activeType: 'stdio',
    enabled: true,
    activeScope: 'project',
    sources: [{
      scope: 'project',
      projectSlug,
      absoluteFile: `/${projectSlug}/.mcp.json`,
      sourceFileKind: 'mcp.json',
      config: { command: 'x' },
      mtime: 'm',
      disabledByBackup: false,
    }],
  };
  return { cards: [card], malformed: [], userFileKind: 'mcp.json', disableStrategy: 'backup' };
}

describe('harness hook / MCP stores — RU-11.1.2 v2 #14', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useHarnessHookStore.getState().reset();
    useHarnessMcpStore.getState().reset();
  });
  afterEach(() => {
    useHarnessHookStore.getState().reset();
    useHarnessMcpStore.getState().reset();
  });

  it('hook store: the project left behind answering last does not replace the current cards', async () => {
    const a = deferred<HarnessHookListResponse>();
    const b = deferred<HarnessHookListResponse>();
    vi.mocked(listHooks).mockImplementation((slug) => (slug === 'A' ? a.promise : b.promise));
    const loadA = useHarnessHookStore.getState().load('A');
    const loadB = useHarnessHookStore.getState().load('B');
    b.resolve(hookList('B'));
    await loadB;
    a.resolve(hookList('A'));
    await loadA;
    const s = useHarnessHookStore.getState();
    expect(s.lastProjectSlug).toBe('B');
    expect(s.cardsByEvent.PreToolUse.map((c) => c.projectSlug)).toEqual(['B']);
  });

  it('MCP store: the project left behind answering last does not replace the current cards', async () => {
    const a = deferred<HarnessMcpListResponse>();
    const b = deferred<HarnessMcpListResponse>();
    vi.mocked(listMcps).mockImplementation((slug) => (slug === 'A' ? a.promise : b.promise));
    const loadA = useHarnessMcpStore.getState().load('A');
    const loadB = useHarnessMcpStore.getState().load('B');
    b.resolve(mcpList('B'));
    await loadB;
    a.resolve(mcpList('A'));
    await loadA;
    expect(useHarnessMcpStore.getState().cards.map((c) => c.name)).toEqual(['srv-B']);
  });

  it('verify7 #31: a failed hook copy keeps its notice and the cards through a background re-read', async () => {
    vi.mocked(listHooks).mockResolvedValue(hookList('S'));
    await useHarnessHookStore.getState().load('S');
    vi.mocked(copyHook).mockRejectedValueOnce(new Error('copy failed'));
    await expect(useHarnessHookStore.getState().copy({} as never)).rejects.toThrow('copy failed');
    const pending = useHarnessHookStore.getState().load('S');
    expect(useHarnessHookStore.getState().cardsByEvent.PreToolUse).toHaveLength(1);
    await pending;
    expect(useHarnessHookStore.getState().actionError?.message).toBe('copy failed');
  });

  it('verify7 #31: a STALE hook toggle leaves no notice — the caller re-reads and the user toggles again', async () => {
    vi.mocked(listHooks).mockResolvedValue(hookList('S'));
    await useHarnessHookStore.getState().load('S');
    const stale = new ApiError(409, 'HARNESS_STALE_WRITE', 'Reload to see the changes, or overwrite to keep yours.');
    vi.mocked(updateHook).mockRejectedValueOnce(stale);
    const card = useHarnessHookStore.getState().cardsByEvent.PreToolUse[0];
    await expect(useHarnessHookStore.getState().toggleEnabled(card, false)).rejects.toBe(stale);
    expect(useHarnessHookStore.getState().actionError).toBeUndefined();
    expect(useHarnessHookStore.getState().error).toBeUndefined();
  });

  it('verify7 #31: a failed MCP copy keeps its notice and the cards through a background re-read', async () => {
    vi.mocked(listMcps).mockResolvedValue(mcpList('S'));
    await useHarnessMcpStore.getState().load('S');
    vi.mocked(copyMcp).mockRejectedValueOnce(new Error('copy failed'));
    await expect(useHarnessMcpStore.getState().copy({} as never)).rejects.toThrow('copy failed');
    const pending = useHarnessMcpStore.getState().load('S');
    expect(useHarnessMcpStore.getState().cards).toHaveLength(1);
    await pending;
    expect(useHarnessMcpStore.getState().actionError?.message).toBe('copy failed');
  });
});
