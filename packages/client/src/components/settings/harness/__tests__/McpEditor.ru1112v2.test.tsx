/**
 * RU-11.1.2 v2 regression tests — McpEditor: Form↔Raw drafts (#5), sse headers kept by
 * a form save (#7), the pending save on close (#8), saves in order with the latest mtime
 * (#9) and a late read for a source the user left (#15).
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

function card(scopes: Array<'user' | 'project'> = ['user']): HarnessMcpCard {
  return {
    name: 'demo',
    activeType: 'stdio',
    enabled: true,
    activeScope: scopes[0],
    sources: scopes.map((scope) => ({
      scope,
      ...(scope === 'project' ? { projectSlug: 'slug' } : {}),
      absoluteFile: scope === 'project' ? '/p/.mcp.json' : '/u/.mcp.json',
      sourceFileKind: 'mcp.json' as const,
      config: { command: 'echo' },
      mtime: 'm1',
      disabledByBackup: false,
    })),
  };
}

function readOf(config: HarnessMcpServerConfig, raw: unknown = config): HarnessMcpReadResponse {
  return {
    source: { scope: 'user', absoluteFile: '/u/.mcp.json', sourceFileKind: 'mcp.json' },
    config,
    raw: JSON.stringify(raw, null, 2),
    mtime: 'm1',
    disabledByBackup: false,
  };
}

const pause = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

async function openEditor(read: HarnessMcpReadResponse, c = card()) {
  mockedRead.mockResolvedValue(read);
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(<McpEditor card={c} projectSlug="slug" onClose={() => {}} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  await screen.findByText('harness.mcp.editor.type');
  return view;
}

describe('McpEditor — RU-11.1.2 v2', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('#5: a form edit shows in Raw, the entry\'s other fields kept', async () => {
    await openEditor(readOf({ command: 'echo' }, { command: 'echo', timeout: 5000 }));
    mockedUpdate.mockResolvedValue({ success: true, mtime: 'm2' });
    fireEvent.change(screen.getByDisplayValue('echo'), { target: { value: 'node' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    fireEvent.click(screen.getByRole('button', { name: 'Raw' }));
    const raw = JSON.parse((await screen.findByTestId('cm-mock') as HTMLTextAreaElement).value);
    expect(raw).toEqual({ command: 'node', timeout: 5000 });
  });

  it('#5: a raw edit shows in the form', async () => {
    await openEditor(readOf({ command: 'echo' }));
    mockedUpdate.mockResolvedValue({ success: true, mtime: 'm2' });
    fireEvent.click(screen.getByRole('button', { name: 'Raw' }));
    fireEvent.change(await screen.findByTestId('cm-mock'), {
      target: { value: JSON.stringify({ command: 'echo', env: { KEY1: 'v' } }) },
    });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    fireEvent.click(screen.getByRole('button', { name: 'Form' }));
    expect(await screen.findByDisplayValue('KEY1')).toBeInTheDocument();
  });

  it('#7: a form edit of an sse server keeps its headers', async () => {
    const config: HarnessMcpServerConfig = { type: 'sse', url: 'https://a.example', headers: { Authorization: 'Bearer ${T}' } };
    await openEditor(readOf(config));
    mockedUpdate.mockResolvedValue({ success: true, mtime: 'm2' });
    expect(screen.getByText('harness.mcp.editor.headers')).toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue('https://a.example'), { target: { value: 'https://b.example' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    expect(mockedUpdate.mock.calls[0][2]).toMatchObject({
      config: { type: 'sse', url: 'https://b.example', headers: { Authorization: 'Bearer ${T}' } },
    });
  });

  it('#8: closing right after typing still saves the edit', async () => {
    const view = await openEditor(readOf({ command: 'echo' }));
    mockedUpdate.mockResolvedValue({ success: true, mtime: 'm2' });
    fireEvent.change(screen.getByDisplayValue('echo'), { target: { value: 'node' } });
    view.unmount();
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1));
    expect(mockedUpdate.mock.calls[0][2]).toMatchObject({ config: { command: 'node' } });
  });

  it('#9: an edit typed during a save goes out after it, with the mtime it wrote', async () => {
    await openEditor(readOf({ command: 'echo' }));
    let finishFirst!: (r: { success: true; mtime: string }) => void;
    mockedUpdate.mockImplementationOnce(() => new Promise((r) => { finishFirst = r; }));
    mockedUpdate.mockResolvedValueOnce({ success: true, mtime: 'm3' });
    const input = screen.getByDisplayValue('echo');
    fireEvent.change(input, { target: { value: 'node' } });
    await pause(400);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    fireEvent.change(input, { target: { value: 'nodejs' } });
    await pause(400);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    await act(async () => finishFirst({ success: true, mtime: 'm2' }));
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
    expect(mockedUpdate.mock.calls[1][2]).toMatchObject({ config: { command: 'nodejs' }, expectedMtime: 'm2' });
  });

  it('#15: a late read for the source the user left does not replace the chosen source', async () => {
    let answerProject!: (r: HarnessMcpReadResponse) => void;
    mockedRead.mockImplementation((_name, opts) =>
      opts.scope === 'project'
        ? new Promise((r) => { answerProject = r; })
        : Promise.resolve({ ...readOf({ command: 'user-cmd' }), mtime: 'mu' }),
    );
    await act(async () => {
      render(<McpEditor card={card(['project', 'user'])} projectSlug="slug" onClose={() => {}} />);
    });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'user#' } });
    await pause(50);
    await act(async () => answerProject({ ...readOf({ command: 'project-cmd' }), mtime: 'mp' }));
    await screen.findByDisplayValue('user-cmd');
    await pause(50);
    expect(screen.queryByDisplayValue('project-cmd')).toBeNull();
    expect(screen.getByDisplayValue('user-cmd')).toBeInTheDocument();
  });
});
