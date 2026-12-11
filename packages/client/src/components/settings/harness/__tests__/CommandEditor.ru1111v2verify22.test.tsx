/**
 * RU-11.1.1 v2 verify22 regression tests — CommandEditor.
 *
 * new-A: "Overwrite" on the stale banner means "my edits on top of the file the banner
 * showed". When that forced write is refused by the secret guard, the dialog's env-ref
 * substitution must go out on the banner's disk generation — not the one from before the
 * external change, which the server refuses as stale and sends the editor back to the
 * same banner, round after round. Covers both ways into the banner: a substitution
 * refused as stale, and a plain save refused as stale.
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

const ROUTE = '/harness/commands/replace-secret-with-env-ref';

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

function readOf(mtime: string): HarnessCommandReadResponse {
  return {
    source: { scope: 'project', absoluteFile: card.absoluteFile, projectSlug: 'slug', relativePath: 'foo.md', slashName: '/foo' },
    frontmatter: { description: 'd' },
    body: 'body0',
    raw: '---\ndescription: d\n---\nbody0',
    mtime,
    isBmadMirror: false,
  };
}

const secretRefusal = () => new ApiError(403, 'HARNESS_SECRET_ON_SHARED', 'secret', { lines: [3] });
const staleRefusal = () => new ApiError(409, 'HARNESS_STALE_WRITE', 'file changed on disk', { currentMtime: 'm9' });

async function openEditor() {
  await act(async () => {
    render(<CommandEditor card={card} projectSlug="slug" onClose={() => {}} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  await screen.findByTestId('cmd-frontmatter-description');
}

/** Picks the dialog's substitution and closes it, as the workbench does on the button. */
async function pickSubstitution() {
  await act(async () => {
    const payload = useSecretOnSharedDialogStore.getState().payload;
    useSecretOnSharedDialogStore.getState().close();
    payload?.onMoveToLocal();
  });
}

/** From the banner: Overwrite → the forced write meets the guard → substitute → it lands on m9. */
async function overwriteThenSubstitute() {
  mockedUpdate.mockRejectedValueOnce(secretRefusal());
  fireEvent.click(screen.getByRole('button', { name: 'Overwrite' }));
  await waitFor(() => expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull());
  const forced = mockedUpdate.mock.calls[mockedUpdate.mock.calls.length - 1][1] as Record<string, unknown>;
  expect(forced.expectedMtime).toBeUndefined();
  mockedPost.mockReset();
  mockedPost.mockImplementation(async (_url: string, body: unknown) => {
    if ((body as { expectedMtime?: string }).expectedMtime !== 'm9') throw staleRefusal();
    return {};
  });
  await pickSubstitution();
  await waitFor(() => expect(mockedPost).toHaveBeenCalledWith(ROUTE, expect.anything()));
  expect(mockedPost.mock.calls[0][1]).toMatchObject({ expectedMtime: 'm9' });
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Overwrite' })).toBeNull());
}

describe('CommandEditor — RU-11.1.1 v2 verify22', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedUpdate.mockReset();
    mockedPost.mockReset();
    mockedRead.mockReset();
    mockedRead.mockResolvedValue(readOf('m0'));
    useSecretOnSharedDialogStore.getState().close();
  });

  it('new-A: banner from a stale substitution → Overwrite → guard → the substitution goes out on the disk the banner showed', async () => {
    await openEditor();
    mockedUpdate.mockRejectedValueOnce(secretRefusal());
    fireEvent.change(screen.getByTestId('cmd-frontmatter-description'), { target: { value: 'Bearer ghp_x' } });
    await waitFor(() => expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull(), { timeout: 1500 });
    // The file changes on disk while the dialog is up.
    mockedRead.mockResolvedValue(readOf('m9'));
    mockedPost.mockRejectedValueOnce(staleRefusal());
    await pickSubstitution();
    expect(await screen.findByRole('button', { name: 'Overwrite' })).toBeInTheDocument();
    expect(mockedPost.mock.calls[0][1]).toMatchObject({ expectedMtime: 'm0' });
    await overwriteThenSubstitute();
  });

  it('new-A: banner from a stale plain save → Overwrite → guard → the substitution goes out on the disk the banner showed', async () => {
    await openEditor();
    mockedRead.mockResolvedValue(readOf('m9'));
    mockedUpdate.mockRejectedValueOnce(staleRefusal());
    fireEvent.change(screen.getByTestId('cmd-frontmatter-description'), { target: { value: 'Bearer ghp_x' } });
    expect(await screen.findByRole('button', { name: 'Overwrite' }, { timeout: 1500 })).toBeInTheDocument();
    await overwriteThenSubstitute();
  });
});
