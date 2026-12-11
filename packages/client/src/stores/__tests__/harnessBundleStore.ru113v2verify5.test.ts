/**
 * RU-11.3 v2 #26 — the apply is this tab's own write (the watcher tells only the
 * other tabs), so a successful apply re-reads the lists it wrote into and the
 * share scope; an apply that wrote nothing, or failed, re-reads nothing.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ImportApplySummary, ImportPreviewResponse } from '@hammoc/shared';

const { loads, store } = vi.hoisted(() => ({
  store: (state: Record<string, unknown>) => ({ getState: () => state }),
  loads: {
    skill: vi.fn(() => Promise.resolve()),
    command: vi.fn(() => Promise.resolve()),
    agent: vi.fn(() => Promise.resolve()),
    hook: vi.fn(() => Promise.resolve()),
    mcp: vi.fn(() => Promise.resolve()),
    claudeMd: vi.fn(() => Promise.resolve()),
    bmad: vi.fn(() => Promise.resolve()),
    shareScope: vi.fn(() => Promise.resolve()),
  },
}));

vi.mock('../../services/api/harnessBundleApi', () => ({
  exportBundle: vi.fn(),
  fetchPluginDeps: vi.fn(),
  importPreview: vi.fn(),
  importApply: vi.fn(),
}));
vi.mock('../../utils/downloadFile', () => ({ triggerBlobDownload: vi.fn() }));
vi.mock('../harnessSkillStore', () => ({ useHarnessSkillStore: store({ load: loads.skill }) }));
vi.mock('../harnessCommandStore', () => ({ useHarnessCommandStore: store({ load: loads.command }) }));
vi.mock('../harnessAgentStore', () => ({ useHarnessAgentStore: store({ load: loads.agent }) }));
vi.mock('../harnessHookStore', () => ({ useHarnessHookStore: store({ load: loads.hook }) }));
vi.mock('../harnessMcpStore', () => ({ useHarnessMcpStore: store({ load: loads.mcp }) }));
vi.mock('../claudeMdStore', () => ({ useClaudeMdStore: store({ load: loads.claudeMd }) }));
vi.mock('../bmadCoreConfigStore', () => ({ useBmadCoreConfigStore: store({ load: loads.bmad, projectSlug: 'demo' }) }));
vi.mock('../harnessShareScopeStore', () => ({ useHarnessShareScopeStore: store({ reloadAll: loads.shareScope }) }));

import { importApply } from '../../services/api/harnessBundleApi';
import { useHarnessBundleStore } from '../harnessBundleStore';

const preview = {
  bundleToken: 'tok',
  manifest: { secretsPolicy: 'excluded', pluginDependencies: [] },
  preview: { items: [], missingPlugins: [], unknownSections: [] },
  compatibility: 'compatible',
} as unknown as ImportPreviewResponse;

function summary(results: ImportApplySummary['results']): ImportApplySummary {
  return {
    applied: results.filter((r) => r.status === 'applied').length,
    skipped: results.filter((r) => r.status === 'skipped').length,
    renamed: results.filter((r) => r.status === 'renamed').length,
    results,
  };
}

beforeEach(() => {
  Object.values(loads).forEach((f) => f.mockClear());
  vi.mocked(importApply).mockReset();
  useHarnessBundleStore.getState().close();
  useHarnessBundleStore.setState({ importDialogOpen: true, importStep: 'preview', importPreviewResponse: preview });
});

describe('RU-11.3 v2 #26 — the apply re-reads what it wrote', () => {
  it('each written domain is re-read once, with the share scope', async () => {
    vi.mocked(importApply).mockResolvedValue(summary([
      { domain: 'skill', identity: 'a', action: 'overwrite', status: 'applied' },
      { domain: 'skill', identity: 'b', action: 'rename', status: 'renamed' },
      { domain: 'mcp', identity: 'm', action: 'overwrite', status: 'applied' },
      { domain: 'claude-md', identity: 'CLAUDE.md', action: 'appendSection', status: 'applied' },
      { domain: 'hook', identity: 'h', action: 'skip', status: 'skipped' },
    ]));
    await useHarnessBundleStore.getState().executeImport('demo');
    expect(loads.skill).toHaveBeenCalledTimes(1);
    expect(loads.skill).toHaveBeenCalledWith('demo');
    expect(loads.mcp).toHaveBeenCalledWith('demo');
    expect(loads.claudeMd).toHaveBeenCalledWith('project', 'demo');
    expect(loads.hook).not.toHaveBeenCalled();
    expect(loads.command).not.toHaveBeenCalled();
    expect(loads.shareScope).toHaveBeenCalledWith('demo');
  });

  it('everything skipped — nothing re-read', async () => {
    vi.mocked(importApply).mockResolvedValue(summary([
      { domain: 'skill', identity: 'a', action: 'skip', status: 'skipped' },
    ]));
    await useHarnessBundleStore.getState().executeImport('demo');
    Object.values(loads).forEach((f) => expect(f).not.toHaveBeenCalled());
  });

  it('a failed apply — nothing re-read', async () => {
    vi.mocked(importApply).mockRejectedValue(new Error('boom'));
    await expect(useHarnessBundleStore.getState().executeImport('demo')).rejects.toThrow('boom');
    Object.values(loads).forEach((f) => expect(f).not.toHaveBeenCalled());
  });
});
