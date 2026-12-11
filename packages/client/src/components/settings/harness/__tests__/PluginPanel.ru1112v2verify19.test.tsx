/**
 * RU-11.1.2 v2 verify19 — PluginPanel:
 * - #41 (신규-A): a plugin installed with `--scope local` shows a translated scope badge (not
 *   the raw key), coloured apart from a project install, and its toggle is allowed only from
 *   the project it belongs to.
 * - #42 (신규-B): a toggle refused because a settings file is one the engine skips says
 *   "rewrite it first"; once "Rewrite in the engine's format" succeeds that notice goes —
 *   a failed rewrite, a notice for another reason and a background re-read leave it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessEngineSkippedFile, HarnessPluginCard } from '@hammoc/shared';
import en from '../../../../locales/en/settings.json';
import ko from '../../../../locales/ko/settings.json';
import ja from '../../../../locales/ja/settings.json';
import zhCN from '../../../../locales/zh-CN/settings.json';
import es from '../../../../locales/es/settings.json';
import pt from '../../../../locales/pt/settings.json';

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

vi.mock('react-router-dom', async (orig) => {
  const actual = await orig<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => vi.fn() };
});

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock('../../../../services/api/harnessPluginsApi', () => ({
  listPlugins: vi.fn(),
  togglePlugin: vi.fn(),
}));

vi.mock('../../../../services/api/harnessEngineJsonApi', () => ({
  normalizeEngineJson: vi.fn(),
}));

import { listPlugins, togglePlugin } from '../../../../services/api/harnessPluginsApi';
import { normalizeEngineJson } from '../../../../services/api/harnessEngineJsonApi';
import { ApiError } from '../../../../services/api/client';
import { useHarnessPluginStore } from '../../../../stores/harnessPluginStore';
import { PluginPanel } from '../PluginPanel';

const CURRENT = 'C:\\work\\my-app';
const KEY = 'p-loc@mkA';

function card(overrides: Partial<HarnessPluginCard> = {}): HarnessPluginCard {
  return {
    key: KEY,
    name: 'p-loc',
    marketplace: 'mkA',
    version: 'aaaaaaa',
    scope: 'user',
    enabled: false,
    pluginType: 'standard',
    componentCounts: { skills: 0, commands: 1, agents: 0, hooks: 0, mcpServers: 0 },
    settingsScope: 'user',
    settingsMtime: 'm1',
    settingsVersion: 'v1',
    ...overrides,
  };
}

const skipped: HarnessEngineSkippedFile = {
  target: 'project-settings',
  projectSlug: 'my-slug',
  absoluteFile: 'C:\\work\\my-app\\.claude\\settings.json',
  mtime: 'm1',
  version: 'v1',
};

async function renderPanel(cards: HarnessPluginCard[], engineSkipped: HarnessEngineSkippedFile[] = []) {
  vi.mocked(listPlugins).mockResolvedValue({
    cards,
    enabledPluginsFormat: 'object',
    currentProjectPath: CURRENT,
    settingsMtime: 'm1',
    engineSkipped,
  });
  await act(async () => {
    render(
      <MemoryRouter>
        <PluginPanel projectSlug="my-slug" />
      </MemoryRouter>,
    );
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(useHarnessPluginStore.getState().isLoading).toBe(false));
}

async function rewrite() {
  const button = screen.getByTestId('engine-skipped-normalize');
  await userEvent.click(button);
  await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: button.textContent! }));
  await waitFor(() => expect(vi.mocked(normalizeEngineJson)).toHaveBeenCalled());
  // The panel re-reads after the rewrite (success or not).
  await waitFor(() => expect(vi.mocked(listPlugins).mock.calls.length).toBeGreaterThanOrEqual(2));
}

describe('PluginPanel — RU-11.1.2 v2 verify19', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessPluginStore.getState().reset();
  });
  afterEach(() => {
    useHarnessPluginStore.getState().reset();
  });

  describe('#41 a local-scope install', () => {
    it('every language names the local scope', () => {
      for (const locale of [en, ko, ja, zhCN, es, pt]) {
        expect(locale.harness.plugin.scope.local).toBeTruthy();
      }
    });

    it('shows a translated badge, coloured apart from a project install', async () => {
      await renderPanel([
        card({ scope: 'local', projectPath: CURRENT, settingsScope: 'local' }),
        card({ key: 'p-prj@mkA', name: 'p-prj', scope: 'project', projectPath: CURRENT, settingsScope: 'project' }),
      ]);
      expect(screen.queryByText('harness.plugin.scope.local')).toBeNull();
      const localBadge = screen.getByText(ko.harness.plugin.scope.local);
      const projectBadge = screen.getByText(ko.harness.plugin.scope.project);
      expect(localBadge.className).not.toBe(projectBadge.className);
    });

    it('its toggle is allowed from its own project only', async () => {
      await renderPanel([card({ scope: 'local', projectPath: CURRENT, settingsScope: 'local' })]);
      expect(screen.getByRole('checkbox')).not.toBeDisabled();
    });

    it('another project\'s local install cannot be toggled here', async () => {
      await renderPanel([card({ scope: 'local', projectPath: 'D:\\other', settingsScope: 'user' })]);
      expect(screen.getByRole('checkbox')).toBeDisabled();
    });
  });

  describe('#42 a rewrite clears the notice it resolves', () => {
    const unreadable = () => new ApiError(409, 'HARNESS_ENGINE_UNREADABLE', 'rewrite .claude/settings.json first');

    it('a successful rewrite removes the "rewrite it first" toggle notice', async () => {
      vi.mocked(togglePlugin).mockRejectedValueOnce(unreadable());
      vi.mocked(normalizeEngineJson).mockResolvedValueOnce({ success: true, changed: true, mtime: 'm2', version: 'v2' });
      await renderPanel([card()], [skipped]);

      await userEvent.click(screen.getByRole('checkbox'));
      expect(await screen.findByTestId('plugin-panel-error')).toHaveTextContent('rewrite .claude/settings.json first');

      // A background re-read (an outside change) keeps it — the person has not acted (#31).
      await act(async () => {
        await useHarnessPluginStore.getState().load('my-slug');
      });
      expect(screen.getByTestId('plugin-panel-error')).toBeInTheDocument();

      await rewrite();
      await waitFor(() => expect(screen.queryByTestId('plugin-panel-error')).toBeNull());
    });

    it('a failed rewrite leaves the notice', async () => {
      vi.mocked(togglePlugin).mockRejectedValueOnce(unreadable());
      vi.mocked(normalizeEngineJson).mockRejectedValueOnce(new Error('changed on disk'));
      await renderPanel([card()], [skipped]);

      await userEvent.click(screen.getByRole('checkbox'));
      await screen.findByTestId('plugin-panel-error');
      await rewrite();
      expect(screen.getByTestId('plugin-panel-error')).toHaveTextContent('rewrite .claude/settings.json first');
    });

    it('a notice for another reason stays after a successful rewrite', async () => {
      vi.mocked(togglePlugin).mockRejectedValueOnce(new ApiError(403, 'HARNESS_PLUGIN_SCOPE_DENIED', 'another project'));
      vi.mocked(normalizeEngineJson).mockResolvedValueOnce({ success: true, changed: true, mtime: 'm2', version: 'v2' });
      await renderPanel([card()], [skipped]);

      await userEvent.click(screen.getByRole('checkbox'));
      await screen.findByTestId('plugin-panel-error');
      await rewrite();
      expect(screen.getByTestId('plugin-panel-error')).toHaveTextContent('another project');
    });
  });
});
