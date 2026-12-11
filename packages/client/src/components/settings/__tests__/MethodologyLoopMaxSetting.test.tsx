/**
 * MethodologyLoopMaxSetting Tests — the loop iteration cap editor.
 *
 * The settings API and the socket feed are mocked at their module seams; the
 * PATCH payload is the contract (`<m>LoopMax`: number = set, null = back to the
 * default), keyed by the methodology the field was mounted for.
 */

import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MethodologyLoopMaxSetting } from '../MethodologyLoopMaxSetting';

const mockGetSettings = vi.fn();
const mockUpdateSettings = vi.fn();
vi.mock('../../../services/api/projects', () => ({
  projectsApi: {
    getSettings: (...args: unknown[]) => mockGetSettings(...args),
    updateSettings: (...args: unknown[]) => mockUpdateSettings(...args),
  },
}));

vi.mock('../../../services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

describe('MethodologyLoopMaxSetting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the default cap when the project sets none, with no reset button', async () => {
    mockGetSettings.mockResolvedValue({});
    render(<MethodologyLoopMaxSetting projectSlug="test-slug" settingKey="grovespecLoopMax" />);

    expect(await screen.findByTestId('loop-max-input')).toHaveValue(100);
    expect(screen.getByTestId('loop-max-save')).toBeDisabled();
    expect(screen.queryByTestId('loop-max-reset')).not.toBeInTheDocument();
  });

  it('saves a new cap as the project override', async () => {
    mockGetSettings.mockResolvedValue({});
    mockUpdateSettings.mockResolvedValue({ grovespecLoopMax: 40 });
    render(<MethodologyLoopMaxSetting projectSlug="test-slug" settingKey="grovespecLoopMax" />);

    fireEvent.change(await screen.findByTestId('loop-max-input'), {
      target: { value: '40' },
    });
    fireEvent.click(screen.getByTestId('loop-max-save'));

    await waitFor(() =>
      expect(mockUpdateSettings).toHaveBeenCalledWith('test-slug', { grovespecLoopMax: 40 }),
    );
    expect(await screen.findByTestId('loop-max-reset')).toBeInTheDocument();
  });

  it('refuses an out-of-range value without calling the API', async () => {
    mockGetSettings.mockResolvedValue({});
    render(<MethodologyLoopMaxSetting projectSlug="test-slug" settingKey="grovespecLoopMax" />);

    fireEvent.change(await screen.findByTestId('loop-max-input'), {
      target: { value: '0' },
    });

    expect(screen.getByTestId('loop-max-error')).toBeInTheDocument();
    expect(screen.getByTestId('loop-max-save')).toBeDisabled();
    expect(mockUpdateSettings).not.toHaveBeenCalled();
  });

  it('reset clears the override back to the default', async () => {
    mockGetSettings.mockResolvedValue({ grovespecLoopMax: 30 });
    mockUpdateSettings.mockResolvedValue({});
    render(<MethodologyLoopMaxSetting projectSlug="test-slug" settingKey="grovespecLoopMax" />);

    expect(await screen.findByTestId('loop-max-input')).toHaveValue(30);
    fireEvent.click(screen.getByTestId('loop-max-reset'));

    await waitFor(() =>
      expect(mockUpdateSettings).toHaveBeenCalledWith('test-slug', { grovespecLoopMax: null }),
    );
    await waitFor(() => expect(screen.getByTestId('loop-max-input')).toHaveValue(100));
  });

  it('reads and writes its own methodology key only', async () => {
    mockGetSettings.mockResolvedValue({ grovespecLoopMax: 30 });
    mockUpdateSettings.mockResolvedValue({ grovespecLoopMax: 30, bmadLoopMax: 12 });
    render(<MethodologyLoopMaxSetting projectSlug="test-slug" settingKey="bmadLoopMax" />);

    const input = await screen.findByTestId('loop-max-input');
    expect(input).toHaveValue(100);
    fireEvent.change(input, { target: { value: '12' } });
    fireEvent.click(screen.getByTestId('loop-max-save'));

    await waitFor(() =>
      expect(mockUpdateSettings).toHaveBeenCalledWith('test-slug', { bmadLoopMax: 12 }),
    );
  });
});
