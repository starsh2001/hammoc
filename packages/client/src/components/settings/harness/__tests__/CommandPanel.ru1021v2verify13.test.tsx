/**
 * RU-10.2.1 v2 verify13 (new-A): a command lint issue lands on — and opens —
 * its own card. The same plugin installed from two marketplaces gives two
 * `/kit:foo` cards; each duplicate warning names its plugin key, and both the
 * card marker and the issue-list row must follow that key (the row used to
 * open the first card with the same slash name).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessCommandCard, LintIssue } from '@hammoc/shared';

vi.mock('react-router-dom', async (orig) => {
  const actual = await orig<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => vi.fn() };
});

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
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

vi.mock('../../../../services/api/harnessCommandsApi', () => ({
  listCommands: vi.fn(),
  copyCommand: vi.fn(),
  copyCommandDirectory: vi.fn(),
  readCommand: vi.fn(),
  createCommand: vi.fn(),
  updateCommand: vi.fn(),
  deleteCommand: vi.fn(),
}));

vi.mock('../../../../hooks/useSlashCommands', () => ({
  invalidateSlashCommandsCache: vi.fn(),
  SLASH_COMMANDS_CHANGED_EVENT: 'hammoc:slashCommandsChanged',
}));

vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value }: { value: string }) => <textarea data-testid="cm-mock" value={value} readOnly />,
}));

vi.mock('@codemirror/lang-markdown', () => ({
  markdown: () => ({ extension: 'markdown-mock' }),
}));

vi.mock('../commandTokenHighlight', async () => {
  const actual = await vi.importActual<typeof import('../commandTokenHighlight')>('../commandTokenHighlight');
  return { ...actual, commandTokenHighlightExtension: { extension: 'token-highlight-mock' } };
});

import { listCommands, readCommand } from '../../../../services/api/harnessCommandsApi';
import { CommandPanel } from '../CommandPanel';
import { useHarnessCommandStore } from '../../../../stores/harnessCommandStore';
import { useHarnessLintStore } from '../../../../stores/harnessLintStore';

const mockedList = vi.mocked(listCommands);
const mockedRead = vi.mocked(readCommand);

function pluginCard(pluginKey: string): HarnessCommandCard {
  return {
    scope: 'plugin',
    pluginKey,
    absoluteFile: `/cache/${pluginKey}/commands/foo.md`,
    relativePath: 'foo.md',
    slashName: '/kit:foo',
    frontmatter: {},
    tokens: {
      usesPositionalArgs: false,
      usesArgumentsAll: false,
      usesFileRefs: false,
      usesBashExec: false,
      usesPluginRoot: false,
    },
    mtime: '2026-12-01T00:00:00Z',
    isBmadMirror: false,
  } as HarnessCommandCard;
}

function duplicateIssue(pluginKey: string): LintIssue {
  return {
    ruleId: 'naming/duplicate-across-sources',
    severity: 'warn',
    cardScope: 'plugin',
    pluginKey,
    cardName: '/kit:foo',
    cardDomain: 'command',
    location: { kind: 'path', path: ['name'] },
    messageI18nKey: 'harness.tools.lint.rule.namingDuplicate.message',
  };
}

async function renderPanel() {
  await act(async () => {
    render(<MemoryRouter><CommandPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
  await waitFor(() => {
    expect(useHarnessCommandStore.getState().isLoading).toBe(false);
  });
}

describe('RU-10.2.1 v2 verify13 new-A — command issues follow their plugin card', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessCommandStore.getState().reset();
    mockedList.mockResolvedValue({
      cards: [pluginCard('kit@m1'), pluginCard('kit@m2')],
      malformed: [],
      paletteVisibleCount: 2,
    });
    mockedRead.mockImplementation(async (card) => ({
      source: {
        scope: 'plugin',
        absoluteFile: card.absoluteFile,
        relativePath: 'foo.md',
        slashName: '/kit:foo',
      },
      frontmatter: {},
      body: 'hello',
      raw: 'hello',
      mtime: '2026-12-01T00:00:00Z',
      isBmadMirror: false,
    }) as Awaited<ReturnType<typeof readCommand>>);
    useHarnessLintStore.setState({ issues: [duplicateIssue('kit@m1'), duplicateIssue('kit@m2')] });
  });

  afterEach(() => {
    useHarnessCommandStore.getState().reset();
    useHarnessLintStore.getState().reset();
  });

  it('both colliding cards keep their own duplicate marker', async () => {
    await renderPanel();
    expect(screen.getAllByTestId('lint-marker-warn')).toHaveLength(2);
  });

  it('the issue row of the second marketplace opens that card, not the first same-name card', async () => {
    await renderPanel();
    const rows = screen.getAllByTestId('lint-issue-row');
    expect(rows[1].textContent).toContain('/kit:foo (kit@m2)');
    await userEvent.click(rows[1]);
    await waitFor(() => expect(mockedRead).toHaveBeenCalled());
    expect(mockedRead.mock.calls[0][0]).toMatchObject({ pluginKey: 'kit@m2', absoluteFile: '/cache/kit@m2/commands/foo.md' });
  });
});
