/**
 * RU-11.1.1 v2 verify21 regression tests — CommandEditor.
 *
 * new-A: when the env-ref substitution is refused by the server with a reason, the editor
 * shows that reason instead of the "communication error, try again later" sentence — a
 * secret the substitution could not replace names its lines, a file changed meanwhile
 * meets the stale banner, any other refusal shows the server's sentence — and only a
 * request that never got a reasoned answer keeps the communication-error sentence.
 * The real router runs here; only the HTTP client is stubbed.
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
        opts && typeof opts === 'object' && opts.defaultValue
          ? String(opts.defaultValue)
          : opts ? `${key}:${JSON.stringify(opts)}` : key,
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

vi.mock('../../../../services/api/client', async (orig) => {
  const actual = await orig<typeof import('../../../../services/api/client')>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } };
});

import { readCommand, updateCommand } from '../../../../services/api/harnessCommandsApi';
import { api, ApiError } from '../../../../services/api/client';
import { useSecretOnSharedDialogStore } from '../../../../stores/secretOnSharedDialogStore';
import { CommandEditor } from '../CommandEditor';

const mockedRead = vi.mocked(readCommand);
const mockedUpdate = vi.mocked(updateCommand);
const mockedPost = vi.mocked(api.post);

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

function readOf(mtime = 'm0'): HarnessCommandReadResponse {
  return {
    source: { scope: 'project', absoluteFile: card.absoluteFile, projectSlug: 'slug', relativePath: 'foo.md', slashName: '/foo' },
    frontmatter: { description: 'd' },
    body: 'body0',
    raw: '---\ndescription: d\n---\nbody0',
    mtime,
    isBmadMirror: false,
  };
}

const API_ERROR_TOAST = 'harness.tools.secretOnShared.routing.apiErrorToast';

/** Opens the editor, makes a save the guard refuses, then picks the substitution. */
async function substituteRefusedWith(failure: unknown) {
  await act(async () => {
    render(<CommandEditor card={card} projectSlug="slug" onClose={() => {}} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  await screen.findByTestId('cmd-frontmatter-description');
  mockedUpdate.mockRejectedValueOnce(new ApiError(403, 'HARNESS_SECRET_ON_SHARED', 'secret', { lines: [3] }));
  fireEvent.change(screen.getByTestId('cmd-frontmatter-description'), { target: { value: 'Bearer ghp_x' } });
  await waitFor(() => expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull(), { timeout: 1500 });
  mockedPost.mockRejectedValueOnce(failure);
  await act(async () => { useSecretOnSharedDialogStore.getState().payload?.onMoveToLocal(); });
  await waitFor(() => expect(mockedPost).toHaveBeenCalledWith('/harness/commands/replace-secret-with-env-ref', expect.anything()));
}

describe('CommandEditor — RU-11.1.1 v2 verify21', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedUpdate.mockReset();
    mockedPost.mockReset();
    mockedRead.mockResolvedValue(readOf());
    useSecretOnSharedDialogStore.getState().close();
  });

  it('new-A: a secret the substitution left names its line, not a communication error', async () => {
    await substituteRefusedWith(new ApiError(409, 'HARNESS_SECRET_ON_SHARED', 'Move it to a *.local.* sibling.', {
      relativePath: '.claude/commands/foo.md',
      lines: [3],
    }));
    const alert = await screen.findByText(/routing\.secretRemains/);
    expect(alert.textContent).toContain('"lines":"3"');
    expect(screen.queryByText(API_ERROR_TOAST)).toBeNull();
    expect(screen.queryByText(/\*\.local\.\*/)).toBeNull();
  });

  it('new-A: a file changed while the dialog was up meets the stale banner', async () => {
    await substituteRefusedWith(new ApiError(409, 'HARNESS_STALE_WRITE', 'file changed on disk', { currentMtime: 'm9' }));
    expect(await screen.findByRole('button', { name: 'Reload' })).toBeInTheDocument();
    expect(screen.queryByText(API_ERROR_TOAST)).toBeNull();
  });

  it('new-A: another server refusal shows the server sentence', async () => {
    await substituteRefusedWith(new ApiError(400, 'INVALID_REQUEST', 'The edit is not valid.'));
    expect(await screen.findByText('The edit is not valid.')).toBeInTheDocument();
    expect(screen.queryByText(API_ERROR_TOAST)).toBeNull();
  });

  it('new-A: a request that never got an answer keeps the communication-error sentence', async () => {
    await substituteRefusedWith(new TypeError('Failed to fetch'));
    expect(await screen.findByText(API_ERROR_TOAST)).toBeInTheDocument();
  });

  it('new-A: a 5xx keeps the communication-error sentence', async () => {
    await substituteRefusedWith(new ApiError(500, 'INTERNAL_ERROR', 'boom'));
    expect(await screen.findByText(API_ERROR_TOAST)).toBeInTheDocument();
  });
});
