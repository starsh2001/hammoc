/**
 * RU-11.1.2 v2 verify25 신규-A — HookEditor: the save a switch from Raw to the form makes
 * (#48) writes the hook only. The group matcher stays as it is on disk — a matcher changed in
 * the form or in Raw stays in the form's matcher field, unsaved, for "Save matcher" with its
 * scope choice ("Only this hook") and its regex check.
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

import { readHook, updateHook } from '../../../../services/api/harnessHooksApi';
import { useSecretOnSharedDialogStore } from '../../../../stores/secretOnSharedDialogStore';
import { useHarnessHookStore } from '../../../../stores/harnessHookStore';
import { HookEditor } from '../HookEditor';

const mockedRead = vi.mocked(readHook);
const mockedUpdate = vi.mocked(updateHook);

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

const siblings = () =>
  listOf([
    sampleCard({ groupHookCount: 2 }),
    sampleCard({ hookIndex: 1, groupHookCount: 2, config: { type: 'command', command: 'echo S' } }),
  ]);

/** Adds `async: true` to the hook in the open Raw text, its matcher left as shown. */
function addAsyncInRaw() {
  const parsed = JSON.parse(rawBox().value) as { hooks: Array<Record<string, unknown>> };
  parsed.hooks[0] = { ...parsed.hooks[0], async: true };
  fireEvent.change(rawBox(), { target: { value: JSON.stringify(parsed) } });
}

function sentRaw(call: number): { matcher?: string; hooks: Array<Record<string, unknown>> } {
  const body = mockedUpdate.mock.calls[call][1] as { raw?: string };
  expect(typeof body.raw).toBe('string');
  return JSON.parse(body.raw!);
}

describe('HookEditor — RU-11.1.2 v2 verify25 신규-A', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useHarnessHookStore.getState().reset();
    useSecretOnSharedDialogStore.getState().close();
    useHarnessHookStore.setState({
      cardsByEvent: siblings().cardsByEvent,
      lastProjectSlug: 'slug',
      load: vi.fn().mockResolvedValue(undefined),
    } as never);
  });
  afterEach(() => {
    useHarnessHookStore.getState().reset();
  });

  it('an unsaved form matcher with "Only this hook" is not written to the group by the switch save', async () => {
    await openEditor(sampleCard({ groupHookCount: 2 }));
    const user = userEvent.setup();
    fireEvent.change(screen.getByDisplayValue('Write'), { target: { value: 'Bash' } });
    await user.click(screen.getByLabelText('Only this hook (extract into its own group)'));
    await user.click(screen.getByRole('button', { name: 'Raw' }));
    expect(JSON.parse(rawBox().value).matcher).toBe('Bash');
    addAsyncInRaw();
    mockedUpdate.mockResolvedValue(written('m2'));
    await user.click(screen.getByRole('button', { name: 'Form' }));
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1));
    await pause(450);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    // The hook goes out with its new field; the group keeps the matcher on disk.
    expect(sentRaw(0)).toEqual({ matcher: 'Write', hooks: [{ type: 'command', command: 'echo A', async: true }] });
    expect(mockedUpdate.mock.calls[0][1]).not.toHaveProperty('splitFromGroup');
    // The matcher edit is still there, unsaved, and "Save matcher" applies it to this hook only.
    expect(screen.getByDisplayValue('Bash')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save matcher' }));
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
    expect(mockedUpdate.mock.calls[1][1]).toMatchObject({ matcher: 'Bash', splitFromGroup: true, expectedMtime: 'm2' });
  });

  it('a matcher changed in Raw alone writes nothing on the switch — it waits in the form field', async () => {
    await openEditor(sampleCard({ groupHookCount: 2 }));
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Raw' }));
    fireEvent.change(rawBox(), {
      target: { value: JSON.stringify({ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo A' }] }) },
    });
    await user.click(screen.getByRole('button', { name: 'Form' }));
    await pause(450);
    expect(mockedUpdate).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('Bash')).toBeInTheDocument();
  });

  it('a matcher with a bad regex is not written by the switch save', async () => {
    await openEditor(sampleCard({ groupHookCount: 2 }));
    const user = userEvent.setup();
    fireEvent.change(screen.getByDisplayValue('Write'), { target: { value: '(' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save matcher' })).toBeDisabled());
    await user.click(screen.getByRole('button', { name: 'Raw' }));
    addAsyncInRaw();
    mockedUpdate.mockResolvedValue(written('m2'));
    await user.click(screen.getByRole('button', { name: 'Form' }));
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1));
    expect(sentRaw(0).matcher).toBe('Write');
  });

  it('a "Save matcher" queued before the switch save is not undone by it', async () => {
    await openEditor(sampleCard({ groupHookCount: 2 }));
    const user = userEvent.setup();
    fireEvent.change(screen.getByDisplayValue('Write'), { target: { value: 'Bash' } });
    let finishMatcher!: (r: HarnessHookUpdateResponse) => void;
    mockedUpdate.mockImplementationOnce(() => new Promise((resolve) => { finishMatcher = resolve; }));
    await user.click(screen.getByRole('button', { name: 'Save matcher' }));
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('button', { name: 'Raw' }));
    addAsyncInRaw();
    mockedUpdate.mockResolvedValue(written('m3'));
    await user.click(screen.getByRole('button', { name: 'Form' }));
    await act(async () => {
      finishMatcher(written('m2'));
    });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
    // The matcher the queued save wrote is the one on disk when the switch save goes out.
    expect(sentRaw(1)).toEqual({ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo A', async: true }] });
    expect(mockedUpdate.mock.calls[1][1]).toMatchObject({ expectedMtime: 'm2' });
  });
});
