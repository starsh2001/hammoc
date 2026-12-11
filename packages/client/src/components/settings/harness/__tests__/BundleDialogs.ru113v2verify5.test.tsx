/**
 * RU-11.3 v2 #23 · #24 · #25 — the bundle dialogs (verify5 round).
 *
 *   #23 no internal key or English literal reaches the screen: section and domain
 *       names, the scan-in-progress line, the malformed bundle's details summary,
 *       the close button's name.
 *   #24 a finished export closes the dialog (its toast outlives it); a failed one
 *       stays open with the error.
 *   #25 Escape closes either dialog like ×.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import type { ImportPreviewResponse } from '@hammoc/shared';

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
vi.mock('../../../../utils/downloadFile', () => ({ triggerBlobDownload: vi.fn() }));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

import { toast } from 'sonner';
import { exportBundle, fetchPluginDeps, importPreview } from '../../../../services/api/harnessBundleApi';
import { useHarnessBundleStore } from '../../../../stores/harnessBundleStore';
import { BundleExportDialog } from '../BundleExportDialog';
import { BundleImportDialog } from '../BundleImportDialog';

const preview = (over: Partial<ImportPreviewResponse> = {}): ImportPreviewResponse => ({
  bundleToken: 'tok',
  compatibility: 'compatible',
  manifest: { bundleVersion: 1, secretsPolicy: 'excluded', pluginDependencies: [] },
  preview: {
    items: [{ domain: 'skill', identity: 'foo', targetPath: '.claude/skills/foo/SKILL.md', status: 'new', defaultAction: 'overwrite' }],
    missingPlugins: [],
    unknownSections: [],
  },
  ...over,
} as unknown as ImportPreviewResponse);

beforeEach(() => {
  vi.mocked(exportBundle).mockReset();
  vi.mocked(fetchPluginDeps).mockReset().mockResolvedValue({ pluginDependencies: [] } as never);
  vi.mocked(importPreview).mockReset();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast).mockClear();
  useHarnessBundleStore.getState().close();
});

describe('#23 — translated names only', () => {
  it('export: section checkboxes and the close button use translation keys', async () => {
    await act(async () => { await useHarnessBundleStore.getState().openExport('demo'); });
    render(<BundleExportDialog projectSlug="demo" />);
    const label = screen.getByTestId('bundle-export-section-skills').closest('label')!;
    expect(label).toHaveTextContent('harness.tools.bundle.sections.skills');
    expect(screen.getByRole('button', { name: 'button.close' })).toBeInTheDocument();
  });

  it('import: the scan line is not the export one; a preview row names the section', async () => {
    let resolve!: (v: ImportPreviewResponse) => void;
    vi.mocked(importPreview).mockReturnValue(new Promise((r) => { resolve = r; }));
    act(() => useHarnessBundleStore.getState().openImport());
    render(<BundleImportDialog projectSlug="demo" />);
    expect(screen.getByRole('button', { name: 'button.close' })).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('bundle-import-file-input'), {
      target: { files: [new File(['z'], 'a.zip', { type: 'application/zip' })] },
    });
    expect(screen.getByTestId('bundle-import-scanning')).toHaveTextContent('harness.tools.bundle.importPreview.scanning');
    await act(async () => { resolve(preview()); });
    const row = screen.getByTestId('bundle-import-item-skill:foo');
    expect(row).toHaveTextContent('harness.tools.bundle.sections.skills · foo');
  });

  it('import: a malformed bundle\'s details summary is translated', async () => {
    vi.mocked(importPreview).mockResolvedValue(
      preview({ compatibility: 'malformed', compatibilityDetail: { jsonError: 'Unexpected token' } } as never),
    );
    act(() => useHarnessBundleStore.getState().openImport());
    render(<BundleImportDialog projectSlug="demo" />);
    await act(async () => {
      fireEvent.change(screen.getByTestId('bundle-import-file-input'), {
        target: { files: [new File(['z'], 'a.zip', { type: 'application/zip' })] },
      });
    });
    expect(screen.getByText('harness.tools.bundle.compat.details')).toBeInTheDocument();
    expect(screen.queryByText('Details')).toBeNull();
  });
});

describe('#24 — a finished export closes the dialog', () => {
  it('success: one toast, then closed', async () => {
    vi.mocked(exportBundle).mockResolvedValue({ blob: new Blob(['z']), filename: 'x.zip' } as never);
    await act(async () => { await useHarnessBundleStore.getState().openExport('demo'); });
    render(<BundleExportDialog projectSlug="demo" />);
    await act(async () => { fireEvent.click(screen.getByTestId('bundle-export-submit')); });
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(useHarnessBundleStore.getState().exportDialogOpen).toBe(false);
    expect(screen.queryByTestId('bundle-export-dialog')).toBeNull();
  });

  it('plaintext-secret policy: the 5-second toast, then closed', async () => {
    vi.mocked(exportBundle).mockResolvedValue({ blob: new Blob(['z']), filename: 'x-WITH-SECRETS.zip' } as never);
    await act(async () => { await useHarnessBundleStore.getState().openExport('demo'); });
    act(() => {
      useHarnessBundleStore.getState().setSecretsPolicy('included-explicit');
      useHarnessBundleStore.getState().setAcknowledgedSecretInclusion(true);
    });
    render(<BundleExportDialog projectSlug="demo" />);
    await act(async () => { fireEvent.click(screen.getByTestId('bundle-export-submit')); });
    expect(toast).toHaveBeenCalledWith('harness.tools.bundle.secretsPolicy.includedExplicitDownloadToast', { duration: 5000 });
    expect(screen.queryByTestId('bundle-export-dialog')).toBeNull();
  });

  it('failure: stays open with the error', async () => {
    vi.mocked(exportBundle).mockRejectedValue(new Error('boom'));
    await act(async () => { await useHarnessBundleStore.getState().openExport('demo'); });
    render(<BundleExportDialog projectSlug="demo" />);
    await act(async () => { fireEvent.click(screen.getByTestId('bundle-export-submit')); });
    expect(screen.getByTestId('bundle-export-error')).toHaveTextContent('boom');
    expect(useHarnessBundleStore.getState().exportDialogOpen).toBe(true);
  });
});

describe('#25 — Escape closes the bundle dialogs', () => {
  it('export', async () => {
    await act(async () => { await useHarnessBundleStore.getState().openExport('demo'); });
    render(<BundleExportDialog projectSlug="demo" />);
    act(() => { fireEvent.keyDown(document, { key: 'Escape' }); });
    expect(useHarnessBundleStore.getState().exportDialogOpen).toBe(false);
  });

  it('import', () => {
    act(() => useHarnessBundleStore.getState().openImport());
    render(<BundleImportDialog projectSlug="demo" />);
    act(() => { fireEvent.keyDown(document, { key: 'Escape' }); });
    expect(useHarnessBundleStore.getState().importDialogOpen).toBe(false);
  });
});
