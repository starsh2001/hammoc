/**
 * RU-11.1.1 v2 verify9 regression tests — CommandPanel: copy results are announced with
 * the plugin-root warning (#21), the new-command dialog checks its path as it is typed
 * (#22), secrets are confirmed in their own dialog before the conflict dialog, which opens
 * only on a real conflict (#23), the dialogs speak in scope names and the rename adds
 * `.md` (#27), and each rename path error has its own message (new-A).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessCommandCard } from '@hammoc/shared';

vi.mock('react-router-dom', async (orig) => {
  const actual = await orig<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => vi.fn() };
});

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ connected: true, emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

// Keys come back with their interpolation values, so a test sees which message was chosen.
vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) => {
        const { defaultValue: _d, ...vars } = opts ?? {};
        return Object.keys(vars).length > 0 ? `${key}|${JSON.stringify(vars)}` : key;
      },
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));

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

import { toast } from 'sonner';
import {
  listCommands,
  copyCommand,
  copyCommandDirectory,
  readCommand,
  createCommand,
} from '../../../../services/api/harnessCommandsApi';
import { ApiError } from '../../../../services/api/client';
import { CommandPanel } from '../CommandPanel';
import { useHarnessCommandStore } from '../../../../stores/harnessCommandStore';

const mockedList = vi.mocked(listCommands);
const mockedCopy = vi.mocked(copyCommand);
const mockedDirCopy = vi.mocked(copyCommandDirectory);
const mockedRead = vi.mocked(readCommand);
const mockedCreate = vi.mocked(createCommand);

function cardOf(relativePath: string, scope: 'project' | 'plugin' = 'project'): HarnessCommandCard {
  return {
    scope,
    absoluteFile: `/p/.claude/commands/${relativePath}`,
    ...(scope === 'project' ? { projectSlug: 'slug' } : { pluginKey: 'pk@m' }),
    relativePath,
    slashName: `/${relativePath.replace(/\.md$/, '').replace(/\//g, ':')}`,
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
}

const target = { scope: 'user' as const, absoluteFile: '/u/foo.md', relativePath: 'foo.md', slashName: '/foo' };
const secretAsk = () => new ApiError(403, 'HARNESS_FORBIDDEN', 'forbidden', {
  cause: 'secret-not-acknowledged',
  secretLines: [3],
});

async function renderPanel(cards: HarnessCommandCard[] = [cardOf('foo.md')]) {
  mockedList.mockResolvedValue({ cards, malformed: [], paletteVisibleCount: cards.length });
  await act(async () => {
    render(<MemoryRouter><CommandPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(useHarnessCommandStore.getState().isLoading).toBe(false));
}

async function startCopy(menuItem = 'harness.command.copy.toUser.label') {
  fireEvent.click(screen.getAllByRole('button', { name: 'harness.command.copy.menuLabel' })[0]);
  fireEvent.click(await screen.findByRole('button', { name: menuItem }));
}

const conflictDialog = () => screen.findByRole('dialog', { name: 'harness.command.copy.conflict.title' });

describe('CommandPanel — RU-11.1.1 v2 verify9', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessCommandStore.getState().reset();
  });
  afterEach(() => {
    useHarnessCommandStore.getState().reset();
  });

  describe('#21 copy results', () => {
    it('a copy that happened says so once, in the scope name', async () => {
      await renderPanel();
      mockedCopy.mockResolvedValueOnce({ success: true, target, skipped: false });
      await startCopy();
      await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
      expect(toast.success).toHaveBeenCalledWith(
        'harness.command.copy.result.success|{"slashName":"/foo","scope":"harness.command.scopeBadge.user"}',
      );
      expect(toast.warning).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('a ${CLAUDE_PLUGIN_ROOT} reference is warned about', async () => {
      await renderPanel([cardOf('foo.md', 'plugin')]);
      mockedCopy.mockResolvedValueOnce({
        success: true,
        target: { ...target, scope: 'project' },
        skipped: false,
        warnings: ['plugin-root-reference'],
      });
      await startCopy('harness.command.copy.overrideToProject.label');
      await waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(1));
      expect(toast.warning).toHaveBeenCalledWith(
        'harness.command.copy.result.pluginRootWarning|{"scope":"harness.command.scopeBadge.project"}',
      );
      expect(toast.success).toHaveBeenCalledTimes(1);
    });

    it('a refused copy and a skipped one announce nothing', async () => {
      await renderPanel();
      mockedCopy.mockResolvedValueOnce({ success: true, target, skipped: true, warnings: ['plugin-root-reference'] });
      await startCopy();
      await conflictDialog();
      // "Skip" closes without another request and without a success notice.
      fireEvent.click(screen.getByRole('radio', { name: 'harness.command.copy.conflict.skip' }));
      fireEvent.click(screen.getByRole('button', { name: 'harness.command.copy.conflict.submit' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(mockedCopy).toHaveBeenCalledTimes(1);
      mockedCopy.mockRejectedValueOnce(new ApiError(500, 'HARNESS_WRITE_ERROR', 'write failed'));
      await startCopy();
      await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(2));
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.warning).not.toHaveBeenCalled();
    });

    it('a directory copy says how many were copied and skipped', async () => {
      await renderPanel([cardOf('sub/a.md'), cardOf('sub/b.md')]);
      fireEvent.click(screen.getByRole('button', { name: 'harness.command.copy.directory.title' }));
      mockedDirCopy.mockResolvedValueOnce({
        success: true,
        copied: [{ ...target, relativePath: 'sub/a.md' }],
        skipped: ['sub/b.md'],
        warnings: ['plugin-root-reference'],
      });
      fireEvent.click(screen.getByRole('button', { name: 'harness.command.copy.conflict.submit' }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
      expect(toast.success).toHaveBeenCalledWith('harness.command.copy.result.directorySuccess|{"count":1,"skipped":1}');
      expect(toast.warning).toHaveBeenCalledWith(
        'harness.command.copy.result.pluginRootWarning|{"scope":"harness.command.scopeBadge.user"}',
      );
    });
  });

  describe('#22 new-command path checks', () => {
    async function openCreate() {
      await renderPanel();
      fireEvent.click(screen.getByRole('button', { name: 'harness.command.create.title' }));
    }

    it.each([
      ['', 'a:b', 'cmd-create-filename-error', 'harness.command.create.errors.reservedChars'],
      ['', 'a<b', 'cmd-create-filename-error', 'harness.command.create.errors.reservedChars'],
      ['', 'abc.', 'cmd-create-filename-error', 'harness.command.create.errors.trailingSpace'],
      ['my:tools', 'foo', 'cmd-create-directory-error', 'harness.command.create.errors.reservedChars'],
      ['a//b', 'foo', 'cmd-create-directory-error', 'harness.command.create.errors.invalidSegment'],
    ])('directory %j + file %j → inline error, Create disabled, nothing sent', async (dir, file, testId, message) => {
      await openCreate();
      fireEvent.change(screen.getByTestId('cmd-create-directory'), { target: { value: dir } });
      fireEvent.change(screen.getByTestId('cmd-create-filename'), { target: { value: file } });
      expect(screen.getByTestId(testId)).toHaveTextContent(message);
      expect(screen.getByTestId('cmd-create-submit')).toBeDisabled();
      fireEvent.submit(screen.getByTestId('cmd-create-submit').closest('form')!);
      expect(mockedCreate).not.toHaveBeenCalled();
    });

    it('a valid path previews its slash name and is created once', async () => {
      await openCreate();
      fireEvent.change(screen.getByTestId('cmd-create-directory'), { target: { value: 'mytools/sub' } });
      fireEvent.change(screen.getByTestId('cmd-create-filename'), { target: { value: 'foo' } });
      expect(screen.getByTestId('cmd-create-preview')).toHaveTextContent('/mytools:sub:foo');
      expect(screen.getByTestId('cmd-create-submit')).not.toBeDisabled();
      mockedCreate.mockResolvedValueOnce({} as never);
      fireEvent.click(screen.getByTestId('cmd-create-submit'));
      await waitFor(() => expect(mockedCreate).toHaveBeenCalledTimes(1));
      expect(mockedCreate.mock.calls[0][0]).toMatchObject({ relativePath: 'mytools/sub/foo.md' });
    });
  });

  describe('#23 secret confirmation before the conflict dialog', () => {
    it('a reported secret opens its own dialog with the matched line, not the conflict dialog', async () => {
      await renderPanel();
      mockedCopy.mockRejectedValueOnce(secretAsk());
      mockedRead.mockResolvedValueOnce({ raw: '# leak\n\nBearer ghp_abcdefghijklmnop\n' } as never);
      await startCopy();
      const dialog = await screen.findByTestId('copy-secret-confirm');
      expect(within(dialog).getByText(/"line":3/)).toHaveTextContent('Bearer ghp_abcdefghijklmnop');
      expect(screen.queryByRole('dialog', { name: 'harness.command.copy.conflict.title' })).not.toBeInTheDocument();
      // The secret ask is not a failure to show under the list.
      expect(useHarnessCommandStore.getState().error).toBeUndefined();
      // Copy waits for the acknowledgement.
      const copyBtn = within(dialog).getByRole('button', { name: 'harness.command.copy.secret.submit' });
      expect(copyBtn).toBeDisabled();
    });

    it('after the acknowledgement a copy with no conflict ends without the conflict dialog', async () => {
      await renderPanel();
      mockedCopy.mockRejectedValueOnce(secretAsk());
      mockedRead.mockResolvedValueOnce({ raw: 'a\nb\nc\n' } as never);
      await startCopy();
      const dialog = await screen.findByTestId('copy-secret-confirm');
      mockedCopy.mockResolvedValueOnce({ success: true, target, skipped: false });
      fireEvent.click(within(dialog).getByRole('checkbox'));
      fireEvent.click(within(dialog).getByRole('button', { name: 'harness.command.copy.secret.submit' }));
      await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(2));
      expect(mockedCopy.mock.calls[1][0]).toMatchObject({ onConflict: 'skip', acknowledgedSecret: true });
      await waitFor(() => expect(screen.queryByTestId('copy-secret-confirm')).not.toBeInTheDocument());
      expect(screen.queryByRole('dialog', { name: 'harness.command.copy.conflict.title' })).not.toBeInTheDocument();
      expect(toast.success).toHaveBeenCalledTimes(1);
    });

    it('after the acknowledgement a real conflict opens the conflict dialog, keeping the acknowledgement', async () => {
      await renderPanel();
      mockedCopy.mockRejectedValueOnce(secretAsk());
      mockedRead.mockResolvedValueOnce({ raw: 'a\nb\nc\n' } as never);
      await startCopy();
      const dialog = await screen.findByTestId('copy-secret-confirm');
      mockedCopy.mockResolvedValueOnce({ success: true, target, skipped: true });
      fireEvent.click(within(dialog).getByRole('checkbox'));
      fireEvent.click(within(dialog).getByRole('button', { name: 'harness.command.copy.secret.submit' }));
      await conflictDialog();
      mockedCopy.mockResolvedValueOnce({ success: true, target, skipped: false });
      fireEvent.click(screen.getByRole('button', { name: 'harness.command.copy.conflict.submit' }));
      await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(3));
      expect(mockedCopy.mock.calls[2][0]).toMatchObject({ onConflict: 'overwrite', acknowledgedSecret: true });
    });

    it('closing the secret dialog sends nothing more', async () => {
      await renderPanel();
      mockedCopy.mockRejectedValueOnce(secretAsk());
      mockedRead.mockResolvedValueOnce({ raw: 'a\nb\nc\n' } as never);
      await startCopy();
      const dialog = await screen.findByTestId('copy-secret-confirm');
      fireEvent.click(within(dialog).getAllByRole('button', { name: 'harness.command.copy.secret.cancel' })[0]);
      await waitFor(() => expect(screen.queryByTestId('copy-secret-confirm')).not.toBeInTheDocument());
      expect(mockedCopy).toHaveBeenCalledTimes(1);
    });

    it('a refusal after the acknowledgement stays in the secret dialog', async () => {
      await renderPanel();
      mockedCopy.mockRejectedValueOnce(secretAsk());
      mockedRead.mockResolvedValueOnce({ raw: 'a\nb\nc\n' } as never);
      await startCopy();
      const dialog = await screen.findByTestId('copy-secret-confirm');
      mockedCopy.mockRejectedValueOnce(new ApiError(409, 'HARNESS_SECRET_ON_SHARED', 'plaintext token in a tracked file'));
      fireEvent.click(within(dialog).getByRole('checkbox'));
      fireEvent.click(within(dialog).getByRole('button', { name: 'harness.command.copy.secret.submit' }));
      expect(await within(dialog).findByRole('alert')).toHaveTextContent('plaintext token in a tracked file');
      expect(screen.queryByRole('dialog', { name: 'harness.command.copy.conflict.title' })).not.toBeInTheDocument();
    });
  });

  describe('#27 scope names and the rename extension', () => {
    it('the conflict dialog names the scope, and a rename without .md is sent with it', async () => {
      await renderPanel();
      mockedCopy.mockResolvedValueOnce({ success: true, target, skipped: true });
      await startCopy();
      const dialog = await conflictDialog();
      expect(dialog).toHaveTextContent('"scope":"harness.command.scopeBadge.user"');
      fireEvent.click(within(dialog).getByRole('radio', { name: 'harness.command.copy.conflict.rename' }));
      fireEvent.change(within(dialog).getByTestId('cmd-rename-input'), { target: { value: 'forked' } });
      mockedCopy.mockResolvedValueOnce({ success: true, target, skipped: false });
      fireEvent.click(within(dialog).getByRole('button', { name: 'harness.command.copy.conflict.submit' }));
      await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(2));
      expect(mockedCopy.mock.calls[1][0]).toMatchObject({ onConflict: 'rename', targetRelativePath: 'forked.md' });
    });

    it('the directory dialog names the folder and both scopes, and the per-file choices are translated', async () => {
      await renderPanel([cardOf('secdir/a.md')]);
      fireEvent.click(screen.getByRole('button', { name: 'harness.command.copy.directory.title' }));
      const dialog = screen.getByRole('dialog', { name: 'harness.command.copy.directory.title' });
      expect(dialog).toHaveTextContent(
        'harness.command.copy.directory.intro|{"count":1,"folder":"secdir","sourceScope":"harness.command.scopeBadge.project","targetScope":"harness.command.scopeBadge.user"}',
      );
      mockedDirCopy.mockRejectedValueOnce(
        new ApiError(409, 'HARNESS_COMMAND_NAME_CONFLICT', 'per-file', { conflicts: ['secdir/a.md'] }),
      );
      fireEvent.click(within(dialog).getByRole('button', { name: 'harness.command.copy.conflict.submit' }));
      const select = await within(dialog).findByTestId('decision-secdir/a.md');
      expect(Array.from((select as HTMLSelectElement).options).map((o) => o.textContent)).toEqual([
        'harness.command.copy.conflict.overwrite',
        'harness.command.copy.conflict.skip',
        'harness.command.copy.conflict.rename',
      ]);
    });
  });

  describe('new-A rename path messages', () => {
    it.each([
      ['dir./x.md', 'harness.command.create.errors.trailingSpace'],
      ['a/../b.md', 'harness.command.create.errors.invalidSegment'],
      ['a//b.md', 'harness.command.create.errors.invalidSegment'],
      ['a:b.md', 'harness.command.create.errors.reservedChars'],
    ])('%j → %s, Continue disabled', async (value, message) => {
      await renderPanel();
      mockedCopy.mockResolvedValueOnce({ success: true, target, skipped: true });
      await startCopy();
      const dialog = await conflictDialog();
      fireEvent.click(within(dialog).getByRole('radio', { name: 'harness.command.copy.conflict.rename' }));
      fireEvent.change(within(dialog).getByTestId('cmd-rename-input'), { target: { value } });
      expect(within(dialog).getByTestId('cmd-rename-error')).toHaveTextContent(message);
      expect(within(dialog).getByRole('button', { name: 'harness.command.copy.conflict.submit' })).toBeDisabled();
    });
  });
});
