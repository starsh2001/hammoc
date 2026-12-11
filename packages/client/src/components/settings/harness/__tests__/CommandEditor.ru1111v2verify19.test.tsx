/**
 * RU-11.1.1 v2 verify19 regression tests — CommandEditor.
 *
 * #37: the body (Form) and Raw CodeMirror editors follow the app theme — under the dark
 * theme they get the dark theme instead of CodeMirror's default light one (white
 * background under the inherited light text).
 *
 * #38: a model the file names outside the offered aliases stays in the model dropdown
 * after another alias was picked (and saved), and across a Form→Raw→Form switch that
 * re-reads the file, so it can be picked back.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import type { HarnessCommandCard, HarnessCommandReadResponse } from '@hammoc/shared';

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ connected: true, emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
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

vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value, onChange, theme }: { value: string; onChange?: (v: string) => void; theme?: unknown }) => (
    <textarea
      data-testid="cm-mock"
      data-theme={typeof theme === 'string' ? theme : theme === undefined ? 'none' : 'extension'}
      value={value}
      onChange={(e) => onChange?.(e.target.value)}
    />
  ),
}));

vi.mock('@codemirror/lang-markdown', () => ({
  markdown: () => ({ extension: 'markdown-mock' }),
}));

vi.mock('../commandTokenHighlight', () => ({
  commandTokenHighlightExtension: { extension: 'token-highlight-mock' },
}));

vi.mock('../../../../services/api/harnessCommandsApi', () => ({
  listCommands: vi.fn().mockResolvedValue({ cards: [], malformed: [], paletteVisibleCount: 0 }),
  readCommand: vi.fn(),
  updateCommand: vi.fn(),
  deleteCommand: vi.fn(),
}));

vi.mock('../../../../hooks/useSlashCommands', () => ({
  invalidateSlashCommandsCache: vi.fn(),
  SLASH_COMMANDS_CHANGED_EVENT: 'hammoc:slashCommandsChanged',
}));

vi.mock('../../../../services/secretOnSharedRouter', () => ({
  getActionLabelKey: () => 'harness.tools.secretOnShared.action.replaceWithEnvRefCommand',
  routeToLocal: vi.fn(),
  appendGitignorePattern: vi.fn(),
  REQUIRED_LOCAL_PATTERN: '**/.claude/**/*.local.*',
}));

import { readCommand, updateCommand } from '../../../../services/api/harnessCommandsApi';
import { useThemeStore, resetThemeStoreForTests } from '../../../../stores/themeStore';
import { CommandEditor } from '../CommandEditor';

const mockedRead = vi.mocked(readCommand);
const mockedUpdate = vi.mocked(updateCommand);

const tokens = {
  usesPositionalArgs: false,
  usesArgumentsAll: false,
  usesFileRefs: false,
  usesBashExec: false,
  usesPluginRoot: false,
};

const card: HarnessCommandCard = {
  scope: 'project',
  absoluteFile: '/p/.claude/commands/foo.md',
  projectSlug: 'slug',
  relativePath: 'foo.md',
  slashName: '/foo',
  frontmatter: {},
  tokens,
  mtime: 'm0',
  isBmadMirror: false,
};

function readOf(model: string, mtime = 'm0'): HarnessCommandReadResponse {
  return {
    source: { scope: 'project', absoluteFile: card.absoluteFile, projectSlug: 'slug', relativePath: 'foo.md', slashName: '/foo' },
    frontmatter: { description: 'd', model },
    body: 'body0',
    raw: `---\ndescription: d\nmodel: ${model}\n---\nbody0`,
    mtime,
    isBmadMirror: false,
  };
}

async function openEditor() {
  await act(async () => {
    render(<CommandEditor card={card} projectSlug="slug" onClose={() => {}} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  await screen.findByTestId('cmd-frontmatter-description');
}

const modelSelect = () => screen.getByTestId('cmd-frontmatter-model') as HTMLSelectElement;
const optionValues = () => Array.from(modelSelect().options).map((o) => o.value);

describe('CommandEditor — RU-11.1.1 v2 verify19', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedUpdate.mockReset();
  });

  afterEach(() => {
    resetThemeStoreForTests();
  });

  it('#37: the body and Raw editors take the app theme', async () => {
    useThemeStore.setState({ initialized: true, theme: 'dark' });
    mockedRead.mockResolvedValue(readOf('sonnet'));
    await openEditor();
    expect((await screen.findByTestId('cm-mock')).getAttribute('data-theme')).toBe('dark');

    await act(async () => {
      fireEvent.click(screen.getByTestId('cmd-mode-raw'));
    });
    await waitFor(() => expect(screen.queryByTestId('cmd-frontmatter-description')).toBeNull());
    expect((await screen.findByTestId('cm-mock')).getAttribute('data-theme')).toBe('dark');

    act(() => useThemeStore.setState({ theme: 'light' }));
    expect(screen.getByTestId('cm-mock').getAttribute('data-theme')).toBe('light');
  });

  it('#38: a model outside the aliases can be picked back after another alias was saved', async () => {
    mockedRead.mockResolvedValue(readOf('claude-opus-5-5'));
    await openEditor();
    expect(modelSelect().value).toBe('claude-opus-5-5');

    mockedUpdate.mockResolvedValue({ success: true, mtime: 'm1', slashName: '/foo', tokens });
    fireEvent.change(modelSelect(), { target: { value: 'haiku' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    expect(mockedUpdate.mock.calls[0][1].frontmatter).toMatchObject({ model: 'haiku' });
    expect(optionValues()).toContain('claude-opus-5-5');

    mockedUpdate.mockResolvedValue({ success: true, mtime: 'm2', slashName: '/foo', tokens });
    fireEvent.change(modelSelect(), { target: { value: 'claude-opus-5-5' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2), { timeout: 1500 });
    expect(mockedUpdate.mock.calls[1][1].frontmatter).toMatchObject({ model: 'claude-opus-5-5' });
    expect(modelSelect().value).toBe('claude-opus-5-5');
  });

  it('#38: the model the file named stays selectable across a Form→Raw→Form switch', async () => {
    mockedRead.mockResolvedValue(readOf('claude-opus-5-5'));
    await openEditor();

    mockedUpdate.mockResolvedValue({ success: true, mtime: 'm1', slashName: '/foo', tokens });
    fireEvent.change(modelSelect(), { target: { value: 'haiku' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });

    // The disk now says haiku: both switches re-read it.
    mockedRead.mockResolvedValue(readOf('haiku', 'm1'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('cmd-mode-raw'));
    });
    await waitFor(() => expect(screen.queryByTestId('cmd-frontmatter-description')).toBeNull());
    await act(async () => {
      fireEvent.click(screen.getByTestId('cmd-mode-form'));
    });
    await screen.findByTestId('cmd-frontmatter-description');
    expect(modelSelect().value).toBe('haiku');
    expect(optionValues()).toContain('claude-opus-5-5');
  });
});
