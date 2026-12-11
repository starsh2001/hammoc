/**
 * RU-11.1.1 v2 verify29 신규-A (verdict #44) — a skill the list reports as malformed
 * (no card) can be removed from the panel: project / global malformed rows carry a
 * "Delete" button (plugin rows do not), the delete asks first, sends the folder leaf
 * with the row's scope and project, re-reads the list, and shows a failure as a toast.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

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
      t: (key: string, opts?: Record<string, unknown>) =>
        opts && typeof opts === 'object' && Object.keys(opts).length > 0
          ? `${key} ${JSON.stringify(opts)}`
          : key,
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
  deleteSkill: vi.fn(),
  readBundleFile: vi.fn(),
  writeBundleFile: vi.fn(),
  toggleBundledSkill: vi.fn(),
}));

import { toast } from 'sonner';
import * as skillsApi from '../../../../services/api/harnessSkillsApi';
import { ApiError } from '../../../../services/api/client';
import { SkillPanel } from '../SkillPanel';
import { useHarnessSkillStore } from '../../../../stores/harnessSkillStore';
import { useHarnessLintStore } from '../../../../stores/harnessLintStore';

const mockedList = vi.mocked(skillsApi.listSkills);
// Read through the namespace so the file compiles before the wrapper exists.
const mockedDelete = vi.mocked(
  (skillsApi as unknown as { deleteSkill: (...args: unknown[]) => Promise<unknown> }).deleteSkill,
);

const malformed = [
  { scope: 'user' as const, absoluteRoot: '/home/u/.claude/skills/s1', reason: 'missing YAML frontmatter' },
  { scope: 'project' as const, absoluteRoot: 'C:\\p\\.claude\\skills\\p1', projectSlug: 'slug', reason: 'missing YAML frontmatter' },
  { scope: 'plugin' as const, absoluteRoot: '/plug/skills/x1', pluginKey: 'a@b', reason: 'missing YAML frontmatter' },
];

async function renderPanel() {
  await act(async () => {
    render(<MemoryRouter><SkillPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(useHarnessSkillStore.getState().isLoading).toBe(false));
}

function rowOf(absoluteRoot: string): HTMLElement {
  return screen.getByText(absoluteRoot).closest('li') as HTMLElement;
}

describe('SkillPanel — RU-11.1.1 v2 verify29 신규-A', () => {
  let confirmSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessSkillStore.getState().reset();
    useHarnessLintStore.setState({ issues: [] });
    mockedList.mockResolvedValue({ cards: [], malformed });
    confirmSpy = vi.spyOn(window, 'confirm');
  });
  afterEach(() => {
    confirmSpy.mockRestore();
    useHarnessSkillStore.getState().reset();
    useHarnessLintStore.setState({ issues: [] });
  });

  it('project and global malformed rows have a Delete button; plugin rows do not', async () => {
    await renderPanel();
    expect(within(rowOf(malformed[0].absoluteRoot)).getByTestId('malformed-delete-btn')).toBeTruthy();
    expect(within(rowOf(malformed[1].absoluteRoot)).getByTestId('malformed-delete-btn')).toBeTruthy();
    expect(within(rowOf(malformed[2].absoluteRoot)).queryByTestId('malformed-delete-btn')).toBeNull();
  });

  it('declining the confirm sends nothing', async () => {
    confirmSpy.mockReturnValue(false);
    await renderPanel();
    fireEvent.click(within(rowOf(malformed[0].absoluteRoot)).getByTestId('malformed-delete-btn'));
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    const prompt = String(confirmSpy.mock.calls[0][0]);
    expect(prompt).toContain('harness.skill.malformed.delete.confirm');
    expect(prompt).toContain('harness.skill.scopeBadge.user');
    expect(prompt).toContain(malformed[0].absoluteRoot);
    await act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); });
    expect(mockedDelete).not.toHaveBeenCalled();
  });

  it('a confirmed global delete sends the folder leaf and scope, then re-reads the list', async () => {
    confirmSpy.mockReturnValue(true);
    mockedDelete.mockResolvedValue({ success: true });
    await renderPanel();
    const listsBefore = mockedList.mock.calls.length;
    mockedList.mockResolvedValue({ cards: [], malformed: malformed.slice(1) });
    fireEvent.click(within(rowOf(malformed[0].absoluteRoot)).getByTestId('malformed-delete-btn'));
    await waitFor(() => expect(mockedDelete).toHaveBeenCalledTimes(1));
    expect(mockedDelete).toHaveBeenCalledWith('s1', { scope: 'user', projectSlug: undefined });
    await waitFor(() => expect(mockedList.mock.calls.length).toBe(listsBefore + 1));
    await waitFor(() => expect(screen.queryByText(malformed[0].absoluteRoot)).toBeNull());
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it('a confirmed project delete sends the row project (Windows path leaf)', async () => {
    confirmSpy.mockReturnValue(true);
    mockedDelete.mockResolvedValue({ success: true });
    await renderPanel();
    fireEvent.click(within(rowOf(malformed[1].absoluteRoot)).getByTestId('malformed-delete-btn'));
    await waitFor(() => expect(mockedDelete).toHaveBeenCalledTimes(1));
    expect(mockedDelete).toHaveBeenCalledWith('p1', { scope: 'project', projectSlug: 'slug' });
  });

  it('a failed delete shows the cause as an error toast', async () => {
    confirmSpy.mockReturnValue(true);
    mockedDelete.mockRejectedValue(new ApiError(404, 'HARNESS_SKILL_NOT_FOUND', 'skill not found'));
    await renderPanel();
    fireEvent.click(within(rowOf(malformed[0].absoluteRoot)).getByTestId('malformed-delete-btn'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith('skill not found');
    expect(toast.success).not.toHaveBeenCalled();
  });
});
