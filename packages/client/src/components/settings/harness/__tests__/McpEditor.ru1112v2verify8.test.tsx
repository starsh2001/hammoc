/**
 * RU-11.1.2 v2 #25 (owner answer ⓐ, verify8) — McpEditor: "Delete server" (Story 28.3
 * AC1(d)). The delete asks first, goes to the source picked with the generation last read,
 * drops a change still waiting out the debounce, shows the "next message" banner and closes;
 * a STALE delete keeps the editor open with the disk version; a plugin source offers none.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import type { HarnessMcpCard, HarnessMcpReadResponse } from '@hammoc/shared';

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) =>
        opts && typeof opts === 'object' && opts.defaultValue ? String(opts.defaultValue) : key,
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value, onChange }: { value: string; onChange?: (v: string) => void }) => (
    <textarea data-testid="cm-mock" value={value} onChange={(e) => onChange?.(e.target.value)} />
  ),
}));

vi.mock('@codemirror/lang-json', () => ({
  json: () => ({ extension: 'json-mock' }),
}));

vi.mock('../../../../services/api/harnessMcpsApi', () => ({
  listMcps: vi.fn(),
  copyMcp: vi.fn(),
  readMcp: vi.fn(),
  updateMcp: vi.fn(),
  deleteMcp: vi.fn(),
}));

vi.mock('../../../../services/secretOnSharedRouter', () => ({
  getActionLabelKey: () => 'harness.tools.secretOnShared.action.routeToLocalMcp',
  routeToLocal: vi.fn(),
  appendGitignorePattern: vi.fn(),
  describeSiblingNotIgnorable: () => ({ key: 'k', params: {} }),
  REQUIRED_LOCAL_PATTERN: '**/.claude/**/*.local.*',
}));

import { deleteMcp, listMcps, readMcp, updateMcp } from '../../../../services/api/harnessMcpsApi';
import { ApiError } from '../../../../services/api/client';
import { useHarnessMcpStore } from '../../../../stores/harnessMcpStore';
import { McpEditor } from '../McpEditor';

const mockedRead = vi.mocked(readMcp);
const mockedUpdate = vi.mocked(updateMcp);
const mockedDelete = vi.mocked(deleteMcp);
const mockedList = vi.mocked(listMcps);

function card(scope: 'project' | 'plugin' = 'project', disabledByBackup = false): HarnessMcpCard {
  return {
    name: 'demo',
    activeType: 'stdio',
    enabled: !disabledByBackup,
    activeScope: scope,
    sources: [{
      scope,
      ...(scope === 'project' ? { projectSlug: 'slug' } : { pluginKey: 'p@m' }),
      absoluteFile: disabledByBackup ? '/p/.claude/mcp.disabled.json' : '/p/.mcp.json',
      sourceFileKind: 'mcp.json',
      config: { command: 'echo' },
      mtime: 'm1',
      version: 'v1',
      disabledByBackup,
    }],
  };
}

function readOf(disabledByBackup = false): HarnessMcpReadResponse {
  return {
    source: { scope: 'project', projectSlug: 'slug', absoluteFile: '/p/.mcp.json', sourceFileKind: 'mcp.json' },
    config: { command: 'echo' },
    raw: JSON.stringify({ command: 'echo' }, null, 2),
    mtime: 'm1',
    version: 'v1',
    disabledByBackup,
  };
}

async function openEditor(c = card(), read = readOf()) {
  mockedRead.mockResolvedValue(read);
  const onClose = vi.fn();
  await act(async () => {
    render(<McpEditor card={c} projectSlug="slug" onClose={onClose} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  await screen.findByText('harness.mcp.editor.type');
  return { onClose };
}

const confirmDelete = () => {
  fireEvent.click(screen.getByTestId('mcp-editor-delete'));
  fireEvent.click(screen.getByRole('button', { name: 'harness.mcp.editor.delete.submit' }));
};

describe('McpEditor — RU-11.1.2 v2 #25 delete', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useHarnessMcpStore.getState().reset();
    mockedList.mockResolvedValue({ cards: [], malformed: [], userFileKind: 'claude.json', disableStrategy: 'backup' });
  });

  it('asks first, then deletes from the source picked and closes with the banner', async () => {
    const { onClose } = await openEditor();
    mockedDelete.mockResolvedValue({ success: true });
    fireEvent.click(screen.getByTestId('mcp-editor-delete'));
    expect(screen.getByText('harness.mcp.editor.delete.confirm')).toBeInTheDocument();
    expect(mockedDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'harness.mcp.editor.delete.submit' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockedDelete).toHaveBeenCalledTimes(1);
    expect(mockedDelete).toHaveBeenCalledWith(
      'demo',
      { scope: 'project', projectSlug: 'slug' },
      { expectedMtime: 'm1', expectedVersion: 'v1' },
    );
    expect(useHarnessMcpStore.getState().bannerVisible).toBe(true);
  });

  it('a turned-off server is deleted too (the server resolves its backup)', async () => {
    const { onClose } = await openEditor(card('project', true), readOf(true));
    mockedDelete.mockResolvedValue({ success: true });
    confirmDelete();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockedDelete).toHaveBeenCalledWith('demo', { scope: 'project', projectSlug: 'slug' }, expect.anything());
  });

  it('cancel deletes nothing', async () => {
    const { onClose } = await openEditor();
    fireEvent.click(screen.getByTestId('mcp-editor-delete'));
    fireEvent.click(screen.getByRole('button', { name: 'button.cancel' }));
    expect(mockedDelete).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a change still waiting out the debounce is dropped, not sent after the delete', async () => {
    const { onClose } = await openEditor();
    mockedDelete.mockResolvedValue({ success: true });
    fireEvent.change(screen.getByDisplayValue('echo'), { target: { value: 'node' } });
    confirmDelete();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    await act(() => new Promise<void>((r) => setTimeout(r, 500)));
    expect(mockedUpdate).not.toHaveBeenCalled();
  });

  it('a STALE delete keeps the editor open and shows the disk version', async () => {
    const { onClose } = await openEditor();
    mockedDelete.mockRejectedValue(new ApiError(409, 'HARNESS_STALE_WRITE', 'changed'));
    confirmDelete();
    await screen.findByText('harness.mcp.editor.staleBanner');
    expect(onClose).not.toHaveBeenCalled();
    expect(useHarnessMcpStore.getState().bannerVisible).toBe(false);
  });

  it('a plugin source offers no delete', async () => {
    await openEditor(card('plugin'));
    expect(screen.queryByTestId('mcp-editor-delete')).not.toBeInTheDocument();
  });
});
