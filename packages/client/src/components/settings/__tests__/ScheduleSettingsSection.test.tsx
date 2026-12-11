/**
 * ScheduleSettingsSection tests (Story 50.4).
 *
 * The panel is storeless by design (fetch-on-mount + refetch-after-action), so the
 * API wrapper is the mock seam. Assertions ride the locale-independent data-testids
 * the integration scenarios also cite.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { PromptScheduleEntry, PromptScheduleListResponse } from '@hammoc/shared';
import { ScheduleSettingsSection } from '../ScheduleSettingsSection';
import { usePreferencesStore, __resetPreferencesWriteStateForTests } from '../../../stores/preferencesStore';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const mockList = vi.fn();
const mockCancel = vi.fn();
vi.mock('../../../services/api/promptSchedulesApi', () => ({
  promptSchedulesApi: {
    list: () => mockList(),
    cancel: (id: string) => mockCancel(id),
    create: vi.fn(),
    autoResumeDecision: vi.fn(),
  },
}));

const mockPrefsUpdate = vi.fn(async (p: unknown) => p);
vi.mock('../../../services/api/preferences', () => ({
  preferencesApi: {
    get: vi.fn(async () => ({})),
    update: (p: unknown) => mockPrefsUpdate(p),
  },
}));

const projectState = {
  projects: [
    { projectSlug: 'alpha', originalPath: 'D:/proj/alpha' },
    // RU-13.3 #37 fixtures: a moved project whose slug differs from its folder name,
    // and the representative's residence.
    { projectSlug: '-root-r5c-reloc-app-moved', originalPath: '/root/r5c/reloc/app-moved' },
    { projectSlug: '-root-hami-home', originalPath: '/root/hami-home', isRepresentativeResidence: true },
  ],
  fetchProjects: vi.fn(async () => {}),
};
vi.mock('../../../stores/projectStore', () => ({
  useProjectStore: (selector: (s: typeof projectState) => unknown) => selector(projectState),
}));

function entry(overrides: Partial<PromptScheduleEntry>): PromptScheduleEntry {
  return {
    id: 'e-user',
    prompt: 'nightly review of the board',
    target: { kind: 'new-session', projectSlug: 'alpha', workingDirectory: 'D:/proj/alpha' },
    recurrence: { kind: 'daily', hour: 3, minute: 30 },
    nextFireAt: Date.now() + 3_600_000,
    permissionMode: 'default',
    origin: 'user',
    status: 'active',
    createdAt: Date.now() - 1000,
    timezone: 'Asia/Seoul',
    ...overrides,
  };
}

const threeOrigins: PromptScheduleListResponse = {
  entries: [
    entry({ id: 'e-user', origin: 'user' }),
    entry({ id: 'e-mcp', origin: 'mcp' }),
    entry({
      id: 'e-auto',
      origin: 'limit-auto-resume',
      prompt: '',
      target: { kind: 'runner-resume', projectSlug: 'alpha', instanceId: 'inst-3' },
      recurrence: { kind: 'once', at: Date.now() + 3_600_000 },
    }),
  ],
  maxActiveEntries: 20,
  serverTimezone: 'Asia/Seoul',
};

describe('ScheduleSettingsSection (Story 50.4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockList.mockResolvedValue(threeOrigins);
    mockCancel.mockResolvedValue({ ok: true });
    // Preference writes reach the server only for a signed-in session.
    __resetPreferencesWriteStateForTests();
    usePreferencesStore.getState().setAuthenticated(true);
    usePreferencesStore.setState({ preferences: {}, loaded: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders the list with all three origin badges, the count and the timezone label (AC1/2/4)', async () => {
    render(<ScheduleSettingsSection />);
    await waitFor(() => expect(screen.getAllByTestId('schedule-entry')).toHaveLength(3));

    const badges = screen.getAllByTestId('schedule-entry-origin').map((el) => el.textContent);
    expect(new Set(badges).size).toBe(3);

    expect(screen.getByTestId('schedule-count').textContent).toContain('3');
    expect(screen.getByTestId('schedule-count').textContent).toContain('20');
    expect(screen.getByTestId('schedule-timezone-label').textContent).toContain('Asia/Seoul');
    expect(screen.getAllByTestId('schedule-entry-next-fire')).toHaveLength(3);
  });

  it('substitutes the runner-resume label for an empty prompt (queue-resume retired in 55.5)', async () => {
    render(<ScheduleSettingsSection />);
    await waitFor(() => expect(screen.getAllByTestId('schedule-entry')).toHaveLength(3));
    // The auto-resume runner entry has an empty prompt — the row must not be blank.
    const rows = screen.getAllByTestId('schedule-entry');
    expect(rows[2].textContent).toContain('러너');
  });

  it('renders the runner-resume target with the INSTANCE id and its empty-prompt label (Story 55.4)', async () => {
    mockList.mockResolvedValue({
      entries: [
        entry({
          id: 'e-runner',
          origin: 'limit-auto-resume',
          prompt: '',
          target: { kind: 'runner-resume', projectSlug: 'alpha', instanceId: 'inst-42' },
          recurrence: { kind: 'once', at: Date.now() + 3_600_000 },
        }),
      ],
      maxActiveEntries: 20,
      serverTimezone: 'Asia/Seoul',
    });
    render(<ScheduleSettingsSection />);
    await waitFor(() => expect(screen.getAllByTestId('schedule-entry')).toHaveLength(1));
    const row = screen.getAllByTestId('schedule-entry')[0];
    // The target label carries the instance identity (the resume target IS the instance).
    expect(row.textContent).toContain('inst-42');
    // The empty prompt substitutes the runner-resume action label, never a blank row.
    expect(row.textContent).toContain('러너 인스턴스 재개');
  });

  it('RU-13.3 #29: the target line can break a long space-free project slug inside the card', async () => {
    // Slugs are the path with separators turned into '-', so a long folder name is one
    // unbreakable token. As a flex item the line's min width was that token, pushing the
    // card (and the settings body) wider than a mobile screen.
    const slug = `-root-zsweep-b2-Zlongtoken${'a'.repeat(64)}`;
    mockList.mockResolvedValue({
      entries: [
        entry({
          id: 'e-long',
          target: { kind: 'new-session', projectSlug: slug, workingDirectory: '/root/zsweep' },
        }),
      ],
      maxActiveEntries: 20,
      serverTimezone: 'Asia/Seoul',
    });
    render(<ScheduleSettingsSection />);
    await waitFor(() => expect(screen.getAllByTestId('schedule-entry')).toHaveLength(1));
    const target = screen.getByText((_, el) => el?.tagName === 'SPAN' && !!el.textContent?.includes(slug));
    expect(target).toHaveClass('min-w-0', 'wrap-anywhere');
  });

  it('RU-13.3 #37: the target line names the project by folder / assistant name, slug only when unlisted — all three kinds', async () => {
    usePreferencesStore.setState({ preferences: { assistantName: 'Juno' }, loaded: true });
    mockList.mockResolvedValue({
      entries: [
        entry({
          id: 'e-session',
          target: { kind: 'session', projectSlug: '-root-r5c-reloc-app-moved', sessionId: 's-1', workingDirectory: '/root/r5c/reloc/app-moved' },
        }),
        entry({
          id: 'e-new',
          target: { kind: 'new-session', projectSlug: '-root-hami-home', workingDirectory: '/root/hami-home' },
        }),
        entry({
          id: 'e-runner',
          origin: 'limit-auto-resume',
          prompt: '',
          target: { kind: 'runner-resume', projectSlug: '-gone-project', instanceId: 'inst-9' },
          recurrence: { kind: 'once', at: Date.now() + 3_600_000 },
        }),
      ],
      maxActiveEntries: 20,
      serverTimezone: 'Asia/Seoul',
    });
    render(<ScheduleSettingsSection />);
    await waitFor(() => expect(screen.getAllByTestId('schedule-entry-target')).toHaveLength(3));
    const [session, fresh, runner] = screen.getAllByTestId('schedule-entry-target');

    // Listed project → its folder name, never the ledger slug; the full path disambiguates.
    expect(session.textContent).toContain('app-moved');
    expect(session.textContent).not.toContain('-root-r5c-reloc-app-moved');
    expect(session).toHaveAttribute('title', '/root/r5c/reloc/app-moved');

    // Residence → the assistant's (user-chosen) name.
    expect(fresh.textContent).toContain('Juno');
    expect(fresh.textContent).not.toContain('-root-hami-home');

    // Unlisted (removed / not loaded yet) → the slug as before; the instance id stays.
    expect(runner.textContent).toContain('-gone-project');
    expect(runner.textContent).toContain('inst-9');
    expect(runner).not.toHaveAttribute('title');
  });

  it('renders the empty state when no reservations exist', async () => {
    mockList.mockResolvedValue({ entries: [], maxActiveEntries: 20, serverTimezone: 'UTC' });
    render(<ScheduleSettingsSection />);
    await waitFor(() => expect(screen.getByTestId('schedule-empty')).toBeInTheDocument());
  });

  it('cancels an entry after confirm and refetches the list', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<ScheduleSettingsSection />);
    await waitFor(() => expect(screen.getAllByTestId('schedule-entry')).toHaveLength(3));

    fireEvent.click(screen.getAllByTestId('schedule-entry-cancel')[0]);
    await waitFor(() => expect(mockCancel).toHaveBeenCalledWith('e-user'));
    // fetch-on-mount + refetch-after-action: two list calls.
    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
  });

  it('does not cancel when the confirm is declined', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<ScheduleSettingsSection />);
    await waitFor(() => expect(screen.getAllByTestId('schedule-entry')).toHaveLength(3));
    fireEvent.click(screen.getAllByTestId('schedule-entry-cancel')[0]);
    expect(mockCancel).not.toHaveBeenCalled();
  });

  it('toggle PATCHes limitAutoResumeEnabled through the preferences merge endpoint', async () => {
    render(<ScheduleSettingsSection />);
    const toggle = await screen.findByTestId('schedule-auto-resume-toggle');
    expect((toggle as HTMLInputElement).checked).toBe(false); // fail-closed default

    fireEvent.click(toggle);
    expect(usePreferencesStore.getState().preferences.limitAutoResumeEnabled).toBe(true);
    // The store debounces (300ms) before the merge PATCH fires.
    await waitFor(() =>
      expect(mockPrefsUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ limitAutoResumeEnabled: true }),
      ),
    );
  });

  it('transient-retry toggle is SEPARATE from the limit toggle and PATCHes its own key', async () => {
    render(<ScheduleSettingsSection />);
    const toggle = await screen.findByTestId('schedule-transient-retry-toggle');
    expect((toggle as HTMLInputElement).checked).toBe(false); // fail-closed default

    fireEvent.click(toggle);
    expect(usePreferencesStore.getState().preferences.transientAutoRetryEnabled).toBe(true);
    // Consent stays per-switch: the limit toggle is untouched.
    expect(usePreferencesStore.getState().preferences.limitAutoResumeEnabled).toBeUndefined();
    await waitFor(() =>
      expect(mockPrefsUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ transientAutoRetryEnabled: true }),
      ),
    );
  });

  it('retry-limit input is gated by the TRANSIENT toggle (not the limit toggle), empty = unlimited', async () => {
    render(<ScheduleSettingsSection />);
    await screen.findByTestId('schedule-transient-retry-toggle');
    expect(screen.queryByTestId('schedule-transient-retry-limit')).not.toBeInTheDocument();

    // The limit toggle alone must NOT surface the cap input…
    usePreferencesStore.setState({ preferences: { limitAutoResumeEnabled: true } });
    expect(screen.queryByTestId('schedule-transient-retry-limit')).not.toBeInTheDocument();

    // …only the transient toggle does.
    usePreferencesStore.setState({ preferences: { transientAutoRetryEnabled: true } });
    const input = await screen.findByTestId('schedule-transient-retry-limit');
    expect((input as HTMLInputElement).value).toBe(''); // absent/0 renders as empty = unlimited
  });

  it('retry-limit input PATCHes transientAutoRetryLimit (empty clears back to 0 = unlimited)', async () => {
    usePreferencesStore.setState({ preferences: { transientAutoRetryEnabled: true } });
    render(<ScheduleSettingsSection />);
    const input = await screen.findByTestId('schedule-transient-retry-limit');

    fireEvent.change(input, { target: { value: '3' } });
    expect(usePreferencesStore.getState().preferences.transientAutoRetryLimit).toBe(3);
    await waitFor(() =>
      expect(mockPrefsUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ transientAutoRetryLimit: 3 }),
      ),
    );

    fireEvent.change(input, { target: { value: '' } });
    expect(usePreferencesStore.getState().preferences.transientAutoRetryLimit).toBe(0);
  });

  // RU-13.1 v2 verify16 new-A: the box shows the cap in effect, not a stored value the server
  // reads differently (below 1 = unlimited, a fraction is floored).
  it('retry-limit input shows the cap in effect for a stored value outside the range', async () => {
    usePreferencesStore.setState({ preferences: { transientAutoRetryEnabled: true, transientAutoRetryLimit: -3 } });
    const { unmount } = render(<ScheduleSettingsSection />);
    expect(((await screen.findByTestId('schedule-transient-retry-limit')) as HTMLInputElement).value).toBe('');
    unmount();
    usePreferencesStore.setState({ preferences: { transientAutoRetryEnabled: true, transientAutoRetryLimit: 2.5 } });
    render(<ScheduleSettingsSection />);
    expect(((await screen.findByTestId('schedule-transient-retry-limit')) as HTMLInputElement).value).toBe('2');
  });

  it('states the Hammoc-off structural limitation (epic Risk)', async () => {
    render(<ScheduleSettingsSection />);
    await waitFor(() => expect(screen.getByTestId('schedule-offline-note')).toBeInTheDocument());
  });

  it('opens the creation dialog from the new-reservation button', async () => {
    render(<ScheduleSettingsSection />);
    await waitFor(() => expect(screen.getAllByTestId('schedule-entry')).toHaveLength(3));
    fireEvent.click(screen.getByTestId('schedule-new-button'));
    expect(screen.getByTestId('schedule-create-dialog')).toBeInTheDocument();
  });
});
