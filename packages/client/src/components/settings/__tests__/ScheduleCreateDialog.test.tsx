/**
 * ScheduleCreateDialog tests (Story 50.4).
 *
 * The dialog sends raw inputs and translates the ledger's discriminated refusal
 * kinds — what is under test is the four recurrence input branches and the
 * kind → copy mapping (no silent failure).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ScheduleCreateDialog } from '../ScheduleCreateDialog';
import { ApiError } from '../../../services/api/client';
import { useOverlayEscape } from '../../../hooks/useOverlayEscape';
import { WORD_JOINER } from '../../../utils/koreanParticleJoin';

const mockCreate = vi.fn();
// The dialog fetches the server timezone (for 'once' interpretation and its own
// timezone line) via list() on mount — defaults to 'UTC' in beforeEach.
const mockList = vi.fn();
vi.mock('../../../services/api/promptSchedulesApi', () => ({
  promptSchedulesApi: {
    create: (body: unknown) => mockCreate(body),
    list: () => mockList(),
  },
}));
const UTC_LIST = { entries: [], maxActiveEntries: 20, serverTimezone: 'UTC' };

const mockSessionsList = vi.fn();
vi.mock('../../../services/api/sessions', () => ({
  sessionsApi: {
    list: (slug: string, opts?: unknown) => mockSessionsList(slug, opts),
  },
}));

const projectState = {
  projects: [
    { projectSlug: 'alpha', originalPath: 'D:/proj/alpha' },
    { projectSlug: 'beta', originalPath: 'D:/proj/beta' },
  ],
  fetchProjects: vi.fn(),
};
vi.mock('../../../stores/projectStore', () => ({
  useProjectStore: (selector: (s: typeof projectState) => unknown) => selector(projectState),
}));

function fillOnce() {
  fireEvent.change(screen.getByTestId('schedule-prompt-input'), {
    target: { value: 'run the nightly review' },
  });
  fireEvent.change(screen.getByTestId('schedule-once-at'), {
    target: { value: '2099-01-01T09:00' },
  });
}

describe('ScheduleCreateDialog (Story 50.4)', () => {
  const onClose = vi.fn();
  const onCreated = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mockCreate.mockResolvedValue({ entry: { id: 'e-new' } });
    mockList.mockResolvedValue(UTC_LIST);
    mockSessionsList.mockResolvedValue({ sessions: [], total: 0, hasMore: false });
  });

  // The dialog read every time in the server zone but never said so — the only
  // statement was the settings panel header, covered by the dialog and never
  // shown on the chat-header entrance; and before the zone arrived (or when the
  // lookup failed, silently) 'once' was read in the BROWSER zone.
  describe('server timezone stated and required in the dialog (RU-13.3 v2 #36)', () => {
    it.each(['once', 'daily', 'weekly'])('states the server timezone next to the %s time input', async (kind) => {
      render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
      fireEvent.change(screen.getByTestId('schedule-recurrence-select'), { target: { value: kind } });
      await waitFor(() => expect(screen.getByTestId('schedule-dialog-timezone')).toHaveTextContent('UTC'));
    });

    it('has no timezone line for an interval (no time of day)', async () => {
      render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
      await waitFor(() => expect(screen.getByTestId('schedule-dialog-timezone')).toHaveTextContent('UTC'));
      fireEvent.change(screen.getByTestId('schedule-recurrence-select'), { target: { value: 'interval' } });
      expect(screen.queryByTestId('schedule-dialog-timezone')).not.toBeInTheDocument();
    });

    it('states it on the chat-header entrance too (initial project + session)', async () => {
      render(
        <ScheduleCreateDialog onClose={onClose} onCreated={onCreated} initial={{ projectSlug: 'beta', sessionId: 's-9' }} />,
      );
      await waitFor(() => expect(screen.getByTestId('schedule-dialog-timezone')).toHaveTextContent('UTC'));
    });

    it('a once create waits for the zone instead of reading the time in the browser zone', async () => {
      let answer!: (v: typeof UTC_LIST) => void;
      mockList.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
      render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
      fillOnce();
      fireEvent.click(screen.getByTestId('schedule-create-submit'));
      await Promise.resolve();
      expect(mockCreate).not.toHaveBeenCalled();

      answer(UTC_LIST);
      await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
      expect(mockCreate.mock.calls[0][0].recurrence).toEqual({ kind: 'once', at: Date.UTC(2099, 0, 1, 9, 0, 0) });
      expect(mockList).toHaveBeenCalledTimes(1);
    });

    it('a failed lookup is shown with a retry, and a once create is refused rather than sent', async () => {
      mockList.mockRejectedValue(new Error('offline'));
      render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
      await screen.findByTestId('schedule-dialog-timezone-retry');

      fillOnce();
      fireEvent.click(screen.getByTestId('schedule-create-submit'));
      const error = await screen.findByTestId('schedule-create-error');
      expect(error).toHaveTextContent('서버 시간대를 확인하지 못했습니다');
      expect(mockCreate).not.toHaveBeenCalled();
      expect(mockList).toHaveBeenCalledTimes(2); // the create asked again

      mockList.mockResolvedValue(UTC_LIST);
      fireEvent.click(screen.getByTestId('schedule-dialog-timezone-retry'));
      await waitFor(() => expect(screen.getByTestId('schedule-dialog-timezone')).toHaveTextContent('UTC'));
      fireEvent.click(screen.getByTestId('schedule-create-submit'));
      await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
      expect(mockCreate.mock.calls[0][0].recurrence.at).toBe(Date.UTC(2099, 0, 1, 9, 0, 0));
    });
  });

  it('creates a once reservation targeting a new session (default form)', async () => {
    render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
    // Let the on-mount server-timezone fetch (list(), mocked to 'UTC') settle so
    // the 'once' time is interpreted in the SERVER zone, not the browser's.
    await waitFor(() => {});
    fillOnce();
    fireEvent.click(screen.getByTestId('schedule-create-submit'));

    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    const body = mockCreate.mock.calls[0][0];
    expect(body.target).toEqual({ kind: 'new-session', projectSlug: 'alpha' });
    expect(body.recurrence.kind).toBe('once');
    // '2099-01-01T09:00' read in the server zone (UTC) — the fix: a phone in a
    // different zone no longer books a 'once' at a surprising instant.
    expect(body.recurrence.at).toBe(Date.UTC(2099, 0, 1, 9, 0, 0));
    // Inherit = requestedMode omitted, so the server clamps to the current authority.
    expect(body.requestedMode).toBeUndefined();
    expect(onCreated).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('fetches the project list itself when the store is empty (direct /settings entry)', async () => {
    // The global settings route never fills the project store — the dialog must.
    const original = projectState.projects;
    projectState.projects = [];
    try {
      const { rerender } = render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
      expect(projectState.fetchProjects).toHaveBeenCalled();

      // The fetch lands after mount: the form adopts the first project instead
      // of staying stuck on the ''-slug captured at mount.
      projectState.projects = original;
      rerender(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
      await waitFor(() => expect(screen.getByTestId('schedule-project-select')).toHaveValue('alpha'));
    } finally {
      projectState.projects = original;
    }
  });

  it('does not refetch when the store already has projects', () => {
    render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
    expect(projectState.fetchProjects).not.toHaveBeenCalled();
  });

  it('switches conditional inputs per recurrence kind (once/daily/weekly/interval)', () => {
    render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
    const select = screen.getByTestId('schedule-recurrence-select');

    expect(screen.getByTestId('schedule-once-at')).toBeInTheDocument();

    fireEvent.change(select, { target: { value: 'daily' } });
    expect(screen.queryByTestId('schedule-once-at')).not.toBeInTheDocument();
    expect(screen.getByTestId('schedule-time')).toBeInTheDocument();
    expect(screen.queryByTestId('schedule-weekday')).not.toBeInTheDocument();

    fireEvent.change(select, { target: { value: 'weekly' } });
    expect(screen.getByTestId('schedule-weekday')).toBeInTheDocument();
    expect(screen.getByTestId('schedule-time')).toBeInTheDocument();

    fireEvent.change(select, { target: { value: 'interval' } });
    expect(screen.getByTestId('schedule-interval-hours')).toBeInTheDocument();
  });

  it('sends a weekly recurrence with day and time', async () => {
    render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
    fireEvent.change(screen.getByTestId('schedule-prompt-input'), { target: { value: 'weekly digest' } });
    fireEvent.change(screen.getByTestId('schedule-recurrence-select'), { target: { value: 'weekly' } });
    fireEvent.change(screen.getByTestId('schedule-weekday'), { target: { value: '5' } });
    fireEvent.change(screen.getByTestId('schedule-time'), { target: { value: '18:30' } });
    fireEvent.click(screen.getByTestId('schedule-create-submit'));

    await waitFor(() => expect(mockCreate).toHaveBeenCalled());
    expect(mockCreate.mock.calls[0][0].recurrence).toEqual({ kind: 'weekly', day: 5, hour: 18, minute: 30 });
  });

  it('loads the session list when targeting an existing session and sends its id', async () => {
    mockSessionsList.mockResolvedValue({
      sessions: [{ sessionId: 's-1', firstPrompt: 'hello there', messageCount: 3, created: '', modified: '' }],
      total: 1,
      hasMore: false,
    });
    render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
    fireEvent.click(screen.getByLabelText('기존 세션'));
    await waitFor(() => expect(mockSessionsList).toHaveBeenCalledWith('alpha', expect.anything()));
    await waitFor(() => expect(screen.getByTestId('schedule-session-select')).toHaveValue('s-1'));

    fillOnce();
    fireEvent.click(screen.getByTestId('schedule-create-submit'));
    await waitFor(() => expect(mockCreate).toHaveBeenCalled());
    expect(mockCreate.mock.calls[0][0].target).toEqual({
      kind: 'session',
      sessionId: 's-1',
      projectSlug: 'alpha',
    });
  });

  it('shows the incomplete-form message without calling the API', () => {
    render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
    fireEvent.click(screen.getByTestId('schedule-create-submit'));
    expect(screen.getByTestId('schedule-create-error')).toBeInTheDocument();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  // RU-13.3 v2 verify28 신규-A: a clamp refusal is translated by its branch code and
  // names the modes with this form's own chip labels — the server's English sentence
  // (addressed to the model) never reaches the person.
  const ENGLISH_REASON = 'permission escalation blocked: requested mode "acceptEdits" is broader than the current session mode "default". A side-effect tool may not widen the session\'s autonomy; narrow or match it.';
  it.each([
    [
      { code: 'broader', currentMode: 'default', requestedMode: 'acceptEdits' },
      '고른 권한(Edits)이 대상의 지금 권한(Ask)보다 넓어 예약할 수 없습니다. 더 좁은 권한을 고르거나 대상의 권한을 넓혀주세요.',
    ],
    [
      { code: 'plan-held', currentMode: 'plan', requestedMode: 'default' },
      '대상의 지금 권한이 Plan 모드라 Plan 모드로만 예약할 수 있습니다.',
    ],
    [
      { code: 'dont-ask', currentMode: 'dontAsk', requestedMode: 'bypassPermissions' },
      '대상 대화가 지금 자동 거절 모드로 실행 중이라 더 넓은 권한으로 예약할 수 없습니다. Plan·Ask 중에서 골라주세요.',
    ],
  ] as const)('translates a clamp refusal by its code %o', async (extra, expected) => {
    mockCreate.mockRejectedValue(
      new ApiError(400, 'SCHEDULE_CREATE_REFUSED', 'refused', {
        kind: 'clamp-rejected',
        reason: ENGLISH_REASON,
        ...extra,
      }),
    );
    render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
    fillOnce();
    fireEvent.click(screen.getByTestId('schedule-create-submit'));

    const error = await screen.findByTestId('schedule-create-error');
    // The Korean copy gets a word joiner between ")" and its particle (utils/koreanParticleJoin).
    expect(error.textContent?.replaceAll(WORD_JOINER, '')).toBe(expected);
    expect(error.textContent).not.toContain('permission escalation blocked');
  });

  it('falls back to the generic template when a broader refusal names a mode the form has no chip for', async () => {
    mockCreate.mockRejectedValue(
      new ApiError(400, 'SCHEDULE_CREATE_REFUSED', 'refused', {
        kind: 'clamp-rejected',
        reason: 'escalation blocked',
        code: 'broader',
        currentMode: 'default',
        requestedMode: 'dontAsk',
      }),
    );
    render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
    fillOnce();
    fireEvent.click(screen.getByTestId('schedule-create-submit'));

    const error = await screen.findByTestId('schedule-create-error');
    expect(error.textContent).toBe('서버가 권한을 거부했습니다: escalation blocked');
  });

  // Same verify item, same dialog: the server's interval ceiling (one billion hours) is
  // refused here in the person's language instead of with the server's English reason.
  it.each([
    ['1000000001', true],
    ['0.5', true],
    ['1000000000', false],
  ] as const)('interval %s hours — refused by the form: %s', async (hours, refused) => {
    render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
    fireEvent.change(screen.getByTestId('schedule-prompt-input'), { target: { value: 'tick' } });
    fireEvent.change(screen.getByTestId('schedule-recurrence-select'), { target: { value: 'interval' } });
    fireEvent.change(screen.getByTestId('schedule-interval-hours'), { target: { value: hours } });
    fireEvent.click(screen.getByTestId('schedule-create-submit'));

    if (refused) {
      expect(screen.getByTestId('schedule-create-error').textContent).toBe(
        '발화 간격은 1시간 이상 1,000,000,000시간 이하로 입력해주세요.',
      );
      expect(mockCreate).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(mockCreate).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][0].recurrence).toEqual({ kind: 'interval', hours: 1e9 });
    }
  });

  it.each([
    [
      { kind: 'cap', limit: 20, activeCount: 20 },
      409,
      ['20'],
    ],
    // No branch code (an older server) → the generic template with the server's reason.
    [
      { kind: 'clamp-rejected', reason: 'escalation blocked' },
      400,
      ['서버가 권한을 거부했습니다', 'escalation blocked'],
    ],
    [{ kind: 'past-fire-time' }, 400, []],
    [
      { kind: 'invalid-recurrence', reason: 'hour out of range' },
      400,
      ['hour out of range'],
    ],
  ] as const)('renders refusal copy for kind %o (no silent failure)', async (details, status, fragments) => {
    mockCreate.mockRejectedValue(
      new ApiError(status, 'SCHEDULE_CREATE_REFUSED', 'refused', details),
    );
    render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
    fillOnce();
    fireEvent.click(screen.getByTestId('schedule-create-submit'));

    const error = await screen.findByTestId('schedule-create-error');
    for (const fragment of fragments) {
      expect(error.textContent).toContain(fragment);
    }
    expect(error.textContent).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  describe('representative residence (Story 60.1)', () => {
    const residence = { projectSlug: 'residence', originalPath: 'C:/home/.hammoc/representative', isRepresentativeResidence: true };
    let saved: typeof projectState.projects;
    beforeEach(() => {
      saved = projectState.projects;
      projectState.projects = [residence, ...saved] as typeof projectState.projects;
    });
    afterEach(() => {
      projectState.projects = saved;
    });

    const optionValues = () =>
      Array.from((screen.getByTestId('schedule-project-select') as HTMLSelectElement).options).map((o) => o.value);

    it('is not offered as a project to pick', () => {
      render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
      expect(optionValues()).toEqual(['alpha', 'beta']);
      expect(screen.getByTestId('schedule-project-select')).toHaveValue('alpha');
    });

    it('stays selected when the dialog was opened from its own chat', () => {
      render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} initial={{ projectSlug: 'residence', sessionId: 's1' }} />);
      expect(optionValues()).toContain('residence');
      expect(screen.getByTestId('schedule-project-select')).toHaveValue('residence');
    });
  });

  // BS-21: session-screen entrance — optional starting point, not a lock.
  describe('initial value injection (BS-21)', () => {
    it('opens pre-filled: project select, target=existing session, current session selected', async () => {
      mockSessionsList.mockResolvedValue({
        sessions: [{ sessionId: 's-cur', firstPrompt: 'current one', messageCount: 3, created: '', modified: '' }],
        total: 1,
        hasMore: false,
      });
      render(
        <ScheduleCreateDialog onClose={onClose} onCreated={onCreated} initial={{ projectSlug: 'beta', sessionId: 's-cur' }} />,
      );

      expect(screen.getByTestId('schedule-project-select')).toHaveValue('beta');
      expect((screen.getByLabelText('기존 세션') as HTMLInputElement).checked).toBe(true);
      await waitFor(() => expect(mockSessionsList).toHaveBeenCalledWith('beta', expect.anything()));
      await waitFor(() => expect(screen.getByTestId('schedule-session-select')).toHaveValue('s-cur'));

      fillOnce();
      fireEvent.click(screen.getByTestId('schedule-create-submit'));
      await waitFor(() => expect(mockCreate).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][0].target).toEqual({
        kind: 'session',
        sessionId: 's-cur',
        projectSlug: 'beta',
      });
    });

    it('keeps the designated session selected even when the list response omits it (AC5 regression pin)', async () => {
      // The list is a limit:50 page — an old session is structurally absent.
      mockSessionsList.mockResolvedValue({
        sessions: [{ sessionId: 's-recent', firstPrompt: 'newer', messageCount: 1, created: '', modified: '' }],
        total: 1,
        hasMore: false,
      });
      render(
        <ScheduleCreateDialog onClose={onClose} onCreated={onCreated} initial={{ projectSlug: 'alpha', sessionId: 's-outside-page' }} />,
      );

      await waitFor(() => expect(mockSessionsList).toHaveBeenCalled());
      // Selection must NOT hop to the first list item; the id is synthesized as an option.
      expect(screen.getByTestId('schedule-session-select')).toHaveValue('s-outside-page');
      expect(screen.getByRole('option', { name: 's-outside-page' })).toBeInTheDocument();

      fillOnce();
      fireEvent.click(screen.getByTestId('schedule-create-submit'));
      await waitFor(() => expect(mockCreate).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][0].target).toEqual({
        kind: 'session',
        sessionId: 's-outside-page',
        projectSlug: 'alpha',
      });
    });

    it('is a starting point, not a lock: switching project refetches and adopts that project list (AC6)', async () => {
      mockSessionsList.mockImplementation((slug: string) =>
        Promise.resolve({
          sessions: slug === 'beta'
            ? [{ sessionId: 's-beta-1', firstPrompt: 'beta session', messageCount: 2, created: '', modified: '' }]
            : [],
          total: 1,
          hasMore: false,
        }),
      );
      render(
        <ScheduleCreateDialog onClose={onClose} onCreated={onCreated} initial={{ projectSlug: 'alpha', sessionId: 's-cur' }} />,
      );
      await waitFor(() => expect(mockSessionsList).toHaveBeenCalledWith('alpha', expect.anything()));

      fireEvent.change(screen.getByTestId('schedule-project-select'), { target: { value: 'beta' } });

      await waitFor(() => expect(mockSessionsList).toHaveBeenCalledWith('beta', expect.anything()));
      // The pin belongs to the initial project — off it, the list's first item wins.
      await waitFor(() => expect(screen.getByTestId('schedule-session-select')).toHaveValue('s-beta-1'));
    });

    it('RU-13.3 v2 #11: after a project switch the previous project\'s session is never sent with the new project', async () => {
      // beta's list never arrives (or fails) — the submit happens in that window.
      mockSessionsList.mockImplementation((slug: string) =>
        slug === 'beta'
          ? Promise.reject(new Error('offline'))
          : Promise.resolve({ sessions: [], total: 0, hasMore: false }),
      );
      render(
        <ScheduleCreateDialog onClose={onClose} onCreated={onCreated} initial={{ projectSlug: 'alpha', sessionId: 's-cur' }} />,
      );
      await waitFor(() => expect(mockSessionsList).toHaveBeenCalledWith('alpha', expect.anything()));
      fireEvent.change(screen.getByTestId('schedule-project-select'), { target: { value: 'beta' } });
      await waitFor(() => expect(mockSessionsList).toHaveBeenCalledWith('beta', expect.anything()));

      expect(screen.getByTestId('schedule-session-select')).toHaveValue('');
      fillOnce();
      fireEvent.click(screen.getByTestId('schedule-create-submit'));
      expect(screen.getByTestId('schedule-create-error')).toBeInTheDocument();
      expect(mockCreate).not.toHaveBeenCalled();

      // Back on the project it was opened for, its session is the pick again.
      fireEvent.change(screen.getByTestId('schedule-project-select'), { target: { value: 'alpha' } });
      await waitFor(() => expect(screen.getByTestId('schedule-session-select')).toHaveValue('s-cur'));
    });
  });

  // RU-03.2.3 v2 verify16 신규-A: the permission choices are the chip's set under the chip's names —
  // "Edits" = acceptEdits and "Auto" = the classifier `auto` (it used to say "Auto" for acceptEdits
  // and had no classifier choice at all).
  it('offers the permission chip modes under the chip names, and sends the classifier auto', async () => {
    render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
    await waitFor(() => {});
    const select = screen.getByTestId('schedule-mode-select') as HTMLSelectElement;
    const pairs = Array.from(select.options).map((o) => [o.value, o.textContent]);
    expect(pairs.slice(1)).toEqual([
      ['plan', 'Plan'],
      ['default', 'Ask'],
      ['acceptEdits', 'Edits'],
      ['auto', 'Auto'],
      ['bypassPermissions', 'Bypass'],
    ]);
    expect(pairs[0][0]).toBe(''); // inherit stays first

    fillOnce();
    fireEvent.change(select, { target: { value: 'auto' } });
    fireEvent.click(screen.getByTestId('schedule-create-submit'));
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    expect(mockCreate.mock.calls[0][0].requestedMode).toBe('auto');
  });

  it('does not offer a queue-resume target (the sealed entrance)', () => {
    render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
    const radios = screen.getAllByRole('radio');
    expect(radios).toHaveLength(2);
    for (const radio of radios) {
      expect((radio as HTMLInputElement).value).not.toBe('queue-resume');
    }
  });

  // RU-13.3 v2 #30 / verify6 신규-a — Escape is the dialog's cancel through the shared stack and
  // is marked handled, so it never reaches the chat's stop-the-turn shortcut (window, bubble
  // phase, skips a defaultPrevented key — useStreaming) or a layer underneath.
  describe('Escape (RU-13.3 v2 #30, 신규-a)', () => {
    const stopTurn = vi.fn();
    const stopShortcut = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) stopTurn();
    };
    beforeEach(() => window.addEventListener('keydown', stopShortcut));
    afterEach(() => window.removeEventListener('keydown', stopShortcut));

    it('closes from the prompt field, the dialog and the page body without stopping a running turn', () => {
      for (const target of [
        () => screen.getByTestId('schedule-prompt-input'),
        () => screen.getByTestId('schedule-create-dialog'),
        () => document.body,
      ]) {
        const { unmount } = render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
        fireEvent.keyDown(target(), { key: 'Escape' });
        unmount();
      }
      expect(onClose).toHaveBeenCalledTimes(3);
      expect(stopTurn).not.toHaveBeenCalled();
    });

    it('while a create is in flight Escape closes nothing and still does not fall through', async () => {
      mockCreate.mockReturnValue(new Promise(() => {}));
      render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);
      await waitFor(() => {});
      fillOnce();
      fireEvent.click(screen.getByTestId('schedule-create-submit'));
      await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));

      fireEvent.keyDown(screen.getByTestId('schedule-prompt-input'), { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();
      expect(stopTurn).not.toHaveBeenCalled();
    });

    it('opened over a stacked layer (quick panel, Hami), Escape closes the dialog only', () => {
      const closeUnder = vi.fn();
      function Under() {
        useOverlayEscape(true, closeUnder);
        return null;
      }
      render(<Under />);
      render(<ScheduleCreateDialog onClose={onClose} onCreated={onCreated} />);

      fireEvent.keyDown(screen.getByTestId('schedule-prompt-input'), { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(closeUnder).not.toHaveBeenCalled();
    });
  });
});
