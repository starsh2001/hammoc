/**
 * RU-11.1.1 v2 regression tests — SkillPanel: a plugin lint "Fix" whose card is not in
 * the list leaves nothing behind for a later, unrelated copy (#20), and the panel
 * re-joins the harness rooms and re-reads its list after a reconnect (#14).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessSkillCard, LintIssue } from '@hammoc/shared';

const { socketEmit, socketHandlers } = vi.hoisted(() => ({
  socketEmit: vi.fn(),
  socketHandlers: new Map<string, (payload: unknown) => void>(),
}));

vi.mock('react-router-dom', async (orig) => {
  const actual = await orig<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => vi.fn() };
});

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({
    connected: true,
    emit: socketEmit,
    on: (event: string, handler: (payload: unknown) => void) => socketHandlers.set(event, handler),
    off: vi.fn(),
  }),
}));

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) =>
        opts && typeof opts === 'object' && opts.defaultValue ? String(opts.defaultValue) : key,
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

vi.mock('../../../../services/api/harnessSkillsApi', () => ({
  listSkills: vi.fn(),
  copySkill: vi.fn(),
  readSkill: vi.fn(),
  updateSkill: vi.fn(),
  readBundleFile: vi.fn(),
  writeBundleFile: vi.fn(),
  toggleBundledSkill: vi.fn(),
}));

vi.mock('../../../../utils/harnessFixNavigation', async (orig) => {
  const actual = await orig<typeof import('../../../../utils/harnessFixNavigation')>();
  return { ...actual, navigateToFixSession: vi.fn() };
});

import { listSkills, copySkill } from '../../../../services/api/harnessSkillsApi';
import { navigateToFixSession } from '../../../../utils/harnessFixNavigation';
import { SkillPanel } from '../SkillPanel';
import { useHarnessSkillStore } from '../../../../stores/harnessSkillStore';
import { useHarnessLintStore } from '../../../../stores/harnessLintStore';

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

const ghostIssue: LintIssue = {
  ruleId: 'skill.description.missing' as LintIssue['ruleId'],
  severity: 'warn',
  cardScope: 'plugin',
  cardName: 'ghost',
  cardDomain: 'skill',
  location: { kind: 'line', line: 1 },
  messageI18nKey: 'k',
};

async function renderPanel() {
  await act(async () => {
    render(<MemoryRouter><SkillPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(useHarnessSkillStore.getState().isLoading).toBe(false));
}

describe('SkillPanel — RU-11.1.1 v2', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    socketHandlers.clear();
    useHarnessSkillStore.getState().reset();
    useHarnessLintStore.setState({ issues: [] });
  });
  afterEach(() => {
    useHarnessSkillStore.getState().reset();
    useHarnessLintStore.setState({ issues: [] });
  });

  it('#20: a Fix with no card to copy does not send a later copy to a fix session', async () => {
    mockedList.mockResolvedValue({ cards: [userCard], malformed: [] });
    useHarnessLintStore.setState({ issues: [ghostIssue] });
    await renderPanel();
    // The plugin card of the issue is not in the list — nothing opens.
    fireEvent.click(screen.getByTestId('lint-fix-btn'));
    // A later, unrelated copy: global → project.
    mockedList.mockResolvedValue({
      cards: [{
        ...userCard,
        sources: [
          ...userCard.sources,
          { scope: 'project', projectSlug: 'slug', absoluteRoot: '/p/.claude/skills/foo', frontmatter: userCard.sources[0].frontmatter, skillMdMtime: 'm1' },
        ],
      }],
      malformed: [],
    });
    mockedCopy.mockResolvedValue({ success: true, copied: 1, skipped: false, finalName: 'foo' });
    fireEvent.click(screen.getByLabelText(/copy actions/i));
    // No same-name skill at the target: the copy goes out at once (verify9 #23).
    fireEvent.click(await screen.findByText('harness.skill.copy.toProject.label'));
    await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(1));
    await act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); });
    expect(navigateToFixSession).not.toHaveBeenCalled();
  });

  it('#14: a reconnect joins the harness rooms again and re-reads the list', async () => {
    mockedList.mockResolvedValue({ cards: [userCard], malformed: [] });
    await renderPanel();
    const lists = mockedList.mock.calls.length;
    socketEmit.mockClear();
    await act(async () => { socketHandlers.get('connect')?.(undefined); });
    expect(socketEmit).toHaveBeenCalledWith('harness:subscribe', { scope: 'project', projectSlug: 'slug' });
    await waitFor(() => expect(mockedList.mock.calls.length).toBeGreaterThan(lists));
  });
});
