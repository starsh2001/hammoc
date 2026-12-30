/**
 * RU-10.2.1 v2 verify7 new-A: the harness bundle leaves methodology-installed
 * paths (BMad command mirror, GroveSpec / WeaveDoc skills) to the methodology.
 * The export dialog says so in a fixed line under the section checkboxes; the
 * import preview says, per methodology, how many bundle items it will not
 * import (they are not conflict rows).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ImportPreviewResponse } from '@hammoc/shared';
import { BundleExportDialog } from '../BundleExportDialog';
import { BundleImportDialog } from '../BundleImportDialog';
import { useHarnessBundleStore } from '../../../../stores/harnessBundleStore';

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) =>
        opts && Object.keys(opts).length > 0 ? `${key}|${JSON.stringify(opts)}` : key,
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

vi.mock('../../../../services/api/harnessBundleApi', () => ({
  exportBundle: vi.fn(),
  fetchPluginDeps: vi.fn().mockResolvedValue({ pluginDependencies: [] }),
  importPreview: vi.fn(),
  importApply: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

function previewWith(methodologyOwned: ImportPreviewResponse['preview']['methodologyOwned']): ImportPreviewResponse {
  return {
    bundleToken: 'token-abc',
    manifest: {
      bundleVersion: 1,
      hammocVersion: '1.5.0',
      claudeCodeSpecVersion: null,
      createdAt: '2026-11-18T00:00:00.000Z',
      sourceProjectSlug: 'demo',
      includes: ['commands', 'skills'],
      secretsPolicy: 'excluded',
      pluginDependencies: [],
      items: [],
    },
    preview: {
      items: [
        {
          domain: 'command',
          identity: '/review',
          status: 'new',
          defaultAction: 'overwrite',
          targetPath: '.claude/commands/review.md',
        },
      ],
      missingPlugins: [],
      unknownSections: [],
      methodologyOwned,
    },
    compatibility: 'compatible',
  };
}

function seedImportPreview(preview: ImportPreviewResponse) {
  useHarnessBundleStore.setState({
    importDialogOpen: true,
    importStep: 'preview',
    importPreviewResponse: preview,
    importItemActions: { 'command:/review': 'overwrite' },
    importAcknowledged: true,
  });
}

beforeEach(() => {
  useHarnessBundleStore.getState().close();
});

describe('bundle dialogs — RU-10.2.1 v2 verify7 methodology-owned paths', () => {
  it('export dialog shows the fixed methodology note under the section checkboxes', () => {
    useHarnessBundleStore.setState({ exportDialogOpen: true, exportPluginDeps: [] });
    render(<BundleExportDialog projectSlug="demo" />);
    expect(screen.getByTestId('bundle-export-methodology-note').textContent).toBe(
      'harness.tools.bundle.export.methodologyOwnedNote',
    );
  });

  it('import preview says per methodology how many items it leaves out, and they are not rows', () => {
    seedImportPreview(
      previewWith([
        { domain: 'command', identity: '/BMad:agents:sm', methodology: 'bmad' },
        { domain: 'command', identity: '/BMad:tasks:create-doc', methodology: 'bmad' },
        { domain: 'skill', identity: 'grovespec-plan', methodology: 'grovespec' },
      ]),
    );
    render(<BundleImportDialog projectSlug="demo" />);
    const lines = Array.from(screen.getByTestId('bundle-import-methodology-owned').querySelectorAll('p')).map(
      (p) => p.textContent,
    );
    expect(lines).toEqual([
      `harness.tools.bundle.compat.methodologyOwnedNotice|${JSON.stringify({ methodology: 'BMad v4', count: 2 })}`,
      `harness.tools.bundle.compat.methodologyOwnedNotice|${JSON.stringify({ methodology: 'GroveSpec', count: 1 })}`,
    ]);
    expect(screen.queryByTestId('bundle-import-action-command:/BMad:agents:sm')).not.toBeInTheDocument();
  });

  it('import preview shows no methodology line when nothing was left out (or an older server sent no field)', () => {
    seedImportPreview(previewWith(undefined));
    render(<BundleImportDialog projectSlug="demo" />);
    expect(screen.queryByTestId('bundle-import-methodology-owned')).not.toBeInTheDocument();
  });
});
