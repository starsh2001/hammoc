/**
 * RU-11.3 v2 verify21 신규-A (verdict #44) — a hook lint issue for a folder sitting where a
 * settings file goes has nothing to open or fix: the list draws no "Fix" / "Open file" buttons
 * for it and its row is not clickable. A hook lint issue carries the file it is about, so with
 * two unreadable hook files each row opens — and fixes — its own file, and the panel notice
 * shows the folder case in the app language instead of the server's "not a file".
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import {
  HARNESS_HOOK_EVENTS,
  type HarnessHookCard,
  type HarnessHookListResponse,
  type HarnessHookMalformedEntry,
  type LintIssue,
} from '@hammoc/shared';

const navigateMock = vi.hoisted(() => vi.fn());

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

vi.mock('react-router-dom', async (orig) => {
  const actual = await orig<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => navigateMock };
});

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

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock('../../../../services/api/harnessHooksApi', () => ({
  listHooks: vi.fn(),
  copyHook: vi.fn(),
  readHook: vi.fn(),
  createHook: vi.fn(),
  updateHook: vi.fn(),
  deleteHook: vi.fn(),
}));

import { listHooks } from '../../../../services/api/harnessHooksApi';
import { useHarnessHookStore } from '../../../../stores/harnessHookStore';
import { useHarnessLintStore } from '../../../../stores/harnessLintStore';
import { useFileStore } from '../../../../stores/fileStore';
import { HookPanel } from '../HookPanel';
import { LintIssueList } from '../LintIssueList';

const FOLDER = '/proj/.claude/settings.local.json';
const BROKEN = '/home/u/.claude/settings.json';

const folderRecord: HarnessHookMalformedEntry = {
  scope: 'local',
  absoluteFile: FOLDER,
  projectSlug: 'slug',
  reason: 'not a file',
  notAFile: true,
};
const brokenRecord: HarnessHookMalformedEntry = {
  scope: 'user',
  absoluteFile: BROKEN,
  reason: 'failed to parse JSON',
};

// The issues the server's lint rule 3 makes from those two records.
const folderIssue: LintIssue = {
  ruleId: 'parse/yaml-json-error',
  severity: 'error',
  cardScope: 'local',
  cardName: 'settings.local.json',
  cardDomain: 'hook',
  file: FOLDER,
  notAFile: true,
  location: { kind: 'line', line: 1 },
  messageI18nKey: 'harness.tools.lint.rule.parseYamlJsonError.notAFile',
};
const brokenIssue: LintIssue = {
  ruleId: 'parse/yaml-json-error',
  severity: 'error',
  cardScope: 'user',
  cardName: 'settings.json',
  cardDomain: 'hook',
  file: BROKEN,
  location: { kind: 'line', line: 1 },
  messageI18nKey: 'harness.tools.lint.rule.parseYamlJsonError.message',
  messageI18nVars: { reason: 'failed to parse JSON' },
};

describe('LintIssueList — a folder in a settings file\'s place (verify21 신규-A)', () => {
  it('draws no buttons for the folder issue and its row does not activate; a parse error keeps both', () => {
    const onActivate = vi.fn();
    const onFix = vi.fn();
    render(<LintIssueList issues={[folderIssue, brokenIssue]} onActivate={onActivate} onFix={onFix} />);

    const rows = screen.getAllByTestId('lint-issue-row');
    expect(rows).toHaveLength(2);
    const folderItem = rows[0].closest('li') as HTMLElement;
    const brokenItem = rows[1].closest('li') as HTMLElement;

    expect(within(folderItem).queryByTestId('lint-fix-btn')).toBeNull();
    expect(within(folderItem).queryByTestId('lint-goto-btn')).toBeNull();
    expect(within(folderItem).queryByRole('button')).toBeNull();
    fireEvent.click(rows[0]);
    expect(onActivate).not.toHaveBeenCalled();
    expect(onFix).not.toHaveBeenCalled();

    expect(within(brokenItem).getByTestId('lint-fix-btn')).toBeInTheDocument();
    expect(within(brokenItem).getByTestId('lint-goto-btn')).toBeInTheDocument();
    fireEvent.click(rows[1]);
    expect(onActivate).toHaveBeenCalledWith(brokenIssue);
  });
});

describe('HookPanel — each unreadable hook file\'s row reaches its own file (verify21 신규-A)', () => {
  let openFileInEditor: ReturnType<typeof vi.fn>;

  function listOf(): HarnessHookListResponse {
    const cardsByEvent = Object.fromEntries(
      HARNESS_HOOK_EVENTS.map((e) => [e, [] as HarnessHookCard[]]),
    ) as HarnessHookListResponse['cardsByEvent'];
    // The folder is the first record — the row of the other file must not land on it.
    return { cardsByEvent, malformed: [folderRecord, brokenRecord], promptTypeSupport: 'unsupported', backupMtimeByScope: {} };
  }

  async function renderPanel() {
    vi.mocked(listHooks).mockResolvedValue(listOf());
    useHarnessLintStore.setState({ issues: [folderIssue, brokenIssue] });
    await act(async () => {
      render(<MemoryRouter><HookPanel projectSlug="slug" /></MemoryRouter>);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    await waitFor(() => expect(useHarnessHookStore.getState().isLoading).toBe(false));
    await waitFor(() => expect(screen.getAllByTestId('lint-issue-row')).toHaveLength(2));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessHookStore.getState().reset();
    useHarnessLintStore.getState().reset();
    openFileInEditor = vi.fn();
    useFileStore.setState({ openFileInEditor } as never);
  });
  afterEach(() => {
    useHarnessHookStore.getState().reset();
    useHarnessLintStore.getState().reset();
  });

  it('"Open file" on the JSON error row opens that JSON file, not the folder listed first', async () => {
    await renderPanel();
    const brokenItem = screen.getAllByTestId('lint-issue-row')[1].closest('li') as HTMLElement;
    fireEvent.click(within(brokenItem).getByTestId('lint-goto-btn'));
    expect(openFileInEditor).toHaveBeenCalledTimes(1);
    expect(openFileInEditor).toHaveBeenCalledWith('slug', BROKEN);
  });

  it('"Fix" on the JSON error row starts the fix conversation for that JSON file', async () => {
    await renderPanel();
    const brokenItem = screen.getAllByTestId('lint-issue-row')[1].closest('li') as HTMLElement;
    fireEvent.click(within(brokenItem).getByTestId('lint-fix-btn'));
    expect(navigateMock).toHaveBeenCalledTimes(1);
    const task = new URLSearchParams(String(navigateMock.mock.calls[0][0]).split('?')[1]).get('task') ?? '';
    expect(task).toContain(BROKEN);
    expect(task).not.toContain(FOLDER);
  });

  it('the folder row carries no action and the notice names the folder case in the app language', async () => {
    await renderPanel();
    const folderItem = screen.getAllByTestId('lint-issue-row')[0].closest('li') as HTMLElement;
    expect(within(folderItem).queryByRole('button')).toBeNull();
    fireEvent.click(screen.getAllByTestId('lint-issue-row')[0]);
    expect(openFileInEditor).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();

    const notice = screen.getByText('harness.hook.malformed.title').closest('div') as HTMLElement;
    expect(notice).toHaveTextContent(`${FOLDER} — harness.tools.lint.rule.parseYamlJsonError.notAFile`);
    expect(notice).not.toHaveTextContent('not a file');
    expect(notice).toHaveTextContent(`${BROKEN} — failed to parse JSON`);
  });
});
