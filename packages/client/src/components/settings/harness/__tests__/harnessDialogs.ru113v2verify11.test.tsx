/**
 * RU-11.3 v2 verify11 #34 · #35 · #36 · #37 — workbench dialog frames.
 *
 *   #34 the bundle import / export and Lint-rule boxes keep their side margins
 *       on a phone: a `w-full mx-4` flex child only shrinks to make room for its
 *       margins when `min-w-0` lets it go below its content's minimum width (a
 *       long `truncate` path pinned the import box to the screen edges); the
 *       Lint-rule box had no margin at all.
 *   #35 the marketplace guide's close is an icon with padding, not an 11px `×`.
 *   #36 the import preview's secrets-policy cue is a line in the preview, not an
 *       app toast that covered the dialog's title and close.
 *   #37 a Lint-rule checkbox does not shrink beside a long description.
 *
 * jsdom does no layout, so the frames are pinned by the classes that decide it.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { LINT_RULE_DEFAULTS, LINT_RULE_IDS, type ImportPreviewResponse } from '@hammoc/shared';

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => key,
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});
vi.mock('../../../../services/api/harnessBundleApi', () => ({
  exportBundle: vi.fn(),
  fetchPluginDeps: vi.fn(),
  importPreview: vi.fn(),
  importApply: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

import { toast } from 'sonner';
import { fetchPluginDeps, importPreview } from '../../../../services/api/harnessBundleApi';
import { useHarnessBundleStore } from '../../../../stores/harnessBundleStore';
import { useHarnessLintStore } from '../../../../stores/harnessLintStore';
import { BundleExportDialog } from '../BundleExportDialog';
import { BundleImportDialog } from '../BundleImportDialog';
import { LintRulePreferencesDialog } from '../LintRulePreferencesDialog';
import { InstallGuideModal } from '../marketplace/InstallGuideModal';

const preview = (secretsPolicy: string): ImportPreviewResponse => ({
  bundleToken: 'tok',
  compatibility: 'compatible',
  manifest: { bundleVersion: 1, secretsPolicy, pluginDependencies: [] },
  preview: {
    items: [{ domain: 'skill', identity: 'foo', targetPath: '.claude/skills/foo/SKILL.md', status: 'new', defaultAction: 'overwrite' }],
    missingPlugins: [],
    unknownSections: [],
  },
} as unknown as ImportPreviewResponse);

async function openImportWith(policy: string) {
  vi.mocked(importPreview).mockResolvedValue(preview(policy));
  act(() => useHarnessBundleStore.getState().openImport());
  render(<BundleImportDialog projectSlug="demo" />);
  await act(async () => {
    fireEvent.change(screen.getByTestId('bundle-import-file-input'), {
      target: { files: [new File(['z'], 'a.zip', { type: 'application/zip' })] },
    });
  });
}

beforeEach(() => {
  vi.mocked(fetchPluginDeps).mockReset().mockResolvedValue({ pluginDependencies: [] } as never);
  vi.mocked(importPreview).mockReset();
  vi.mocked(toast).mockClear();
  useHarnessBundleStore.getState().close();
  useHarnessLintStore.getState().reset();
  useHarnessLintStore.setState({ rulePreferences: { ...LINT_RULE_DEFAULTS } });
});

describe('#34 — dialog boxes keep their margins on a phone', () => {
  it('import box', async () => {
    await openImportWith('excluded');
    const box = screen.getByTestId('bundle-import-dialog').firstElementChild!;
    expect(box).toHaveClass('w-full', 'mx-4', 'min-w-0');
  });

  it('export box', async () => {
    await act(async () => { await useHarnessBundleStore.getState().openExport('demo'); });
    render(<BundleExportDialog projectSlug="demo" />);
    const box = screen.getByTestId('bundle-export-dialog').firstElementChild!;
    expect(box).toHaveClass('w-full', 'mx-4', 'min-w-0');
  });

  it('Lint-rule box', () => {
    render(<LintRulePreferencesDialog open={true} onClose={() => {}} />);
    const box = screen.getByTestId('lint-rule-prefs-dialog').firstElementChild!;
    expect(box).toHaveClass('w-full', 'mx-4', 'min-w-0');
  });
});

describe('#35 — the marketplace guide close is a padded icon', () => {
  it.each(['add', 'install', 'uninstall'] as const)('%s mode', (mode) => {
    render(<InstallGuideModal mode={mode} entryKey="x@m" onClose={vi.fn()} />);
    const close = screen.getByTestId('marketplace-modal-close');
    expect(close).toHaveClass('p-1', 'shrink-0');
    expect(close.querySelector('svg')).toHaveClass('w-4', 'h-4');
    expect(close).not.toHaveTextContent('×');
  });
});

describe('#36 — the secrets-policy cue is a line in the preview', () => {
  it.each([
    ['excluded', 'harness.tools.bundle.secretsPolicy.excludedImportToast'],
    ['placeholder', 'harness.tools.bundle.secretsPolicy.placeholderImportToast'],
  ])('%s: notice in the dialog, no toast', async (policy, key) => {
    await openImportWith(policy);
    expect(screen.getByTestId('bundle-import-secrets-notice')).toHaveTextContent(key);
    expect(toast).not.toHaveBeenCalled();
  });

  it('included-explicit: no such notice (its own acknowledge block stands)', async () => {
    await openImportWith('included-explicit');
    expect(screen.queryByTestId('bundle-import-secrets-notice')).toBeNull();
    expect(screen.getByTestId('bundle-import-incoming-ack')).toBeInTheDocument();
  });
});

describe('#37 — Lint-rule checkboxes do not shrink', () => {
  it('every toggle carries shrink-0', () => {
    render(<LintRulePreferencesDialog open={true} onClose={() => {}} />);
    for (const id of LINT_RULE_IDS) {
      expect(screen.getByTestId(`lint-rule-toggle-${id}`)).toHaveClass('h-4', 'w-4', 'shrink-0');
    }
  });
});
