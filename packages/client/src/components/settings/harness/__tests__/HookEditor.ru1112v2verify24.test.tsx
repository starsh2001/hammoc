/**
 * RU-11.1.2 v2 verify24 — HookEditor:
 * #47 every ordinary save (form, matcher, Raw, "Overwrite") reloads the hook list, so the
 *     card shows what the file now holds once the editor closes;
 * #48 switching from Raw to the form with a Raw edit not yet saved saves the Raw text whole —
 *     a field the form does not show (`async`) is not left behind on screen only — and no form
 *     save of the same values follows; an untouched Raw writes nothing.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  HarnessHookCard,
  HarnessHookListResponse,
  HarnessHookReadResponse,
  HarnessHookUpdateResponse,
} from '@hammoc/shared';
import { HARNESS_HOOK_EVENTS } from '@hammoc/shared';

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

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

vi.mock('../../../../services/api/harnessHooksApi', () => ({
  listHooks: vi.fn(),
  copyHook: vi.fn(),
  readHook: vi.fn(),
  createHook: vi.fn(),
  updateHook: vi.fn(),
  deleteHook: vi.fn(),
}));

vi.mock('../../../../services/secretOnSharedRouter', () => ({
  getActionLabelKey: () => 'harness.tools.secretOnShared.action.routeToLocalHook',
  routeToLocal: vi.fn(),
  appendGitignorePattern: vi.fn(),
  describeSiblingNotIgnorable: () => ({ key: 'k', params: {} }),
  REQUIRED_LOCAL_PATTERN: '**/.claude/**/*.local.*',
}));

import { listHooks, readHook, updateHook } from '../../../../services/api/harnessHooksApi';
import { ApiError } from '../../../../services/api/client';
import { useSecretOnSharedDialogStore } from '../../../../stores/secretOnSharedDialogStore';
import { useHarnessHookStore } from '../../../../stores/harnessHookStore';
import { HookEditor } from '../HookEditor';

const mockedRead = vi.mocked(readHook);
const mockedUpdate = vi.mocked(updateHook);
const mockedList = vi.mocked(listHooks);

function listOf(cards: HarnessHookCard[]): HarnessHookListResponse {
  const cardsByEvent = Object.fromEntries(HARNESS_HOOK_EVENTS.map((e) => [e, [] as HarnessHookCard[]])) as HarnessHookListResponse['cardsByEvent'];
  cardsByEvent.PreToolUse = cards;
  return { cardsByEvent, malformed: [], promptTypeSupport: 'supported', backupMtimeByScope: {} };
}

function sampleCard(overrides: Partial<HarnessHookCard> = {}): HarnessHookCard {
  return {
    scope: 'project',
    absoluteFile: '/tmp/.claude/settings.json',
    projectSlug: 'slug',
    event: 'PreToolUse',
    groupIndex: 0,
    hookIndex: 0,
    disabledByBackup: false,
    matcher: 'Write',
    config: { type: 'command', command: 'echo A' },
    mtime: 'm1',
    version: 'v1',
    enabled: true,
    ...overrides,
  };
}

function readOf(card: HarnessHookCard): HarnessHookReadResponse {
  return {
    source: card,
    matcher: 'Write',
    config: { type: 'command', command: 'echo A' },
    raw: JSON.stringify({ matcher: 'Write', hooks: [{ type: 'command', command: 'echo A' }] }),
    mtime: 'm1',
    version: 'v1',
    disabledByBackup: false,
  };
}

function written(mtime: string): HarnessHookUpdateResponse {
  return { success: true, mtime, version: `${mtime}-v` };
}

const pause = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

