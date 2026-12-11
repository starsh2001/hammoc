/**
 * RU-11.1.2 v2 #45 (verify21 신규-B) — McpPanel: a copy refused because the target file is one the
 * engine skips leaves "rewrite it first" in the store; once "Rewrite in the engine's format"
 * succeeds that notice goes too, as the toggle's does (#42). A failed rewrite, a copy notice for
 * another reason and a background re-read leave it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type {
  HarnessEngineSkippedFile,
  HarnessMcpCard,
  HarnessMcpCopyRequest,
  HarnessMcpListResponse,
} from '@hammoc/shared';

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
      t: (key: string) => key,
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

vi.mock('../../../../services/api/harnessEngineJsonApi', () => ({
  normalizeEngineJson: vi.fn(),
}));

import { copyMcp, listMcps } from '../../../../services/api/harnessMcpsApi';
import { normalizeEngineJson } from '../../../../services/api/harnessEngineJsonApi';
import { ApiError } from '../../../../services/api/client';
import { useHarnessMcpStore } from '../../../../stores/harnessMcpStore';
import { McpPanel } from '../McpPanel';

const userCard: HarnessMcpCard = {
  name: 'gh',
  activeType: 'stdio',
  enabled: true,
  activeScope: 'user',
  sources: [{
    scope: 'user',
    absoluteFile: '/u/.claude.json',
    sourceFileKind: 'claude.json',
    config: { command: 'npx' },
    mtime: 'm1',
    version: 'v1',
    disabledByBackup: false,
  }],
};

const skipped: HarnessEngineSkippedFile = {
  target: 'project-mcp',
  projectSlug: 'slug',
  absoluteFile: '/p/.mcp.json',
  mtime: 'm1',
  version: 'v1',
};

const listOf = (): HarnessMcpListResponse =>
  ({ cards: [userCard], malformed: [], userFileKind: 'claude.json', disableStrategy: 'backup', engineSkipped: [skipped] });

async function renderPanel() {
  vi.mocked(listMcps).mockResolvedValue(listOf());
  await act(async () => {
    render(<MemoryRouter><McpPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(useHarnessMcpStore.getState().isLoading).toBe(false));
}

async function refuseCopy(err: Error) {
  vi.mocked(copyMcp).mockRejectedValueOnce(err);
  const req = { sourceScope: 'user', sourceName: 'gh', targetScope: 'project', targetProjectSlug: 'slug' } as HarnessMcpCopyRequest;
  await act(async () => {
    await useHarnessMcpStore.getState().copy(req).catch(() => {});
  });
  expect(await screen.findByTestId('mcp-panel-error')).toHaveTextContent(err.message);
}

async function rewrite() {
  const reads = vi.mocked(listMcps).mock.calls.length;
  fireEvent.click(screen.getByTestId('engine-skipped-normalize'));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'harness.engineJson.action' }));
  await waitFor(() => expect(vi.mocked(listMcps).mock.calls.length).toBeGreaterThan(reads));
}

describe('McpPanel — RU-11.1.2 v2 verify21 #45', () => {
  const unreadable = () => new ApiError(409, 'HARNESS_ENGINE_UNREADABLE', 'rewrite .mcp.json first');

  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessMcpStore.getState().reset();
  });
  afterEach(() => {
    useHarnessMcpStore.getState().reset();
  });

  it('a successful rewrite removes a copy notice "rewrite it first"; a background re-read did not', async () => {
    vi.mocked(normalizeEngineJson).mockResolvedValueOnce({ success: true, changed: true, mtime: 'm2', version: 'v2' });
    await renderPanel();
    await refuseCopy(unreadable());

    await act(async () => {
      await useHarnessMcpStore.getState().load('slug');
    });
    expect(screen.getByTestId('mcp-panel-error')).toBeInTheDocument();

    await rewrite();
    await waitFor(() => expect(screen.queryByTestId('mcp-panel-error')).toBeNull());
    expect(useHarnessMcpStore.getState().actionError).toBeUndefined();
  });

  it('a failed rewrite leaves the copy notice', async () => {
    vi.mocked(normalizeEngineJson).mockRejectedValueOnce(new Error('changed on disk'));
    await renderPanel();
    await refuseCopy(unreadable());
    await rewrite();
    expect(screen.getByTestId('mcp-panel-error')).toHaveTextContent('rewrite .mcp.json first');
  });

  it('a copy notice for another reason stays after a successful rewrite', async () => {
    vi.mocked(normalizeEngineJson).mockResolvedValueOnce({ success: true, changed: true, mtime: 'm2', version: 'v2' });
    await renderPanel();
    await refuseCopy(new ApiError(500, 'HARNESS_WRITE_FAILED', 'write failed'));
    await rewrite();
    expect(screen.getByTestId('mcp-panel-error')).toHaveTextContent('write failed');
  });
});
