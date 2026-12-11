/**
 * RU-11.1.1 v2 verify9 regression tests — CommandEditor: a malformed argument-hint holds
 * the frontmatter back from saving while the body still saves (#26), and the hint check
 * follows the value on screen when a file is read in — open, Reload, Raw→Form (new-B).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import type { HarnessCommandCard, HarnessCommandReadResponse } from '@hammoc/shared';

const { socketHandlers } = vi.hoisted(() => ({
  socketHandlers: new Map<string, (payload: unknown) => void>(),
}));

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({
    connected: true,
    emit: vi.fn(),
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

import { readCommand, updateCommand } from '../../../../services/api/harnessCommandsApi';
import { CommandEditor } from '../CommandEditor';

const mockedRead = vi.mocked(readCommand);
const mockedUpdate = vi.mocked(updateCommand);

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

function readOf(hint?: string, mtime = 'm0'): HarnessCommandReadResponse {
  const frontmatter = { description: 'd', ...(hint !== undefined ? { 'argument-hint': hint } : {}) };
  return {
    source: { scope: 'project', absoluteFile: card.absoluteFile, projectSlug: 'slug', relativePath: 'foo.md', slashName: '/foo' },
    frontmatter,
    body: 'body0',
    raw: `---\ndescription: d\n${hint !== undefined ? `argument-hint: ${hint}\n` : ''}---\nbody0`,
    mtime,
    isBmadMirror: false,
  };
}

const saved = (mtime: string) => ({ success: true as const, mtime, slashName: '/foo', tokens: card.tokens });

async function openEditor() {
  await act(async () => {
    render(<CommandEditor card={card} projectSlug="slug" onClose={() => {}} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  await screen.findByTestId('cmd-frontmatter-description');
}

const hintInput = () => screen.getByTestId('cmd-frontmatter-argument-hint') as HTMLInputElement;
const bodyEditor = () => screen.getAllByTestId('cm-mock')[0];
const pause = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

describe('CommandEditor — RU-11.1.1 v2 verify9', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedUpdate.mockReset();
    socketHandlers.clear();
    mockedRead.mockResolvedValue(readOf());
  });

  describe('#26 a malformed argument-hint is not saved', () => {
    it('the frontmatter is held back while the hint is malformed, and goes out once it is fixed', async () => {
      await openEditor();
      mockedUpdate.mockResolvedValue(saved('m1'));
      fireEvent.change(hintInput(), { target: { value: '[topic' } });
      await pause(600);
      expect(screen.getByTestId('cmd-argument-hint-invalid')).toBeInTheDocument();
      expect(mockedUpdate).not.toHaveBeenCalled();
      fireEvent.change(hintInput(), { target: { value: '[topic]' } });
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
      expect(mockedUpdate.mock.calls[0][1]).toMatchObject({
        frontmatter: { description: 'd', 'argument-hint': '[topic]' },
      });
    });

    it('a body edit while the hint is malformed saves the body alone', async () => {
      await openEditor();
      mockedUpdate.mockResolvedValue(saved('m1'));
      fireEvent.change(hintInput(), { target: { value: '[topic' } });
      fireEvent.change(bodyEditor(), { target: { value: 'body1' } });
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
      expect(mockedUpdate.mock.calls[0][1]).toMatchObject({ body: 'body1' });
      expect(mockedUpdate.mock.calls[0][1]).not.toHaveProperty('frontmatter');
      // The held-back frontmatter is still waiting: fixing the hint sends it.
      fireEvent.change(hintInput(), { target: { value: '[topic]' } });
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2), { timeout: 1500 });
      expect(mockedUpdate.mock.calls[1][1]).toMatchObject({ frontmatter: { 'argument-hint': '[topic]' } });
    });
  });

  describe('new-B the hint check follows a file read in', () => {
    it('opening a file whose hint is malformed shows the error', async () => {
      mockedRead.mockResolvedValue(readOf('[topic'));
      await openEditor();
      expect(hintInput().value).toBe('[topic');
      expect(screen.getByTestId('cmd-argument-hint-invalid')).toBeInTheDocument();
    });

    it('Reload of a fixed file clears an error left by typing', async () => {
      await openEditor();
      fireEvent.change(hintInput(), { target: { value: '[topic' } });
      await pause(200);
      expect(screen.getByTestId('cmd-argument-hint-invalid')).toBeInTheDocument();
      mockedRead.mockResolvedValue(readOf('[topic]', 'mX'));
      await act(async () => { socketHandlers.get('connect')?.(undefined); });
      fireEvent.click(await screen.findByRole('button', { name: 'Reload' }));
      await waitFor(() => expect(hintInput().value).toBe('[topic]'));
      expect(screen.queryByTestId('cmd-argument-hint-invalid')).not.toBeInTheDocument();
    });

    it('Raw→Form onto a malformed hint shows the error', async () => {
      await openEditor();
      fireEvent.click(screen.getByTestId('cmd-mode-raw'));
      await waitFor(() => expect(screen.getByTestId('cmd-mode-form')).toBeInTheDocument());
      await waitFor(() => expect(screen.queryByTestId('cmd-frontmatter-argument-hint')).not.toBeInTheDocument());
      mockedRead.mockResolvedValue(readOf('[topic', 'm2'));
      fireEvent.click(screen.getByTestId('cmd-mode-form'));
      await waitFor(() => expect(hintInput().value).toBe('[topic'));
      expect(screen.getByTestId('cmd-argument-hint-invalid')).toBeInTheDocument();
    });
  });
});
