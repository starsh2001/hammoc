/**
 * Story 28.3: McpEditor component tests.
 *
 * Covers:
 *  - command required (stdio) inline error
 *  - url required (sse/http/ws) inline error after type switch
 *  - headers section appears for http (and sse — RU-11.1.2 #7)
 *  - debounced save fires updateMcp
 *  - Raw mode parse error locks the form toggle (banner shown)
 *
 * @uiw/react-codemirror is mocked with a textarea so the tests can run
 * without bundling the full CodeMirror package.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  HarnessExternalChangeEvent,
  HarnessMcpCard,
  HarnessMcpReadResponse,
} from '@hammoc/shared';

type SocketHandler = (payload: HarnessExternalChangeEvent) => void;
const socketHandlers = new Map<string, SocketHandler>();
const socketEmit = vi.fn();
vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({
    emit: socketEmit,
    on: (event: string, handler: SocketHandler) => {
      socketHandlers.set(event, handler);
    },
    off: (event: string) => {
      socketHandlers.delete(event);
    },
  }),
}));

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) => {
        if (opts && typeof opts === 'object' && opts.defaultValue) {
          return String(opts.defaultValue);
        }
        return key;
      },
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value, onChange, readOnly }: {
    value: string;
    onChange?: (v: string) => void;
    readOnly?: boolean;
  }) => (
    <textarea
      data-testid="cm-mock"
      value={value}
      readOnly={readOnly}
      onChange={(e) => onChange?.(e.target.value)}
    />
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

// Story 30.7 (Task C.5): the secret-on-shared router is the side-effect
// boundary the editor crosses on the `Move to local` click. The test
// captures the route invocation so we can verify the domain + the
// `actionLabelKey` payload without actually touching the network.
vi.mock('../../../../services/secretOnSharedRouter', () => ({
  getActionLabelKey: (domain: string) => `harness.tools.secretOnShared.action.${
    domain === 'mcp' ? 'routeToLocalMcp' :
    domain === 'hook' ? 'routeToLocalHook' :
    domain === 'command' ? 'replaceWithEnvRefCommand' :
    'replaceWithEnvRefAgent'
  }`,
  routeToLocal: vi.fn(),
  appendGitignorePattern: vi.fn(),
  REQUIRED_LOCAL_PATTERN: '**/.claude/**/*.local.*',
}));

import { readMcp, updateMcp } from '../../../../services/api/harnessMcpsApi';
import { routeToLocal as mockedRouteToLocal } from '../../../../services/secretOnSharedRouter';
import { useSecretOnSharedDialogStore } from '../../../../stores/secretOnSharedDialogStore';
import { McpEditor } from '../McpEditor';

const mockedRead = vi.mocked(readMcp);
const mockedUpdate = vi.mocked(updateMcp);

function sampleCard(): HarnessMcpCard {
  return {
    name: 'demo',
    activeType: 'stdio',
    enabled: true,
    activeScope: 'user',
    sources: [
      {
        scope: 'user',
        absoluteFile: '/tmp/.mcp.json',
        sourceFileKind: 'mcp.json',
        config: { command: 'echo' },
        mtime: '2026-04-24T00:00:00Z',
        disabledByBackup: false,
      },
    ],
  };
}

function readResponse(overrides: Partial<HarnessMcpReadResponse> = {}): HarnessMcpReadResponse {
  return {
    source: { scope: 'user', absoluteFile: '/tmp/.mcp.json', sourceFileKind: 'mcp.json' },
    config: { command: 'echo' },
    raw: '{"command":"echo"}',
    mtime: '2026-04-24T00:00:00Z',
    disabledByBackup: false,
    ...overrides,
  };
}

