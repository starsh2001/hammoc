/**
 * Story 28.3: McpPanel component tests.
 *
 * Covers empty-state, card rendering with type/scope badges, copy menu reveal,
 * the secret modal → conflict modal sequence, and toggle click behavior.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessMcpCard } from '@hammoc/shared';

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({
    emit: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
  }),
}));

const navigateMock = vi.fn();
vi.mock('react-router-dom', async (orig) => {
  const actual = await orig<typeof import('react-router-dom')>();
  return {
    ...actual,
    useNavigate: () => navigateMock,
  };
});

// Echo i18n keys back so assertions stay locale-independent.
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

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock('../../../../services/api/harnessMcpsApi', () => ({
  listMcps: vi.fn(),
  copyMcp: vi.fn(),
  readMcp: vi.fn(),
  updateMcp: vi.fn(),
  deleteMcp: vi.fn(),
}));

import { listMcps, copyMcp, updateMcp } from '../../../../services/api/harnessMcpsApi';
import { McpPanel } from '../McpPanel';
import { toast } from 'sonner';
import { useHarnessMcpStore } from '../../../../stores/harnessMcpStore';

const mockedList = vi.mocked(listMcps);
const mockedCopy = vi.mocked(copyMcp);
const mockedUpdate = vi.mocked(updateMcp);

function sampleCard(overrides: Partial<HarnessMcpCard> = {}): HarnessMcpCard {
  return {
    name: 'foo',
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
    ...overrides,
  };
}

async function renderPanel() {
  let result: ReturnType<typeof render> | undefined;
  await act(async () => {
    result = render(
      <MemoryRouter>
        <McpPanel projectSlug="slug" />
      </MemoryRouter>,
    );
    for (let i = 0; i < 3; i++) await Promise.resolve();
  });
  await waitFor(() => {
    expect(useHarnessMcpStore.getState().isLoading).toBe(false);
  });
  return result!;
}

describe('McpPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    navigateMock.mockReset();
    useHarnessMcpStore.getState().reset();
  });
  afterEach(() => {
    useHarnessMcpStore.getState().reset();
  });

  it('renders the empty-state when there are no cards', async () => {
    mockedList.mockResolvedValueOnce({
      cards: [],
      malformed: [],
      userFileKind: 'mcp.json',
      disableStrategy: 'backup',
    });
    await renderPanel();
    expect(screen.getByText('harness.mcp.empty.title')).toBeInTheDocument();
    expect(screen.getByText('harness.mcp.empty.description')).toBeInTheDocument();
  });

  it('Story 61.2: the Hammoc built-in tools card sits on top, above the external servers', async () => {
    mockedList.mockResolvedValueOnce({ cards: [], malformed: [], userFileKind: 'mcp.json', disableStrategy: 'backup' });
    await renderPanel();
    const card = screen.getByTestId('hammoc-tools-card-workbench');
    const empty = screen.getByText('harness.mcp.empty.title');
    expect(card.compareDocumentPosition(empty) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows the noGlobalSupport hint when userFileKind is null', async () => {
    mockedList.mockResolvedValueOnce({
      cards: [],
      malformed: [],
      userFileKind: null,
      disableStrategy: 'backup',
    });
    await renderPanel();
    expect(screen.getByText('harness.mcp.empty.noGlobalSupport')).toBeInTheDocument();
  });

  it('renders a card with type + scope badges and toggle button', async () => {
    mockedList.mockResolvedValueOnce({
      cards: [sampleCard()],
      malformed: [],
      userFileKind: 'mcp.json',
      disableStrategy: 'backup',
    });
    await renderPanel();
    expect(screen.getByText('foo')).toBeInTheDocument();
    expect(screen.getByText('harness.mcp.scopeBadge.user')).toBeInTheDocument();
    expect(screen.getByText('stdio')).toBeInTheDocument();
    expect(screen.getByText('harness.mcp.toggle.on')).toBeInTheDocument();
  });

  it('opens the copy menu and, when the target has a server of that name, the conflict dialog', async () => {
    const user = userEvent.setup();
    mockedList.mockResolvedValue({
      cards: [sampleCard()],
      malformed: [],
      userFileKind: 'mcp.json',
      disableStrategy: 'backup',
    });
    // The first try skips on conflict and finds one (RU-11.1.2 #24).
    mockedCopy.mockResolvedValueOnce({ success: true, finalName: 'foo', skipped: true });
    await renderPanel();
    await user.click(screen.getByLabelText(/copy actions/i));
    const item = await screen.findByText(/harness\.mcp\.copy\.toProject\.label/i);
    await user.click(item);
    expect(
      await screen.findByRole('dialog', { name: /harness\.mcp\.copy\.conflict\.title/i }),
    ).toBeInTheDocument();
    expect(mockedCopy.mock.calls[0][0]).toMatchObject({ onConflict: 'skip', targetName: 'foo' });

    // "Overwrite" (the dialog's default) sends the copy again.
    mockedCopy.mockResolvedValueOnce({ success: true, finalName: 'foo', skipped: false });
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(2));
    expect(mockedCopy.mock.calls[1][0]).toMatchObject({ onConflict: 'overwrite', targetName: 'foo' });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('harness.mcp.copy.conflict.success'));
  });

  it('RU-11.1.2 #24: with no server of that name at the target the copy happens at once — no conflict dialog', async () => {
    const user = userEvent.setup();
    mockedList.mockResolvedValue({ cards: [sampleCard()], malformed: [], userFileKind: 'mcp.json', disableStrategy: 'backup' });
    mockedCopy.mockResolvedValueOnce({ success: true, finalName: 'foo', skipped: false });
    await renderPanel();
    await user.click(screen.getByLabelText(/copy actions/i));
    await user.click(await screen.findByText(/harness\.mcp\.copy\.toProject\.label/i));
    await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog', { name: /harness\.mcp\.copy\.conflict\.title/i })).toBeNull();
    // RU-11.1.2 #26: the copy says it happened; #23: and that it applies from the next message.
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('harness.mcp.copy.conflict.success'));
    expect(await screen.findByText('harness.mcp.banner.freshSpawn')).toBeInTheDocument();
  });

  it('RU-11.1.2 #24: a source with secrets is confirmed first, then copied the same way', async () => {
    const user = userEvent.setup();
    const card = sampleCard();
    card.sources[0].config = { type: 'http', url: 'https://x', headers: { Authorization: 'Bearer abcdefghijklmnopqrst' } };
    card.activeType = 'http';
    mockedList.mockResolvedValue({ cards: [card], malformed: [], userFileKind: 'mcp.json', disableStrategy: 'backup' });
    mockedCopy.mockResolvedValueOnce({ success: true, finalName: 'foo', skipped: false });
    await renderPanel();
    await user.click(screen.getByLabelText(/copy actions/i));
    await user.click(await screen.findByText(/harness\.mcp\.copy\.toProject\.label/i));
    await user.click(await screen.findByRole('checkbox', { name: 'harness.mcp.copy.secret.ack' }));
    await user.click(screen.getByRole('button', { name: 'Copy with secrets' }));
    await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(1));
    expect(mockedCopy.mock.calls[0][0]).toMatchObject({ onConflict: 'skip', acknowledgedSecret: true });
    expect(screen.queryByRole('dialog', { name: /harness\.mcp\.copy\.conflict\.title/i })).toBeNull();
  });

  it("RU-11.1.2 #29: a turned-off plugin's server card says it is off; an on plugin's does not", async () => {
    const pluginCard = (name: string, enabled: boolean): HarnessMcpCard => sampleCard({
      name,
      enabled,
      activeScope: 'plugin',
      sources: [{ scope: 'plugin', pluginKey: `${name}@market`, absoluteFile: '/p/.mcp.json', sourceFileKind: 'mcp.json', config: { command: 'echo' }, mtime: 'm', disabledByBackup: false }],
    });
    mockedList.mockResolvedValueOnce({ cards: [pluginCard('off', false), pluginCard('on', true)], malformed: [], userFileKind: 'mcp.json', disableStrategy: 'backup' });
    await renderPanel();
    const chips = screen.getAllByTestId('mcp-plugin-disabled');
    expect(chips).toHaveLength(1);
    expect(chips[0]).toHaveTextContent('harness.mcp.toggle.pluginDisabled');
  });

  it('shows the secret modal when the active config contains plain secrets', async () => {
    const user = userEvent.setup();
    const card = sampleCard();
    card.sources[0].config = {
      type: 'http',
      url: 'https://x',
      headers: { Authorization: 'Bearer abcdefghijklmnopqrst' },
    };
    card.activeType = 'http';
    mockedList.mockResolvedValueOnce({
      cards: [card],
      malformed: [],
      userFileKind: 'mcp.json',
      disableStrategy: 'backup',
    });
    await renderPanel();
    await user.click(screen.getByLabelText(/copy actions/i));
    await user.click(await screen.findByText(/harness\.mcp\.copy\.toProject\.label/i));
    expect(
      screen.getByRole('dialog', { name: /harness\.mcp\.copy\.secret\.title/i }),
    ).toBeInTheDocument();
    expect(mockedCopy).not.toHaveBeenCalled();
  });

  it('toggle click sends updateMcp({enabled})', async () => {
    const user = userEvent.setup();
    mockedList.mockResolvedValue({
      cards: [sampleCard()],
      malformed: [],
      userFileKind: 'mcp.json',
      disableStrategy: 'backup',
    });
    mockedUpdate.mockResolvedValue({ success: true, mtime: '2026-04-25T00:00:00Z' });
    await renderPanel();
    await user.click(screen.getByText('harness.mcp.toggle.on'));
    expect(mockedUpdate).toHaveBeenCalledWith(
      'foo',
      expect.objectContaining({ scope: 'user' }),
      expect.objectContaining({ enabled: false }),
    );
  });

  it('AC2: shows freshSpawn banner + newSession CTA after a successful toggle', async () => {
    const user = userEvent.setup();
    mockedList.mockResolvedValue({
      cards: [sampleCard()],
      malformed: [],
      userFileKind: 'mcp.json',
      disableStrategy: 'backup',
    });
    mockedUpdate.mockResolvedValue({ success: true, mtime: '2026-04-25T00:00:00Z' });
    await renderPanel();
    expect(screen.queryByText('harness.mcp.banner.freshSpawn')).not.toBeInTheDocument();
    await user.click(screen.getByText('harness.mcp.toggle.on'));
    await waitFor(() => {
      expect(screen.getByText('harness.mcp.banner.freshSpawn')).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: 'harness.mcp.banner.newSession' })).toBeInTheDocument();
  });

  it('AC2: newSession CTA dismisses banner and navigates to a new session', async () => {
    const user = userEvent.setup();
    mockedList.mockResolvedValue({
      cards: [sampleCard()],
      malformed: [],
      userFileKind: 'mcp.json',
      disableStrategy: 'backup',
    });
    mockedUpdate.mockResolvedValue({ success: true, mtime: '2026-04-25T00:00:00Z' });
    await renderPanel();
    await user.click(screen.getByText('harness.mcp.toggle.on'));
    const cta = await screen.findByRole('button', { name: 'harness.mcp.banner.newSession' });
    await user.click(cta);
    expect(navigateMock).toHaveBeenCalledWith(
      expect.stringMatching(/^\/project\/slug\/session\//),
    );
    await waitFor(() => {
      expect(screen.queryByText('harness.mcp.banner.freshSpawn')).not.toBeInTheDocument();
    });
  });

  // RU-11.1.2 v2 #21: a failed read shows its reason, not the "no servers" empty state.
  it('a failed list read shows the error instead of the empty state', async () => {
    const { ApiError } = await import('../../../../services/api/client');
    mockedList.mockRejectedValue(new ApiError(500, 'INTERNAL_ERROR', 'disk read failed'));
    await renderPanel();
    expect(await screen.findByTestId('mcp-panel-error')).toHaveTextContent('disk read failed');
    expect(screen.queryByText('harness.mcp.empty.title')).toBeNull();
  });

  // RU-11.1.2 v2 #21: a toggle that fails for another reason than a conflict says so.
  it('a failed toggle shows the error', async () => {
    const { ApiError } = await import('../../../../services/api/client');
    const user = userEvent.setup();
    mockedList.mockResolvedValue({ cards: [sampleCard()], malformed: [], userFileKind: 'mcp.json', disableStrategy: 'backup' });
    mockedUpdate.mockRejectedValueOnce(new ApiError(500, 'HARNESS_WRITE_ERROR', 'write failed'));
    await renderPanel();
    await user.click(screen.getByText('harness.mcp.toggle.on'));
    expect(await screen.findByTestId('mcp-panel-error')).toHaveTextContent('write failed');
  });

  // RU-11.1.2 verify7 #31: a failed copy's notice is not wiped by a background re-read.
  it("a failed copy's notice survives an external-change re-read", async () => {
    const { ApiError } = await import('../../../../services/api/client');
    const user = userEvent.setup();
    mockedList.mockResolvedValue({ cards: [sampleCard()], malformed: [], userFileKind: 'mcp.json', disableStrategy: 'backup' });
    mockedCopy.mockRejectedValueOnce(new ApiError(500, 'HARNESS_WRITE_ERROR', 'copy failed'));
    await renderPanel();
    await user.click(screen.getByLabelText(/copy actions/i));
    await user.click(await screen.findByText(/harness\.mcp\.copy\.toProject\.label/i));
    expect(await screen.findByTestId('mcp-panel-error')).toHaveTextContent('copy failed');
    await act(async () => {
      useHarnessMcpStore.getState().handleExternalChange({ scope: 'project', projectSlug: 'slug', path: '.mcp.json', type: 'modified' });
      for (let i = 0; i < 3; i++) await Promise.resolve();
    });
    expect(mockedList).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('mcp-panel-error')).toHaveTextContent('copy failed');
    expect(screen.getByText('foo')).toBeInTheDocument();
  });

  // RU-11.1.2 verify7 #32: on a long name only the name gives way — the controls keep their
  // width and their words stay on one line (jsdom has no layout; the Z-04-27 sweep checks widths).
  it('a long-named card keeps its controls from shrinking and their words on one line', async () => {
    const pluginOff = sampleCard({
      name: 'plug-' + 'p'.repeat(60),
      enabled: false,
      activeScope: 'plugin',
      sources: [{ scope: 'plugin', pluginKey: 'p@market', absoluteFile: '/p/.mcp.json', sourceFileKind: 'mcp.json', config: { command: 'echo' }, mtime: 'm', disabledByBackup: false }],
    });
    mockedList.mockResolvedValueOnce({ cards: [sampleCard({ name: 'zmcp-1-' + 'm'.repeat(60) }), pluginOff], malformed: [], userFileKind: 'mcp.json', disableStrategy: 'backup' });
    await renderPanel();
    const names = screen.getAllByTestId('mcp-card-name');
    expect(names).toHaveLength(2);
    for (const name of names) expect(name).toHaveClass('min-w-0', 'flex-1');
    for (const controls of screen.getAllByTestId('mcp-card-controls')) expect(controls).toHaveClass('shrink-0');
    expect(screen.getByText('harness.mcp.toggle.on')).toHaveClass('whitespace-nowrap');
    expect(screen.getByTestId('mcp-plugin-disabled')).toHaveClass('whitespace-nowrap');
  });
});
