/**
 * RU-11.3 v2 verify13 #39 · #40 — workbench text and the bundle file picker.
 *
 *   #39 the app draws translations as plain text — nothing turns a markdown code mark into a
 *       code font — so a backtick in a translation reached the screen as a backtick ("…로컬
 *       설정(`~/.claude.json`)으로 이동"). No client translation may carry a paired backtick,
 *       except where the backtick is the syntax being described.
 *   #40 the bundle import box showed the browser's own file input: its button and "no file
 *       chosen" are in the browser's language, not the app's, and the app's style reset draws
 *       that button as bare text. The input is hidden and an app button opens it, as every
 *       other file picker in the app does.
 *
 * Rendered with the real translations.
 */

import { afterAll, afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, cleanup, render, screen, fireEvent } from '@testing-library/react';
import i18n from '../../../../i18n';

vi.mock('../../../../services/api/harnessBundleApi', () => ({
  exportBundle: vi.fn(),
  fetchPluginDeps: vi.fn(),
  importPreview: vi.fn(),
  importApply: vi.fn(),
}));

import { importPreview } from '../../../../services/api/harnessBundleApi';
import { useHarnessBundleStore } from '../../../../stores/harnessBundleStore';
import { BundleImportDialog } from '../BundleImportDialog';
import { SecretOnSharedDialog } from '../SecretOnSharedDialog';

const LANGUAGES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;
const NAMESPACES = ['common', 'settings', 'board', 'chat', 'auth', 'notification'] as const;

/** Backticks that are the syntax the text describes, or text no screen shows. */
const BACKTICK_ALLOWED = new Map([
  ['settings:harness.command.editor.warnings.bashWithoutAllowedTool', 'the !`…` shell-run syntax itself'],
  ['board:promote.issueFileRef', 'prompt text for the engine, en only, no screen reads it'],
]);

function leaves(obj: unknown, prefix = ''): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [key, value] of Object.entries((obj ?? {}) as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object') out.push(...leaves(value, path));
    else out.push([path, String(value)]);
  }
  return out;
}

afterEach(cleanup);
afterAll(() => i18n.changeLanguage('ko'));

describe('#39 — translations carry no markdown code marks', () => {
  it.each(LANGUAGES)('%s', (lng) => {
    const offending = NAMESPACES.flatMap((ns) =>
      leaves(i18n.getResourceBundle(lng, ns))
        .filter(([key, text]) => /`[^`]+`/.test(text) && !BACKTICK_ALLOWED.has(`${ns}:${key}`))
        .map(([key, text]) => `${ns}:${key}: ${text}`),
    );
    expect(offending).toEqual([]);
  });

  it('every allowed backtick is still there and still needs the exception', () => {
    for (const full of BACKTICK_ALLOWED.keys()) {
      const [ns, key] = full.split(':');
      expect(i18n.getResource('en', ns, key), full).toMatch(/`[^`]+`/);
    }
  });

  it.each(LANGUAGES)('%s: the MCP secret block dialog shows no backtick', async (lng) => {
    await i18n.changeLanguage(lng);
    render(
      <SecretOnSharedDialog
        targetPath=".mcp.json"
        bodyKey="harness.tools.secretOnShared.bodyMcp"
        actionLabelKey="harness.tools.secretOnShared.action.routeToLocalMcp"
        newFilePath=".claude/settings.local.json"
        secretLocations={['mcpServers.github.env.GITHUB_TOKEN']}
        onMoveToLocal={vi.fn()}
        onMarkNotSecret={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    const move = screen.getByTestId('secret-on-shared-move-to-local');
    expect(move.textContent).toContain('~/.claude.json');
    expect(document.body.textContent).not.toContain('`');
  });
});

describe('#40 — the bundle file picker is an app button', () => {
  beforeEach(() => {
    vi.mocked(importPreview).mockReset();
    useHarnessBundleStore.getState().close();
    act(() => useHarnessBundleStore.getState().openImport());
  });

  it.each(LANGUAGES)('%s: the browser file input is hidden and the app button opens it', async (lng) => {
    await i18n.changeLanguage(lng);
    render(<BundleImportDialog projectSlug="demo" />);
    const input = screen.getByTestId('bundle-import-file-input') as HTMLInputElement;
    expect(input.className).toContain('hidden');
    const button = screen.getByTestId('bundle-import-choose-file');
    expect(button.textContent).toBe(i18n.getResource(lng, 'settings', 'harness.tools.bundle.importPreview.chooseFile'));
    const click = vi.spyOn(input, 'click');
    fireEvent.click(button);
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('choosing a file through the hidden input still loads the preview', async () => {
    vi.mocked(importPreview).mockRejectedValue(new Error('bad zip'));
    render(<BundleImportDialog projectSlug="demo" />);
    const input = screen.getByTestId('bundle-import-file-input') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(input, { target: { files: [new File(['z'], 'a.zip', { type: 'application/zip' })] } });
    });
    expect(importPreview).toHaveBeenCalledTimes(1);
    // The failed pick is cleared so choosing the same ZIP again is a change (#10).
    expect(input.value).toBe('');
    expect(screen.getByTestId('bundle-import-choose-file')).toBeInTheDocument();
  });
});
