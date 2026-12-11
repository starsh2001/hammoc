/**
 * RU-11.1.2 v2 #36 (verify13 신규-D) — McpEditor: on a narrow editor the key/value add row
 * gives way in its value input only; the "+ Add" button keeps its one line. jsdom has no
 * layout — the classes are the contract; the real width is the integration sweep's (Z-04-27).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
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

import { listMcps, readMcp } from '../../../../services/api/harnessMcpsApi';
import { useHarnessMcpStore } from '../../../../stores/harnessMcpStore';
import { McpEditor } from '../McpEditor';

function card(): HarnessMcpCard {
  return {
    name: 'gh',
    activeType: 'stdio',
    enabled: true,
    activeScope: 'project',
    sources: [{
      scope: 'project',
      projectSlug: 'slug',
      absoluteFile: '/p/.mcp.json',
      sourceFileKind: 'mcp.json',
      config: { command: 'echo', env: { TOKEN: '${TOKEN}' } },
      mtime: 'm1',
      version: 'v1',
      disabledByBackup: false,
    }],
  };
}

function readOf(): HarnessMcpReadResponse {
  const config = { command: 'echo', env: { TOKEN: '${TOKEN}' } };
  return {
    source: { scope: 'project', projectSlug: 'slug', absoluteFile: '/p/.mcp.json', sourceFileKind: 'mcp.json' },
    config,
    raw: JSON.stringify(config, null, 2),
    mtime: 'm1',
    version: 'v1',
    disabledByBackup: false,
  };
}

describe('McpEditor — RU-11.1.2 v2 #36 (verify13): the "+ Add" button keeps one line', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useHarnessMcpStore.getState().reset();
    vi.mocked(listMcps).mockResolvedValue({ cards: [], malformed: [], userFileKind: 'claude.json', disableStrategy: 'backup' });
  });

  it('the add button does not shrink or wrap; the value inputs give way instead', async () => {
    vi.mocked(readMcp).mockResolvedValue(readOf());
    await act(async () => {
      render(<McpEditor card={card()} projectSlug="slug" onClose={vi.fn()} />);
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
    });
    const add = await screen.findByTestId('mcp-editor-env-add');
    expect(add).toHaveClass('shrink-0', 'whitespace-nowrap');
    // The draft row's value input and an existing row's value input both may shrink.
    expect(screen.getByPlaceholderText('Value')).toHaveClass('flex-1', 'min-w-0');
    expect(screen.getByDisplayValue('${TOKEN}')).toHaveClass('flex-1', 'min-w-0');
  });
});
