/**
 * RU-11.3 v2 #6 · #7 · #9 — the bundle store's answers that outlive their dialog.
 *
 *   #6 the apply request spends the bundle token, so a failed apply goes back to
 *      choosing the file (with the cause) instead of a preview that cannot apply.
 *   #7 a scan answered after another file was chosen (or the dialog reopened)
 *      does not replace the newer preview and token.
 *   #9 an export answered after Cancel downloads nothing.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ImportPreviewResponse } from '@hammoc/shared';

vi.mock('../../services/api/harnessBundleApi', () => ({
  exportBundle: vi.fn(),
  fetchPluginDeps: vi.fn(),
  importPreview: vi.fn(),
  importApply: vi.fn(),
}));
vi.mock('../../utils/downloadFile', () => ({ triggerBlobDownload: vi.fn() }));

import { exportBundle, fetchPluginDeps, importApply, importPreview } from '../../services/api/harnessBundleApi';
import { triggerBlobDownload } from '../../utils/downloadFile';
import { useHarnessBundleStore } from '../harnessBundleStore';

function preview(token: string): ImportPreviewResponse {
  return {
    bundleToken: token,
    manifest: {
      bundleVersion: 1,
      hammocVersion: '1.5.0',
      claudeCodeSpecVersion: null,
      createdAt: '2026-05-23T14:00:00.000Z',
      sourceProjectSlug: 'demo',
      includes: ['skills'],
      secretsPolicy: 'excluded',
      pluginDependencies: [],
      items: [],
    },
    preview: {
      items: [{ domain: 'skill', identity: token, status: 'new', defaultAction: 'overwrite', targetPath: `.claude/skills/${token}/SKILL.md` }],
      missingPlugins: [],
      unknownSections: [],
    },
    compatibility: 'compatible',
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const fileA = new File(['a'], 'a.zip');
const fileB = new File(['b'], 'b.zip');

beforeEach(() => {
  vi.mocked(exportBundle).mockReset();
  vi.mocked(fetchPluginDeps).mockReset();
  vi.mocked(importPreview).mockReset();
  vi.mocked(importApply).mockReset();
  vi.mocked(triggerBlobDownload).mockReset();
  useHarnessBundleStore.getState().close();
});

describe('#6 — a failed apply', () => {
  it('goes back to choosing the file with the cause, dropping the spent token', async () => {
    vi.mocked(importPreview).mockResolvedValue(preview('tok-1'));
    vi.mocked(importApply).mockRejectedValue(new Error('bundle token not found'));
    const store = useHarnessBundleStore.getState();
    store.openImport();
    await store.loadImportPreview('slug', fileA);
    await expect(useHarnessBundleStore.getState().executeImport('slug')).rejects.toThrow();

    const s = useHarnessBundleStore.getState();
    expect(s.importStep).toBe('select');
    expect(s.importPreviewResponse).toBeNull();
    expect(s.error).toBe('bundle token not found');
    expect(s.isImporting).toBe(false);
  });
});

describe('#7 — a scan answered late', () => {
  it('does not replace the preview of the file chosen after it', async () => {
    const a = deferred<ImportPreviewResponse>();
    vi.mocked(importPreview).mockImplementationOnce(() => a.promise).mockResolvedValueOnce(preview('tok-b'));
    const store = useHarnessBundleStore.getState();
    store.openImport();
    const scanA = store.loadImportPreview('slug', fileA);
    await store.loadImportPreview('slug', fileB);
    a.resolve(preview('tok-a'));
    await scanA;

    const s = useHarnessBundleStore.getState();
    expect(s.importPreviewResponse?.bundleToken).toBe('tok-b');
    expect(Object.keys(s.importItemActions)).toEqual(['skill:tok-b']);
  });

  it('does not open a preview in a dialog closed and reopened while it ran', async () => {
    const a = deferred<ImportPreviewResponse>();
    vi.mocked(importPreview).mockImplementationOnce(() => a.promise);
    const store = useHarnessBundleStore.getState();
    store.openImport();
    const scanA = store.loadImportPreview('slug', fileA);
    store.close();
    store.openImport();
    a.resolve(preview('tok-a'));
    await scanA;

    const s = useHarnessBundleStore.getState();
    expect(s.importStep).toBe('select');
    expect(s.importPreviewResponse).toBeNull();
  });

  it('does not put the failure of an abandoned scan on the newer one', async () => {
    const a = deferred<ImportPreviewResponse>();
    vi.mocked(importPreview).mockImplementationOnce(() => a.promise).mockResolvedValueOnce(preview('tok-b'));
    const store = useHarnessBundleStore.getState();
    store.openImport();
    const scanA = store.loadImportPreview('slug', fileA).catch(() => undefined);
    await store.loadImportPreview('slug', fileB);
    a.reject(new Error('boom'));
    await scanA;

    const s = useHarnessBundleStore.getState();
    expect(s.importStep).toBe('preview');
    expect(s.error).toBeNull();
  });
});

describe('#9 — Cancel during an export', () => {
  it('downloads nothing when the answer comes after Cancel', async () => {
    vi.mocked(fetchPluginDeps).mockResolvedValue({ pluginDependencies: [] } as never);
    const answer = deferred<{ blob: Blob; filename: string }>();
    vi.mocked(exportBundle).mockImplementationOnce(() => answer.promise as never);
    const store = useHarnessBundleStore.getState();
    await store.openExport('slug');
    useHarnessBundleStore.getState().setSecretsPolicy('included-explicit');
    useHarnessBundleStore.getState().setAcknowledgedSecretInclusion(true);
    const run = useHarnessBundleStore.getState().executeExport('slug');
    useHarnessBundleStore.getState().close();
    answer.resolve({ blob: new Blob(['zip']), filename: 'demo-WITH-SECRETS.zip' });
    await run;

    expect(triggerBlobDownload).not.toHaveBeenCalled();
    expect(useHarnessBundleStore.getState().lastExportSuccess).toBeNull();
  });

  it('still downloads when the dialog stays open', async () => {
    vi.mocked(fetchPluginDeps).mockResolvedValue({ pluginDependencies: [] } as never);
    vi.mocked(exportBundle).mockResolvedValue({ blob: new Blob(['zip']), filename: 'demo.zip' } as never);
    await useHarnessBundleStore.getState().openExport('slug');
    await useHarnessBundleStore.getState().executeExport('slug');
    expect(triggerBlobDownload).toHaveBeenCalledTimes(1);
  });
});
