/**
 * RU-10.1.1 v2 verify6 new-19b regression test — CommandEditor: a model outside the
 * four offered aliases (`fable`, a full model ID) shows as written and a
 * description-only Form save sends it back instead of dropping it.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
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
  default: ({ value, onChange }: { value: string; onChange?: (v: string) => void }) => (
    <textarea data-testid="cm-mock" value={value} onChange={(e) => onChange?.(e.target.value)} />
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

function readOf(model: string): HarnessCommandReadResponse {
  return {
    source: { scope: 'project', absoluteFile: card.absoluteFile, projectSlug: 'slug', relativePath: 'foo.md', slashName: '/foo' },
    frontmatter: { description: 'd', model },
    body: 'body0',
    raw: `---\ndescription: d\nmodel: ${model}\n---\nbody0`,
    mtime: 'm0',
    isBmadMirror: false,
  };
}

describe('CommandEditor — RU-10.1.1 v2 verify6 new-19b', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedUpdate.mockReset();
  });

  it.each(['fable', 'claude-opus-5-5'])('model %s shows as written and a description save keeps it', async (model) => {
    mockedRead.mockResolvedValue(readOf(model));
    await act(async () => {
      render(<CommandEditor card={card} projectSlug="slug" onClose={() => {}} />);
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
    });
    await screen.findByTestId('cmd-frontmatter-description');
    expect((screen.getByTestId('cmd-frontmatter-model') as HTMLSelectElement).value).toBe(model);
    mockedUpdate.mockResolvedValue({ success: true, mtime: 'm1', slashName: '/foo', tokens });
    fireEvent.change(screen.getByTestId('cmd-frontmatter-description'), { target: { value: 'd2' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    expect(mockedUpdate.mock.calls[0][1].frontmatter).toMatchObject({ description: 'd2', model });
  });
});
