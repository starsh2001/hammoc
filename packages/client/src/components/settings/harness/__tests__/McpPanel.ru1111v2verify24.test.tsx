/**
 * RU-11.1.1 v2 verify24 신규-A (verdict #41) — McpPanel: an MCP card's ⋮ copy list
 * closes on Escape and on a press outside it, like the app's other menus.
 */

import { describe, it, vi, beforeEach, afterEach, expect } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessMcpCard, HarnessMcpListResponse } from '@hammoc/shared';
import { expectCopyMenuDismissal } from './copyMenuDismissal';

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

import { listMcps, copyMcp } from '../../../../services/api/harnessMcpsApi';
import { ApiError } from '../../../../services/api/client';
import { useHarnessMcpStore } from '../../../../stores/harnessMcpStore';
import { McpPanel } from '../McpPanel';

function userCard(name: string): HarnessMcpCard {
  return {
    name,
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
}

const listOf = (cards: HarnessMcpCard[]): HarnessMcpListResponse =>
  ({ cards, malformed: [], userFileKind: 'claude.json', disableStrategy: 'backup' });

describe('McpPanel — RU-11.1.1 v2 verify24', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessMcpStore.getState().reset();
  });
  afterEach(() => {
    useHarnessMcpStore.getState().reset();
  });

  it('new-A: the ⋮ copy list closes on Escape and on a press outside it', async () => {
    vi.mocked(listMcps).mockResolvedValue(listOf([userCard('gh'), userCard('gl')]));
    vi.mocked(copyMcp).mockRejectedValue(new ApiError(500, 'INTERNAL_ERROR', 'boom'));
    await act(async () => {
      render(<MemoryRouter><McpPanel projectSlug="slug" /></MemoryRouter>);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    await waitFor(() => expect(useHarnessMcpStore.getState().isLoading).toBe(false));
    expectCopyMenuDismissal(() => screen.getAllByRole('button', { name: 'harness.mcp.copy.menuLabel' }));
  });
});
