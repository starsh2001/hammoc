/**
 * Story 28.4: HookEditor component tests.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { HarnessHookCard, HarnessHookListResponse } from '@hammoc/shared';
import { HARNESS_HOOK_EVENTS } from '@hammoc/shared';

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({
    emit: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
  }),
}));

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) => {
        if (opts && typeof opts === 'object' && opts.defaultValue) {
          return String(opts.defaultValue);
        }
        return key;
      },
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

// Story 30.7 (Task C.5): mock the router so the secret-shared branch can be
// observed without hitting the network.
vi.mock('../../../../services/secretOnSharedRouter', () => ({
  getActionLabelKey: (domain: string) => `harness.tools.secretOnShared.action.${
    domain === 'mcp' ? 'routeToLocalMcp' :
    domain === 'hook' ? 'routeToLocalHook' :
    domain === 'command' ? 'replaceWithEnvRefCommand' :
    'replaceWithEnvRefAgent'
  }`,
  routeToLocal: vi.fn(),
  appendGitignorePattern: vi.fn(),
  describeSiblingNotIgnorable: (_sibling: string, cause: { kind: string }) => ({
    key: `harness.tools.shareBadge.siblingNotIgnorable.${cause.kind}`,
    params: {},
  }),
  REQUIRED_LOCAL_PATTERN: '**/.claude/**/*.local.*',
}));

import {
  listHooks,
  readHook,
  createHook,
  updateHook,
} from '../../../../services/api/harnessHooksApi';
import { routeToLocal as mockedRouteToLocal } from '../../../../services/secretOnSharedRouter';
import { useSecretOnSharedDialogStore } from '../../../../stores/secretOnSharedDialogStore';
import { HookEditor } from '../HookEditor';
import { useHarnessHookStore } from '../../../../stores/harnessHookStore';

const mockedRead = vi.mocked(readHook);
const mockedCreate = vi.mocked(createHook);
const mockedUpdate = vi.mocked(updateHook);
const mockedList = vi.mocked(listHooks);

/** The hook list holding `card` — "Move to local" finds the original there by content (RU-11.3 v2 #5). */
function listHolding(card: HarnessHookCard): HarnessHookListResponse {
  const cardsByEvent = Object.fromEntries(HARNESS_HOOK_EVENTS.map((e) => [e, [] as HarnessHookCard[]])) as HarnessHookListResponse['cardsByEvent'];
  cardsByEvent[card.event] = [card];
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
    config: { type: 'command', command: 'echo' },
    mtime: '2026-04-24T00:00:00Z',
    enabled: true,
    ...overrides,
  };
}

