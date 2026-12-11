/**
 * RU-11.1.2 v2 verify15 regression tests — McpPanel: the card's ⋮ button tells assistive
 * technology whether its copy list is open (#38), and a rename refused because the name is
 * already used in the target scope says so instead of calling the name invalid (#39).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessMcpCard, HarnessMcpListResponse } from '@hammoc/shared';
import en from '../../../../locales/en/settings.json';
import ko from '../../../../locales/ko/settings.json';
import ja from '../../../../locales/ja/settings.json';
import zhCN from '../../../../locales/zh-CN/settings.json';
import es from '../../../../locales/es/settings.json';
import pt from '../../../../locales/pt/settings.json';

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

const mockedCopy = vi.mocked(copyMcp);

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

const listOf = (cards: HarnessMcpCard[]): HarnessMcpListResponse =>
  ({ cards, malformed: [], userFileKind: 'claude.json', disableStrategy: 'backup' });

async function renderPanel() {
  vi.mocked(listMcps).mockResolvedValue(listOf([userCard]));
  await act(async () => {
    render(<MemoryRouter><McpPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(useHarnessMcpStore.getState().isLoading).toBe(false));
}

const kebab = () => screen.getByRole('button', { name: 'harness.mcp.copy.menuLabel' });

describe('McpPanel — RU-11.1.2 v2 verify15', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessMcpStore.getState().reset();
  });
  afterEach(() => {
    useHarnessMcpStore.getState().reset();
  });

  it('#38: the ⋮ button reports its list open and closed, and the list declares no menu role', async () => {
    await renderPanel();
    expect(kebab()).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(kebab());
    expect(kebab()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('harness.mcp.copy.toProject.label')).toBeInTheDocument();
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(kebab());
    expect(kebab()).toHaveAttribute('aria-expanded', 'false');
  });

  it('#39: a rename to a name already in use says the name is taken, not invalid', async () => {
    await renderPanel();
    // The first try skips on conflict — a skipped answer opens the conflict dialog.
    mockedCopy.mockResolvedValueOnce({ success: true, finalName: 'gh', skipped: true });
    fireEvent.click(kebab());
    fireEvent.click(await screen.findByText('harness.mcp.copy.toProject.label'));
    const dialog = await screen.findByRole('dialog', { name: 'harness.mcp.copy.conflict.title' });
    fireEvent.click(within(dialog).getByRole('radio', { name: 'harness.mcp.copy.conflict.rename' }));
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'gh2' } });
    mockedCopy.mockRejectedValueOnce(new ApiError(409, 'HARNESS_MCP_NAME_CONFLICT', 'target name already in use: gh2'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'harness.mcp.copy.conflict.submit' }));
    await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(2));
    expect(mockedCopy.mock.calls[1][0]).toMatchObject({ onConflict: 'rename', targetName: 'gh2' });
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('harness.mcp.copy.conflict.nameInUse');
    expect(alert).not.toHaveTextContent('harness.mcp.copy.conflict.renameInvalid');
  });

  it('#39: all six languages carry the MCP "name in use" text', () => {
    for (const bundle of [en, ko, ja, zhCN, es, pt]) {
      const text = (bundle as { harness: { mcp: { copy: { conflict: { nameInUse?: string } } } } })
        .harness.mcp.copy.conflict.nameInUse;
      expect(typeof text).toBe('string');
      expect(text!.length).toBeGreaterThan(0);
    }
  });
});
