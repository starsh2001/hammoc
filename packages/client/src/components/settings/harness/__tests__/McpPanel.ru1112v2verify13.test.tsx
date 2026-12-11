/**
 * RU-11.1.2 v2 #35 (verify13 신규-C) — McpPanel: a server card's on/off control is a switch.
 * Assistive tech hears what it turns on (a name that does not change with the state) and
 * whether it is on — the visible word "Enabled"/"Disabled" alone said neither.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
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
        opts && typeof opts.name === 'string' ? `${key}:${opts.name}` : key,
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

import { listMcps } from '../../../../services/api/harnessMcpsApi';
import { useHarnessMcpStore } from '../../../../stores/harnessMcpStore';
import { McpPanel } from '../McpPanel';

function serverCard(name: string, enabled: boolean): HarnessMcpCard {
  return {
    name,
    activeType: 'stdio',
    enabled,
    activeScope: 'user',
    sources: [{
      scope: 'user',
      absoluteFile: '/u/.claude.json',
      sourceFileKind: 'claude.json',
      config: { command: 'npx' },
      mtime: 'm1',
      version: 'v1',
      disabledByBackup: !enabled,
    }],
  };
}

const listOf = (cards: HarnessMcpCard[]): HarnessMcpListResponse =>
  ({ cards, malformed: [], userFileKind: 'claude.json', disableStrategy: 'backup' });

describe('McpPanel — RU-11.1.2 v2 #35 (verify13): the on/off control is a switch', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useHarnessMcpStore.getState().reset();
  });
  afterEach(() => {
    useHarnessMcpStore.getState().reset();
  });

  it('each card toggle says whether its server is on, under a name that does not change with the state', async () => {
    vi.mocked(listMcps).mockResolvedValue(listOf([serverCard('gh', true), serverCard('db', false)]));
    await act(async () => {
      render(
        <MemoryRouter>
          <McpPanel projectSlug="slug" />
        </MemoryRouter>,
      );
      for (let i = 0; i < 3; i++) await Promise.resolve();
    });
    await waitFor(() => expect(useHarnessMcpStore.getState().isLoading).toBe(false));

    const on = screen.getByRole('switch', { name: 'harness.mcp.toggle.switchLabel:gh' });
    const off = screen.getByRole('switch', { name: 'harness.mcp.toggle.switchLabel:db' });
    expect(on).toHaveAttribute('aria-checked', 'true');
    expect(off).toHaveAttribute('aria-checked', 'false');
    // The visible state word stays.
    expect(on).toHaveTextContent('harness.mcp.toggle.on');
    expect(off).toHaveTextContent('harness.mcp.toggle.off');
  });
});
