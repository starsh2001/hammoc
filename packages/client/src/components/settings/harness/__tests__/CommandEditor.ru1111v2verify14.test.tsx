/**
 * RU-11.1.1 v2 verify14 regression test — CommandEditor: each line of the token drawer
 * shows its token once — the token code cell plus a description — in every language (#31).
 * Uses the real translation resources (the other editor tests mock `t` and only ever see
 * the code's default descriptions, which is why the duplicated token went unnoticed).
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, act, fireEvent, within, cleanup } from '@testing-library/react';
import { SUPPORTED_LANGUAGES, type HarnessCommandCard, type HarnessCommandReadResponse } from '@hammoc/shared';
import i18n from '../../../../i18n';

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ connected: true, emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value }: { value: string }) => <textarea data-testid="cm-mock" value={value} readOnly />,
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

import { readCommand } from '../../../../services/api/harnessCommandsApi';
import { CommandEditor } from '../CommandEditor';

const card: HarnessCommandCard = {
  scope: 'project',
  absoluteFile: '/p/.claude/commands/foo.md',
  projectSlug: 'slug',
  relativePath: 'foo.md',
  slashName: '/foo',
  frontmatter: {},
  tokens: {
    usesPositionalArgs: false,
    usesArgumentsAll: false,
    usesFileRefs: false,
    usesBashExec: false,
    usesPluginRoot: false,
  },
  mtime: 'm0',
  isBmadMirror: false,
};

const read: HarnessCommandReadResponse = {
  source: { scope: 'project', absoluteFile: card.absoluteFile, projectSlug: 'slug', relativePath: 'foo.md', slashName: '/foo' },
  frontmatter: { description: 'd' },
  body: 'body0',
  raw: '---\ndescription: d\n---\nbody0',
  mtime: 'm0',
  isBmadMirror: false,
};

/** Each drawer line's token, in order. */
const TOKENS = ['$1', '$ARGUMENTS', '@path/to/file', '!`command`', '${CLAUDE_PLUGIN_ROOT}'];

const occurrences = (text: string, token: string) => text.split(token).length - 1;

describe('CommandEditor — RU-11.1.1 v2 verify14', () => {
  const initialLanguage = i18n.language;
  afterEach(async () => {
    cleanup();
    await act(async () => { await i18n.changeLanguage(initialLanguage); });
  });

  it.each([...SUPPORTED_LANGUAGES])('#31 [%s] every token-drawer line shows its token once', async (lang) => {
    vi.mocked(readCommand).mockResolvedValue(read);
    await act(async () => { await i18n.changeLanguage(lang); });
    await act(async () => {
      render(<CommandEditor card={card} projectSlug="slug" onClose={() => {}} />);
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
    });
    fireEvent.click(await screen.findByTestId('cmd-token-guide-toggle'));
    const lines = within(screen.getByTestId('cmd-token-guide-drawer')).getAllByRole('listitem');
    expect(lines).toHaveLength(TOKENS.length);
    lines.forEach((line, i) => {
      const text = line.textContent ?? '';
      expect(occurrences(text, TOKENS[i]), `${lang} line ${i + 1}: ${text}`).toBe(1);
      // The token cell is followed by a non-empty description.
      expect(text.replace(/^[^—]*—/, '').trim().length, `${lang} line ${i + 1}: ${text}`).toBeGreaterThan(0);
    });
  });
});