describe('HookEditor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessHookStore.getState().reset();
  });
  afterEach(() => {
    useHarnessHookStore.getState().reset();
  });

  it('shows inline error when command body is empty (existing card)', async () => {
    mockedRead.mockResolvedValue({
      source: sampleCard(),
      matcher: 'Write',
      config: { type: 'command', command: '' },
      raw: '{"hooks":[{"type":"command","command":""}]}',
      mtime: '2026-04-24T00:00:00Z',
      disabledByBackup: false,
    });
    await act(async () => {
      render(<HookEditor card={sampleCard()} projectSlug="slug" onClose={() => {}} />);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByText('harness.hook.editor.required.command')).toBeTruthy();
    });
  });

  it('shows matcher invalid-regex error live', async () => {
    mockedRead.mockResolvedValue({
      source: sampleCard(),
      matcher: 'Write',
      config: { type: 'command', command: 'echo' },
      raw: '{"hooks":[{"type":"command","command":"echo"}]}',
      mtime: '2026-04-24T00:00:00Z',
      disabledByBackup: false,
    });
    await act(async () => {
      render(<HookEditor card={sampleCard()} projectSlug="slug" onClose={() => {}} />);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    const matcherInput = await screen.findByDisplayValue('Write');
    const user = userEvent.setup();
    await user.clear(matcherInput);
    await user.type(matcherInput, '(unclosed');
    await waitFor(() => {
      expect(screen.getByText('harness.hook.editor.matcher.invalidRegex')).toBeTruthy();
    });
  });

  it('disables prompt radio when promptTypeSupport === unsupported', async () => {
    useHarnessHookStore.setState({ promptTypeSupport: 'unsupported' });
    mockedRead.mockResolvedValue({
      source: sampleCard(),
      matcher: 'Write',
      config: { type: 'command', command: 'echo' },
      raw: '{"hooks":[{"type":"command","command":"echo"}]}',
      mtime: '2026-04-24T00:00:00Z',
      disabledByBackup: false,
    });
    await act(async () => {
      render(<HookEditor card={sampleCard()} projectSlug="slug" onClose={() => {}} />);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    const promptRadio = await screen.findByRole('radio', { name: /prompt/i });
    expect(promptRadio).toBeDisabled();
  });

  it('PreToolUse + command shows the decision builder + quick-template buttons', async () => {
    mockedRead.mockResolvedValue({
      source: sampleCard(),
      matcher: 'Write',
      config: { type: 'command', command: 'echo' },
      raw: '{"hooks":[{"type":"command","command":"echo"}]}',
      mtime: '2026-04-24T00:00:00Z',
      disabledByBackup: false,
    });
    await act(async () => {
      render(<HookEditor card={sampleCard()} projectSlug="slug" onClose={() => {}} />);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    expect(screen.getByText('PreToolUse decision builder')).toBeTruthy();
    expect(screen.getByText('harness.hook.editor.decisionTemplate.allow')).toBeTruthy();
  });

  it('quick-template "allow" prepends the echo snippet to body', async () => {
    mockedRead.mockResolvedValue({
      source: sampleCard(),
      matcher: 'Write',
      config: { type: 'command', command: 'existing' },
      raw: '{"hooks":[{"type":"command","command":"existing"}]}',
      mtime: '2026-04-24T00:00:00Z',
      disabledByBackup: false,
    });
    mockedUpdate.mockResolvedValue({ success: true, mtime: '2026-04-25T00:00:00Z' });
    await act(async () => {
      render(<HookEditor card={sampleCard()} projectSlug="slug" onClose={() => {}} />);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    const user = userEvent.setup();
    const allowBtn = await screen.findByRole('button', {
      name: 'harness.hook.editor.decisionTemplate.allow',
    });
    await user.click(allowBtn);
    const textarea = (await screen.findByDisplayValue(
      /permissionDecision/,
    )) as HTMLTextAreaElement;
    expect(textarea.value).toMatch(/permissionDecision":"allow"/);
  });

  it('decision-form generate button replaces body with valid JSON snippet', async () => {
    mockedRead.mockResolvedValue({
      source: sampleCard(),
      matcher: 'Write',
      config: { type: 'command', command: '' },
      raw: '{"hooks":[{"type":"command","command":""}]}',
      mtime: '2026-04-24T00:00:00Z',
      disabledByBackup: false,
    });
    mockedUpdate.mockResolvedValue({ success: true, mtime: '2026-04-25T00:00:00Z' });
    await act(async () => {
      render(<HookEditor card={sampleCard()} projectSlug="slug" onClose={() => {}} />);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    const user = userEvent.setup();
    const panel = await screen.findByRole('button', {
      name: /PreToolUse decision builder/,
    });
    await user.click(panel);
    const generate = await screen.findByRole('button', {
      name: 'Generate shell snippet from form',
    });
    await user.click(generate);
    const textarea = (await screen.findByDisplayValue(
      /permissionDecision/,
    )) as HTMLTextAreaElement;
    expect(textarea.value).toMatch(/permissionDecision":"allow"/);
  });

  it('create mode wires up createHook on the Create button', async () => {
    mockedCreate.mockResolvedValue({
      success: true,
      newGroupIndex: 0,
      newHookIndex: 0,
      mtime: '2026-04-25T00:00:00Z',
    });
    await act(async () => {
      render(
        <HookEditor createForEvent="Stop" projectSlug="slug" onClose={() => {}} />,
      );
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    const user = userEvent.setup();
    // The body textarea sits inside the form region. There are several textareas
    // (decision systemMessage, etc.) — pick the largest one (rows={6}).
    const textareas = await screen.findAllByRole('textbox');
    const bodyTextarea = textareas.find(
      (el) => el.tagName === 'TEXTAREA' && (el as HTMLTextAreaElement).rows === 6,
    ) as HTMLTextAreaElement;
    expect(bodyTextarea).toBeTruthy();
    await user.type(bodyTextarea, 'echo hi');
    const createBtn = await screen.findByRole('button', {
      name: 'Create hook',
    });
    await user.click(createBtn);
    await waitFor(() => {
      expect(mockedCreate).toHaveBeenCalled();
    });
    expect(mockedCreate.mock.calls[0][0]).toMatchObject({
      scope: 'project',
      event: 'Stop',
      config: { type: 'command', command: 'echo hi' },
    });
  });

  /**
   * Story 30.7 (Task C.5): regression guard — the hook editor must wire
   * its SecretOnSharedDialog to the hook-domain routeToLocal call with
   * the matching actionLabelKey. The editor here uses `setSaveError` (not
   * `setError`) — the polled grep in Task F.5 must OR-match both.
   */
  it('opens the SecretOnSharedDialog with the hook actionLabelKey + dispatches routeToLocal on click', async () => {
    const { ApiError } = await import('../../../../services/api/client');
    mockedRead.mockResolvedValue({
      source: sampleCard(),
      matcher: 'Write',
      config: { type: 'command', command: 'echo "Bearer aaaaaaaaaaaaaaaaaaaaaaaa"' },
      raw: '{"hooks":[{"type":"command","command":"echo"}]}',
      mtime: '2026-04-24T00:00:00Z',
      disabledByBackup: false,
    });
    mockedUpdate.mockRejectedValueOnce(
      new ApiError(409, 'HARNESS_SECRET_ON_SHARED', 'blocked', {
        relativePath: '.claude/settings.json',
        lines: [3],
      }),
    );
    vi.mocked(mockedRouteToLocal).mockResolvedValue({ ok: true });
    mockedList.mockResolvedValue(listHolding(sampleCard({ config: { type: 'command', command: 'echo "Bearer aaaaaaaaaaaaaaaaaaaaaaaa"' } })));
    useSecretOnSharedDialogStore.getState().close();

    await act(async () => {
      render(<HookEditor card={sampleCard()} projectSlug="slug" onClose={() => {}} />);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    const user = userEvent.setup();
    // Trigger a save — an edit of the body (opening the editor writes nothing, RU-11.1.2 #6).
    await user.type(await screen.findByDisplayValue('echo "Bearer aaaaaaaaaaaaaaaaaaaaaaaa"'), 'X');
    await waitFor(() => {
      expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull();
    }, { timeout: 1500 });
    const payload = useSecretOnSharedDialogStore.getState().payload!;
    expect(payload.origin).toBe('hook');
    expect(payload.actionLabelKey).toBe(
      'harness.tools.secretOnShared.action.routeToLocalHook',
    );
    payload.onMoveToLocal();
    await waitFor(() => {
      expect(mockedRouteToLocal).toHaveBeenCalledWith(
        expect.objectContaining({ domain: 'hook', projectSlug: 'slug' }),
      );
    });
  });

  // RU-10.2.1 v2 신규-A: when no `.gitignore` pattern can make the sibling local (git tracks it),
  // the editor explains that cause instead of offering the pattern prompt that loops.
  it('shows the tracked-sibling guidance instead of the gitignore pattern prompt', async () => {
    const { ApiError } = await import('../../../../services/api/client');
    mockedRead.mockResolvedValue({
      source: sampleCard(),
      matcher: 'Write',
      config: { type: 'command', command: 'echo "Bearer aaaaaaaaaaaaaaaaaaaaaaaa"' },
      raw: '{"hooks":[{"type":"command","command":"echo"}]}',
      mtime: '2026-04-24T00:00:00Z',
      disabledByBackup: false,
    });
    mockedUpdate.mockRejectedValueOnce(
      new ApiError(409, 'HARNESS_SECRET_ON_SHARED', 'blocked', { relativePath: '.claude/settings.json', lines: [3] }),
    );
    vi.mocked(mockedRouteToLocal).mockResolvedValue({
      ok: false,
      reason: 'siblingNotIgnorable',
      siblingRelativePath: '.claude/settings.local.json',
      cause: { kind: 'tracked' },
    });
    mockedList.mockResolvedValue(listHolding(sampleCard({ config: { type: 'command', command: 'echo "Bearer aaaaaaaaaaaaaaaaaaaaaaaa"' } })));
    useSecretOnSharedDialogStore.getState().close();

    await act(async () => {
      render(<HookEditor card={sampleCard()} projectSlug="slug" onClose={() => {}} />);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    const user = userEvent.setup();
    await user.type(await screen.findByDisplayValue('echo "Bearer aaaaaaaaaaaaaaaaaaaaaaaa"'), 'X');
    await waitFor(() => {
      expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull();
    }, { timeout: 1500 });
    await act(async () => {
      useSecretOnSharedDialogStore.getState().payload!.onMoveToLocal();
    });

    expect(await screen.findByText('harness.tools.shareBadge.siblingNotIgnorable.tracked')).toBeTruthy();
    expect(screen.queryByTestId('gitignore-pattern-missing-alert')).toBeNull();
  });

  // RU-10.1.2 v2 #5: "move to local" must carry the edited card's position (a form save keeps its other
  // fields there) and, from the raw editor, the typed JSON itself rather than a form-shaped config.
  it('routes a blocked raw save to local with the typed JSON and the card position', async () => {
    const { ApiError } = await import('../../../../services/api/client');
    const card = sampleCard({ groupIndex: 2, hookIndex: 1 });
    const raw = '{"matcher":"Write","hooks":[{"type":"command","command":"echo","async":true}]}';
    mockedRead.mockResolvedValue({
      source: card,
      matcher: 'Write',
      config: { type: 'command', command: 'echo' },
      raw,
      mtime: '2026-04-24T00:00:00Z',
      disabledByBackup: false,
    });
    mockedUpdate.mockRejectedValueOnce(
      new ApiError(409, 'HARNESS_SECRET_ON_SHARED', 'blocked', { relativePath: '.claude/settings.json' }),
    );
    vi.mocked(mockedRouteToLocal).mockResolvedValue({ ok: true });
    mockedList.mockResolvedValue(listHolding(card));
    useSecretOnSharedDialogStore.getState().close();

    await act(async () => {
      render(<HookEditor card={card} projectSlug="slug" onClose={() => {}} />);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Raw' }));
    await user.click(await screen.findByRole('button', { name: 'Save raw JSON' }));
    await waitFor(() => {
      expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull();
    });
    useSecretOnSharedDialogStore.getState().payload!.onMoveToLocal();
    await waitFor(() => {
      expect(mockedRouteToLocal).toHaveBeenCalledWith({
        domain: 'hook',
        projectSlug: 'slug',
        card: expect.objectContaining({ hookEvent: 'PreToolUse', hookGroupIndex: 2, hookIndex: 1, disabledByBackup: false }),
        payload: { hookRaw: raw },
      });
    });
  });

  // RU-10.1.2 verify2 new-A: "move to local" carries the card's mtime, and a card file changed since
  // the card was read shows the disk version like a same-file STALE save instead of writing anything.
  it('a stale "move to local" shows the disk version', async () => {
    const { ApiError } = await import('../../../../services/api/client');
    const card = sampleCard();
    const raw = '{"hooks":[{"type":"command","command":"echo"}]}';
    mockedRead.mockResolvedValue({
      source: card,
      matcher: 'Write',
      config: { type: 'command', command: 'echo' },
      raw,
      mtime: '2026-04-24T00:00:00Z',
      disabledByBackup: false,
    });
    mockedUpdate.mockRejectedValueOnce(
      new ApiError(409, 'HARNESS_SECRET_ON_SHARED', 'blocked', { relativePath: '.claude/settings.json' }),
    );
    vi.mocked(mockedRouteToLocal).mockResolvedValue({ ok: false, reason: 'stale' });
    mockedList.mockResolvedValue(listHolding(card));
    useSecretOnSharedDialogStore.getState().close();

    await act(async () => {
      render(<HookEditor card={card} projectSlug="slug" onClose={() => {}} />);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Raw' }));
    await user.click(await screen.findByRole('button', { name: 'Save raw JSON' }));
    await waitFor(() => {
      expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull();
    });
    useSecretOnSharedDialogStore.getState().payload!.onMoveToLocal();
    await waitFor(() => {
      expect(mockedRouteToLocal).toHaveBeenCalledWith(
        expect.objectContaining({ card: expect.objectContaining({ expectedMtime: '2026-04-24T00:00:00Z' }) }),
      );
    });
    expect(await screen.findByText('harness.hook.editor.staleBanner')).toBeInTheDocument();
  });

  it('RU-15.1 v2 #3: an auto-save sends the version it read, the next one the version it wrote', async () => {
    mockedRead.mockResolvedValue({
      source: sampleCard(),
      matcher: 'Write',
      config: { type: 'command', command: 'existing' },
      raw: '{"hooks":[{"type":"command","command":"existing"}]}',
      mtime: '2026-04-24T00:00:00Z',
      version: 'v1',
      disabledByBackup: false,
    });
    mockedUpdate.mockResolvedValueOnce({ success: true, mtime: '2026-04-25T00:00:00Z', version: 'v2' });
    await act(async () => {
      render(<HookEditor card={sampleCard()} projectSlug="slug" onClose={() => {}} />);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    const user = userEvent.setup();
    const body = await screen.findByDisplayValue('existing');
    await user.type(body, 'X');
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    expect(mockedUpdate.mock.calls[0][1]).toMatchObject({ expectedMtime: '2026-04-24T00:00:00Z', expectedVersion: 'v1' });

    mockedUpdate.mockResolvedValueOnce({ success: true, mtime: '2026-04-26T00:00:00Z', version: 'v3' });
    await user.type(body, 'Y');
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2), { timeout: 1500 });
    expect(mockedUpdate.mock.calls[1][1]).toMatchObject({ expectedMtime: '2026-04-25T00:00:00Z', expectedVersion: 'v2' });
  });
});
