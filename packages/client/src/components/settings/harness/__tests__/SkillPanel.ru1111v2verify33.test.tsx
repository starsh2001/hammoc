/**
 * RU-11.1.1 v2 verify33 신규-A (verdict #46) — SkillPanel: a list read that failed for a
 * reason with no banner of its own (a 500, a lost connection) shows as an error instead of
 * "no skills"; the empty state speaks only for a list that was read; a copy failure stays
 * where the panel shows it (toast / dialog) and does not also land on the list.
 */

import { describe, it, vi, beforeEach, afterEach, expect } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessSkillCard, HarnessSkillListResponse } from '@hammoc/shared';

vi.mock('react-router-dom', async (orig) => {
  const actual = await orig<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => vi.fn() };
});

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ connected: true, emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => key,
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));

vi.mock('../../../../services/api/harnessSkillsApi', () => ({
  listSkills: vi.fn(),
  copySkill: vi.fn(),
  readSkill: vi.fn(),
  updateSkill: vi.fn(),
  readBundleFile: vi.fn(),
  writeBundleFile: vi.fn(),
  toggleBundledSkill: vi.fn(),
}));

import { listSkills, copySkill, toggleBundledSkill } from '../../../../services/api/harnessSkillsApi';
import { ApiError } from '../../../../services/api/client';
import { SkillPanel } from '../SkillPanel';
import { useHarnessSkillStore } from '../../../../stores/harnessSkillStore';

function userCard(name: string): HarnessSkillCard {
  return {
    name,
    description: `a ${name} skill`,
    sources: [{
      scope: 'user',
      absoluteRoot: `/u/skills/${name}`,
      frontmatter: { name, description: `a ${name} skill` },
      skillMdMtime: 'm0',
    }],
    activeScope: 'user',
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

const EMPTY_TITLE = 'harness.skill.empty.title';

async function renderPanel() {
  await act(async () => {
    render(<MemoryRouter><SkillPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
}

describe('SkillPanel — RU-11.1.1 v2 verify33', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessSkillStore.getState().reset();
  });
  afterEach(() => {
    useHarnessSkillStore.getState().reset();
  });

  it('new-A: a failed first read shows an error band and no empty state', async () => {
    vi.mocked(listSkills).mockRejectedValue(new ApiError(500, 'INTERNAL_ERROR', 'boom'));
    await renderPanel();
    await waitFor(() => expect(useHarnessSkillStore.getState().isLoading).toBe(false));
    expect(screen.getByRole('alert').textContent).toContain('boom');
    expect(screen.queryByText(EMPTY_TITLE)).toBeNull();
  });

  it('new-A: a failed bundled toggle shows as an error and the next read keeps the list', async () => {
    vi.mocked(listSkills).mockResolvedValueOnce({ cards: [userCard('foo'), userCard('bar')], malformed: [] });
    await renderPanel();
    await waitFor(() => expect(useHarnessSkillStore.getState().cards).toHaveLength(2));

    vi.mocked(toggleBundledSkill).mockRejectedValueOnce(new ApiError(500, 'INTERNAL_ERROR', 'toggle failed'));
    await act(async () => { await useHarnessSkillStore.getState().toggleBundled('gone', false); });
    expect(screen.getByRole('alert').textContent).toContain('toggle failed');

    const pending = deferred<HarnessSkillListResponse>();
    vi.mocked(listSkills).mockReturnValueOnce(pending.promise);
    act(() => { void useHarnessSkillStore.getState().load('slug'); });
    const s = useHarnessSkillStore.getState();
    expect(s.cards).toHaveLength(2);
    expect(s.isLoading).toBe(false);
    await act(async () => { pending.resolve({ cards: [userCard('foo'), userCard('bar')], malformed: [] }); });
  });

  it('new-A: a copy failure is thrown to the panel, not recorded as a list error', async () => {
    vi.mocked(listSkills).mockResolvedValue({ cards: [userCard('foo')], malformed: [] });
    await renderPanel();
    await waitFor(() => expect(useHarnessSkillStore.getState().cards).toHaveLength(1));
    vi.mocked(copySkill).mockRejectedValueOnce(new ApiError(500, 'INTERNAL_ERROR', 'boom'));
    await act(async () => {
      await expect(useHarnessSkillStore.getState().copy({
        sourceScope: 'user',
        sourceName: 'foo',
        targetScope: 'project',
        targetProjectSlug: 'slug',
        targetName: 'foo',
        onConflict: 'skip',
      })).rejects.toThrow('boom');
    });
    expect(useHarnessSkillStore.getState().error).toBeUndefined();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('new-A: a list read as empty still shows the empty state', async () => {
    vi.mocked(listSkills).mockResolvedValue({ cards: [], malformed: [] });
    await renderPanel();
    await waitFor(() => expect(screen.getByText(EMPTY_TITLE)).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