async function renderEditor(card?: HarnessMcpCard) {
  let result: ReturnType<typeof render> | undefined;
  await act(async () => {
    result = render(
      <McpEditor card={card ?? sampleCard()} projectSlug="slug" onClose={() => {}} />,
    );
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
  // Wait until the form has rendered its Type select (proxy for data-loaded).
  await waitFor(() => {
    expect(screen.queryByText('harness.mcp.editor.type')).toBeInTheDocument();
  });
  return result!;
}

describe('McpEditor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    socketHandlers.clear();
    mockedRead.mockResolvedValue(readResponse());
    mockedUpdate.mockResolvedValue({ success: true, mtime: '2026-04-25T00:00:00Z' });
  });

  it('renders the stdio command field with the loaded value', async () => {
    await renderEditor();
    const input = screen.getByLabelText('harness.mcp.editor.command') as HTMLInputElement;
    expect(input.value).toBe('echo');
  });

  it('shows command-required inline error when stdio command is cleared', async () => {
    const user = userEvent.setup();
    await renderEditor();
    const input = screen.getByLabelText('harness.mcp.editor.command') as HTMLInputElement;
    await user.clear(input);
    expect(screen.getByText('harness.mcp.editor.required.command')).toBeInTheDocument();
  });

  it('switches to http and reveals headers section', async () => {
    mockedRead.mockResolvedValue(
      readResponse({
        config: { type: 'http', url: 'https://x.example.com', headers: { X: 'y' } },
      }),
    );
    const card = sampleCard();
    card.activeType = 'http';
    card.sources[0].config = { type: 'http', url: 'https://x.example.com' };
    await renderEditor(card);
    expect(screen.getByLabelText('harness.mcp.editor.url')).toBeInTheDocument();
    expect(screen.getByText('harness.mcp.editor.headers')).toBeInTheDocument();
  });

  it('shows url-required error when url is cleared in http mode', async () => {
    const user = userEvent.setup();
    mockedRead.mockResolvedValue(
      readResponse({ config: { type: 'http', url: 'https://x.example.com' } }),
    );
    const card = sampleCard();
    card.activeType = 'http';
    card.sources[0].config = { type: 'http', url: 'https://x.example.com' };
    await renderEditor(card);
    const input = screen.getByLabelText('harness.mcp.editor.url') as HTMLInputElement;
    await user.clear(input);
    expect(screen.getByText('harness.mcp.editor.required.url')).toBeInTheDocument();
  });

  it('debounced save calls updateMcp with the new config', async () => {
    const user = userEvent.setup();
    await renderEditor();
    const input = screen.getByLabelText('harness.mcp.editor.command') as HTMLInputElement;
    await user.clear(input);
    await user.type(input, 'newcmd');
    await waitFor(() => {
      expect(mockedUpdate).toHaveBeenCalled();
    }, { timeout: 1500 });
  });

  it('Raw mode banner appears when JSON parse fails after typing', async () => {
    const user = userEvent.setup();
    await renderEditor();
    await user.click(screen.getByRole('button', { name: 'Raw' }));
    const cm = await screen.findByTestId('cm-mock');
    fireEvent.change(cm, { target: { value: '{ this is not json' } });
    await waitFor(() => {
      expect(screen.queryByText('harness.mcp.editor.rawParseError')).toBeInTheDocument();
    }, { timeout: 1500 });
  });

  it('AC5: external-change event surfaces reload + overwrite buttons when disk mtime moves', async () => {
    await renderEditor();
    // Initial load → mtime '2026-04-24T00:00:00Z'. External edit returns a fresh mtime + new command.
    mockedRead.mockResolvedValueOnce(
      readResponse({
        config: { command: 'updated-from-disk' },
        raw: '{"command":"updated-from-disk"}',
        mtime: '2026-04-26T00:00:00Z',
      }),
    );
    const handler = socketHandlers.get('harness:external-change');
    expect(handler).toBeDefined();
    await act(async () => {
      handler!({ scope: 'user', path: '.mcp.json', type: 'modified' });
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByText('harness.mcp.editor.staleBanner')).toBeInTheDocument();
    });
    expect(
      screen.getByRole('button', { name: /Reload from disk/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /Overwrite disk version/i }),
    ).toBeInTheDocument();
  });

  it('SR-C v2 verify 신규-A: the engine rewriting other keys of ~/.claude.json is not a change of this server', async () => {
    const engineSource = {
      scope: 'user' as const,
      absoluteFile: '/home/u/.claude.json',
      sourceFileKind: 'claude.json' as const,
    };
    const card = sampleCard();
    card.sources[0] = { ...card.sources[0], ...engineSource, version: 'sec-1' };
    mockedRead.mockResolvedValue(readResponse({ source: engineSource, version: 'sec-1' }));
    await renderEditor(card);
    const fireChange = async () => {
      await act(async () => {
        socketHandlers.get('harness:external-change')!({ scope: 'user', path: '../.claude.json', type: 'modified' });
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });
    };

    // A conversation started: the whole-file mtime moved, the mcpServers section did not.
    mockedRead.mockResolvedValueOnce(
      readResponse({ source: engineSource, mtime: '2026-04-26T00:00:00Z', version: 'sec-1' }),
    );
    await fireChange();
    await waitFor(() => expect(mockedRead).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('harness.mcp.editor.staleBanner')).not.toBeInTheDocument();

    // The section itself changed — that is a change to surface.
    mockedRead.mockResolvedValueOnce(
      readResponse({
        source: engineSource,
        config: { command: 'theirs' },
        mtime: '2026-04-27T00:00:00Z',
        version: 'sec-2',
      }),
    );
    await fireChange();
    await screen.findByText('harness.mcp.editor.staleBanner');
  });

  it('AC5: Reload button replaces drafts with disk content and clears the staleBanner', async () => {
    const user = userEvent.setup();
    await renderEditor();
    mockedRead.mockResolvedValueOnce(
      readResponse({
        config: { command: 'updated-from-disk' },
        raw: '{"command":"updated-from-disk"}',
        mtime: '2026-04-26T00:00:00Z',
      }),
    );
    await act(async () => {
      socketHandlers.get('harness:external-change')!({
        scope: 'user',
        path: '.mcp.json',
        type: 'modified',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await screen.findByText('harness.mcp.editor.staleBanner');
    await user.click(
      screen.getByRole('button', { name: /Reload from disk/i }),
    );
    await waitFor(() => {
      expect(screen.queryByText('harness.mcp.editor.staleBanner')).not.toBeInTheDocument();
    });
    const input = screen.getByLabelText('harness.mcp.editor.command') as HTMLInputElement;
    expect(input.value).toBe('updated-from-disk');
  });

  it('AC5: Overwrite button force-saves drafts without expectedMtime', async () => {
    const user = userEvent.setup();
    await renderEditor();
    // Disk gets a competing edit. Drafts stay at the loaded value
    // ('echo') so we can assert the overwrite body without racing the
    // form-save debounce.
    mockedRead.mockResolvedValueOnce(
      readResponse({
        config: { command: 'theirs' },
        raw: '{"command":"theirs"}',
        mtime: '2026-04-26T00:00:00Z',
      }),
    );
    await act(async () => {
      socketHandlers.get('harness:external-change')!({
        scope: 'user',
        path: '.mcp.json',
        type: 'modified',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await screen.findByText('harness.mcp.editor.staleBanner');
    mockedUpdate.mockClear();
    await user.click(
      screen.getByRole('button', { name: /Overwrite disk version/i }),
    );
    await waitFor(() => {
      expect(mockedUpdate).toHaveBeenCalled();
    });
    const lastCall = mockedUpdate.mock.calls[mockedUpdate.mock.calls.length - 1];
    const body = lastCall[2] as Record<string, unknown>;
    expect(body.expectedMtime).toBeUndefined();
    expect(body.config).toEqual(expect.objectContaining({ command: 'echo' }));
  });

  it('plugin-source editor disables the command input as read-only', async () => {
    const card = sampleCard();
    card.activeScope = 'plugin';
    card.sources = [
      {
        scope: 'plugin',
        absoluteFile: '/tmp/plugin/.mcp.json',
        sourceFileKind: 'mcp.json',
        pluginKey: 'foo@market',
        config: { command: 'echo' },
        mtime: '2026-04-24T00:00:00Z',
        disabledByBackup: false,
      },
    ];
    mockedRead.mockResolvedValue(
      readResponse({
        source: {
          scope: 'plugin',
          absoluteFile: '/tmp/plugin/.mcp.json',
          sourceFileKind: 'mcp.json',
          pluginKey: 'foo@market',
        },
      }),
    );
    await renderEditor(card);
    const input = screen.getByLabelText('harness.mcp.editor.command') as HTMLInputElement;
    expect(input).toBeDisabled();
  });

  /**
   * Story 30.7 (Task C.5): when the server hard-blocks with
   * HARNESS_SECRET_ON_SHARED, the editor must (a) open the cross-panel
   * dialog with the mcp-domain `actionLabelKey` and (b) wire the dialog's
   * 1st action to a call to `routeToLocal({ domain: 'mcp', … })`.
   */
  it('opens the SecretOnSharedDialog with the mcp actionLabelKey + dispatches routeToLocal on click', async () => {
    const user = userEvent.setup();
    // Project-scope card so the move-to-local path is wired up.
    const card: HarnessMcpCard = {
      ...sampleCard(),
      activeScope: 'project',
      sources: [
        {
          scope: 'project',
          absoluteFile: '/tmp/.mcp.json',
          sourceFileKind: 'mcp.json',
          config: { command: 'echo' },
          mtime: '2026-04-24T00:00:00Z',
          disabledByBackup: false,
          projectSlug: 'slug',
        },
      ],
    };
    mockedRead.mockResolvedValue(readResponse({
      source: { scope: 'project', projectSlug: 'slug', absoluteFile: '/tmp/.mcp.json', sourceFileKind: 'mcp.json' },
    }));
    const { ApiError } = await import('../../../../services/api/client');
    mockedUpdate.mockRejectedValueOnce(
      new ApiError(409, 'HARNESS_SECRET_ON_SHARED', 'blocked', {
        relativePath: '.mcp.json',
        paths: ['env.TOKEN'],
      }),
    );
    vi.mocked(mockedRouteToLocal).mockResolvedValue({ ok: true });
    // Reset the dialog store between tests (other tests may have left it open).
    useSecretOnSharedDialogStore.getState().close();

    await renderEditor(card);
    const input = screen.getByLabelText('harness.mcp.editor.command') as HTMLInputElement;
    await user.clear(input);
    await user.type(input, 'x');
    // Wait for the debounced save → secret block → dialog opened.
    await waitFor(() => {
      expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull();
    }, { timeout: 1500 });
    const payload = useSecretOnSharedDialogStore.getState().payload!;
    expect(payload.origin).toBe('mcp');
    expect(payload.actionLabelKey).toBe('harness.tools.secretOnShared.action.routeToLocalMcp');

    // Fire the dialog's primary action — it should invoke routeToLocal with the mcp domain.
    payload.onMoveToLocal();
    await waitFor(() => {
      expect(mockedRouteToLocal).toHaveBeenCalledWith(
        expect.objectContaining({ domain: 'mcp', projectSlug: 'slug' }),
      );
    });
  });

  it('RU-15.1 v2 #3: the debounced save sends the version it read', async () => {
    mockedRead.mockResolvedValue(readResponse({ version: 'v1' }));
    const user = userEvent.setup();
    await renderEditor();
    const input = screen.getByLabelText('harness.mcp.editor.command') as HTMLInputElement;
    await user.type(input, 'X');
    await waitFor(() => {
      expect(mockedUpdate).toHaveBeenCalled();
    }, { timeout: 1500 });
    expect(mockedUpdate.mock.calls[0][2]).toMatchObject({ expectedMtime: '2026-04-24T00:00:00Z', expectedVersion: 'v1' });
  });

  it('RU-11.3 v2 #25: Escape cancels the type-change confirm first, then closes the editor like ×', async () => {
    const onClose = vi.fn();
    await act(async () => {
      render(<McpEditor card={sampleCard()} projectSlug="slug" onClose={onClose} />);
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.queryByText('harness.mcp.editor.type')).toBeInTheDocument();
    });
    // stdio → http would drop the command, so the editor asks first.
    fireEvent.change(screen.getByDisplayValue('stdio'), { target: { value: 'http' } });
    expect(screen.getByText('harness.mcp.editor.typeChange.title')).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByText('harness.mcp.editor.typeChange.title')).toBeNull();
    expect(screen.getByDisplayValue('stdio')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
