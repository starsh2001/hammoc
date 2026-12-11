/**
 * RU-11.1.2 v2 verify9 신규-A — McpPanel: a server added to a scope that a higher-priority
 * scope already holds under the same name (a project `gh`, a new user `gh`) opens its editor
 * on the source just written, not on the card's active one. Edits and a delete made right
 * after adding go to the new server, never to the one that hid it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessMcpCard, HarnessMcpListResponse, HarnessMcpSource } from '@hammoc/shared';

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

vi.mock('react-router-dom', async (orig) => {
  const actual = await orig<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => vi.fn() };
});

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

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value }: { value: string }) => <textarea data-testid="cm-mock" value={value} readOnly />,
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

import { deleteMcp, listMcps, readMcp, updateMcp } from '../../../../services/api/harnessMcpsApi';
import { useHarnessMcpStore } from '../../../../stores/harnessMcpStore';
import { McpPanel } from '../McpPanel';

const mockedList = vi.mocked(listMcps);
const mockedRead = vi.mocked(readMcp);
const mockedUpdate = vi.mocked(updateMcp);
const mockedDelete = vi.mocked(deleteMcp);

const projectSource: HarnessMcpSource = {
  scope: 'project',
  projectSlug: 'slug',
  absoluteFile: '/p/.mcp.json',
  sourceFileKind: 'mcp.json',
  config: { command: 'old' },
  mtime: 'mp',
  version: 'vp',
  disabledByBackup: false,
};

const userSource: HarnessMcpSource = {
  scope: 'user',
  absoluteFile: '/u/.claude.json',
  sourceFileKind: 'claude.json',
  config: { command: 'npx' },
  mtime: 'mu',
  version: 'vu',
  disabledByBackup: false,
};

// The server sorts sources by priority (local > project > user) and the project one wins.
const ghCard = (sources: HarnessMcpSource[]): HarnessMcpCard => ({
  name: 'gh',
  activeType: 'stdio',
  enabled: true,
  activeScope: sources[0].scope,
  sources,
});

const listOf = (cards: HarnessMcpCard[]): HarnessMcpListResponse =>
  ({ cards, malformed: [], userFileKind: 'claude.json', disableStrategy: 'backup' });

describe('McpPanel — RU-11.1.2 v2 verify9 신규-A editor after add', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useHarnessMcpStore.getState().reset();
  });
  afterEach(() => {
    useHarnessMcpStore.getState().reset();
  });

  it('a user server added under a name the project holds opens — and deletes — the user entry', async () => {
    mockedList.mockResolvedValueOnce(listOf([ghCard([projectSource])]));
    await act(async () => {
      render(
        <MemoryRouter>
          <McpPanel projectSlug="slug" />
        </MemoryRouter>,
      );
      for (let i = 0; i < 3; i++) await Promise.resolve();
    });
    await waitFor(() => expect(useHarnessMcpStore.getState().isLoading).toBe(false));

    fireEvent.click(screen.getByTestId('mcp-add-server'));
    fireEvent.change(screen.getByLabelText('harness.mcp.create.name'), { target: { value: 'gh' } });
    fireEvent.change(screen.getByLabelText('harness.mcp.create.scope'), { target: { value: 'user' } });
    fireEvent.change(screen.getByLabelText('harness.mcp.editor.command'), { target: { value: 'npx' } });
    mockedUpdate.mockResolvedValueOnce({ success: true, mtime: 'mu', version: 'vu' });
    mockedList.mockResolvedValue(listOf([ghCard([projectSource, userSource])]));
    mockedRead.mockImplementation(async (_name, q) => {
      const src = q.scope === 'user' ? userSource : projectSource;
      return {
        source: { scope: src.scope, projectSlug: src.projectSlug, absoluteFile: src.absoluteFile, sourceFileKind: src.sourceFileKind },
        config: src.config,
        raw: JSON.stringify(src.config),
        mtime: src.mtime,
        version: src.version,
        disabledByBackup: false,
      };
    });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'harness.mcp.create.submit' })); });

    expect(mockedUpdate).toHaveBeenCalledWith('gh', { scope: 'user', projectSlug: 'slug' }, { config: { command: 'npx' } });
    await screen.findByRole('dialog', { name: 'gh' });
    await waitFor(() => expect(mockedRead).toHaveBeenCalled());
    expect(mockedRead.mock.calls[0][1]).toMatchObject({ scope: 'user' });
    await screen.findByText('harness.mcp.editor.type');

    mockedDelete.mockResolvedValue({ success: true });
    fireEvent.click(screen.getByTestId('mcp-editor-delete'));
    fireEvent.click(screen.getByRole('button', { name: 'harness.mcp.editor.delete.submit' }));
    await waitFor(() => expect(mockedDelete).toHaveBeenCalledTimes(1));
    expect(mockedDelete.mock.calls[0][1]).toMatchObject({ scope: 'user' });
    expect(mockedDelete.mock.calls[0][2]).toEqual({ expectedMtime: 'mu', expectedVersion: 'vu' });
  });

  it('a card opened from the list still starts on its active source', async () => {
    mockedList.mockResolvedValue(listOf([ghCard([projectSource, userSource])]));
    mockedRead.mockResolvedValue({
      source: { scope: 'project', projectSlug: 'slug', absoluteFile: '/p/.mcp.json', sourceFileKind: 'mcp.json' },
      config: { command: 'old' },
      raw: '{}',
      mtime: 'mp',
      disabledByBackup: false,
    });
    await act(async () => {
      render(
        <MemoryRouter>
          <McpPanel projectSlug="slug" />
        </MemoryRouter>,
      );
      for (let i = 0; i < 3; i++) await Promise.resolve();
    });
    await waitFor(() => expect(useHarnessMcpStore.getState().isLoading).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Open gh' }));
    await waitFor(() => expect(mockedRead).toHaveBeenCalled());
    expect(mockedRead.mock.calls[0][1]).toMatchObject({ scope: 'project' });
  });
});