async function openEditor(card = sampleCard()) {
  mockedRead.mockResolvedValue(readOf(card));
  const onClose = vi.fn();
  await act(async () => {
    render(<HookEditor card={card} projectSlug="slug" onClose={onClose} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  const body = await screen.findByDisplayValue('echo A');
  return { onClose, body };
}

const rawBox = () => screen.getByRole('textbox') as HTMLTextAreaElement;

describe('HookEditor — RU-11.1.2 v2 verify24', () => {
  let loadSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetAllMocks();
    useHarnessHookStore.getState().reset();
    useSecretOnSharedDialogStore.getState().close();
    loadSpy = vi.fn().mockResolvedValue(undefined);
  });
  afterEach(() => {
    useHarnessHookStore.getState().reset();
  });

  describe('#47 — an ordinary save reloads the list', () => {
    it('a form save puts the new command on the card (the store list is read again)', async () => {
      useHarnessHookStore.setState({ cardsByEvent: listOf([sampleCard()]).cardsByEvent, lastProjectSlug: 'slug' });
      const { body } = await openEditor();
      mockedUpdate.mockResolvedValueOnce(written('m2'));
      mockedList.mockResolvedValue(listOf([sampleCard({ config: { type: 'command', command: 'echo AX' }, mtime: 'm2' })]));
      fireEvent.change(body, { target: { value: 'echo AX' } });
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
      await waitFor(() => expect(mockedList).toHaveBeenCalledWith('slug'));
      await waitFor(() =>
        expect(useHarnessHookStore.getState().cardsByEvent.PreToolUse[0].config.command).toBe('echo AX'),
      );
    });

    it('a matcher save reloads the list', async () => {
      useHarnessHookStore.setState({ load: loadSpy } as never);
      await openEditor();
      fireEvent.change(screen.getByDisplayValue('Write'), { target: { value: 'Read' } });
      mockedUpdate.mockResolvedValueOnce(written('m2'));
      await userEvent.setup().click(screen.getByRole('button', { name: 'Save matcher' }));
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(loadSpy).toHaveBeenCalledWith('slug'));
    });

    it('a Raw save reloads the list', async () => {
      useHarnessHookStore.setState({ load: loadSpy } as never);
      await openEditor();
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Raw' }));
      fireEvent.change(rawBox(), {
        target: { value: JSON.stringify({ matcher: 'Write', hooks: [{ type: 'command', command: 'echo R' }] }) },
      });
      mockedUpdate.mockResolvedValueOnce(written('m2'));
      await user.click(screen.getByRole('button', { name: 'Save raw JSON' }));
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(loadSpy).toHaveBeenCalledWith('slug'));
    });

    it('"Overwrite" after a refused save reloads the list once it has written', async () => {
      useHarnessHookStore.setState({ load: loadSpy } as never);
      const { body } = await openEditor();
      mockedUpdate.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale'));
      fireEvent.change(body, { target: { value: 'echo AX' } });
      await screen.findByText('harness.hook.editor.staleBanner', undefined, { timeout: 1500 });
      expect(loadSpy).not.toHaveBeenCalled();
      mockedList.mockResolvedValueOnce(listOf([sampleCard({ mtime: 'm5', version: 'v5' })]));
      mockedUpdate.mockResolvedValueOnce(written('m9'));
      await userEvent.setup().click(screen.getByRole('button', { name: 'harness.hook.editor.staleOverwrite' }));
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(loadSpy).toHaveBeenCalledWith('slug'));
    });

    it('a refused save does not reload', async () => {
      useHarnessHookStore.setState({ load: loadSpy } as never);
      const { body } = await openEditor();
      mockedUpdate.mockRejectedValueOnce(new ApiError(500, 'X', 'boom'));
      fireEvent.change(body, { target: { value: 'echo AX' } });
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
      await pause(50);
      expect(loadSpy).not.toHaveBeenCalled();
    });
  });

  describe('#48 — an unsaved Raw edit goes out whole on the switch to the form', () => {
    it('async:true and a new command: one PUT with the Raw text, no form save after it', async () => {
      await openEditor();
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Raw' }));
      const rawText = JSON.stringify({ matcher: 'Write', hooks: [{ type: 'command', command: 'echo B2', async: true }] });
      fireEvent.change(rawBox(), { target: { value: rawText } });
      mockedUpdate.mockResolvedValue(written('m2'));
      await user.click(screen.getByRole('button', { name: 'Form' }));
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1));
      await pause(450);
      expect(mockedUpdate).toHaveBeenCalledTimes(1);
      expect(mockedUpdate.mock.calls[0][1]).toEqual({ raw: rawText, expectedMtime: 'm1', expectedVersion: 'v1' });
      expect(screen.getByDisplayValue('echo B2')).toBeInTheDocument();
      // Back in Raw the text is what was written — nothing shown that the disk lacks.
      await user.click(screen.getByRole('button', { name: 'Raw' }));
      expect(JSON.parse(rawBox().value).hooks[0]).toEqual({ type: 'command', command: 'echo B2', async: true });
      await user.click(screen.getByRole('button', { name: 'Form' }));
      await pause(450);
      expect(mockedUpdate).toHaveBeenCalledTimes(1);
    });

    it('only a field outside the form changed: one PUT with the Raw text', async () => {
      await openEditor();
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Raw' }));
      const rawText = JSON.stringify({ matcher: 'Write', hooks: [{ type: 'command', command: 'echo A', async: true }] });
      fireEvent.change(rawBox(), { target: { value: rawText } });
      mockedUpdate.mockResolvedValue(written('m2'));
      await user.click(screen.getByRole('button', { name: 'Form' }));
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1));
      await pause(450);
      expect(mockedUpdate).toHaveBeenCalledTimes(1);
      expect(mockedUpdate.mock.calls[0][1]).toMatchObject({ raw: rawText });
    });

    it('Form ↔ Raw without a Raw edit writes nothing (#6 kept)', async () => {
      await openEditor();
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Raw' }));
      await user.click(screen.getByRole('button', { name: 'Form' }));
      await pause(450);
      expect(mockedUpdate).not.toHaveBeenCalled();
    });

    it('a Raw edit already saved with "Save raw JSON" is not saved again on the switch', async () => {
      await openEditor();
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Raw' }));
      const rawText = JSON.stringify({ matcher: 'Write', hooks: [{ type: 'command', command: 'echo B', async: true }] });
      fireEvent.change(rawBox(), { target: { value: rawText } });
      mockedUpdate.mockResolvedValue(written('m2'));
      await user.click(screen.getByRole('button', { name: 'Save raw JSON' }));
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1));
      await user.click(screen.getByRole('button', { name: 'Form' }));
      await pause(450);
      expect(mockedUpdate).toHaveBeenCalledTimes(1);
    });

    it('a refused switch save leaves the form values unsaved — the next form edit to them saves again', async () => {
      await openEditor();
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Raw' }));
      const rawText = JSON.stringify({ matcher: 'Write', hooks: [{ type: 'command', command: 'echo B2', async: true }] });
      fireEvent.change(rawBox(), { target: { value: rawText } });
      mockedUpdate.mockRejectedValueOnce(new ApiError(500, 'X', 'boom'));
      await user.click(screen.getByRole('button', { name: 'Form' }));
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1));
      await pause(450);
      expect(mockedUpdate).toHaveBeenCalledTimes(1);
      mockedUpdate.mockResolvedValue(written('m2'));
      const body = screen.getByDisplayValue('echo B2');
      fireEvent.change(body, { target: { value: 'echo B3' } });
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2), { timeout: 1500 });
      fireEvent.change(body, { target: { value: 'echo B2' } });
      await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(3), { timeout: 1500 });
      expect(mockedUpdate.mock.calls[2][1]).toMatchObject({ config: { command: 'echo B2' } });
    });
  });
});
