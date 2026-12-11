/**
 * RU-11.1.1 v2 verify16 regression tests — SkillPanel: the card's ⋮ button tells assistive
 * technology whether its copy list is open (new-A), and a rename refused because the name
 * is already used in the target scope says so instead of calling the name invalid (new-C).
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

import { listSkills, copySkill } from '../../../../services/api/harnessSkillsApi';
import { ApiError } from '../../../../services/api/client';
import { SkillPanel } from '../SkillPanel';
import { useHarnessSkillStore } from '../../../../stores/harnessSkillStore';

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
  vi.mocked(listSkills).mockResolvedValue({ cards: [userCard], malformed: [] });
  await act(async () => {
    render(<MemoryRouter><SkillPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(useHarnessSkillStore.getState().isLoading).toBe(false));
}

const kebab = () => screen.getByRole('button', { name: 'harness.skill.copy.menuLabel' });

describe('SkillPanel — RU-11.1.1 v2 verify16', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessSkillStore.getState().reset();
  });
  afterEach(() => {
    useHarnessSkillStore.getState().reset();
  });

  it('new-A: the ⋮ button reports its list open and closed', async () => {
    await renderPanel();
    expect(kebab()).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(kebab());
    expect(kebab()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('harness.skill.copy.toProject.label')).toBeInTheDocument();
    fireEvent.click(kebab());
    expect(kebab()).toHaveAttribute('aria-expanded', 'false');
  });

  it('new-C: a rename to a name already in use says the name is taken, not invalid', async () => {
    await renderPanel();
    mockedCopy.mockResolvedValueOnce({ success: true, copied: 0, skipped: true, finalName: 'foo' });
    fireEvent.click(kebab());
    fireEvent.click(await screen.findByText('harness.skill.copy.toProject.label'));
    const dialog = await screen.findByRole('dialog', { name: 'harness.skill.copy.conflict.title' });
    fireEvent.click(within(dialog).getByRole('radio', { name: 'harness.skill.copy.conflict.rename' }));
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'foo2' } });
    mockedCopy.mockRejectedValueOnce(new ApiError(409, 'HARNESS_SKILL_NAME_CONFLICT', 'target name already in use: foo2'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'harness.skill.copy.conflict.submit' }));
    await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(2));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('harness.skill.copy.conflict.nameInUse');
    expect(alert).not.toHaveTextContent('harness.skill.copy.conflict.renameInvalid');
  });
});
