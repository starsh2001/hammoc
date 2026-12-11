/**
 * Settings › Script Runner (2026-10-09) — the runner's behavior switches
 * (Story 59.2 retired the reply-wait one; `runnerUserSpawn` remains). The
 * store's own server sync is pinned elsewhere. Assertions ride data-testids,
 * not locale text.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { toast } from 'sonner';
import { RunnerSettingsSection } from '../RunnerSettingsSection';
import { usePreferencesStore } from '../../../stores/preferencesStore';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

describe('RunnerSettingsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePreferencesStore.setState({ preferences: {} });
  });

  it('the retired reply-wait switch is gone (Story 59.2)', () => {
    render(<RunnerSettingsSection />);
    expect(screen.queryByTestId('runner-reply-wait-run')).toBeNull();
    expect(screen.queryByTestId('runner-reply-wait-conversation')).toBeNull();
  });

  // runnerUserSpawn — what a run a person starts from a runner's conversation becomes.
  it('an absent spawn setting reads as "child of that run" (the default)', () => {
    render(<RunnerSettingsSection />);
    expect(screen.getByTestId('runner-user-spawn-child')).toBeChecked();
    expect(screen.getByTestId('runner-user-spawn-separate')).not.toBeChecked();
  });

  it('choosing "separate run" stores runnerUserSpawn alone and says it saved; choosing the current one does nothing', () => {
    render(<RunnerSettingsSection />);
    fireEvent.click(screen.getByTestId('runner-user-spawn-child'));
    expect(toast.success).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('runner-user-spawn-separate'));
    expect(usePreferencesStore.getState().preferences.runnerUserSpawn).toBe('separate');
    expect(screen.getByTestId('runner-user-spawn-separate')).toBeChecked();
    expect(toast.success).toHaveBeenCalledTimes(1);
  });
});
