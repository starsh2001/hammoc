/**
 * RU-13.2 v2 — advanced settings regressions.
 *
 * #8  "copy from Claude" replaces the unsaved typing; leaving the screen must not save that draft over the copy
 * #9  a change from another device reaches a focused instructions box (untouched, or after its own save on blur)
 * #10 the restart poll ends on every end state: restart preparation failed, or no answer for ~3 minutes
 * #13 number boxes save on blur / Enter, not each keystroke's half-typed value
 * verify2 #16 the Claude turn limit boxes refuse values outside their range
 * verify5 #18 the char count keeps to one line next to the no-project hint (the hint wraps instead)
 * verify13 #24 described checkboxes sit on their label's first line
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { AdvancedSettingsSection, pollServerHealth } from '../AdvancedSettingsSection';
import { usePreferencesStore } from '../../../stores/preferencesStore';
import { useSessionStore } from '../../../stores/sessionStore';
import { toast } from 'sonner';

const mockApiGet = vi.fn();
vi.mock('../../../services/api/client', () => ({
  api: { get: (...args: unknown[]) => mockApiGet(...args), post: vi.fn() },
}));
vi.mock('../../../services/api/preferences', () => ({
  preferencesApi: {
    getSystemPromptTemplate: vi.fn().mockResolvedValue({ sections: { common: 'C', sdk: 'S' }, variables: [] }),
    getCodexInstructions: vi.fn().mockResolvedValue({ sections: { identity: 'I', questions: 'Q', bmad: 'B' }, variables: [] }),
    update: vi.fn().mockResolvedValue({}),
    get: vi.fn().mockResolvedValue({}),
  },
}));
vi.mock('../../../services/api/projects', () => ({
  projectsApi: { getSystemPrompt: vi.fn(), getCodexInstructions: vi.fn() },
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const realUpdatePreference = usePreferencesStore.getState().updatePreference;
const codexBox = () => document.getElementById('codex-custom-instructions') as HTMLTextAreaElement;

describe('AdvancedSettingsSection — RU-13.2 v2', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApiGet.mockResolvedValue({ isDevMode: false, isDebugMode: false, version: '1.0.0' });
    usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: true, updatePreference: realUpdatePreference });
    useSessionStore.setState({ currentProjectSlug: null });
  });

  it('#8 copy right after typing: leaving the screen does not save the older draft', async () => {
    usePreferencesStore.setState({ preferences: { customSystemPrompt: 'claude text' }, overrides: [], loaded: true });
    const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference').mockImplementation(() => {});
    const { unmount } = render(<AdvancedSettingsSection />);
    await waitFor(() => expect(codexBox()).toBeInTheDocument());

    fireEvent.change(codexBox(), { target: { value: 'typed draft' } });
    fireEvent.click(screen.getByRole('button', { name: /Claude 사용자 영역에서 복사/ }));
    unmount();

    const codexWrites = updateSpy.mock.calls.filter(([key]) => key === 'codexCustomInstructions');
    expect(codexWrites).toEqual([['codexCustomInstructions', 'claude text']]);
  });

  it('#9 a focused but untouched box follows a change from another device', async () => {
    usePreferencesStore.setState({ preferences: { codexCustomInstructions: 'old' }, overrides: [], loaded: true });
    render(<AdvancedSettingsSection />);
    await waitFor(() => expect(codexBox().value).toBe('old'));

    fireEvent.focus(codexBox());
    act(() => {
      usePreferencesStore.setState({ preferences: { codexCustomInstructions: 'from device B' } });
    });
    expect(codexBox().value).toBe('from device B');
  });

  it('#9 typing is protected while focused; leaving the box re-syncs to the stored value', async () => {
    usePreferencesStore.setState({ preferences: { codexCustomInstructions: 'old' }, overrides: [], loaded: true });
    const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference').mockImplementation(() => {});
    render(<AdvancedSettingsSection />);
    await waitFor(() => expect(codexBox().value).toBe('old'));

    fireEvent.focus(codexBox());
    fireEvent.change(codexBox(), { target: { value: 'mine' } });
    act(() => {
      usePreferencesStore.setState({ preferences: { codexCustomInstructions: 'from device B' } });
    });
    expect(codexBox().value).toBe('mine');

    // Our debounced save goes out; the store then holds device B's later value.
    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith('codexCustomInstructions', 'mine'), { timeout: 2500 });
    fireEvent.blur(codexBox());
    expect(codexBox().value).toBe('from device B');
  });

  it('#13 a number box saves the finished value on blur, not each keystroke', async () => {
    const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference').mockImplementation(() => {});
    render(<AdvancedSettingsSection />);
    const box = await waitFor(() => document.getElementById('max-budget') as HTMLInputElement);

    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: '0' } });
    fireEvent.change(box, { target: { value: '0.5' } });
    expect(updateSpy).not.toHaveBeenCalled();

    fireEvent.blur(box);
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith('maxBudgetUsd', 0.5);
  });

  it('#13 emptying a number box clears it back to the default on Enter', async () => {
    usePreferencesStore.setState({ preferences: { maxTurns: 10 }, overrides: [], loaded: true });
    const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference').mockImplementation(() => {});
    render(<AdvancedSettingsSection />);
    const box = await waitFor(() => document.getElementById('max-turns') as HTMLInputElement);
    expect(box.value).toBe('10');

    box.focus();
    fireEvent.change(box, { target: { value: '' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(updateSpy).toHaveBeenCalledWith('maxTurns', undefined);
  });

  const commitBox = (box: HTMLInputElement, value: string) => {
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value } });
    fireEvent.blur(box);
  };

  it('verify2 #16 an out-of-range limit is not saved: the box reverts and shows the range', async () => {
    usePreferencesStore.setState({ preferences: { maxTurns: 10, maxThinkingTokens: 2048, maxBudgetUsd: 5 }, overrides: [], loaded: true });
    const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference').mockImplementation(() => {});
    render(<AdvancedSettingsSection />);
    const turns = await waitFor(() => document.getElementById('max-turns') as HTMLInputElement);
    const tokens = document.getElementById('max-thinking-tokens') as HTMLInputElement;
    const budget = document.getElementById('max-budget') as HTMLInputElement;

    for (const [box, value] of [[turns, '0'], [turns, '2.5'], [tokens, '100'], [budget, '999']] as const) {
      commitBox(box, value);
    }
    expect(updateSpy).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(turns.value).toBe('10');
    expect(tokens.value).toBe('2048');
    expect(budget.value).toBe('5');
    expect(screen.getByTestId('max-turns-error')).toHaveTextContent('1 ~ 100');
    expect(screen.getByTestId('max-thinking-tokens-error')).toHaveTextContent('1,024 ~ 128,000');
    expect(screen.getByTestId('max-budget-error')).toHaveTextContent('0.01 ~ 100');

    // A value in range saves and clears the error.
    commitBox(turns, '100');
    expect(updateSpy).toHaveBeenCalledWith('maxTurns', 100);
    expect(screen.queryByTestId('max-turns-error')).toBeNull();
  });

  it('verify2 #16 the range ends are saved', async () => {
    const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference').mockImplementation(() => {});
    render(<AdvancedSettingsSection />);
    const turns = await waitFor(() => document.getElementById('max-turns') as HTMLInputElement);
    commitBox(turns, '1');
    commitBox(document.getElementById('max-thinking-tokens') as HTMLInputElement, '1024');
    commitBox(document.getElementById('max-budget') as HTMLInputElement, '0.01');
    expect(updateSpy.mock.calls).toEqual([['maxTurns', 1], ['maxThinkingTokens', 1024], ['maxBudgetUsd', 0.01]]);
  });

  it('verify2 #16 a stored out-of-range value (older save) shows the range error', async () => {
    usePreferencesStore.setState({ preferences: { maxTurns: 0 }, overrides: [], loaded: true });
    render(<AdvancedSettingsSection />);
    await waitFor(() => expect(screen.getByTestId('max-turns-error')).toBeInTheDocument());
  });
});

describe('pollServerHealth end states (#10)', () => {
  const originalLocation = window.location;
  const reload = vi.fn();
  let buildStatus: string;
  let healthUp: boolean;

  beforeEach(() => {
    vi.useFakeTimers();
    reload.mockReset();
    vi.mocked(toast.success).mockReset();
    Object.defineProperty(window, 'location', { value: { ...originalLocation, reload }, writable: true, configurable: true });
    buildStatus = 'building';
    healthUp = true;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('/health')) {
        if (!healthUp) throw new TypeError('down');
        return new Response('ok', { status: 200 });
      }
      if (url.startsWith('/api/server/build-status')) {
        return new Response(JSON.stringify({ status: buildStatus }), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(globalThis.fetch).mockRestore();
    Object.defineProperty(window, 'location', { value: originalLocation, writable: true, configurable: true });
  });

  it('a restart the server failed to prepare ends the poll as failed, without a reload', async () => {
    const onFailed = vi.fn();
    const onTimedOut = vi.fn();
    pollServerHealth({ successMessage: 'done', onFailed, onTimedOut });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(onFailed).not.toHaveBeenCalled();

    buildStatus = 'failed';
    await vi.advanceTimersByTimeAsync(3_000);
    expect(onFailed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reload).not.toHaveBeenCalled();
    expect(onTimedOut).not.toHaveBeenCalled();
  });

  it('a build or staged install running on the live server is progress, not a timeout (Story BS-53)', async () => {
    const onTimedOut = vi.fn();
    pollServerHealth({ successMessage: 'done', onFailed: vi.fn(), onTimedOut });
    await vi.advanceTimersByTimeAsync(3_000 * 100); // five minutes of a healthy server building
    buildStatus = 'updating';
    await vi.advanceTimersByTimeAsync(3_000 * 20);
    expect(onTimedOut).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();

    buildStatus = 'idle';
    await vi.advanceTimersByTimeAsync(3_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('a fresh server that restarted between two polls reloads at once', async () => {
    pollServerHealth({ successMessage: 'done', onFailed: vi.fn(), onTimedOut: vi.fn() });
    buildStatus = 'idle';
    await vi.advanceTimersByTimeAsync(3_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('a timeout reports once and a late comeback still reloads', async () => {
    const onTimedOut = vi.fn();
    healthUp = false;
    pollServerHealth({ successMessage: 'done', onFailed: vi.fn(), onTimedOut });
    await vi.advanceTimersByTimeAsync(3_000 * 70);
    expect(onTimedOut).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();

    healthUp = true;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(toast.success).toHaveBeenCalledWith('done');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe('AdvancedSettingsSection — RU-13.2 v2 verify5 #18', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApiGet.mockResolvedValue({ isDevMode: false, isDebugMode: false, version: '1.0.0' });
    usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: true, updatePreference: realUpdatePreference });
    useSessionStore.setState({ currentProjectSlug: null });
  });

  // jsdom has no layout: the flex row must not shrink the count, and the hint takes the shrinking.
  it('both char counts (Claude prompt, Codex instructions) do not shrink or wrap; the hint does', async () => {
    render(<AdvancedSettingsSection />);
    await waitFor(() => expect(screen.getAllByText(/^\d+자$/)).toHaveLength(2));
    for (const count of screen.getAllByText(/^\d+자$/)) {
      expect(count).toHaveClass('shrink-0', 'whitespace-nowrap');
    }
    const hints = screen.getAllByText('프로젝트를 선택하면 해석된 시스템 프롬프트를 확인할 수 있습니다.');
    expect(hints).toHaveLength(2);
    for (const hint of hints) expect(hint).toHaveClass('min-w-0');
  });

  it('verify13 #24 described checkboxes align to their label\'s first line', async () => {
    render(<AdvancedSettingsSection />);
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /카드 등장 애니메이션/ })).toBeInTheDocument());
    for (const name of [/카드 등장 애니메이션/, /사고 과정 표시/, /자동 압축/, /채팅 세션/]) {
      const box = screen.getByRole('checkbox', { name });
      const row = box.closest('label')!;
      expect(row).toHaveClass('items-start');
      expect(row).not.toHaveClass('items-center');
      expect(box).toHaveClass('mt-1');
    }
  });
});
