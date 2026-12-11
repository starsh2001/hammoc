/**
 * ClaudeGlobalSettingsSection — Default Effort Dropdown Tests
 * Story 26.3: Default Effort Settings dropdown (moved from AdvancedSettingsSection,
 * then to the Claude subpage of the Global Settings submenu)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ClaudeGlobalSettingsSection } from '../ClaudeGlobalSettingsSection';
import { usePreferencesStore } from '../../../stores/preferencesStore';

// Mock sonner
vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

// Mock useTheme hook
vi.mock('../../../hooks/useTheme', () => ({
  useTheme: () => ({ theme: 'dark', setTheme: vi.fn() }),
}));

// Mock ModelSelector export
vi.mock('../../ModelSelector', () => {
  const MODEL_GROUPS = [{ label: 'Default', models: [{ value: 'claude-sonnet-4-20250514', label: 'Claude Sonnet 4' }] }];
  return {
    MODEL_GROUPS,
    // The default-model dropdown renders through the credit-only visibility gate; the mocked
    // group has no credit-only models, so the real function would pass it through unchanged.
    getVisibleModelGroups: () => MODEL_GROUPS,
    // The gate is plan-aware (Fable 5 is credit-billed on Pro / Team Standard); these
    // effort-dropdown tests don't exercise billing, so report a plan-included tier.
    useActiveSubscriptionTier: () => 'max',
  };
});

describe('ClaudeGlobalSettingsSection — Default Effort Dropdown', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePreferencesStore.setState({
      preferences: {
        theme: 'dark',
        defaultModel: '',
        permissionMode: 'default',
        chatTimeoutMs: 300000,
      },
      overrides: [],
      loaded: true,
    });
  });

  it('renders dropdown with SDK default and 5 effort options', () => {
    render(<MemoryRouter><ClaudeGlobalSettingsSection /></MemoryRouter>);

    const select = screen.getByLabelText('Claude 기본 사고 수준');
    expect(select).toBeInTheDocument();

    const options = select.querySelectorAll('option');
    expect(options).toHaveLength(6); // SDK default + 5 effort levels (Low/Medium/High/XHigh/Max)
    expect(options[0]).toHaveTextContent('모델 기본값');
    expect(options[1]).toHaveTextContent('Low');
    expect(options[2]).toHaveTextContent('Medium');
    expect(options[3]).toHaveTextContent('High');
    expect(options[4]).toHaveTextContent('XHigh');
    expect(options[5]).toHaveTextContent('Max');
  });

  it('selecting "High" calls updatePreference with "high"', () => {
    const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
    render(<MemoryRouter><ClaudeGlobalSettingsSection /></MemoryRouter>);

    const select = screen.getByLabelText('Claude 기본 사고 수준');
    fireEvent.change(select, { target: { value: 'high' } });

    expect(updateSpy).toHaveBeenCalledWith('defaultEffort', 'high');
  });

  it('selecting SDK default (empty value) calls updatePreference with undefined', () => {
    usePreferencesStore.setState({
      preferences: {
        theme: 'dark',
        defaultModel: '',
        permissionMode: 'default',
        chatTimeoutMs: 300000,
        defaultEffort: 'high',
      },
      overrides: [],
      loaded: true,
    });

    const updateSpy = vi.spyOn(usePreferencesStore.getState(), 'updatePreference');
    render(<MemoryRouter><ClaudeGlobalSettingsSection /></MemoryRouter>);

    const select = screen.getByLabelText('Claude 기본 사고 수준');
    fireEvent.change(select, { target: { value: '' } });

    expect(updateSpy).toHaveBeenCalledWith('defaultEffort', undefined);
  });

  it('dropdown reflects current preferences.defaultEffort value', () => {
    usePreferencesStore.setState({
      preferences: {
        theme: 'dark',
        defaultModel: '',
        permissionMode: 'default',
        chatTimeoutMs: 300000,
        defaultEffort: 'medium',
      },
      overrides: [],
      loaded: true,
    });

    render(<MemoryRouter><ClaudeGlobalSettingsSection /></MemoryRouter>);

    const select = screen.getByLabelText('Claude 기본 사고 수준') as HTMLSelectElement;
    expect(select.value).toBe('medium');
  });
});
