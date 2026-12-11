/**
 * RU-11.1.2 v2 #19 regression test — an apply that finishes after the panel moved to
 * another project leaves that project's screen alone.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { HarnessOutputStyleListResponse } from '@hammoc/shared';

vi.mock('../../services/api/harnessOutputStylesApi', () => ({
  listOutputStyles: vi.fn(),
  applyOutputStyle: vi.fn(),
}));

import { listOutputStyles, applyOutputStyle } from '../../services/api/harnessOutputStylesApi';
import { useHarnessOutputStyleStore } from '../harnessOutputStyleStore';

const mockedList = vi.mocked(listOutputStyles);
const mockedApply = vi.mocked(applyOutputStyle);

function response(effective: string): HarnessOutputStyleListResponse {
  return {
    cards: [{ name: 'default', source: 'builtin', forceForPlugin: false, parseFailed: false, shadowed: false }],
    settings: [
      { target: 'local', mtime: '' },
      { target: 'project', mtime: 'm-project' },
      { target: 'user', mtime: 'm-user' },
    ],
    engine: { ok: true, outputStyle: effective, availableOutputStyles: ['default', effective] },
    configured: { value: effective, target: null },
    effective,
    unknownConfigured: false,
  };
}

describe('harnessOutputStyleStore — RU-11.1.2 v2 #19', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useHarnessOutputStyleStore.getState().reset();
  });
  afterEach(() => {
    useHarnessOutputStyleStore.getState().reset();
  });

  it("A's apply finishing after the switch to B keeps B's data and project", async () => {
    mockedList.mockImplementation(async (slug) => response(slug === 'A' ? 'StyleA' : 'StyleB'));
    await useHarnessOutputStyleStore.getState().load('A');
    let finishApply!: () => void;
    mockedApply.mockImplementation(() => new Promise((res) => { finishApply = () => res({ success: true } as never); }));
    const applying = useHarnessOutputStyleStore.getState().apply('A', 'StyleA');
    await useHarnessOutputStyleStore.getState().load('B');
    finishApply();
    await applying;
    const s = useHarnessOutputStyleStore.getState();
    expect(s.lastProjectSlug).toBe('B');
    expect(s.data?.effective).toBe('StyleB');
  });
});
