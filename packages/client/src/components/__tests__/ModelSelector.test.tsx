/**
 * ModelSelector Tests (Story 26.2)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, screen } from '@testing-library/react';
import { ModelSelector } from '../ModelSelector';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { useAccountStore } from '../../stores/accountStore';
import { useChatStore } from '../../stores/chatStore';

// Mock react-i18next
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (rawKey: string, params?: Record<string, string>) => {
      // Shared label helpers name the namespace (`chat:model.*`).
      const key = rawKey.replace(/^chat:/, '');
      if (key === 'effort.tooltip' && params) return `${params.model} · ${params.effort}`;
      if (key === 'effort.label') return 'Effort';
      if (key === 'effort.tooltipFull.low') return 'Low';
      if (key === 'effort.tooltipFull.medium') return 'Medium';
      if (key === 'effort.tooltipFull.high') return 'High';
      if (key === 'effort.tooltipFull.xhigh') return 'XHigh';
      if (key === 'effort.tooltipFull.max') return 'Max';
      if (key === 'effort.low') return 'Lo';
      if (key === 'effort.medium') return 'Med';
      if (key === 'effort.high') return 'Hi';
      if (key === 'effort.max') return 'Max';
      if (key === 'effort.default') return 'Default';
      if (key === 'effort.maxOpusOnly') return 'Max is available for Opus 4.6 only';
      if (key === 'effort.maxSubscriberOnly') return 'Max is not available for Claude.ai subscribers';
      if (key === 'effort.maxUnavailable') return 'Max N/A';
      if (key === 'effort.selectorAria' && params) return `Thinking effort: ${params.level}`;
      if (key === 'effort.groupAria') return 'Effort';
      if (key === 'model.selectorAria' && params) return `Model: ${params.label}`;
      if (key === 'model.selectAria') return 'Select model';
      if (key === 'model.defaultLabel') return 'Default';
      if (key === 'model.oneMContext') return '1M context';
      if (key === 'model.oneMIncludedMax') return 'Included with Max';
      if (key === 'model.oneMCreditsWarning') return 'Requires usage credits';
      if (key === 'model.oneMAria') return 'Toggle 1M context window';
      if (key === 'model.creditBadge') return 'Credit';
      if (key === 'model.latestHaiku') return 'Latest Haiku (translated) · Sonnet in Plan mode';
      if (key === 'model.mythosClass') return 'Mythos-class';
      return key;
    },
  }),
}));

describe('ModelSelector', () => {
  const defaultProps = {
    model: '',
    onModelChange: vi.fn(),
    activeModel: null as string | null,
  };

  describe('trigger button two-line label (family + version)', () => {
    const buttonText = () => screen.getByRole('button', { name: /Model/i }).textContent;

    it('shows family and version digits for a concrete model', () => {
      render(<ModelSelector {...defaultProps} model="claude-opus-4-6" />);
      expect(buttonText()).toBe('Opus4.6');
    });

    it('shows a single-digit generation for Claude 5 models', () => {
      render(<ModelSelector {...defaultProps} model="claude-fable-5-1" />);
      expect(buttonText()).toBe('Fable5.1');
    });

    it('shows family only for a bare alias (version unknown until concrete)', () => {
      render(<ModelSelector {...defaultProps} model="opus" activeModel="claude-sonnet-4-6" />);
      // Must NOT borrow the stale activeModel's version from a different family
      expect(buttonText()).toBe('Opus');
    });

    it('derives the version from activeModel when selection is Default', () => {
      render(<ModelSelector {...defaultProps} model="" activeModel="claude-sonnet-4-5-20250929" />);
      expect(buttonText()).toBe('Sonnet4.5');
    });

    it('parses version digits from an unknown/future model id', () => {
      render(<ModelSelector {...defaultProps} model="claude-opus-4-9" />);
      expect(buttonText()).toBe('Opus4.9');
    });
  });

  describe('effort intensity bar', () => {
    it('renders 3 effort bars when dropdown is open and Max is unavailable', () => {
      const onEffortChange = vi.fn();
      render(
        <ModelSelector {...defaultProps} activeModel="claude-sonnet-4-5-20250929" effort={undefined} onEffortChange={onEffortChange} />
      );

      // Open dropdown
      fireEvent.click(screen.getByRole('button', { name: /Model/i }));

      // Check 3 radio buttons are rendered (Low, Med, High)
      const radios = screen.getAllByRole('radio');
      expect(radios).toHaveLength(3);
    });

    // RU-03.3 v2 verify14 #33: before the engine reports a model (new conversation, or an old one
    // just reopened) a Default-model conversation judged the bars on an empty model — three bars
    // and "Default (High)", though the pinned engine's own default is a Claude 5 model that takes
    // all five and runs at Medium when no effort is sent.
    it('#33 judges an unknown Default model as the engine default: 5 bars, "Default (Medium)"', () => {
      render(
        <ModelSelector {...defaultProps} effort={undefined} onEffortChange={vi.fn()} />
      );

      const trigger = screen.getByRole('button', { name: /Model/i });
      expect(trigger).toHaveAttribute('title', 'Default · Default (Medium)');
      fireEvent.click(trigger);
      expect(screen.getAllByRole('radio')).toHaveLength(5);
      // The floor is for capability checks only — the trigger still shows the bare icon.
      expect(trigger.textContent).toBe('');
    });

    // RU-01.2.1 v2 #58: with no effort sent the server runs the Hammoc default effort (project →
    // global, BS-46) — the hint named only the engine's own default, so with a Low default it said
    // "Default (Medium)" while the turn ran Low.
    it('#58 "Default" names the Hammoc default effort when one is set (project override first)', () => {
      const prefs = usePreferencesStore.getState().preferences;
      usePreferencesStore.setState({ preferences: { ...prefs, defaultEffort: 'low' } });
      try {
        const { unmount } = render(<ModelSelector {...defaultProps} effort={undefined} onEffortChange={vi.fn()} />);
        expect(screen.getByRole('button', { name: /Model/i })).toHaveAttribute('title', 'Default · Default (Low)');
        unmount();
        useChatStore.setState({ projectSettings: { effortOverride: 'high' } as never });
        render(<ModelSelector {...defaultProps} effort={undefined} onEffortChange={vi.fn()} />);
        expect(screen.getByRole('button', { name: /Model/i })).toHaveAttribute('title', 'Default · Default (High)');
      } finally {
        usePreferencesStore.setState({ preferences: prefs });
        useChatStore.setState({ projectSettings: null });
      }
    });

    it('#58 a Hammoc default the model cannot take is shown as the server clamps it (High)', () => {
      const prefs = usePreferencesStore.getState().preferences;
      usePreferencesStore.setState({ preferences: { ...prefs, defaultEffort: 'max' } });
      try {
        render(<ModelSelector {...defaultProps} activeModel="claude-sonnet-4-5" effort={undefined} onEffortChange={vi.fn()} />);
        expect(screen.getByRole('button', { name: /Model/i })).toHaveAttribute('title', 'Default · Default (High)');
      } finally {
        usePreferencesStore.setState({ preferences: prefs });
      }
    });

    it('#33 an engine default the server named (no XHigh / Max) sets the bars', () => {
      render(
        <ModelSelector {...defaultProps} activeModel="claude-sonnet-4-5" effort={undefined} onEffortChange={vi.fn()} />
      );

      const trigger = screen.getByRole('button', { name: /Model/i });
      expect(trigger).toHaveAttribute('title', 'Default · Default (High)');
      fireEvent.click(trigger);
      expect(screen.getAllByRole('radio')).toHaveLength(3);
    });

    it('renders 4 effort bars when model is Opus 4.6', () => {
      const onEffortChange = vi.fn();
      render(
        <ModelSelector
          {...defaultProps}
          activeModel="claude-opus-4-6"
          effort={undefined}
          onEffortChange={onEffortChange}
        />
      );

      fireEvent.click(screen.getByRole('button', { name: /Model/i }));
      const radios = screen.getAllByRole('radio');
      expect(radios).toHaveLength(4);
    });

    it('renders 5 effort bars when model is Sonnet 5 (xhigh + max, unlike Sonnet 4.6)', () => {
      const onEffortChange = vi.fn();
      render(
        <ModelSelector
          {...defaultProps}
          model="claude-sonnet-5"
          effort={undefined}
          onEffortChange={onEffortChange}
        />
      );

      fireEvent.click(screen.getByRole('button', { name: /Model/i }));
      const radios = screen.getAllByRole('radio');
      expect(radios).toHaveLength(5);
    });

    it('renders 5 effort bars when model is Opus 5 (xhigh + max)', () => {
      const onEffortChange = vi.fn();
      render(
        <ModelSelector
          {...defaultProps}
          model="claude-opus-5"
          effort={undefined}
          onEffortChange={onEffortChange}
        />
      );

      fireEvent.click(screen.getByRole('button', { name: /Model/i }));
      const radios = screen.getAllByRole('radio');
      expect(radios).toHaveLength(5);
    });

    it('renders 5 effort bars for Haiku 5.5 and the `haiku` alias (the 0.3.310 engine resolves it to Haiku 5.5), three for Haiku 4.5', () => {
      const onEffortChange = vi.fn();
      for (const [model, bars] of [['claude-haiku-5-5', 5], ['haiku', 5], ['claude-haiku-4-5-20251001', 3]] as const) {
        const { unmount } = render(
          <ModelSelector {...defaultProps} model={model} effort={undefined} onEffortChange={onEffortChange} />
        );
        fireEvent.click(screen.getByRole('button', { name: /Model/i }));
        expect(screen.getAllByRole('radio'), model).toHaveLength(bars);
        unmount();
      }
    });

    it('does not render effort bars when onEffortChange is not provided', () => {
      render(<ModelSelector {...defaultProps} />);

      fireEvent.click(screen.getByRole('button', { name: /Model/i }));

      expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    });

    it('calls onEffortChange with effort level on click', () => {
      const onEffortChange = vi.fn();
      render(
        <ModelSelector {...defaultProps} effort={undefined} onEffortChange={onEffortChange} />
      );

      fireEvent.click(screen.getByRole('button', { name: /Model/i }));

      // Click the third bar (high)
      const radios = screen.getAllByRole('radio');
      fireEvent.click(radios[2]);

      expect(onEffortChange).toHaveBeenCalledWith('high');
    });

    it('calls onEffortChange with undefined when clicking already-selected effort (toggle off)', () => {
      const onEffortChange = vi.fn();
      render(
        <ModelSelector {...defaultProps} effort="high" onEffortChange={onEffortChange} />
      );

      fireEvent.click(screen.getByRole('button', { name: /Model/i }));

      // Click the third bar (high) which is already selected
      const radios = screen.getAllByRole('radio');
      fireEvent.click(radios[2]);

      expect(onEffortChange).toHaveBeenCalledWith(undefined);
    });

    it('keeps dropdown open after effort bar click', () => {
      const onEffortChange = vi.fn();
      render(
        <ModelSelector {...defaultProps} effort={undefined} onEffortChange={onEffortChange} />
      );

      fireEvent.click(screen.getByRole('button', { name: /Model/i }));
      const radios = screen.getAllByRole('radio');
      fireEvent.click(radios[1]); // click Medium

      // Dropdown should still be open (model list should still be visible)
      expect(screen.getByRole('listbox')).toBeInTheDocument();
    });

  });

  // An unknown model is judged as the engine's own default (RU-03.3 v2 verify14 #33), which takes
  // every level: a saved Max / XHigh stays selectable and selected until a model that refuses it
  // is actually named — then it clears.
  describe('effort preservation when model is unknown', () => {
    it('does not auto-clear Max while model and activeModel are both unknown', () => {
      const onEffortChange = vi.fn();
      render(
        <ModelSelector
          {...defaultProps}
          effort="max"
          onEffortChange={onEffortChange}
        />
      );
      expect(onEffortChange).not.toHaveBeenCalled();
    });

    it('#33 keeps a saved XHigh selected and shown while the model is unknown', () => {
      const onEffortChange = vi.fn();
      render(
        <ModelSelector {...defaultProps} effort="xhigh" onEffortChange={onEffortChange} />
      );
      expect(onEffortChange).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: /Model/i }));
      expect(screen.getByRole('radio', { checked: true })).toHaveAttribute('title', 'XHigh');
    });

    it('clears unsupported effort once activeModel becomes known', () => {
      const onEffortChange = vi.fn();
      const { rerender } = render(
        <ModelSelector
          {...defaultProps}
          effort="max"
          onEffortChange={onEffortChange}
        />
      );
      expect(onEffortChange).not.toHaveBeenCalled();

      rerender(
        <ModelSelector
          {...defaultProps}
          activeModel="claude-haiku-4-5-20251001"
          effort="max"
          onEffortChange={onEffortChange}
        />
      );
      expect(onEffortChange).toHaveBeenCalledWith(undefined);
    });

    it('keeps Max selected when activeModel reports Opus 4.7', () => {
      const onEffortChange = vi.fn();
      const { rerender } = render(
        <ModelSelector
          {...defaultProps}
          effort="max"
          onEffortChange={onEffortChange}
        />
      );
      rerender(
        <ModelSelector
          {...defaultProps}
          activeModel="claude-opus-4-7"
          effort="max"
          onEffortChange={onEffortChange}
        />
      );
      expect(onEffortChange).not.toHaveBeenCalled();
    });

    it('keeps XHigh selected when activeModel reports Opus 4.8', () => {
      const onEffortChange = vi.fn();
      const { rerender } = render(
        <ModelSelector
          {...defaultProps}
          effort="xhigh"
          onEffortChange={onEffortChange}
        />
      );
      rerender(
        <ModelSelector
          {...defaultProps}
          activeModel="claude-opus-4-8"
          effort="xhigh"
          onEffortChange={onEffortChange}
        />
      );
      expect(onEffortChange).not.toHaveBeenCalled();
    });
  });

  describe('tooltip', () => {
    it('shows model + effort in tooltip when effort is selected', () => {
      render(
        <ModelSelector
          {...defaultProps}
          effort="high"
          onEffortChange={vi.fn()}
        />
      );

      const triggerButton = screen.getByRole('button', { name: /Model/i });
      expect(triggerButton).toHaveAttribute('title', 'Default · High');
    });

    it('shows model + default effort label in tooltip when effort is undefined', () => {
      render(
        <ModelSelector
          {...defaultProps}
          effort={undefined}
          onEffortChange={vi.fn()}
        />
      );

      // An unknown Default model reads as the engine default (Claude 5 — Medium) — #33.
      const triggerButton = screen.getByRole('button', { name: /Model/i });
      expect(triggerButton).toHaveAttribute('title', 'Default · Default (Medium)');
    });

    // Supporting XHigh is not the same as defaulting to it. Measured on the 0.3.322 engine
    // (the effort each turn ran at with none sent): only Opus 4.7 defaults to XHigh; Opus 5.5,
    // Sonnet 5.5, Haiku 5.5 and Fable 5.2 start at Medium; the rest at High. Opus 5.6 and
    // Sonnet 5.6 (0.3.357 engine) start at Medium too. The hint must say what actually
    // happens when no effort is sent.
    it.each([
      ['claude-opus-4-7', 'Default (XHigh)'],
      ['claude-opus-4-8', 'Default (High)'],
      ['claude-fable-5', 'Default (High)'],
      ['claude-fable-5-1', 'Default (High)'],
      ['claude-fable-5-2', 'Default (Medium)'],
      ['claude-opus-5-6', 'Default (Medium)'],
      ['claude-opus-5-5', 'Default (Medium)'],
      ['claude-opus-5', 'Default (High)'],
      ['claude-sonnet-5-6', 'Default (Medium)'],
      ['claude-sonnet-5-5', 'Default (Medium)'],
      ['claude-sonnet-5', 'Default (High)'],
      ['claude-sonnet-4-6', 'Default (High)'],
      ['claude-haiku-5-5', 'Default (Medium)'],
      // The pinned 0.3.357 binary maps the bare aliases to the latest generation
      // (opus -> claude-opus-5-6, sonnet -> claude-sonnet-5-6, haiku -> claude-haiku-5-5,
      // fable -> claude-fable-5-2), so they inherit those defaults.
      ['opus', 'Default (Medium)'],
      ['sonnet', 'Default (Medium)'],
      ['haiku', 'Default (Medium)'],
      ['fable', 'Default (Medium)'],
    ])('reports the engine default for %s as %s', (model, expected) => {
      render(<ModelSelector {...defaultProps} model={model} effort={undefined} onEffortChange={vi.fn()} />);
      const triggerButton = screen.getByRole('button', { name: /Model/i });
      expect(triggerButton.getAttribute('title')).toContain(expected);
    });
  });

  describe('1M context toggle', () => {
    const renderOpen = (model: string, onModelChange = vi.fn()) => {
      render(<ModelSelector model={model} onModelChange={onModelChange} activeModel={null} />);
      fireEvent.click(screen.getByRole('button', { name: /Model/i }));
      return onModelChange;
    };

    it('is hidden for the Default selection', () => {
      renderOpen('');
      expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    });

    it('is hidden for non-1M models (Haiku)', () => {
      renderOpen('claude-haiku-4-5-20251001');
      expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    });

    it('is ON and locked for Opus (auto-1M, free on Max)', () => {
      const onModelChange = renderOpen('claude-opus-4-8');
      const sw = screen.getByRole('switch');
      expect(sw).toHaveAttribute('aria-checked', 'true');
      expect(sw).toBeDisabled();
      expect(screen.getByText('Included with Max')).toBeInTheDocument();
      fireEvent.click(sw);
      expect(onModelChange).not.toHaveBeenCalled(); // locked → no-op
    });

    it('is ON and locked for Opus 5 (auto-1M, free on Max)', () => {
      const onModelChange = renderOpen('claude-opus-5');
      const sw = screen.getByRole('switch');
      expect(sw).toHaveAttribute('aria-checked', 'true');
      expect(sw).toBeDisabled();
      expect(screen.getByText('Included with Max')).toBeInTheDocument();
      fireEvent.click(sw);
      expect(onModelChange).not.toHaveBeenCalled(); // locked → no-op
    });

    // The pinned engine binary maps `sonnet` to claude-sonnet-5-6, whose 1M is
    // subscription-included — so the alias auto-upgrades like the named id instead of
    // quietly running at 200K with a "requires usage credits" hint that no longer applies.
    it('is ON and locked for the bare Sonnet alias (resolves to Sonnet 5.6)', () => {
      const onModelChange = renderOpen('sonnet');
      const sw = screen.getByRole('switch');
      expect(sw).toHaveAttribute('aria-checked', 'true');
      expect(sw).toBeDisabled();
      expect(screen.getByText('Included with Max')).toBeInTheDocument();
      fireEvent.click(sw);
      expect(onModelChange).not.toHaveBeenCalled();
    });

    it('defaults OFF and editable for Sonnet 4.6; opting in appends [1m]', () => {
      const onModelChange = renderOpen('claude-sonnet-4-6');
      const sw = screen.getByRole('switch');
      expect(sw).toHaveAttribute('aria-checked', 'false');
      expect(sw).not.toBeDisabled();
      expect(screen.getByText('Requires usage credits')).toBeInTheDocument();
      fireEvent.click(sw);
      expect(onModelChange).toHaveBeenCalledWith('claude-sonnet-4-6[1m]');
    });

    it('shows ON for an opted-in Sonnet; toggling off strips [1m]', () => {
      const onModelChange = renderOpen('claude-sonnet-4-6[1m]');
      const sw = screen.getByRole('switch');
      expect(sw).toHaveAttribute('aria-checked', 'true');
      fireEvent.click(sw);
      expect(onModelChange).toHaveBeenCalledWith('claude-sonnet-4-6');
    });

    it('is ON and locked for Sonnet 5 (auto-1M, subscription-included like Opus)', () => {
      const onModelChange = renderOpen('claude-sonnet-5');
      const sw = screen.getByRole('switch');
      expect(sw).toHaveAttribute('aria-checked', 'true');
      expect(sw).toBeDisabled();
      expect(screen.getByText('Included with Max')).toBeInTheDocument();
      fireEvent.click(sw);
      expect(onModelChange).not.toHaveBeenCalled(); // locked → no-op
    });

    // Sonnet 5.5 has no dedicated policy entry — it must inherit auto-1M through
    // the claude-sonnet-5- prefix rule, like Opus 5.5 does on the Opus side.
    it('is ON and locked for Sonnet 5.5 (auto-1M via the prefix rule)', () => {
      const onModelChange = renderOpen('claude-sonnet-5-5');
      const sw = screen.getByRole('switch');
      expect(sw).toHaveAttribute('aria-checked', 'true');
      expect(sw).toBeDisabled();
      expect(screen.getByText('Included with Max')).toBeInTheDocument();
      fireEvent.click(sw);
      expect(onModelChange).not.toHaveBeenCalled(); // locked → no-op
    });

    // RU-01.1.2 v2 #14: the engine runs the `haiku` alias as Sonnet in Plan mode — the
    // selector says so, in the reader's language.
    it('describes the Haiku alias as Sonnet in Plan mode, translated', () => {
      render(<ModelSelector model="" onModelChange={vi.fn()} activeModel={null} />);
      fireEvent.click(screen.getByRole('button', { name: /Model/i }));
      const haiku = screen.getAllByRole('option').find((o) => o.textContent?.startsWith('Haiku') && !/^Haiku \d/.test(o.textContent));
      expect(haiku?.textContent).toContain('Latest Haiku (translated) · Sonnet in Plan mode');
    });

    it('normalizes [1m] for the button label and selected-row checkmark', () => {
      render(<ModelSelector model="claude-sonnet-4-6[1m]" onModelChange={vi.fn()} activeModel={null} />);
      // Trigger aria-label uses the bare display name, not the raw `[1m]` value
      expect(screen.getByRole('button', { name: /Model: Sonnet 4\.6/i })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /Model/i }));
      // The Sonnet 4.6 option is marked selected despite the `[1m]` suffix
      const option = screen.getByRole('option', { name: /Sonnet 4\.6/i });
      expect(option).toHaveAttribute('aria-selected', 'true');
    });
  });

  // Fable 5 billing depends on the plan: included on Max / Team Premium, usage-credit
  // access on Pro / Team Standard (since 2026-07-20). Mythos 5 is never listed at all
  // (Project Glasswing is invitation-only — unusable even with credits).
  describe('plan-gated credit billing (Fable 5 × subscription tier)', () => {
    /** Tier via the stored-account list (a login performed inside Hammoc). */
    const setTier = (tier: string | null) =>
      useAccountStore.setState({
        accounts: tier === null ? [] : [{ key: 'a@example.com', email: 'a@example.com', tier, active: true, lastUsedAt: 0 }],
        activeKey: tier === null ? null : 'a@example.com',
        isLoading: false,
        pendingKey: null,
        info: null,
      });

    /** Tier via the live credential only — what a terminal `claude login` looks like. */
    const setTierFromCredentialOnly = (tier: string) =>
      useAccountStore.setState({
        accounts: [],
        activeKey: null,
        isLoading: false,
        pendingKey: null,
        info: { email: 'a@example.com', subscriptionType: tier, apiProvider: 'firstParty' },
      });

    beforeEach(() => {
      usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: true });
      useChatStore.setState({ subscriptionRateLimit: null });
      setTier('max');
    });

    const renderOpen = (model = '') => {
      render(<ModelSelector model={model} onModelChange={vi.fn()} activeModel={null} />);
      fireEvent.click(screen.getByRole('button', { name: /Model/i }));
    };

    it('on Max: all three Fable models are listed with no Credit badge and no amber label (plan-included)', () => {
      renderOpen();
      expect(screen.getAllByRole('option', { name: /Fable 5/i })).toHaveLength(3);
      expect(screen.getByText('Mythos-class')).toBeInTheDocument();
      expect(screen.queryByText('Credit')).not.toBeInTheDocument();
      expect(screen.getByText('Fable 5.2').className).not.toContain('text-amber-700');
      expect(screen.getByText('Fable 5.1').className).not.toContain('text-amber-700');
      expect(screen.getByText('Fable 5').className).not.toContain('text-amber-700');
    });

    it('on Max with Fable\'s weekly allowance spent: the Credit badge appears (further use costs credits)', () => {
      useChatStore.setState({
        subscriptionRateLimit: { scopedWeekly: [{ modelName: 'Fable', utilization: 1, reset: null }] },
      });
      renderOpen();
      // Still listed — a model must not vanish mid-week just because a quota flipped …
      expect(screen.getAllByRole('option', { name: /Fable 5/i })).toHaveLength(3);
      // … but the cost signal must now be honest, on every model sharing the Fable cap.
      expect(screen.getAllByText('Credit')).toHaveLength(3);
      expect(screen.getByText('Fable 5.2').className).toContain('text-amber-700');
      expect(screen.getByText('Fable 5.1').className).toContain('text-amber-700');
      expect(screen.getByText('Fable 5').className).toContain('text-amber-700');
    });

    it('on Max with the allowance only partly used: no badge yet', () => {
      useChatStore.setState({
        subscriptionRateLimit: { scopedWeekly: [{ modelName: 'Fable', utilization: 0.8, reset: null }] },
      });
      renderOpen();
      expect(screen.queryByText('Credit')).not.toBeInTheDocument();
    });

    it('an exhausted cap for a non-plan-gated model does not badge it (overall limits are not per-model)', () => {
      useChatStore.setState({
        subscriptionRateLimit: { scopedWeekly: [{ modelName: 'Opus', utilization: 1, reset: null }] },
      });
      renderOpen();
      expect(screen.queryByText('Credit')).not.toBeInTheDocument();
    });

    it('on Pro: Fable 5 is hidden while the credit-only gate is off', () => {
      setTier('pro');
      renderOpen();
      expect(screen.queryByRole('option', { name: /Fable 5/i })).not.toBeInTheDocument();
      expect(screen.queryByText('Mythos-class')).not.toBeInTheDocument();
    });

    it('on Pro with the gate ON: all three Fable models appear with a Credit badge and amber label', () => {
      setTier('pro');
      usePreferencesStore.setState({ preferences: { allowCreditOnlyModels: true }, overrides: [], loaded: true });
      renderOpen();
      expect(screen.getAllByRole('option', { name: /Fable 5/i })).toHaveLength(3);
      expect(screen.getAllByText('Credit')).toHaveLength(3);
      expect(screen.getByText('Fable 5.2').className).toContain('text-amber-700');
      expect(screen.getByText('Fable 5.1').className).toContain('text-amber-700');
      expect(screen.getByText('Fable 5').className).toContain('text-amber-700');
    });

    it('unknown tier fails closed — Fable 5 is treated as credit-billed, not silently free', () => {
      setTier(null);
      renderOpen();
      expect(screen.queryByRole('option', { name: /Fable 5/i })).not.toBeInTheDocument();
    });

    // Regression: sourcing the tier from the stored-account list alone hid Fable 5 on a Max
    // plan for anyone who authenticated with `claude login` in a terminal — that list stays
    // empty until a login runs inside Hammoc, and an unknown tier fails closed.
    it('reads the tier from the live credential when no account was captured by Hammoc', () => {
      setTierFromCredentialOnly('max');
      renderOpen();
      expect(screen.getAllByRole('option', { name: /Fable 5/i })).toHaveLength(3);
      expect(screen.queryByText('Credit')).not.toBeInTheDocument();
    });

    it('still gates on Pro when the tier comes from the live credential', () => {
      setTierFromCredentialOnly('pro');
      renderOpen();
      expect(screen.queryByRole('option', { name: /Fable 5/i })).not.toBeInTheDocument();
    });

    it('never lists Mythos 5 on any tier or gate state — invitation-only, unusable with credits', () => {
      usePreferencesStore.setState({ preferences: { allowCreditOnlyModels: true }, overrides: [], loaded: true });
      renderOpen();
      expect(screen.queryByRole('option', { name: /Mythos 5/i })).not.toBeInTheDocument();
    });

    it('never renders the 1M toggle for Mythos-class models (always-1M, window not toggleable)', () => {
      renderOpen('claude-fable-5');
      expect(screen.queryByRole('switch')).not.toBeInTheDocument();
      expect(screen.queryByText('Requires usage credits')).not.toBeInTheDocument();
    });
  });
});
