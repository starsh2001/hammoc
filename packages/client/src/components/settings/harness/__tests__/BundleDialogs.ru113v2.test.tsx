/**
 * RU-11.3 v2 #8 · #10 — the bundle dialogs.
 *
 *   #8 the export sends only the sections the dialog shows checked: the hidden
 *      `bmad` section of the default selection is never exported, and with every
 *      shown section off the button is disabled.
 *   #10 after a failed scan the file input is cleared, so choosing the same ZIP
 *       again (the retry) is a change.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { BUNDLE_SECTIONS } from '@hammoc/shared';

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

import { exportBundle, fetchPluginDeps, importPreview } from '../../../../services/api/harnessBundleApi';
import { useHarnessBundleStore } from '../../../../stores/harnessBundleStore';
import { BundleExportDialog } from '../BundleExportDialog';
import { BundleImportDialog } from '../BundleImportDialog';

beforeEach(() => {
  vi.mocked(exportBundle).mockReset();
  vi.mocked(fetchPluginDeps).mockReset().mockResolvedValue({ pluginDependencies: [] } as never);
  vi.mocked(importPreview).mockReset();
  useHarnessBundleStore.getState().close();
});

describe('#8 — export sends the checked sections the dialog shows', () => {
  it('never sends the hidden bmad section', async () => {
    expect(BUNDLE_SECTIONS).toContain('bmad');
    vi.mocked(exportBundle).mockResolvedValue({ blob: new Blob(['z']), filename: 'x.zip' } as never);
    await act(async () => { await useHarnessBundleStore.getState().openExport('demo'); });
    render(<BundleExportDialog projectSlug="demo" />);
    expect(screen.queryByTestId('bundle-export-section-bmad')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByTestId('bundle-export-submit')); });

    const sent = vi.mocked(exportBundle).mock.calls[0][0].includes;
    expect(sent).not.toContain('bmad');
    expect(sent).toEqual(BUNDLE_SECTIONS.filter((s) => s !== 'bmad'));
  });

  it('disables the button once every shown section is off', async () => {
    await act(async () => { await useHarnessBundleStore.getState().openExport('demo'); });
    render(<BundleExportDialog projectSlug="demo" />);
    for (const s of BUNDLE_SECTIONS.filter((x) => x !== 'bmad')) {
      fireEvent.click(screen.getByTestId(`bundle-export-section-${s}`));
    }
    expect((screen.getByTestId('bundle-export-submit') as HTMLButtonElement).disabled).toBe(true);
  });

  it('sends bmad when the dialog shows it', async () => {
    vi.mocked(exportBundle).mockResolvedValue({ blob: new Blob(['z']), filename: 'x.zip' } as never);
    await act(async () => { await useHarnessBundleStore.getState().openExport('demo'); });
    render(<BundleExportDialog projectSlug="demo" bmadEnabled />);
    await act(async () => { fireEvent.click(screen.getByTestId('bundle-export-submit')); });
    expect(vi.mocked(exportBundle).mock.calls[0][0].includes).toContain('bmad');
  });
});

describe('#10 — retrying the same file after a failed scan', () => {
  it('clears the file input so the same file is a change again', async () => {
    vi.mocked(importPreview).mockRejectedValue(new Error('network'));
    act(() => useHarnessBundleStore.getState().openImport());
    render(<BundleImportDialog projectSlug="demo" />);
    const input = screen.getByTestId('bundle-import-file-input') as HTMLInputElement;
    const zip = new File(['z'], 'a.zip', { type: 'application/zip' });
    // jsdom lets the value be set to '' only; a chosen file is reflected through `files`.
    let value = 'C:\\fakepath\\a.zip';
    Object.defineProperty(input, 'value', {
      configurable: true,
      get: () => value,
      set: (v: string) => { value = v; },
    });
    await act(async () => {
      fireEvent.change(input, { target: { files: [zip] } });
    });
    expect(screen.getByTestId('bundle-import-error')).toBeInTheDocument();
    expect(input.value).toBe('');
  });
});
