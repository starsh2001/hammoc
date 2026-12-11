/**
 * Story BS-27: harnessOutputStyleStore tests.
 *
 * Covers load (cold vs warm cache), optimistic apply + revert, STALE_WRITE
 * reload, the post-apply "still not effective" judgement (AC 11), and the
 * external-change path filter (AC 16).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { HarnessOutputStyleListResponse } from '@hammoc/shared';

vi.mock('../../services/api/harnessOutputStylesApi', () => ({
  listOutputStyles: vi.fn(),
  applyOutputStyle: vi.fn(),
}));

import { listOutputStyles, applyOutputStyle } from '../../services/api/harnessOutputStylesApi';
import { useHarnessOutputStyleStore } from '../harnessOutputStyleStore';
import { ApiError } from '../../services/api/client';

const mockedList = vi.mocked(listOutputStyles);
const mockedApply = vi.mocked(applyOutputStyle);

function response(overrides: Partial<HarnessOutputStyleListResponse> = {}): HarnessOutputStyleListResponse {
  return {
    cards: [
      { name: 'default', source: 'builtin', forceForPlugin: false, parseFailed: false, shadowed: false },
      { name: 'Concise', source: 'builtin', forceForPlugin: false, parseFailed: false, shadowed: false },
    ],
    settings: [
      { target: 'local', mtime: '' },
      { target: 'project', mtime: 'm-project' },
      { target: 'user', mtime: 'm-user' },
    ],
    engine: { ok: true, outputStyle: 'default', availableOutputStyles: ['default', 'Concise'] },
    configured: { value: 'default', target: null },
    effective: 'default',
    unknownConfigured: false,
    ...overrides,
  };
}

describe('harnessOutputStyleStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessOutputStyleStore.getState().reset();
  });
  afterEach(() => {
    useHarnessOutputStyleStore.getState().reset();
  });

  it('load stores the response; target defaults to project-local', async () => {
    mockedList.mockResolvedValueOnce(response());
    await useHarnessOutputStyleStore.getState().load('slug');
    const s = useHarnessOutputStyleStore.getState();
    expect(s.data?.effective).toBe('default');
    expect(s.target).toBe('local');
    expect(s.isLoading).toBe(false);
    expect(mockedList).toHaveBeenCalledWith('slug');
  });

  it('a warm reload keeps the chosen target and data on screen', async () => {
    mockedList.mockResolvedValue(response());
    await useHarnessOutputStyleStore.getState().load('slug');
    useHarnessOutputStyleStore.getState().setTarget('user');
    const pending = useHarnessOutputStyleStore.getState().load('slug');
    expect(useHarnessOutputStyleStore.getState().data).not.toBeNull();
    await pending;
    expect(useHarnessOutputStyleStore.getState().target).toBe('user');
  });

  it('apply sends the target file mtime, re-reads, and shows the applied banner', async () => {
    mockedList.mockResolvedValueOnce(response());
    await useHarnessOutputStyleStore.getState().load('slug');
    useHarnessOutputStyleStore.getState().setTarget('project');
    mockedApply.mockResolvedValueOnce({ success: true, target: 'project', mtime: 'm2' });
    mockedList.mockResolvedValueOnce(response({ effective: 'Concise', configured: { value: 'Concise', target: 'project' } }));

    const result = await useHarnessOutputStyleStore.getState().apply('slug', 'Concise');

    expect(result).toEqual({ ok: true });
    expect(mockedApply).toHaveBeenCalledWith({ target: 'project', style: 'Concise', expectedMtime: 'm-project' }, 'slug');
    const s = useHarnessOutputStyleStore.getState();
    expect(s.appliedBannerVisible).toBe(true);
    expect(s.notApplied).toBeNull();
    expect(s.pending).toBeNull();
  });

  // RU-15.1 v2 #3: a same-mtime external write is only caught by the content version.
  it('RU-15.1 v2 #3: apply sends the target file content version beside its mtime', async () => {
    mockedList.mockResolvedValueOnce(response({
      settings: [
        { target: 'local', mtime: '', version: '' },
        { target: 'project', mtime: 'm-project', version: 'v-project' },
        { target: 'user', mtime: 'm-user', version: 'v-user' },
      ],
    }));
    await useHarnessOutputStyleStore.getState().load('slug');
    useHarnessOutputStyleStore.getState().setTarget('project');
    mockedApply.mockResolvedValueOnce({ success: true, target: 'project', mtime: 'm2', version: 'v2' });
    mockedList.mockResolvedValueOnce(response());
    await useHarnessOutputStyleStore.getState().apply('slug', 'Concise');
    expect(mockedApply).toHaveBeenCalledWith({ target: 'project', style: 'Concise', expectedMtime: 'm-project', expectedVersion: 'v-project' }, 'slug');
  });

  it('apply of the default card clears the key (style null)', async () => {
    mockedList.mockResolvedValue(response());
    await useHarnessOutputStyleStore.getState().load('slug');
    mockedApply.mockResolvedValueOnce({ success: true, target: 'local', mtime: '' });
    await useHarnessOutputStyleStore.getState().apply('slug', 'default');
    expect(mockedApply).toHaveBeenCalledWith({ target: 'local', style: null, expectedMtime: '' }, 'slug');
  });

  it('flags notApplied when the engine still runs another style after the write', async () => {
    mockedList.mockResolvedValueOnce(response());
    await useHarnessOutputStyleStore.getState().load('slug');
    mockedApply.mockResolvedValueOnce({ success: true, target: 'user', mtime: 'm2' });
    mockedList.mockResolvedValueOnce(response({ effective: 'Learning' }));

    await useHarnessOutputStyleStore.getState().apply('slug', 'Concise', 'user');

    expect(useHarnessOutputStyleStore.getState().notApplied).toEqual({ requested: 'Concise', effective: 'Learning' });
  });

  it('reverts the optimistic value and surfaces the error on failure', async () => {
    mockedList.mockResolvedValueOnce(response());
    await useHarnessOutputStyleStore.getState().load('slug');
    let resolveApply!: (v: never) => void;
    mockedApply.mockImplementationOnce(() => new Promise((_, reject) => {
      resolveApply = () => reject(new ApiError(403, 'HARNESS_FORBIDDEN', 'denied'));
    }));

    const pending = useHarnessOutputStyleStore.getState().apply('slug', 'Concise');
    // Optimistic: the local row shows the new value while the write is in flight.
    expect(useHarnessOutputStyleStore.getState().data?.settings[0].value).toBe('Concise');
    resolveApply(undefined as never);
    const result = await pending;

    expect(result).toMatchObject({ ok: false, code: 'HARNESS_FORBIDDEN' });
    const s = useHarnessOutputStyleStore.getState();
    expect(s.data?.settings[0].value).toBeUndefined();
    expect(s.error?.code).toBe('HARNESS_FORBIDDEN');
    expect(s.pending).toBeNull();
  });

  it('STALE_WRITE reloads the list before surfacing the notice', async () => {
    mockedList.mockResolvedValueOnce(response());
    await useHarnessOutputStyleStore.getState().load('slug');
    mockedApply.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale'));
    mockedList.mockResolvedValueOnce(response({ settings: [
      { target: 'local', value: 'Concise', mtime: 'fresh' },
      { target: 'project', mtime: 'm-project' },
      { target: 'user', mtime: 'm-user' },
    ] }));

    await useHarnessOutputStyleStore.getState().apply('slug', 'Learning');

    const s = useHarnessOutputStyleStore.getState();
    expect(mockedList).toHaveBeenCalledTimes(2);
    expect(s.data?.settings[0]).toEqual({ target: 'local', value: 'Concise', mtime: 'fresh' });
    expect(s.error?.code).toBe('HARNESS_STALE_WRITE');
  });

  describe('handleExternalChange', () => {
    beforeEach(async () => {
      mockedList.mockResolvedValue(response());
      await useHarnessOutputStyleStore.getState().load('slug');
      mockedList.mockClear();
    });

    it.each([
      [{ scope: 'user', path: 'settings.json' }],
      [{ scope: 'user', path: 'output-styles/terse.md' }],
      [{ scope: 'user', path: 'plugins/installed_plugins.json' }],
      [{ scope: 'project', projectSlug: 'slug', path: 'settings.local.json' }],
      [{ scope: 'project', projectSlug: 'slug', path: 'settings.json' }],
      [{ scope: 'project', projectSlug: 'slug', path: 'output-styles/review.md' }],
    ])('reloads on %o', (payload) => {
      useHarnessOutputStyleStore.getState().handleExternalChange({ type: 'changed', ...payload } as never);
      expect(mockedList).toHaveBeenCalledWith('slug');
    });

    it.each([
      [{ scope: 'user', path: 'agents/dev.md' }],
      [{ scope: 'user', path: 'settings.local.json' }],
      [{ scope: 'project', projectSlug: 'other', path: 'settings.json' }],
      [{ scope: 'project', projectSlug: 'slug', path: 'output-styles/nested/x.md' }],
      [{ scope: 'project', projectSlug: 'slug', path: 'plugins/installed_plugins.json' }],
    ])('ignores %o', (payload) => {
      useHarnessOutputStyleStore.getState().handleExternalChange({ type: 'changed', ...payload } as never);
      expect(mockedList).not.toHaveBeenCalled();
    });
  });
});
