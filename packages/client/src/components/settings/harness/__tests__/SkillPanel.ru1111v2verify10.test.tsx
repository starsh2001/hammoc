/**
 * RU-11.1.1 v2 verify10 regression tests — SkillPanel: a copy refused because the target is
 * the source folder itself says so in the screen's language, not the server's English
 * sentence (new-D).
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

describe('SkillPanel — RU-11.1.1 v2 verify10', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessSkillStore.getState().reset();
  });
  afterEach(() => {
    useHarnessSkillStore.getState().reset();
  });

  const sameFolder = () => new ApiError(409, 'HARNESS_SKILL_NAME_CONFLICT', 'source and target are the same skill folder — use a different targetName');

  it('new-D: a first try refused as the same folder shows the translated reason', async () => {
    await renderPanel();
    mockedCopy.mockRejectedValueOnce(sameFolder());
    await startCopy();
    const dialog = await conflictDialog();
    const alert = within(dialog).getByRole('alert');
    expect(alert).toHaveTextContent('harness.skill.copy.conflict.sameFolder');
    expect(alert).not.toHaveTextContent('same skill folder —');
  });

  it('new-D: an overwrite refused as the same folder shows the translated reason', async () => {
    await renderPanel();
    mockedCopy.mockResolvedValueOnce({ success: true, copied: 0, skipped: true, finalName: 'foo' });
    await startCopy();
    const dialog = await conflictDialog();
    mockedCopy.mockRejectedValueOnce(sameFolder());
    fireEvent.click(within(dialog).getByRole('button', { name: 'harness.skill.copy.conflict.submit' }));
    await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(2));
    expect(mockedCopy.mock.calls[1][0]).toMatchObject({ onConflict: 'overwrite' });
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('harness.skill.copy.conflict.sameFolder');
  });

  // verify16 new-C: the rename's conflict is a name already in use — no longer "invalid name".
  it('new-D: a rename to a name already in use says the name is taken', async () => {
    await renderPanel();
    mockedCopy.mockResolvedValueOnce({ success: true, copied: 0, skipped: true, finalName: 'foo' });
    await startCopy();
    const dialog = await conflictDialog();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'harness.skill.copy.conflict.rename' }));
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'bar' } });
    mockedCopy.mockRejectedValueOnce(new ApiError(409, 'HARNESS_SKILL_NAME_CONFLICT', 'target name already in use: bar'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'harness.skill.copy.conflict.submit' }));
    await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(2));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('harness.skill.copy.conflict.nameInUse');
  });
});
