/**
 * Story 28.1: PluginPanel component tests.
 *
 * Covers AC1 (badges shown only for non-zero counts), AC2 (banner + new
 * session CTA), AC3 (scope gating disables the toggle + tooltip).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessPluginCard } from '@hammoc/shared';

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({
    emit: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
  }),
}));

const navigateMock = vi.fn();
vi.mock('react-router-dom', async (orig) => {
  const actual = await orig<typeof import('react-router-dom')>();
  return {
    ...actual,
    useNavigate: () => navigateMock,
  };
});

vi.mock('../../../../services/api/harnessPluginsApi', () => ({
  listPlugins: vi.fn(),
  togglePlugin: vi.fn(),
}));

import { listPlugins, togglePlugin } from '../../../../services/api/harnessPluginsApi';
import { PluginPanel } from '../PluginPanel';
import { useHarnessPluginStore } from '../../../../stores/harnessPluginStore';

const mockedList = vi.mocked(listPlugins);
const mockedToggle = vi.mocked(togglePlugin);

const MARKET = 'claude-plugins-official';
const CURRENT_PROJECT_PATH = 'C:\\work\\my-app';

function card(overrides: Partial<HarnessPluginCard> = {}): HarnessPluginCard {
  return {
    key: `context7@${MARKET}`,
    name: 'context7',
    marketplace: MARKET,
    version: 'aaaaaaa',
    scope: 'user',
    enabled: false,
    pluginType: 'standard',
    componentCounts: { skills: 0, commands: 2, agents: 0, hooks: 0, mcpServers: 0 },
    ...overrides,
  };
}

async function renderPanel() {
  let result: ReturnType<typeof render> | undefined;
  // The mount-time effect calls store.load(); wrapping render + the microtask
  // flush inside act eliminates "not wrapped in act" warnings from the
  // asynchronous setState that follows listPlugins() resolving.
  await act(async () => {
    result = render(
      <MemoryRouter>
        <PluginPanel projectSlug="my-slug" />
      </MemoryRouter>,
    );
    // Flush microtasks so the load() setState completes inside this act.
    for (let i = 0; i < 3; i++) await Promise.resolve();
  });
  await waitFor(() => {
    expect(useHarnessPluginStore.getState().isLoading).toBe(false);
  });
  return result!;
}

describe('PluginPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessPluginStore.getState().reset();
  });

  afterEach(() => {
    useHarnessPluginStore.getState().reset();
  });

  it('AC1: renders only non-zero component count badges', async () => {
    mockedList.mockResolvedValueOnce({
      cards: [card({ componentCounts: { skills: 0, commands: 2, agents: 0, hooks: 0, mcpServers: 0 } })],
      enabledPluginsFormat: 'object',
      settingsMtime: '2026-04-24T00:00:00Z',
    });

    await renderPanel();

    expect(screen.getByText(/× 2/)).toBeInTheDocument();
    // No "× 0" badges should appear for agents/hooks/mcpServers/skills.
    expect(screen.queryByText(/× 0/)).toBeNull();
  });

  it('Story 61.2: only the hammoc card says where the Hammoc tools are set, with a link to MCP', async () => {
    mockedList.mockResolvedValueOnce({
      cards: [card(), card({ key: 'hammoc@hammoc', name: 'hammoc', marketplace: 'hammoc' })],
      enabledPluginsFormat: 'object',
      settingsMtime: '2026-04-24T00:00:00Z',
    });
    await renderPanel();
    const notices = screen.getAllByTestId('hammoc-plugin-tools-notice');
    expect(notices).toHaveLength(1);
    await userEvent.click(notices[0].querySelector('button')!);
    expect(navigateMock).toHaveBeenCalledWith('/project/my-slug/settings?section=mcps');
  });

  it('RU-10.1.2 v2 verify25 #33: names each settings path that is not a file, and the cards still render', async () => {
    const local = 'C:\\work\\my-app\\.claude\\settings.local.json';
    mockedList.mockResolvedValueOnce({
      cards: [card()],
      enabledPluginsFormat: 'object',
      settingsMtime: '2026-04-24T00:00:00Z',
      notAFile: [local],
    });
    await renderPanel();
    const notice = screen.getByTestId('plugin-not-a-file');
    expect(notice).toHaveTextContent(local);
    expect(screen.getByText('context7')).toBeInTheDocument();
  });

  it('RU-10.1.2 v2 verify25 #33: no notice when every settings path is a file', async () => {
    mockedList.mockResolvedValueOnce({ cards: [card()], enabledPluginsFormat: 'object', settingsMtime: '' });
    await renderPanel();
    expect(screen.queryByTestId('plugin-not-a-file')).toBeNull();
  });

  it('AC3: project-scope card with mismatched path renders disabled toggle', async () => {
    const projectCard = card({
      key: `frontend-design@${MARKET}`,
      name: 'frontend-design',
      scope: 'project',
      projectPath: 'D:/other',
    });
    mockedList.mockResolvedValueOnce({
      cards: [projectCard],
      enabledPluginsFormat: 'object',
      currentProjectPath: CURRENT_PROJECT_PATH,
      settingsMtime: '2026-04-24T00:00:00Z',
    });

    await renderPanel();

    const toggle = screen.getByRole('checkbox');
    expect(toggle).toBeDisabled();
    expect(toggle.closest('label')?.getAttribute('title')).toMatch(/scope|프로젝트|project/i);
  });

  it('AC3: project-scope card with matching path renders enabled toggle', async () => {
    const projectCard = card({
      key: `frontend-design@${MARKET}`,
      name: 'frontend-design',
      scope: 'project',
      projectPath: CURRENT_PROJECT_PATH,
    });
    mockedList.mockResolvedValueOnce({
      cards: [projectCard],
      enabledPluginsFormat: 'object',
      currentProjectPath: CURRENT_PROJECT_PATH,
      settingsMtime: '2026-04-24T00:00:00Z',
    });

    await renderPanel();

    const toggle = screen.getByRole('checkbox');
    expect(toggle).not.toBeDisabled();
  });

  it('AC2: renders banner after a successful toggle and CTA navigates to a new session', async () => {
    mockedList.mockResolvedValueOnce({
      cards: [card()],
      enabledPluginsFormat: 'object',
      settingsMtime: '2026-04-24T00:00:00Z',
    });
    mockedToggle.mockResolvedValueOnce({
      success: true,
      mtime: '2026-04-24T00:00:00Z',
      appliedFormat: 'object',
    });

    await renderPanel();

    // userEvent auto-wraps interactions in act and flushes pending microtasks,
    // which is what we need for the toggle()'s async setState.
    const user = userEvent.setup();
    const toggle = screen.getByRole('checkbox');
    await user.click(toggle);
    await waitFor(() => {
      expect(useHarnessPluginStore.getState().bannerVisible).toBe(true);
    });

    const banner = screen.getByRole('status');
    expect(banner).toBeInTheDocument();

    const cta = screen.getByRole('button', { name: /session|세션|sesión|会话|セッション|sessão/i });
    await user.click(cta);
    expect(navigateMock).toHaveBeenCalledTimes(1);
    const target = navigateMock.mock.calls[0][0] as string;
    expect(target).toMatch(/^\/project\/my-slug\/session\//);
  });

  // RU-11.1.2 verify4 #30: a refused toggle has re-read the list — the notice says so and asks
  // for another click, not the editors' "reload or overwrite" this panel has no buttons for.
  it('a STALE toggle says the list was re-read and to toggle again', async () => {
    const { ApiError } = await import('../../../../services/api/client');
    const i18n = (await import('../../../../i18n')).default;
    mockedList.mockResolvedValue({
      cards: [card()],
      enabledPluginsFormat: 'object',
      settingsMtime: '2026-04-24T00:00:00Z',
    });
    mockedToggle.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'Reload to see the changes, or overwrite to keep yours.'));
    await renderPanel();
    await userEvent.setup().click(screen.getByRole('checkbox'));
    const notice = await screen.findByTestId('plugin-panel-error');
    expect(notice).toHaveTextContent(i18n.t('harness.plugin.toggle.staleReloaded', { ns: 'settings' }));
    expect(notice).not.toHaveTextContent(/overwrite/i);
    // The store re-read the list once after the refusal (plus the mount read).
    expect(mockedList).toHaveBeenCalledTimes(2);
  });

  // RU-11.1.2 v2 #21: a failed read shows its reason, not the "no plugins" empty state.
  it('a failed list read shows the error instead of the empty state', async () => {
    const { ApiError } = await import('../../../../services/api/client');
    mockedList.mockRejectedValue(new ApiError(500, 'INTERNAL_ERROR', 'disk read failed'));
    const { container } = await renderPanel();
    expect(await screen.findByTestId('plugin-panel-error')).toHaveTextContent('disk read failed');
    // The dashed empty-state box ("no plugins installed") is not drawn.
    expect(container.querySelector('.border-dashed')).toBeNull();
  });

  // RU-11.1.2 verify7 #31: the outside write behind a STALE refusal also sends an external-change
  // event; its re-read keeps the card on screen and does not wipe the notice the user has not read.
  it('a STALE notice survives the re-read the outside change sends, and the card stays', async () => {
    const { ApiError } = await import('../../../../services/api/client');
    const i18n = (await import('../../../../i18n')).default;
    const listed = { cards: [card()], enabledPluginsFormat: 'object' as const, settingsMtime: 'm1' };
    mockedList.mockResolvedValue(listed);
    mockedToggle.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale'));
    await renderPanel();
    await userEvent.setup().click(screen.getByRole('checkbox'));
    const text = i18n.t('harness.plugin.toggle.staleReloaded', { ns: 'settings' });
    expect(await screen.findByTestId('plugin-panel-error')).toHaveTextContent(text);

    let answer!: (v: typeof listed) => void;
    mockedList.mockImplementationOnce(() => new Promise((res) => { answer = res; }));
    act(() => {
      useHarnessPluginStore.getState().handleExternalChange({ scope: 'user', path: 'settings.json', type: 'modified' });
    });
    // While the re-read is out: the notice and the card are still there (no skeleton).
    expect(screen.getByTestId('plugin-panel-error')).toHaveTextContent(text);
    expect(screen.getByRole('checkbox')).toBeInTheDocument();
    await act(async () => {
      answer(listed);
      for (let i = 0; i < 3; i++) await Promise.resolve();
    });
    expect(screen.getByTestId('plugin-panel-error')).toHaveTextContent(text);

    // The next toggle replaces the notice.
    mockedToggle.mockResolvedValueOnce({ mtime: 'm2', appliedFormat: 'object' } as never);
    await userEvent.setup().click(screen.getByRole('checkbox'));
    await waitFor(() => expect(screen.queryByTestId('plugin-panel-error')).toBeNull());
  });
});
