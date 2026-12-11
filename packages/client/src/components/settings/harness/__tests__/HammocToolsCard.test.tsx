/**
 * Story 61.2 (AC 10, 11, 14): the Hammoc built-in tools card — presets, bundles, the "hard to
 * undo" switch, tool counts, the workbench scope switch, the Hami variant and the "changed
 * outside Hammoc" notice of the project value.
 */

import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import {
  HAMMOC_TOOL_BUNDLE_IDS,
  type HammocToolCatalog,
  type HammocToolSelection,
  type ProjectSettingsApiResponse,
} from '@hammoc/shared';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
  }),
}));
const { mockGetSettings, mockUpdateSettings, mockResolveExternal, socketHandlers, mockEmit } = vi.hoisted(() => ({
  mockGetSettings: vi.fn(),
  mockUpdateSettings: vi.fn(),
  mockResolveExternal: vi.fn(),
  socketHandlers: new Map<string, (payload: unknown) => void>(),
  mockEmit: vi.fn(),
}));
vi.mock('../../../../services/api/projects', () => ({
  projectsApi: { getSettings: mockGetSettings, updateSettings: mockUpdateSettings, resolveSettingsExternalChange: mockResolveExternal },
}));
vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({
    connected: true,
    on: (event: string, handler: (payload: unknown) => void) => { socketHandlers.set(event, handler); },
    off: (event: string) => { socketHandlers.delete(event); },
    emit: mockEmit,
  }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { HammocToolsCard, WorkbenchHammocToolsCard } from '../HammocToolsCard';
import { usePreferencesStore } from '../../../../stores/preferencesStore';

const DAILY = HAMMOC_TOOL_BUNDLE_IDS.slice(0, 10);

/** 36 existing tools as in the ledger, plus 2 fake R5 tools in the runner bundle. */
const catalog: HammocToolCatalog = {
  bundles: Object.fromEntries(HAMMOC_TOOL_BUNDLE_IDS.map((id) => [id, { toolCount: 0, irreversibleCount: 0 }])) as HammocToolCatalog['bundles'],
  totalTools: 38,
};
Object.assign(catalog.bundles, {
  'status-read': { toolCount: 9, irreversibleCount: 0 },
  delegate: { toolCount: 5, irreversibleCount: 0 },
  runner: { toolCount: 8, irreversibleCount: 2 },
  schedule: { toolCount: 3, irreversibleCount: 0 },
  snippet: { toolCount: 4, irreversibleCount: 0 },
  backup: { toolCount: 7, irreversibleCount: 0 },
  'project-create-move': { toolCount: 2, irreversibleCount: 0 },
});

function renderCard(value: HammocToolSelection | undefined, extra: Partial<Parameters<typeof HammocToolsCard>[0]> = {}) {
  const onChange = vi.fn();
  render(<HammocToolsCard variant="workbench" value={value} catalog={catalog} onChange={onChange} {...extra} />);
  return onChange;
}

describe('HammocToolsCard', () => {
  it('a preset click saves that preset', () => {
    const onChange = renderCard({ preset: 'standard' });
    expect(screen.getByTestId('hammoc-tools-preset-standard')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByTestId('hammoc-tools-preset-all'));
    expect(onChange).toHaveBeenCalledWith({ preset: 'all' });
  });

  it('unchecking one bundle saves a custom list; custom shows only when no preset matches', () => {
    const onChange = renderCard({ preset: 'standard' });
    expect(screen.queryByTestId('hammoc-tools-preset-custom')).toBeNull();
    fireEvent.click(screen.getByTestId('hammoc-tools-bundle-backup'));
    expect(onChange).toHaveBeenCalledWith({ preset: 'custom', bundles: DAILY.filter((id) => id !== 'backup'), allowIrreversible: false });
  });

  it('shows custom for a custom value, and a check that lands on a preset saves the preset', () => {
    const onChange = renderCard({ preset: 'custom', bundles: DAILY.filter((id) => id !== 'backup'), allowIrreversible: false });
    expect(screen.getByTestId('hammoc-tools-preset-custom')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByTestId('hammoc-tools-bundle-backup'));
    expect(onChange).toHaveBeenCalledWith({ preset: 'standard' });
  });

  it('the switch changes the tool count by the R5 tools', () => {
    const onChange = renderCard({ preset: 'standard' });
    // standard: daily bundles, switch off → 38 - 2 R5
    expect(screen.getByTestId('hammoc-tools-count').textContent).toContain('"on":36');
    fireEvent.click(screen.getByTestId('hammoc-tools-irreversible'));
    expect(onChange).toHaveBeenCalledWith({ preset: 'custom', bundles: DAILY, allowIrreversible: true });
  });

  it('counts R5 tools when the switch is on', () => {
    renderCard({ preset: 'all' });
    expect(screen.getByTestId('hammoc-tools-count').textContent).toContain('"on":38');
  });

  it('project scope offers "follow global default (now: X)" first; picking it clears the value', () => {
    const onChange = renderCard(undefined, { followGlobal: { current: { preset: 'off' } } });
    const follow = screen.getByTestId('hammoc-tools-preset-follow');
    expect(follow).toHaveAttribute('aria-checked', 'true');
    expect(follow.textContent).toContain('harness.mcp.hammocTools.preset.off');
    fireEvent.click(screen.getByTestId('hammoc-tools-preset-standard'));
    expect(onChange).toHaveBeenLastCalledWith({ preset: 'standard' });
    fireEvent.click(follow);
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it('the Hami variant has no follow option, and the bundles are behind "Choose by bundle"', () => {
    const onChange = vi.fn();
    render(<HammocToolsCard variant="hami" value={{ preset: 'all' }} catalog={catalog} onChange={onChange} />);
    expect(screen.queryByTestId('hammoc-tools-preset-follow')).toBeNull();
    expect(screen.queryByTestId('hammoc-tools-bundle-runner')).toBeNull();
    fireEvent.click(screen.getByTestId('hammoc-tools-expand'));
    expect(screen.getByTestId('hammoc-tools-bundle-runner')).toBeChecked();
    expect(screen.getByTestId('hammoc-tools-irreversible')).toBeChecked();
  });
});

describe('WorkbenchHammocToolsCard', () => {
  const settings = { hammocToolCatalog: catalog, effectiveHammocTools: { preset: 'standard', bundles: DAILY, allowIrreversible: false, source: 'default' } } as unknown as ProjectSettingsApiResponse;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSettings.mockResolvedValue(settings);
    usePreferencesStore.setState((s) => ({ preferences: { ...s.preferences, hammocToolsDefault: undefined } }));
  });

  const renderWorkbench = () => render(<MemoryRouter><WorkbenchHammocToolsCard projectSlug="p1" /></MemoryRouter>);

  it('this project → the project settings PATCH', async () => {
    mockUpdateSettings.mockResolvedValue({ ...settings, hammocToolsOverride: { preset: 'off' } });
    renderWorkbench();
    await waitFor(() => expect(screen.getByTestId('hammoc-tools-preset-off')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('hammoc-tools-preset-off'));
    await waitFor(() => expect(mockUpdateSettings).toHaveBeenCalledWith('p1', { hammocToolsOverride: { preset: 'off' } }));
  });

  it('a failed save restores the previous value and says so', async () => {
    mockUpdateSettings.mockRejectedValue(new Error('500'));
    renderWorkbench();
    await waitFor(() => expect(screen.getByTestId('hammoc-tools-preset-off')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('hammoc-tools-preset-off'));
    expect(await screen.findByTestId('hammoc-tools-save-error')).toBeInTheDocument();
    expect(screen.getByTestId('hammoc-tools-preset-follow')).toHaveAttribute('aria-checked', 'true');
  });

  it('global default → the preferences, never the project PATCH', async () => {
    const updatePreferences = vi.fn();
    usePreferencesStore.setState({ updatePreferences });
    renderWorkbench();
    fireEvent.click(screen.getByTestId('hammoc-tools-scope-global'));
    await waitFor(() => expect(screen.getByTestId('hammoc-tools-preset-all')).not.toBeDisabled());
    expect(screen.queryByTestId('hammoc-tools-preset-follow')).toBeNull();
    fireEvent.click(screen.getByTestId('hammoc-tools-preset-all'));
    expect(updatePreferences).toHaveBeenCalledWith({ hammocToolsDefault: { preset: 'all' } });
    expect(mockUpdateSettings).not.toHaveBeenCalled();
  });
});

describe('WorkbenchHammocToolsCard — a late first read (SR-D v2 #12)', () => {
  it('a broadcast that lands before the opening read keeps its newer value', async () => {
    const old = { hammocToolCatalog: catalog, effectiveHammocTools: { preset: 'standard', bundles: DAILY, allowIrreversible: false, source: 'default' } } as unknown as ProjectSettingsApiResponse;
    const newer = { ...old, hammocToolsOverride: { preset: 'off' }, effectiveHammocTools: { preset: 'off', bundles: [], allowIrreversible: false, source: 'project' } } as unknown as ProjectSettingsApiResponse;
    let resolveRead: (s: ProjectSettingsApiResponse) => void = () => undefined;
    mockGetSettings.mockReturnValue(new Promise((r) => { resolveRead = r; }));
    render(<MemoryRouter><WorkbenchHammocToolsCard projectSlug="p1" /></MemoryRouter>);

    // Another device saves while the read is in flight: its broadcast arrives first...
    socketHandlers.get('project:settings-changed')?.({ projectSlug: 'p1', settings: newer });
    // ...then the read, taken before that save, lands.
    resolveRead(old);
    await new Promise((r) => setTimeout(r, 0));

    await waitFor(() => expect(screen.getByTestId('hammoc-tools-preset-off')).toHaveAttribute('aria-checked', 'true'));
  });
});

describe('WorkbenchHammocToolsCard — changed outside Hammoc (AC 14)', () => {
  const accepted = {
    hammocToolCatalog: catalog,
    effectiveHammocTools: { preset: 'standard', bundles: DAILY, allowIrreversible: false, source: 'default' },
  } as unknown as ProjectSettingsApiResponse;
  const handEdit: HammocToolSelection = { preset: 'custom', bundles: ['runner', 'harness'], allowIrreversible: true };
  const waiting = {
    ...accepted,
    permissionModeOverride: 'default',
    externalChanges: {
      hammocToolsOverride: { value: handEdit, detectedAt: '2026-10-19T00:00:00.000Z' },
      // Another screen's field: not this card's to show or answer.
      permissionModeOverride: { value: 'bypassPermissions', detectedAt: '2026-10-19T00:00:00.000Z' },
    },
  } as unknown as ProjectSettingsApiResponse;

  beforeEach(() => {
    vi.clearAllMocks();
    socketHandlers.clear();
    usePreferencesStore.setState((s) => ({ preferences: { ...s.preferences, hammocToolsDefault: undefined } }));
  });

  const renderWorkbench = () => render(<MemoryRouter><WorkbenchHammocToolsCard projectSlug="p1" /></MemoryRouter>);

  it("shows the waiting tool value by the card's names while the card keeps the accepted value", async () => {
    mockGetSettings.mockResolvedValue(waiting);
    renderWorkbench();
    const notice = await screen.findByTestId('hammoc-tools-external-change');
    expect(notice.textContent).toContain('externalChange.field.hammocToolsOverride');
    expect(notice.textContent).toContain('harness.mcp.hammocTools.preset.custom · harness.mcp.hammocTools.bundle.runner, harness.mcp.hammocTools.bundle.harness · harness.mcp.hammocTools.irreversible.label');
    expect(notice.textContent).not.toContain('permissionModeOverride');
    // The card still shows (and the server still uses) the accepted value.
    expect(screen.getByTestId('hammoc-tools-preset-follow')).toHaveAttribute('aria-checked', 'true');
  });

  it('apply answers only the tool field with the value shown, and the card shows the answer', async () => {
    mockGetSettings.mockResolvedValue(waiting);
    mockResolveExternal.mockResolvedValue({ ...accepted, hammocToolsOverride: handEdit, externalChanges: undefined });
    renderWorkbench();
    fireEvent.click(await screen.findByTestId('hammoc-tools-external-change-accept'));
    await waitFor(() => expect(mockResolveExternal).toHaveBeenCalledWith('p1', {
      action: 'accept',
      keys: ['hammocToolsOverride'],
      expected: { hammocToolsOverride: handEdit },
    }));
    await waitFor(() => expect(screen.queryByTestId('hammoc-tools-external-change')).toBeNull());
    expect(screen.getByTestId('hammoc-tools-preset-custom')).toHaveAttribute('aria-checked', 'true');
  });

  it('discard answers the tool field and the notice goes', async () => {
    mockGetSettings.mockResolvedValue(waiting);
    mockResolveExternal.mockResolvedValue({ ...accepted, externalChanges: undefined });
    renderWorkbench();
    fireEvent.click(await screen.findByTestId('hammoc-tools-external-change-discard'));
    await waitFor(() => expect(mockResolveExternal).toHaveBeenCalledWith('p1', expect.objectContaining({ action: 'discard', keys: ['hammocToolsOverride'] })));
    await waitFor(() => expect(screen.queryByTestId('hammoc-tools-external-change')).toBeNull());
  });

  it('a hand edit made while the card is open appears without reopening', async () => {
    mockGetSettings.mockResolvedValueOnce(accepted).mockResolvedValue(waiting);
    renderWorkbench();
    await waitFor(() => expect(screen.getByTestId('hammoc-tools-preset-follow')).not.toBeDisabled());
    expect(screen.queryByTestId('hammoc-tools-external-change')).toBeNull();
    expect(mockEmit).toHaveBeenCalledWith('harness:subscribe', { scope: 'project', projectSlug: 'p1' });
    socketHandlers.get('harness:external-change')?.({ projectSlug: 'p1', path: '../.hammoc/settings.json' });
    expect(await screen.findByTestId('hammoc-tools-external-change')).toBeInTheDocument();
  });
});
