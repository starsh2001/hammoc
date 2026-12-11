/**
 * RU-11.1.2 v2 #25 (owner answer ⓐ, verify8) — McpPanel: "Add server" (Story 28.3 AC1(d)).
 * The dialog writes the new server through the update route once, to the scope picked; the
 * panel then shows the "next message" banner and opens the editor on the new card. A name the
 * scope already holds — a turned-off one included — is refused before anything is sent.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessMcpCard, HarnessMcpListResponse } from '@hammoc/shared';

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

import { listMcps, readMcp, updateMcp } from '../../../../services/api/harnessMcpsApi';
import { ApiError } from '../../../../services/api/client';
import { useHarnessMcpStore } from '../../../../stores/harnessMcpStore';
import { McpPanel } from '../McpPanel';

const mockedList = vi.mocked(listMcps);
const mockedRead = vi.mocked(readMcp);
const mockedUpdate = vi.mocked(updateMcp);

function cardOf(name: string, scope: 'project' | 'user', disabledByBackup = false): HarnessMcpCard {
  return {
    name,
    activeType: 'stdio',
    enabled: !disabledByBackup,
    activeScope: scope,
    sources: [{
      scope,
      ...(scope === 'project' ? { projectSlug: 'slug' } : {}),
      absoluteFile: scope === 'project' ? '/p/.mcp.json' : '/u/.claude.json',
      sourceFileKind: scope === 'project' ? 'mcp.json' : 'claude.json',
      config: { command: 'echo' },
      mtime: 'm1',
      disabledByBackup,
    }],
  };
}

function listOf(cards: HarnessMcpCard[]): HarnessMcpListResponse {
  return { cards, malformed: [], userFileKind: 'claude.json', disableStrategy: 'backup' };
}

async function renderPanel() {
  await act(async () => {
    render(
      <MemoryRouter>
        <McpPanel projectSlug="slug" />
      </MemoryRouter>,
    );
    for (let i = 0; i < 3; i++) await Promise.resolve();
  });
  await waitFor(() => expect(useHarnessMcpStore.getState().isLoading).toBe(false));
}

const submit = () => screen.getByRole('button', { name: 'harness.mcp.create.submit' });

describe('McpPanel — RU-11.1.2 v2 #25 add server', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useHarnessMcpStore.getState().reset();
  });
  afterEach(() => {
    useHarnessMcpStore.getState().reset();
  });

  it('adds a stdio server to the project scope with one write, then opens its editor with the banner', async () => {
    mockedList.mockResolvedValueOnce(listOf([]));
    await renderPanel();
    fireEvent.click(screen.getByTestId('mcp-add-server'));
    expect(submit()).toBeDisabled();
    fireEvent.change(screen.getByLabelText('harness.mcp.create.name'), { target: { value: 'files' } });
    fireEvent.change(screen.getByLabelText('harness.mcp.editor.command'), { target: { value: 'npx' } });
    fireEvent.change(screen.getByLabelText('harness.mcp.editor.args'), { target: { value: '-y\n@srv/files\n' } });
    mockedUpdate.mockResolvedValueOnce({ success: true, mtime: 'm2', version: 'v2' });
    mockedList.mockResolvedValueOnce(listOf([cardOf('files', 'project')]));
    mockedRead.mockResolvedValue({
      source: { scope: 'project', projectSlug: 'slug', absoluteFile: '/p/.mcp.json', sourceFileKind: 'mcp.json' },
      config: { command: 'npx', args: ['-y', '@srv/files'] },
      raw: '{}',
      mtime: 'm2',
      disabledByBackup: false,
    });
    await act(async () => { fireEvent.click(submit()); });

    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    expect(mockedUpdate).toHaveBeenCalledWith(
      'files',
      { scope: 'project', projectSlug: 'slug' },
      { config: { command: 'npx', args: ['-y', '@srv/files'] } },
    );
    await screen.findByRole('dialog', { name: 'files' });
    expect(screen.queryByText('harness.mcp.create.title')).not.toBeInTheDocument();
    expect(useHarnessMcpStore.getState().bannerVisible).toBe(true);
  });

  it('adds a network server with its type and URL to the scope picked', async () => {
    mockedList.mockResolvedValue(listOf([]));
    await renderPanel();
    fireEvent.click(screen.getByTestId('mcp-add-server'));
    fireEvent.change(screen.getByLabelText('harness.mcp.create.name'), { target: { value: 'api' } });
    fireEvent.change(screen.getByLabelText('harness.mcp.create.scope'), { target: { value: 'local' } });
    fireEvent.change(screen.getByLabelText('harness.mcp.editor.type'), { target: { value: 'http' } });
    fireEvent.change(screen.getByLabelText('harness.mcp.editor.url'), { target: { value: 'https://x.test/mcp' } });
    mockedUpdate.mockResolvedValueOnce({ success: true, mtime: 'm2' });
    await act(async () => { fireEvent.click(submit()); });
    expect(mockedUpdate).toHaveBeenCalledWith(
      'api',
      { scope: 'local', projectSlug: 'slug' },
      { config: { type: 'http', url: 'https://x.test/mcp' } },
    );
  });

  it('a name the scope already holds — turned off included — is refused; another scope may take it', async () => {
    mockedList.mockResolvedValueOnce(listOf([cardOf('gone', 'project', true)]));
    await renderPanel();
    fireEvent.click(screen.getByTestId('mcp-add-server'));
    fireEvent.change(screen.getByLabelText('harness.mcp.create.name'), { target: { value: 'gone' } });
    fireEvent.change(screen.getByLabelText('harness.mcp.editor.command'), { target: { value: 'npx' } });
    expect(screen.getByText('harness.mcp.create.nameTaken')).toBeInTheDocument();
    expect(submit()).toBeDisabled();
    fireEvent.change(screen.getByLabelText('harness.mcp.create.scope'), { target: { value: 'user' } });
    expect(screen.queryByText('harness.mcp.create.nameTaken')).not.toBeInTheDocument();
    expect(submit()).toBeEnabled();
    expect(mockedUpdate).not.toHaveBeenCalled();
  });

  it('a reserved-character name is refused before anything is sent', async () => {
    mockedList.mockResolvedValueOnce(listOf([]));
    await renderPanel();
    fireEvent.click(screen.getByTestId('mcp-add-server'));
    fireEvent.change(screen.getByLabelText('harness.mcp.create.name'), { target: { value: 'a/b' } });
    fireEvent.change(screen.getByLabelText('harness.mcp.editor.command'), { target: { value: 'npx' } });
    expect(screen.getByText('harness.mcp.create.nameInvalid')).toBeInTheDocument();
    expect(submit()).toBeDisabled();
  });

  it('a secret refused by the shared file stays in the dialog with its reason, no banner', async () => {
    mockedList.mockResolvedValue(listOf([]));
    await renderPanel();
    fireEvent.click(screen.getByTestId('mcp-add-server'));
    fireEvent.change(screen.getByLabelText('harness.mcp.create.name'), { target: { value: 'k' } });
    fireEvent.change(screen.getByLabelText('harness.mcp.editor.command'), { target: { value: 'npx' } });
    mockedUpdate.mockRejectedValueOnce(new ApiError(403, 'HARNESS_SECRET_ON_SHARED', 'blocked'));
    await act(async () => { fireEvent.click(submit()); });
    expect(screen.getByText('harness.mcp.create.secretOnShared')).toBeInTheDocument();
    expect(screen.getByText('harness.mcp.create.title')).toBeInTheDocument();
    expect(useHarnessMcpStore.getState().bannerVisible).toBe(false);
  });
});
