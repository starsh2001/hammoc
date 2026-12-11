/**
 * RU-13.2 v2 — project settings regressions.
 *
 * #2  a project whose permission override is Bypass (Hami stores it there) shows it as the selected mode
 * #11 a late first GET does not paint over a newer broadcast from another device
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ProjectSettingsApiResponse } from '@hammoc/shared';
import { ProjectSettingsSection } from '../ProjectSettingsSection';
import { usePreferencesStore } from '../../../stores/preferencesStore';
import { api } from '../../../services/api/client';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const mockGetSettings = vi.fn();
vi.mock('../../../services/api/projects', () => ({
  projectsApi: {
    getSettings: (...args: unknown[]) => mockGetSettings(...args),
    updateSettings: vi.fn(),
    resolveSettingsExternalChange: vi.fn(),
  },
}));
vi.mock('../../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => ({ codexStatus: null, isLoading: false, error: null, isReady: false, refetch: vi.fn() }),
}));

const { socketHandlers } = vi.hoisted(() => ({
  socketHandlers: new Map<string, Set<(data: unknown) => void>>(),
}));
vi.mock('../../../services/socket', () => ({
  getSocket: () => ({
    on: (event: string, cb: (data: unknown) => void) => {
      if (!socketHandlers.has(event)) socketHandlers.set(event, new Set());
      socketHandlers.get(event)!.add(cb);
    },
    off: (event: string, cb: (data: unknown) => void) => { socketHandlers.get(event)?.delete(cb); },
    emit: vi.fn(),
  }),
}));

function settings(partial: Partial<ProjectSettingsApiResponse>): ProjectSettingsApiResponse {
  return {
    hidden: false,
    effectiveModel: 'sonnet',
    effectivePermissionMode: 'default',
    effectiveEngineMode: 'sdk',
    effectiveProvider: 'claude',
    _overrides: [],
    ...partial,
  } as ProjectSettingsApiResponse;
}

function renderSection() {
  return render(<MemoryRouter><ProjectSettingsSection projectSlug="proj" /></MemoryRouter>);
}

function radio(name: string, value: string) {
  return document.querySelector(`input[name="${name}"][value="${value}"]`) as HTMLInputElement | null;
}

describe('ProjectSettingsSection — RU-13.2 v2', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    socketHandlers.clear();
    vi.spyOn(api, 'get').mockResolvedValue({ models: [] } as never);
    usePreferencesStore.setState({ preferences: { permissionMode: 'default' }, overrides: [], loaded: true });
  });

  it('#2 shows a stored Bypass override as the selected permission mode', async () => {
    mockGetSettings.mockResolvedValue(settings({
      permissionModeOverride: 'bypassPermissions',
      effectivePermissionMode: 'bypassPermissions',
      _overrides: ['permissionModeOverride'],
    }));
    renderSection();

    await waitFor(() => expect(radio('projectPermissionMode', 'bypassPermissions')).not.toBeNull());
    expect(radio('projectPermissionMode', 'bypassPermissions')!.checked).toBe(true);
    expect(radio('projectPermissionMode', '__global__')!.checked).toBe(false);
    expect(screen.getByText('모든 권한 확인을 건너뜁니다 (Bash 포함)')).toBeInTheDocument();
  });

  it('#2 does not offer Bypass for a project that does not hold it', async () => {
    mockGetSettings.mockResolvedValue(settings({ permissionModeOverride: 'plan', _overrides: ['permissionModeOverride'] }));
    renderSection();
    await waitFor(() => expect(radio('projectPermissionMode', 'plan')?.checked).toBe(true));
    expect(radio('projectPermissionMode', 'bypassPermissions')).toBeNull();
  });

  it('#11 a late first GET does not overwrite a newer broadcast', async () => {
    let resolveGet!: (value: ProjectSettingsApiResponse) => void;
    mockGetSettings.mockReturnValue(new Promise((r) => { resolveGet = r; }));
    renderSection();
    await waitFor(() => expect(socketHandlers.get('project:settings-changed')?.size).toBeGreaterThan(0));

    // Device B switched this project to plan while our GET (holding auto) was out.
    act(() => {
      for (const cb of socketHandlers.get('project:settings-changed')!) {
        cb({ projectSlug: 'proj', settings: settings({ permissionModeOverride: 'plan', _overrides: ['permissionModeOverride'] }) });
      }
    });
    await act(async () => {
      resolveGet(settings({ permissionModeOverride: 'auto', _overrides: ['permissionModeOverride'] }));
    });

    await waitFor(() => expect(radio('projectPermissionMode', 'plan')).not.toBeNull());
    expect(radio('projectPermissionMode', 'plan')!.checked).toBe(true);
    expect(radio('projectPermissionMode', 'auto')!.checked).toBe(false);
  });
});
