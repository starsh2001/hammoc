/**
 * RU-11.1.1 v2 verify9 regression tests — SkillPanel: the copy menu asks the server first
 * and opens the conflict dialog only when the target has the skill (#23), and a copy that
 * happened says so (#21).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessSkillCard } from '@hammoc/shared';

vi.mock('react-router-dom', async (orig) => {
  const actual = await orig<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => vi.fn() };
});

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ connected: true, emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

// Keys come back with their interpolation values, so a test sees which message was chosen.
vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) => {
        const { defaultValue: _d, ...vars } = opts ?? {};
        return Object.keys(vars).length > 0 ? `${key}|${JSON.stringify(vars)}` : key;
      },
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

import { toast } from 'sonner';
import { listSkills, copySkill } from '../../../../services/api/harnessSkillsApi';
import { ApiError } from '../../../../services/api/client';
import { SkillPanel } from '../SkillPanel';
import { useHarnessSkillStore } from '../../../../stores/harnessSkillStore';

const mockedList = vi.mocked(listSkills);
const mockedCopy = vi.mocked(copySkill);

const userCard: HarnessSkillCard = {
  name: 'foo',
  description: 'a foo skill',
  sources: [{
    scope: 'user',
    absoluteRoot: '/u/skills/foo',
    frontmatter: { name: 'foo', description: 'a foo skill' },
    skillMdMtime: 'm0',
  }],
  activeScope: 'user',
};

async function renderPanel() {
  mockedList.mockResolvedValue({ cards: [userCard], malformed: [] });
  await act(async () => {
    render(<MemoryRouter><SkillPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(useHarnessSkillStore.getState().isLoading).toBe(false));
}

async function startCopy() {
  fireEvent.click(screen.getByRole('button', { name: 'harness.skill.copy.menuLabel' }));
  fireEvent.click(await screen.findByText('harness.skill.copy.toProject.label'));
}

const conflictDialog = () => screen.findByRole('dialog', { name: 'harness.skill.copy.conflict.title' });

describe('SkillPanel — RU-11.1.1 v2 verify9', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessSkillStore.getState().reset();
  });
  afterEach(() => {
    useHarnessSkillStore.getState().reset();
  });

  it('#23 · #21: with no same-name skill at the target the copy goes out once, opens no dialog, and says so', async () => {
    await renderPanel();
    mockedCopy.mockResolvedValueOnce({ success: true, copied: 2, skipped: false, finalName: 'foo' });
    await startCopy();
    await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(1));
    expect(mockedCopy.mock.calls[0][0]).toMatchObject({ onConflict: 'skip', targetName: 'foo' });
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    expect(toast.success).toHaveBeenCalledWith(
      'harness.skill.copy.conflict.success|{"name":"foo","targetScope":"harness.skill.scopeBadge.project"}',
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('#23: a same-name skill opens the dialog; "Skip" sends nothing more, "Overwrite" sends once and says so', async () => {
    await renderPanel();
    mockedCopy.mockResolvedValueOnce({ success: true, copied: 0, skipped: true, finalName: 'foo' });
    await startCopy();
    let dialog = await conflictDialog();
    expect(toast.success).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'harness.skill.copy.conflict.skip' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'harness.skill.copy.conflict.submit' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mockedCopy).toHaveBeenCalledTimes(1);

    mockedCopy.mockResolvedValueOnce({ success: true, copied: 0, skipped: true, finalName: 'foo' });
    await startCopy();
    dialog = await conflictDialog();
    mockedCopy.mockResolvedValueOnce({ success: true, copied: 2, skipped: false, finalName: 'foo' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'harness.skill.copy.conflict.submit' }));
    await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(3));
    expect(mockedCopy.mock.calls[2][0]).toMatchObject({ onConflict: 'overwrite' });
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
  });

  it('#23: a first try refused as the same folder opens the dialog to take a new name', async () => {
    await renderPanel();
    mockedCopy.mockRejectedValueOnce(new ApiError(409, 'HARNESS_SKILL_NAME_CONFLICT', 'same skill folder'));
    await startCopy();
    const dialog = await conflictDialog();
    expect(within(dialog).getByRole('alert')).toHaveTextContent('harness.skill.copy.conflict.sameFolder');
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('#21: a failed first try says why, with no success notice', async () => {
    await renderPanel();
    mockedCopy.mockRejectedValueOnce(new ApiError(500, 'HARNESS_WRITE_ERROR', 'w', { cause: 'cross-device' }));
    await startCopy();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('harness.skill.copy.error.crossDevice'));
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
