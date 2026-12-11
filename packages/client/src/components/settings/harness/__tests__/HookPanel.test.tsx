/**
 * Story 28.4: HookPanel component tests.
 *
 * Covers empty-state, 9-event sections, scope/type badges, copy menu →
 * type-warning modal → conflict modal sequence, toggle click, and the
 * "+ Add" CTA opening a HookEditor in create mode.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import {
  HARNESS_HOOK_EVENTS,
  type HarnessHookCard,
  type HarnessHookListResponse,
} from '@hammoc/shared';

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({
    emit: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
  }),
}));

const navigateMock = vi.fn();
vi.mock('react-router-dom', async (orig) => {
  const actual = await orig<typeof import('react-router-dom')>();
  return {
    ...actual,
    useNavigate: () => navigateMock,
  };
});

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

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock('../../../../services/api/harnessHooksApi', () => ({
  listHooks: vi.fn(),
  copyHook: vi.fn(),
  readHook: vi.fn(),
  createHook: vi.fn(),
  updateHook: vi.fn(),
  deleteHook: vi.fn(),
}));

import {
  listHooks,
  copyHook,
  updateHook,
} from '../../../../services/api/harnessHooksApi';
import { HookPanel } from '../HookPanel';
import { toast } from 'sonner';
import { useHarnessHookStore } from '../../../../stores/harnessHookStore';

const mockedList = vi.mocked(listHooks);
const mockedCopy = vi.mocked(copyHook);
const mockedUpdate = vi.mocked(updateHook);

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

function emptyCardsByEvent(): HarnessHookListResponse['cardsByEvent'] {
  const out = {} as HarnessHookListResponse['cardsByEvent'];
  for (const e of HARNESS_HOOK_EVENTS) (out as never)[e] = [] as never;
  return out;
}

function sampleResponse(cards: HarnessHookCard[] = []): HarnessHookListResponse {
  const cardsByEvent = emptyCardsByEvent();
  for (const card of cards) {
    cardsByEvent[card.event].push(card);
  }
  return {
    cardsByEvent,
    malformed: [],
    promptTypeSupport: 'unsupported',
    backupMtimeByScope: {},
  };
}

async function renderPanel() {
  let result: ReturnType<typeof render> | undefined;
  await act(async () => {
    result = render(
      <MemoryRouter>
        <HookPanel projectSlug="slug" />
      </MemoryRouter>,
    );
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
  await waitFor(() => {
    expect(useHarnessHookStore.getState().isLoading).toBe(false);
  });
  return result!;
}

describe('HookPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessHookStore.getState().reset();
  });
  afterEach(() => {
    useHarnessHookStore.getState().reset();
  });

  it('shows the empty-state copy when there are no hooks', async () => {
    mockedList.mockResolvedValue(sampleResponse([]));
    await renderPanel();
    expect(screen.getByText('harness.hook.empty.title')).toBeTruthy();
  });

  it('renders 9 event section headers (one per HARNESS_HOOK_EVENTS entry)', async () => {
    mockedList.mockResolvedValue(sampleResponse([]));
    await renderPanel();
    for (const ev of HARNESS_HOOK_EVENTS) {
      expect(screen.getByText(ev)).toBeTruthy();
    }
  });

  it('renders a card with matcher preview, type badge, and scope badge', async () => {
    mockedList.mockResolvedValue(sampleResponse([sampleCard()]));
    await renderPanel();
    expect(screen.getByText('Write')).toBeTruthy();
    expect(screen.getByText('command')).toBeTruthy();
    expect(screen.getByText('harness.hook.scopeBadge.project')).toBeTruthy();
  });

  it('toggle click calls updateHook and reveals freshSpawn banner', async () => {
    mockedList.mockResolvedValue(sampleResponse([sampleCard()]));
    mockedUpdate.mockResolvedValueOnce({
      success: true,
      mtime: '2026-04-25T00:00:00Z',
      backupMtime: '2026-04-25T00:00:00Z',
    });
    await renderPanel();
    const toggle = screen.getByRole('switch', { name: 'harness.hook.toggle.switchLabel', checked: true });
    const user = userEvent.setup();
    await user.click(toggle);
    await waitFor(() => {
      expect(mockedUpdate).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(screen.getByText('harness.hook.banner.freshSpawn')).toBeTruthy();
    });
  });

  it('opens the type-warning dialog → conflict dialog (an identical hook at the target) → calls copyHook', async () => {
    mockedList.mockResolvedValue(sampleResponse([sampleCard()]));
    // The first try skips on conflict and finds one (RU-11.1.2 #24).
    mockedCopy.mockResolvedValueOnce({ success: true, newGroupIndex: 0, newHookIndex: 0, skipped: true });
    mockedCopy.mockResolvedValueOnce({
      success: true,
      newGroupIndex: 1,
      newHookIndex: 0,
      skipped: false,
    });
    await renderPanel();
    const user = userEvent.setup();

    // Open the kebab menu and click "Copy to global".
    const kebab = screen.getByRole('button', { name: 'Copy actions' });
    await user.click(kebab);
    const toGlobal = await screen.findByRole('button', {
      name: 'harness.hook.copy.toUser.label',
    });
    await user.click(toGlobal);

    // Type-warning modal opens. Acknowledge and continue.
    const ack = await screen.findByRole('checkbox');
    await user.click(ack);
    const submit = await screen.findByRole('button', { name: 'Copy' });
    await user.click(submit);

    // Conflict modal — pick "duplicate" then continue.
    const dupRadio = await screen.findByRole('radio', {
      name: 'harness.hook.copy.conflict.duplicate',
    });
    await user.click(dupRadio);
    const cont = await screen.findByRole('button', { name: 'Continue' });
    await user.click(cont);

    await waitFor(() => {
      expect(mockedCopy).toHaveBeenCalledTimes(2);
    });
    expect(mockedCopy.mock.calls[0][0]).toMatchObject({ onConflict: 'skip', acknowledgedWarning: true });
    expect(mockedCopy.mock.calls[1][0]).toMatchObject({
      sourceScope: 'project',
      targetScope: 'user',
      onConflict: 'duplicate',
      acknowledgedWarning: true,
    });
    expect(mockedCopy.mock.calls[1][0].sourceDisabledByBackup).toBeUndefined();
    // RU-11.1.2 #26: a duplicate says both hooks now run.
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('harness.hook.copy.conflict.duplicateInfo'));
  });

  it('RU-11.1.2 #24: with no identical hook at the target the copy happens at once — no conflict dialog', async () => {
    mockedList.mockResolvedValue(sampleResponse([sampleCard()]));
    mockedCopy.mockResolvedValueOnce({ success: true, newGroupIndex: 1, newHookIndex: 0, skipped: false });
    await renderPanel();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Copy actions' }));
    await user.click(await screen.findByRole('button', { name: 'harness.hook.copy.toUser.label' }));
    await user.click(await screen.findByRole('checkbox'));
    await user.click(await screen.findByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(1));
    expect(mockedCopy.mock.calls[0][0]).toMatchObject({ onConflict: 'skip', acknowledgedWarning: true });
    expect(screen.queryByRole('radio', { name: 'harness.hook.copy.conflict.duplicate' })).toBeNull();
    // RU-11.1.2 #26: the copy says it happened; #23: and that it applies from the next message.
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('harness.hook.copy.conflict.success'));
    expect(await screen.findByText('harness.hook.banner.freshSpawn')).toBeTruthy();
  });

  it('RU-11.1.2 #24: "Skip" in the conflict dialog sends nothing more', async () => {
    mockedList.mockResolvedValue(sampleResponse([sampleCard()]));
    mockedCopy.mockResolvedValueOnce({ success: true, newGroupIndex: 0, newHookIndex: 0, skipped: true });
    await renderPanel();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Copy actions' }));
    await user.click(await screen.findByRole('button', { name: 'harness.hook.copy.toUser.label' }));
    await user.click(await screen.findByRole('checkbox'));
    await user.click(await screen.findByRole('button', { name: 'Copy' }));
    await user.click(await screen.findByRole('radio', { name: 'harness.hook.copy.conflict.skip' }));
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(screen.queryByRole('radio', { name: 'harness.hook.copy.conflict.skip' })).toBeNull());
    expect(mockedCopy).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('RU-05.4 #7: copying an off (backup) card names the backup file as the source', async () => {
    mockedList.mockResolvedValue(sampleResponse([sampleCard({ enabled: false, disabledByBackup: true })]));
    mockedCopy.mockResolvedValueOnce({ success: true, newGroupIndex: 0, newHookIndex: 0, skipped: false });
    await renderPanel();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Copy actions' }));
    await user.click(await screen.findByRole('button', { name: 'harness.hook.copy.toUser.label' }));
    await user.click(await screen.findByRole('checkbox'));
    await user.click(await screen.findByRole('button', { name: 'Copy' }));
    await waitFor(() => {
      expect(mockedCopy).toHaveBeenCalledTimes(1);
    });
    expect(mockedCopy.mock.calls[0][0]).toMatchObject({ sourceScope: 'project', sourceDisabledByBackup: true });
  });

  // Story 31.2 (AC3.a): a SessionStart entry pointing at the context-builder
  // script shows the "Hammoc Context Builder" managed badge.
  it('shows the context-builder managed badge for a SessionStart entry', async () => {
    const managed = sampleCard({
      event: 'SessionStart',
      matcher: undefined,
      config: { type: 'command', command: 'node "/proj/.hammoc/hooks/context-builder.mjs"' },
    });
    mockedList.mockResolvedValue(sampleResponse([managed]));
    await renderPanel();
    expect(screen.getByTestId('hook-managed-context-builder-badge')).toBeTruthy();
  });

  // Story 62.2: the shared-runner entry form is Hammoc's too.
  it('shows the managed badge for the shared-runner entry', async () => {
    const managed = sampleCard({
      event: 'SessionStart',
      matcher: undefined,
      config: { type: 'command', command: 'node "C:\\Users\\me\\.hammoc\\bin\\context-builder-runner.mjs" "D:/repo/app"' },
    });
    mockedList.mockResolvedValue(sampleResponse([managed]));
    await renderPanel();
    expect(screen.getByTestId('hook-managed-context-builder-badge')).toBeTruthy();
  });

  it('plugin source card shows read-only marker and no toggle', async () => {
    const pluginCard = sampleCard({
      scope: 'plugin',
      pluginKey: 'sample@market',
      projectSlug: undefined,
    });
    mockedList.mockResolvedValue(sampleResponse([pluginCard]));
    await renderPanel();
    // The toggle text "Enabled" should not exist — plugin shows read-only marker.
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.getAllByText(/harness.hook.toggle.readOnly/i).length).toBeGreaterThan(0);
  });

  it("RU-11.1.2 #29: a turned-off plugin's hook card says it is off; an on plugin's does not", async () => {
    mockedList.mockResolvedValue(sampleResponse([
      sampleCard({ scope: 'plugin', pluginKey: 'off@market', projectSlug: undefined, enabled: false }),
      sampleCard({ scope: 'plugin', pluginKey: 'on@market', projectSlug: undefined, hookIndex: 1, enabled: true }),
    ]));
    await renderPanel();
    const chips = screen.getAllByTestId('hook-plugin-disabled');
    expect(chips).toHaveLength(1);
    expect(chips[0]).toHaveTextContent('harness.hook.toggle.pluginDisabled');
  });

  // RU-11.1.2 v2 #21: a failed read shows its reason, not the "no hooks" empty state.
  it('a failed list read shows the error instead of the empty state', async () => {
    const { ApiError } = await import('../../../../services/api/client');
    mockedList.mockRejectedValue(new ApiError(500, 'INTERNAL_ERROR', 'disk read failed'));
    await renderPanel();
    expect(await screen.findByTestId('hook-panel-error')).toHaveTextContent('disk read failed');
    expect(screen.queryByText('harness.hook.empty.title')).toBeNull();
  });

  // RU-11.1.2 v2 #21: a toggle that fails for another reason than a conflict says so.
  it('a failed toggle shows the error', async () => {
    const { ApiError } = await import('../../../../services/api/client');
    mockedList.mockResolvedValue(sampleResponse([sampleCard()]));
    mockedUpdate.mockRejectedValueOnce(new ApiError(500, 'HARNESS_WRITE_ERROR', 'write failed'));
    await renderPanel();
    const user = userEvent.setup();
    await user.click(screen.getByRole('switch', { name: 'harness.hook.toggle.switchLabel', checked: true }));
    expect(await screen.findByTestId('hook-panel-error')).toHaveTextContent('write failed');
  });

  // RU-11.1.2 verify7 #31: a failed toggle's notice is not wiped by a background re-read.
  it("a failed toggle's notice survives an external-change re-read", async () => {
    const { ApiError } = await import('../../../../services/api/client');
    mockedList.mockResolvedValue(sampleResponse([sampleCard()]));
    mockedUpdate.mockRejectedValueOnce(new ApiError(500, 'HARNESS_WRITE_ERROR', 'disk full'));
    await renderPanel();
    await userEvent.setup().click(screen.getByRole('switch', { name: 'harness.hook.toggle.switchLabel', checked: true }));
    expect(await screen.findByTestId('hook-panel-error')).toHaveTextContent('disk full');
    await act(async () => {
      useHarnessHookStore.getState().handleExternalChange({ scope: 'project', projectSlug: 'slug', path: 'settings.json', type: 'modified' });
      for (let i = 0; i < 3; i++) await Promise.resolve();
    });
    expect(mockedList).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('hook-panel-error')).toHaveTextContent('disk full');
    expect(screen.getByRole('switch', { name: 'harness.hook.toggle.switchLabel', checked: true })).toBeInTheDocument();
  });

  // RU-11.1.2 verify7 #31: a STALE toggle re-reads quietly — the cards stay on screen during the
  // re-read and the editors' "reload or overwrite" wording never shows on this panel.
  it('a STALE toggle re-reads with the cards kept and no editor wording', async () => {
    const { ApiError } = await import('../../../../services/api/client');
    const listed = sampleResponse([sampleCard()]);
    let answer!: (v: HarnessHookListResponse) => void;
    mockedList
      .mockResolvedValueOnce(listed)
      .mockImplementationOnce(() => new Promise((res) => { answer = res; }));
    mockedUpdate.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'Reload to see the changes, or overwrite to keep yours.'));
    await renderPanel();
    await userEvent.setup().click(screen.getByRole('switch', { name: 'harness.hook.toggle.switchLabel', checked: true }));
    await waitFor(() => expect(mockedList).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('switch', { name: 'harness.hook.toggle.switchLabel', checked: true })).toBeInTheDocument();
    expect(screen.queryByTestId('hook-panel-error')).toBeNull();
    await act(async () => {
      answer(listed);
      for (let i = 0; i < 3; i++) await Promise.resolve();
    });
    expect(screen.queryByTestId('hook-panel-error')).toBeNull();
    expect(screen.queryByText(/overwrite/i)).toBeNull();
  });
});
