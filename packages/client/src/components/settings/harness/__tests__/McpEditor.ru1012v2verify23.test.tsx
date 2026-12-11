/**
 * RU-10.1.2 v2 verify23 regression — #30 (owner answer Q15 ⓐ): the Raw view mirrors a
 * form edit with the server's form-save rule — a form field whose meaning the edit keeps
 * stays as the text writes it (`"type":"stdio"`, empty `args` / `env` / `headers`), and
 * `enabled`, which the form has no switch for, stays. Same cases as the server's
 * harnessMcpService.ru1012v2verify23.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import type { HarnessMcpCard, HarnessMcpReadResponse, HarnessMcpServerConfig } from '@hammoc/shared';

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

import { readMcp, updateMcp } from '../../../../services/api/harnessMcpsApi';
import { McpEditor } from '../McpEditor';

const mockedRead = vi.mocked(readMcp);
const mockedUpdate = vi.mocked(updateMcp);

const card: HarnessMcpCard = {
  name: 'demo',
  activeType: 'stdio',
  enabled: true,
  activeScope: 'user',
  sources: [{
    scope: 'user',
    absoluteFile: '/u/.mcp.json',
    sourceFileKind: 'mcp.json',
    config: { command: 'echo' },
    mtime: 'm1',
    disabledByBackup: false,
  }],
};

async function rawAfterFormEdit(entry: Record<string, unknown>, from: string, to: string): Promise<unknown> {
  const read: HarnessMcpReadResponse = {
    source: { scope: 'user', absoluteFile: '/u/.mcp.json', sourceFileKind: 'mcp.json' },
    config: entry as HarnessMcpServerConfig,
    raw: JSON.stringify(entry, null, 2),
    mtime: 'm1',
    disabledByBackup: false,
  };
  mockedRead.mockResolvedValue(read);
  mockedUpdate.mockResolvedValue({ success: true, mtime: 'm2' });
  await act(async () => {
    render(<McpEditor card={card} projectSlug="slug" onClose={() => {}} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  await screen.findByText('harness.mcp.editor.type');
  fireEvent.change(screen.getByDisplayValue(from), { target: { value: to } });
  await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
  fireEvent.click(screen.getByRole('button', { name: 'Raw' }));
  return JSON.parse(((await screen.findByTestId('cm-mock')) as HTMLTextAreaElement).value);
}

describe('McpEditor Raw view keeps same-meaning keys — RU-10.1.2 v2 verify23 #30', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each<[string, Record<string, unknown>, string, string, Record<string, unknown>]>([
    [
      'stdio — spelled-out type, empty args and env stay',
      { type: 'stdio', command: 'node', args: [], env: {}, timeout: 5000 },
      'node', 'node2',
      { type: 'stdio', command: 'node2', args: [], env: {}, timeout: 5000 },
    ],
    [
      'http — empty headers and env, enabled:true stay',
      { type: 'http', url: 'https://a', headers: {}, env: {}, enabled: true },
      'https://a', 'https://a2',
      { type: 'http', url: 'https://a2', headers: {}, env: {}, enabled: true },
    ],
    [
      'sse — enabled:false stays',
      { type: 'sse', url: 'https://b', enabled: false },
      'https://b', 'https://b2',
      { type: 'sse', url: 'https://b2', enabled: false },
    ],
    [
      'an omitted type is not written',
      { command: 'node' },
      'node', 'node2',
      { command: 'node2' },
    ],
  ])('%s', async (_name, entry, from, to, expected) => {
    expect(await rawAfterFormEdit(entry, from, to)).toEqual(expected);
  });
});
