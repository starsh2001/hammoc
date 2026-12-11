/**
 * RU-11.1.1 v2 verify24 신규-A (verdict #41) — SkillPanel: a skill card's ⋮ copy list
 * closes on Escape and on a press outside it, like the app's other menus.
 */

import { describe, it, vi, beforeEach, afterEach, expect } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessSkillCard } from '@hammoc/shared';
import { expectCopyMenuDismissal } from './copyMenuDismissal';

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

describe('SkillPanel — RU-11.1.1 v2 verify24', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessSkillStore.getState().reset();
  });
  afterEach(() => {
    useHarnessSkillStore.getState().reset();
  });

  it('new-A: the ⋮ copy list closes on Escape and on a press outside it', async () => {
    vi.mocked(listSkills).mockResolvedValue({ cards: [userCard('bar'), userCard('foo')], malformed: [] });
    vi.mocked(copySkill).mockRejectedValue(new ApiError(500, 'INTERNAL_ERROR', 'boom'));
    await act(async () => {
      render(<MemoryRouter><SkillPanel projectSlug="slug" /></MemoryRouter>);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    await waitFor(() => expect(useHarnessSkillStore.getState().isLoading).toBe(false));
    expectCopyMenuDismissal(() => screen.getAllByRole('button', { name: 'harness.skill.copy.menuLabel' }));
  });
});
