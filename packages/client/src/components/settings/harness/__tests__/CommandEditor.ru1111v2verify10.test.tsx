/**
 * RU-11.1.1 v2 verify10 regression tests — CommandEditor: a frontmatter held back by a
 * malformed argument-hint (#26) survives the secret dialog's "move to local" — the screen
 * keeps it, still dirty, and it goes out once the hint is fixed (new-C).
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
import { routeToLocal } from '../../../../services/secretOnSharedRouter';
import { ApiError } from '../../../../services/api/client';
import { useSecretOnSharedDialogStore } from '../../../../stores/secretOnSharedDialogStore';
import { CommandEditor } from '../CommandEditor';

const mockedRead = vi.mocked(readCommand);
const mockedUpdate = vi.mocked(updateCommand);
const mockedRoute = vi.mocked(routeToLocal);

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

function readOf(body = 'body0', mtime = 'm0'): HarnessCommandReadResponse {
  return {
    source: { scope: 'project', absoluteFile: card.absoluteFile, projectSlug: 'slug', relativePath: 'foo.md', slashName: '/foo' },
    frontmatter: { description: 'd' },
    body,
    raw: `---\ndescription: d\n---\n${body}`,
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

const descriptionInput = () => screen.getByTestId('cmd-frontmatter-description') as HTMLInputElement;
const hintInput = () => screen.getByTestId('cmd-frontmatter-argument-hint') as HTMLInputElement;
const bodyEditor = () => screen.getAllByTestId('cm-mock')[0] as HTMLTextAreaElement;
const pause = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

describe('CommandEditor — RU-11.1.1 v2 verify10', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedUpdate.mockReset();
    mockedRoute.mockReset();
    mockedRead.mockResolvedValue(readOf());
  });
  afterEach(() => {
    useSecretOnSharedDialogStore.getState().close();
  });

  it('new-C: a held-back frontmatter stays on screen and dirty after "move to local", and goes out once fixed', async () => {
    await openEditor();
    fireEvent.change(descriptionInput(), { target: { value: 'd-edited' } });
    fireEvent.change(hintInput(), { target: { value: '[topic' } });
    mockedUpdate.mockRejectedValueOnce(new ApiError(403, 'HARNESS_SECRET_ON_SHARED', 'secret'));
    fireEvent.change(bodyEditor(), { target: { value: 'token sk-123' } });
    await waitFor(() => expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull(), { timeout: 1500 });
    // The refused save carried the body alone — the frontmatter was held back (#26).
    expect(mockedUpdate.mock.calls[0][1]).not.toHaveProperty('frontmatter');

    mockedRoute.mockResolvedValue({ ok: true });
    mockedRead.mockResolvedValue(readOf('token ${TOKEN}', 'm5'));
    await act(async () => { useSecretOnSharedDialogStore.getState().payload?.onMoveToLocal(); });
    await waitFor(() => expect(bodyEditor().value).toBe('token ${TOKEN}'));
    expect(mockedRoute.mock.calls[0][0]).toMatchObject({ payload: { edit: { body: 'token sk-123' } } });

    // The body is the file's again; the held frontmatter is still what was typed, and still flagged.
    expect(descriptionInput().value).toBe('d-edited');
    expect(hintInput().value).toBe('[topic');
    expect(screen.getByTestId('cmd-argument-hint-invalid')).toBeInTheDocument();

    mockedUpdate.mockResolvedValue(saved('m6'));
    fireEvent.change(hintInput(), { target: { value: '[topic]' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2), { timeout: 1500 });
    expect(mockedUpdate.mock.calls[1][1]).toMatchObject({
      frontmatter: { description: 'd-edited', 'argument-hint': '[topic]' },
      expectedMtime: 'm5',
    });
    expect(mockedUpdate.mock.calls[1][1]).not.toHaveProperty('body');
    await pause(600);
    expect(mockedUpdate).toHaveBeenCalledTimes(2);
  });

  it('new-C: with a well-formed hint the frontmatter goes out with the replacement and the screen takes the file', async () => {
    await openEditor();
    fireEvent.change(descriptionInput(), { target: { value: 'd-edited' } });
    mockedUpdate.mockRejectedValueOnce(new ApiError(403, 'HARNESS_SECRET_ON_SHARED', 'secret'));
    fireEvent.change(bodyEditor(), { target: { value: 'token sk-123' } });
    await waitFor(() => expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull(), { timeout: 1500 });

    mockedRoute.mockResolvedValue({ ok: true });
    mockedRead.mockResolvedValue({ ...readOf('token ${TOKEN}', 'm5'), frontmatter: { description: 'd-edited' } });
    await act(async () => { useSecretOnSharedDialogStore.getState().payload?.onMoveToLocal(); });
    await waitFor(() => expect(bodyEditor().value).toBe('token ${TOKEN}'));
    expect(mockedRoute.mock.calls[0][0]).toMatchObject({
      payload: { edit: { frontmatter: { description: 'd-edited' }, body: 'token sk-123' } },
    });
    expect(descriptionInput().value).toBe('d-edited');
    await pause(600);
    // Nothing was left dirty: no further save.
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
  });
});
