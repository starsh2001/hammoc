/**
 * CodexModelSelector reasoning-level control tests (BS-13).
 *
 * The level ladder is DATA-DRIVEN: it renders whatever the resolved catalog
 * entry advertises (`supportedReasoningEfforts`, catalog order, tokens
 * verbatim) — no hardcoded level list. Control hidden when the entry is
 * unresolvable or carries no level data. A Default selection before the first
 * turn binds to the default model the server reports (RU-08 v2 #32).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, screen, waitFor } from '@testing-library/react';
import { CodexModelSelector } from '../CodexModelSelector';

const { mockGet } = vi.hoisted(() => ({ mockGet: vi.fn() }));
vi.mock('../../services/api/client', () => ({ api: { get: mockGet } }));

// Mock react-i18next — keys returned verbatim (with interpolation suffix) so
// assertions bind to key names, not copy.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params?.level ? `${key}:${params.level}` : params?.label ? `${key}:${params.label}` : params?.model ? `${key}:${params.model}` : key,
  }),
}));

// Live-measured catalog shape (BS-13 effort probe [observed] 0.144.5),
// post-projection (CodexModelEntry): level strings in catalog order.
const CATALOG = [
  {
    id: 'gpt-5.6-sol',
    displayName: 'GPT-5.6-Sol',
    isDefault: true,
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    defaultReasoningEffort: 'low',
  },
  {
    id: 'gpt-5.4',
    displayName: 'GPT-5.4',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoningEffort: 'medium',
  },
  // Older-CLI style entry: no level data
  { id: 'gpt-legacy', displayName: 'Legacy' },
];

async function openDropdown() {
  fireEvent.click(screen.getByTestId('codex-model-selector'));
  // Options render after the catalog fetch resolves
  await waitFor(() => expect(screen.getByRole('listbox')).toBeInTheDocument());
}

describe('CodexModelSelector — reasoning-level control (BS-13)', () => {
  const baseProps = {
    model: '',
    onModelChange: vi.fn(),
    activeModel: null as string | null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGet.mockResolvedValue({ models: CATALOG });
  });

  it('renders the level ladder from the explicit entry data, in catalog order, tokens verbatim', async () => {
    render(<CodexModelSelector {...baseProps} model="gpt-5.6-sol" effort="" onEffortChange={vi.fn()} />);
    await openDropdown();

    const control = await screen.findByTestId('codex-effort-control');
    expect(control).toBeInTheDocument();
    const radios = screen.getAllByRole('radio');
    expect(radios.map((r) => r.textContent)).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  });

  it('shows the default level muted (status hint) when nothing is selected, and the selection when set', async () => {
    const { rerender } = render(
      <CodexModelSelector {...baseProps} model="gpt-5.6-sol" effort="" onEffortChange={vi.fn()} />,
    );
    await openDropdown();
    await screen.findByTestId('codex-effort-control');

    // No selection → default-level hint, nothing aria-checked
    expect(screen.getByTestId('codex-effort-status').textContent).toBe('codexModel.effortDefaultHint:low');
    expect(screen.getAllByRole('radio').every((r) => r.getAttribute('aria-checked') === 'false')).toBe(true);

    // Explicit selection → status shows the raw token, that pill checked
    rerender(<CodexModelSelector {...baseProps} model="gpt-5.6-sol" effort="ultra" onEffortChange={vi.fn()} />);
    expect(screen.getByTestId('codex-effort-status').textContent).toBe('ultra');
    const checked = screen.getAllByRole('radio').filter((r) => r.getAttribute('aria-checked') === 'true');
    expect(checked.map((r) => r.textContent)).toEqual(['ultra']);
  });

  it('click selects a level; click-again clears back to default (toggle idiom)', async () => {
    const onEffortChange = vi.fn();
    const { rerender } = render(
      <CodexModelSelector {...baseProps} model="gpt-5.6-sol" effort="" onEffortChange={onEffortChange} />,
    );
    await openDropdown();
    await screen.findByTestId('codex-effort-control');

    fireEvent.click(screen.getAllByRole('radio').find((r) => r.textContent === 'max')!);
    expect(onEffortChange).toHaveBeenCalledWith('max');
    // Dropdown stays open (Claude effort-bar idiom)
    expect(screen.getByRole('listbox')).toBeInTheDocument();

    rerender(<CodexModelSelector {...baseProps} model="gpt-5.6-sol" effort="max" onEffortChange={onEffortChange} />);
    fireEvent.click(screen.getAllByRole('radio').find((r) => r.textContent === 'max')!);
    expect(onEffortChange).toHaveBeenLastCalledWith('');
  });

  it('auto-clears when the resolved model excludes the current level (model switch)', async () => {
    const onEffortChange = vi.fn();
    // 'ultra' was picked on sol; the selector now shows gpt-5.4 (no ultra)
    render(<CodexModelSelector {...baseProps} model="gpt-5.4" effort="ultra" onEffortChange={onEffortChange} />);

    await waitFor(() => expect(onEffortChange).toHaveBeenCalledWith(''));
  });

  it('auto-clears when the resolved entry has no level data (nothing to ground)', async () => {
    const onEffortChange = vi.fn();
    render(<CodexModelSelector {...baseProps} model="gpt-legacy" effort="low" onEffortChange={onEffortChange} />);

    await waitFor(() => expect(onEffortChange).toHaveBeenCalledWith(''));
  });

  it('never auto-clears while the catalog has not arrived (saved re-seed survives first render)', async () => {
    mockGet.mockReturnValue(new Promise(() => {})); // catalog still fetching
    const onEffortChange = vi.fn();
    // 'nonexistent' would be cleared against any entry — only "not known yet" keeps it
    render(<CodexModelSelector {...baseProps} model="" activeModel={null} effort="nonexistent" onEffortChange={onEffortChange} />);

    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 50));
    expect(onEffortChange).not.toHaveBeenCalled();
  });

  // RU-08 v2 #32: a new conversation (Default, no engine echo yet) binds to the default model
  // the server reports, so the ladder is there before the first turn.
  it('binds Default before the first turn to the catalog default-flagged entry', async () => {
    render(<CodexModelSelector {...baseProps} model="" activeModel={null} effort="" onEffortChange={vi.fn()} />);
    await openDropdown();

    await screen.findByTestId('codex-effort-control');
    expect(screen.getAllByRole('radio').map((r) => r.textContent)).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    expect(screen.getByTestId('codex-effort-status').textContent).toBe('codexModel.effortDefaultHint:low');
  });

  // RU-08 v2 #48: a Default turn runs the config default even on a thread an earlier pick
  // pinned (the engine re-asserts it), so the echo of that pick must not stand in for it.
  it('binds Default to the server-reported config model, before and after an echo of another model', async () => {
    mockGet.mockResolvedValue({ models: CATALOG, configModel: 'gpt-5.4' });
    const { rerender } = render(<CodexModelSelector {...baseProps} effort="" onEffortChange={vi.fn()} />);
    await openDropdown();
    await screen.findByTestId('codex-effort-control');
    expect(screen.getAllByRole('radio').map((r) => r.textContent)).toEqual(['low', 'medium', 'high', 'xhigh']);

    rerender(<CodexModelSelector {...baseProps} activeModel="gpt-5.6-sol" effort="" onEffortChange={vi.fn()} />);
    expect(screen.getAllByRole('radio').map((r) => r.textContent)).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(screen.getByTestId('codex-model-selector').textContent).toContain('5.4');
    expect(screen.getAllByRole('option')[0].textContent).toContain('codexModel.defaultWithActive:GPT-5.4');
  });

  it('auto-clears before the first turn a saved level the default model does not advertise', async () => {
    mockGet.mockResolvedValue({ models: CATALOG, configModel: 'gpt-5.4' });
    const onEffortChange = vi.fn();
    render(<CodexModelSelector {...baseProps} effort="ultra" onEffortChange={onEffortChange} />);
    await waitFor(() => expect(onEffortChange).toHaveBeenCalledWith(''));
  });

  // RU-08 v2 verify23 신규-A: the engine opens the thread in the project folder, where a
  // trusted project's own Codex config may set another model than the home one — the
  // first-turn judgment must use the config model read for THIS conversation's project.
  it('asks for the project-scoped config model and keeps a saved level that model advertises', async () => {
    mockGet.mockImplementation(async (url: string) =>
      url === '/codex-models?projectSlug=proj%20a'
        ? { models: CATALOG, configModel: 'gpt-5.6-sol' }
        : { models: CATALOG, configModel: 'gpt-5.4' },
    );
    const onEffortChange = vi.fn();
    render(<CodexModelSelector {...baseProps} projectSlug="proj a" effort="ultra" onEffortChange={onEffortChange} />);
    await openDropdown();
    await screen.findByTestId('codex-effort-control');

    expect(mockGet).toHaveBeenCalledWith('/codex-models?projectSlug=proj%20a');
    expect(screen.getAllByRole('radio').map((r) => r.textContent)).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    expect(onEffortChange).not.toHaveBeenCalled();
  });

  it('re-asks on a project switch and never judges by the previous project meanwhile', async () => {
    let resolveB: (v: unknown) => void = () => {};
    mockGet.mockImplementation((url: string) =>
      url === '/codex-models?projectSlug=b'
        ? new Promise((resolve) => { resolveB = resolve; })
        : Promise.resolve({ models: CATALOG, configModel: 'gpt-5.4' }),
    );
    const onEffortChange = vi.fn();
    // Project a runs gpt-5.4 (no `ultra`); nothing saved there.
    const { rerender } = render(<CodexModelSelector {...baseProps} projectSlug="a" effort="" onEffortChange={onEffortChange} />);
    await openDropdown();
    await screen.findByTestId('codex-effort-control');
    expect(screen.getAllByRole('radio').map((r) => r.textContent)).toEqual(['low', 'medium', 'high', 'xhigh']);

    // Project b's saved `ultra` arrives before b's answer — a's model must not clear it.
    rerender(<CodexModelSelector {...baseProps} projectSlug="b" effort="ultra" onEffortChange={onEffortChange} />);
    expect(mockGet).toHaveBeenLastCalledWith('/codex-models?projectSlug=b');
    await new Promise((r) => setTimeout(r, 0));
    expect(onEffortChange).not.toHaveBeenCalled();

    // b runs gpt-5.6-sol, which advertises `ultra` — kept.
    resolveB({ models: CATALOG, configModel: 'gpt-5.6-sol' });
    await waitFor(() => expect(screen.getAllByRole('radio').map((r) => r.textContent)).toContain('ultra'));
    expect(onEffortChange).not.toHaveBeenCalled();
  });

  // RU-08 v2 #48: an unselected level runs the config level (the engine re-asserts it on a
  // pinned thread), else the turn model's default — never the earlier pick's echo.
  it('shows the level a Default turn runs: the config level when the model lists it, else the model default', async () => {
    mockGet.mockResolvedValue({ models: CATALOG, configEffort: 'high' });
    const { unmount } = render(<CodexModelSelector {...baseProps} model="gpt-5.4" effort="" onEffortChange={vi.fn()} />);
    await openDropdown();
    await screen.findByTestId('codex-effort-control');
    expect(screen.getByTestId('codex-effort-status').textContent).toBe('codexModel.effortDefaultHint:high');
    expect(screen.getAllByRole('radio').every((r) => r.getAttribute('aria-checked') === 'false')).toBe(true);
    unmount();

    // gpt-5.4 does not list `ultra` — the engine sends the model's default instead
    mockGet.mockResolvedValue({ models: CATALOG, configEffort: 'ultra' });
    render(<CodexModelSelector {...baseProps} model="gpt-5.4" effort="" onEffortChange={vi.fn()} />);
    await openDropdown();
    await screen.findByTestId('codex-effort-control');
    expect(screen.getByTestId('codex-effort-status').textContent).toBe('codexModel.effortDefaultHint:medium');
  });

  it('explicit selection wins over the default level in the status display', async () => {
    mockGet.mockResolvedValue({ models: CATALOG, configEffort: 'high' });
    render(
      <CodexModelSelector {...baseProps} model="gpt-5.4" effort="xhigh" onEffortChange={vi.fn()} />,
    );
    await openDropdown();
    await screen.findByTestId('codex-effort-control');

    expect(screen.getByTestId('codex-effort-status').textContent).toBe('xhigh');
    const checked = screen.getAllByRole('radio').filter((r) => r.getAttribute('aria-checked') === 'true');
    expect(checked.map((r) => r.textContent)).toEqual(['xhigh']);
  });

  it('binds the Default (config) selection to the echo only when neither the config nor the catalog names a default', async () => {
    mockGet.mockResolvedValue({ models: CATALOG.map(({ isDefault: _d, ...m }) => m) });
    render(<CodexModelSelector {...baseProps} model="" activeModel="gpt-5.4" effort="" onEffortChange={vi.fn()} />);
    await openDropdown();

    const control = await screen.findByTestId('codex-effort-control');
    expect(control).toBeInTheDocument();
    expect(screen.getAllByRole('radio').map((r) => r.textContent)).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(screen.getByTestId('codex-effort-status').textContent).toBe('codexModel.effortDefaultHint:medium');
  });

  it('hides the control when the entry is unresolvable or has no level data', async () => {
    // Unresolvable: Default selection, no engine echo, no config model, no default-flagged entry
    mockGet.mockResolvedValueOnce({ models: CATALOG.map(({ isDefault: _d, ...m }) => m) });
    const first = render(<CodexModelSelector {...baseProps} model="" effort="" onEffortChange={vi.fn()} />);
    await openDropdown();
    expect(screen.queryByTestId('codex-effort-control')).not.toBeInTheDocument();
    first.unmount();

    // Resolved but no level data (older CLI entry)
    render(<CodexModelSelector {...baseProps} model="gpt-legacy" effort="" onEffortChange={vi.fn()} />);
    await openDropdown();
    expect(screen.queryByTestId('codex-effort-control')).not.toBeInTheDocument();
  });

  it('hides the control when the catalog fetch fails (default-only fallback)', async () => {
    mockGet.mockRejectedValue(new Error('offline'));
    render(<CodexModelSelector {...baseProps} model="gpt-5.6-sol" effort="" onEffortChange={vi.fn()} />);
    await openDropdown();
    expect(screen.queryByTestId('codex-effort-control')).not.toBeInTheDocument();
  });
});

describe('CodexModelSelector — default-state button label', () => {
  const baseProps = {
    model: '',
    onModelChange: vi.fn(),
    activeModel: null as string | null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGet.mockResolvedValue({ models: CATALOG });
  });

  it('names the config-default model (pre-birth, no engine echo) instead of an icon, as GPT-version / variant lines', async () => {
    render(<CodexModelSelector {...baseProps} />);
    await waitFor(() =>
      expect(screen.getByTestId('codex-model-selector').textContent).toBe('GPT 5.6Sol'),
    );
  });

  it('prefers the engine-echoed active model over the catalog config default', async () => {
    render(<CodexModelSelector {...baseProps} activeModel="gpt-5.4" />);
    await waitFor(() =>
      expect(screen.getByTestId('codex-model-selector').textContent).toBe('GPT 5.4'),
    );
  });

  // RU-08 v2 #32: a config model outside the catalog anchors no entry — the server's
  // configModel names it.
  it('names a server-reported config model outside the catalog by its id', async () => {
    mockGet.mockResolvedValue({ models: CATALOG.map(({ isDefault: _d, ...m }) => m), configModel: 'gpt-5-mock' });
    render(<CodexModelSelector {...baseProps} />);
    await waitFor(() =>
      expect(screen.getByTestId('codex-model-selector').textContent).toBe('GPT 5mock'),
    );
  });

  it('falls back to the icon (no text) when the catalog fetch fails and nothing is known', async () => {
    mockGet.mockRejectedValue(new Error('offline'));
    render(<CodexModelSelector {...baseProps} />);
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    expect(screen.getByTestId('codex-model-selector').textContent).toBe('');
  });

  it('keeps the explicit selection label bold (not the muted default treatment); variant-less release stays one line', async () => {
    render(<CodexModelSelector {...baseProps} model="gpt-5.4" />);
    await waitFor(() =>
      expect(screen.getByTestId('codex-model-selector').textContent).toBe('GPT 5.4'),
    );
    const label = screen.getByTestId('codex-model-selector').querySelector('span > span');
    expect(label?.className).toContain('font-semibold');
    expect(label?.className).not.toContain('italic');
  });

  it('keeps a non-versioned name on one line (no version row)', async () => {
    render(<CodexModelSelector {...baseProps} model="gpt-legacy" />);
    await waitFor(() =>
      expect(screen.getByTestId('codex-model-selector').textContent).toBe('Legacy'),
    );
  });
});

// ── BS-31: speed-tier control ────────────────────────────────────────────────
const { mockToastInfo } = vi.hoisted(() => ({ mockToastInfo: vi.fn() }));
vi.mock('sonner', () => ({ toast: { info: mockToastInfo } }));

// Live-measured tier shape (BS-31 tier probe [observed] 0.159.3): one `priority`
// tier named "Fast" with per-model descriptions.
const TIER_CATALOG = [
  {
    id: 'gpt-6-astra',
    displayName: 'GPT-6-Astra',
    isDefault: true,
    serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x speed, increased usage' }],
  },
  {
    id: 'gpt-6-sol',
    displayName: 'GPT-6-Sol',
    serviceTiers: [{ id: 'priority', name: 'Fast', description: '1.5x speed' }],
  },
  // No tier data
  { id: 'gpt-legacy', displayName: 'Legacy' },
];

describe('CodexModelSelector — speed-tier control (BS-31)', () => {
  const baseProps = {
    model: '',
    onModelChange: vi.fn(),
    activeModel: null as string | null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGet.mockResolvedValue({ models: TIER_CATALOG });
  });

  it('renders 기본 + catalog tiers with catalog names and descriptions verbatim, plus the usage notice', async () => {
    render(<CodexModelSelector {...baseProps} model="gpt-6-astra" serviceTier="" onServiceTierChange={vi.fn()} />);
    await openDropdown();

    const control = await screen.findByTestId('codex-speed-control');
    const radios = control.querySelectorAll('[role="radio"]');
    expect(Array.from(radios).map((r) => r.textContent)).toEqual([
      'codexModel.speedDefaultOptioncodexModel.speedDefaultDescription',
      'Fast2x speed, increased usage',
    ]);
    expect(radios[0].getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('codex-speed-usage-notice')).toHaveTextContent('codexModel.speedUsageNotice');
  });

  it('picks the catalog id and clears back to 기본 with an empty value', async () => {
    const onServiceTierChange = vi.fn();
    const { rerender } = render(
      <CodexModelSelector {...baseProps} model="gpt-6-astra" serviceTier="" onServiceTierChange={onServiceTierChange} />,
    );
    await openDropdown();
    const control = await screen.findByTestId('codex-speed-control');

    fireEvent.click(control.querySelectorAll('[role="radio"]')[1]);
    expect(onServiceTierChange).toHaveBeenLastCalledWith('priority');

    rerender(<CodexModelSelector {...baseProps} model="gpt-6-astra" serviceTier="priority" onServiceTierChange={onServiceTierChange} />);
    fireEvent.click(screen.getByTestId('codex-speed-control').querySelectorAll('[role="radio"]')[0]);
    expect(onServiceTierChange).toHaveBeenLastCalledWith('');
  });

  it('binds the Default (config) selection to the echo only when neither the config nor the catalog names a default', async () => {
    mockGet.mockResolvedValue({ models: TIER_CATALOG.map(({ isDefault: _d, ...m }) => m) });
    render(<CodexModelSelector {...baseProps} activeModel="gpt-6-sol" serviceTier="" onServiceTierChange={vi.fn()} />);
    await openDropdown();
    expect(await screen.findByTestId('codex-speed-control')).toHaveTextContent('1.5x speed');
  });

  it('hides the control when the entry has no tier data or is unresolvable — nothing can be sent', async () => {
    const { unmount } = render(<CodexModelSelector {...baseProps} model="gpt-legacy" serviceTier="" onServiceTierChange={vi.fn()} />);
    await openDropdown();
    expect(screen.queryByTestId('codex-speed-control')).not.toBeInTheDocument();
    unmount();

    mockGet.mockResolvedValueOnce({ models: TIER_CATALOG.map(({ isDefault: _d, ...m }) => m) });
    render(<CodexModelSelector {...baseProps} serviceTier="" onServiceTierChange={vi.fn()} />);
    await openDropdown();
    expect(screen.queryByTestId('codex-speed-control')).not.toBeInTheDocument();
  });

  // RU-08 v2 #32: Default before the first turn binds to the default model.
  it('shows the speed row before the first turn from the default model (flag or server-reported config model)', async () => {
    const { unmount } = render(<CodexModelSelector {...baseProps} serviceTier="" onServiceTierChange={vi.fn()} />);
    await openDropdown();
    expect(await screen.findByTestId('codex-speed-control')).toHaveTextContent('2x speed, increased usage');
    unmount();

    mockGet.mockResolvedValue({ models: TIER_CATALOG, configModel: 'gpt-6-sol' });
    render(<CodexModelSelector {...baseProps} serviceTier="" onServiceTierChange={vi.fn()} />);
    await openDropdown();
    expect(await screen.findByTestId('codex-speed-control')).toHaveTextContent('1.5x speed');
  });

  it('auto-clears with the notice before the first turn when the config model is outside the catalog', async () => {
    mockGet.mockResolvedValue({ models: TIER_CATALOG.map(({ isDefault: _d, ...m }) => m), configModel: 'gpt-5-mock' });
    const onServiceTierChange = vi.fn();
    render(<CodexModelSelector {...baseProps} serviceTier="priority" onServiceTierChange={onServiceTierChange} />);
    await waitFor(() => expect(onServiceTierChange).toHaveBeenCalledWith(''));
    expect(mockToastInfo).toHaveBeenCalledWith('codexModel.speedAutoCleared');
  });

  it('auto-clears with the notice before the first turn when the default model does not advertise the tier', async () => {
    mockGet.mockResolvedValue({ models: TIER_CATALOG, configModel: 'gpt-legacy' });
    const onServiceTierChange = vi.fn();
    render(<CodexModelSelector {...baseProps} serviceTier="priority" onServiceTierChange={onServiceTierChange} />);
    await waitFor(() => expect(onServiceTierChange).toHaveBeenCalledWith(''));
    expect(mockToastInfo).toHaveBeenCalledWith('codexModel.speedAutoCleared');
  });

  it('auto-clears with a visible notice naming the dropped tier when the resolved model excludes it', async () => {
    const onServiceTierChange = vi.fn();
    render(<CodexModelSelector {...baseProps} model="gpt-legacy" serviceTier="priority" onServiceTierChange={onServiceTierChange} />);
    await waitFor(() => expect(onServiceTierChange).toHaveBeenCalledWith(''));
    expect(mockToastInfo).toHaveBeenCalledWith('codexModel.speedAutoCleared');
  });

  it('never auto-clears while the catalog has not arrived (re-seeded tier survives first render)', async () => {
    mockGet.mockReturnValue(new Promise(() => {})); // catalog still fetching
    const onServiceTierChange = vi.fn();
    render(<CodexModelSelector {...baseProps} activeModel="gpt-5-mock" serviceTier="priority" onServiceTierChange={onServiceTierChange} />);
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(onServiceTierChange).not.toHaveBeenCalled();
    expect(mockToastInfo).not.toHaveBeenCalled();
  });

  // RU-08 v2 verify19 신규-C (#31): "unresolved" that never resolves — the
  // catalog arrived and the model the turn runs is not in it.
  it('auto-clears with the notice once the catalog has arrived and the echoed model is not in it', async () => {
    mockGet.mockResolvedValue({ models: TIER_CATALOG.map(({ isDefault: _d, ...m }) => m) });
    const onServiceTierChange = vi.fn();
    render(<CodexModelSelector {...baseProps} activeModel="gpt-5-mock" serviceTier="priority" onServiceTierChange={onServiceTierChange} />);
    await waitFor(() => expect(onServiceTierChange).toHaveBeenCalledWith(''));
    expect(mockToastInfo).toHaveBeenCalledWith('codexModel.speedAutoCleared');
  });

  it('keeps the tier when the catalog fetch failed — the model is not known to be absent', async () => {
    mockGet.mockRejectedValue(new Error('offline'));
    const onServiceTierChange = vi.fn();
    render(<CodexModelSelector {...baseProps} activeModel="gpt-5-mock" serviceTier="priority" onServiceTierChange={onServiceTierChange} />);
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(onServiceTierChange).not.toHaveBeenCalled();
  });

  // RU-08 v2 verify20 신규-A: the engine judges the tier against the catalog WITH hidden
  // models, so a hidden config-default model that advertises the tier really runs Fast.
  const HIDDEN = [
    { id: 'gpt-reserve', displayName: 'GPT-Reserve', serviceTiers: [{ id: 'priority', name: 'Fast', description: 'reserve fast' }] },
  ];

  it('keeps the tier and shows the control when the default model is a hidden catalog model that advertises it', async () => {
    mockGet.mockResolvedValue({ models: TIER_CATALOG, hiddenModels: HIDDEN, configModel: 'gpt-reserve' });
    const onServiceTierChange = vi.fn();
    render(<CodexModelSelector {...baseProps} serviceTier="priority" onServiceTierChange={onServiceTierChange} />);
    await openDropdown();
    expect(await screen.findByTestId('codex-speed-control')).toHaveTextContent('reserve fast');
    await new Promise((r) => setTimeout(r, 20));
    expect(onServiceTierChange).not.toHaveBeenCalled();
    expect(mockToastInfo).not.toHaveBeenCalled();
  });

  it('never lists a hidden model in the menu', async () => {
    mockGet.mockResolvedValue({ models: TIER_CATALOG, hiddenModels: HIDDEN });
    render(<CodexModelSelector {...baseProps} activeModel="gpt-reserve" serviceTier="" onServiceTierChange={vi.fn()} />);
    await openDropdown();
    await screen.findByText('GPT-6-Astra');
    expect(screen.getAllByRole('option').map((o) => o.textContent)).not.toContainEqual(expect.stringContaining('GPT-Reserve'));
  });

  it('shows the trigger indicator only while an explicit tier is active', async () => {
    const { rerender } = render(<CodexModelSelector {...baseProps} model="gpt-6-astra" serviceTier="" onServiceTierChange={vi.fn()} />);
    expect(screen.queryByTestId('codex-speed-indicator')).not.toBeInTheDocument();

    rerender(<CodexModelSelector {...baseProps} model="gpt-6-astra" serviceTier="priority" onServiceTierChange={vi.fn()} />);
    expect(screen.getByTestId('codex-speed-indicator')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('codex-model-selector').getAttribute('title')).toBe('codexModel.speedActiveTitle:GPT-6-Astra'));
  });
});

// RU-08 v2 verify50 new-B (#50): the dropdown is on the shared Escape overlay stack, like the
// Claude model selector — Escape closes it and the key is the menu's (default prevented, never
// reaches the window, where a streaming chat would read it as a stop request). A closed dropdown
// lets Escape pass, so Escape still stops a response when no menu is open.
describe('CodexModelSelector — Escape closes the dropdown (RU-08 v2 #50)', () => {
  const windowKeys: KeyboardEvent[] = [];
  const onWindowKey = (e: KeyboardEvent) => windowKeys.push(e);

  beforeEach(() => {
    vi.clearAllMocks();
    mockGet.mockResolvedValue({ models: CATALOG });
    windowKeys.length = 0;
    window.addEventListener('keydown', onWindowKey);
  });
  afterEach(() => window.removeEventListener('keydown', onWindowKey));

  it('closes the open dropdown on Escape and keeps the key from the window', async () => {
    render(<CodexModelSelector model="" onModelChange={vi.fn()} activeModel={null} />);
    await openDropdown();

    const notCancelled = fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(notCancelled).toBe(false);
    expect(windowKeys).toHaveLength(0);
  });

  it('lets Escape through to the window while the dropdown is closed', () => {
    render(<CodexModelSelector model="" onModelChange={vi.fn()} activeModel={null} />);
    const notCancelled = fireEvent.keyDown(document, { key: 'Escape' });
    expect(notCancelled).toBe(true);
    expect(windowKeys).toHaveLength(1);
  });
});
