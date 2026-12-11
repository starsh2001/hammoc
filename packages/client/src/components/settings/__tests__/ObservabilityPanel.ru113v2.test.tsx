// @vitest-environment jsdom
/**
 * RU-11.3 v2 #16 · #17 · #18 — observability.
 *
 *   #16 a read answered after a newer one (another filter, another project, the
 *       panel left) does not replace the current result.
 *   #17 a failed read shows the failure, not the "nothing recorded" state.
 *   #18 two elements with the same text (same content hash) are two rows.
 */

import { render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { McpCallsResponse, TokenAttributionItem, TokenAttributionResponse } from '@hammoc/shared';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../../../stores/chatStore', () => ({
  useChatStore: (sel: (s: unknown) => unknown) => sel({ contextUsage: null }),
}));
vi.mock('../../../services/api/observabilityApi', () => ({
  fetchMcpCalls: vi.fn(),
  fetchTokenAttribution: vi.fn(),
  fetchExactCount: vi.fn(),
  fetchTokenizerPref: vi.fn(),
  saveTokenizerPref: vi.fn(),
}));

import { ObservabilityPanel } from '../ObservabilityPanel';
import { TokenAttributionChart } from '../harness/observability/TokenAttributionChart';
import { useObservabilityStore } from '../../../stores/observabilityStore';
import * as api from '../../../services/api/observabilityApi';

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

const calls = (toolName: string): McpCallsResponse => ({
  aggregates: [{ serverName: 'pw', toolName, count: 1, avgDurationMs: 1, errorCount: 0 }],
  timeline: [],
  facets: [{ serverName: 'pw', toolName }],
} as McpCallsResponse);

beforeEach(() => {
  vi.clearAllMocks();
  useObservabilityStore.getState().reset();
  vi.mocked(api.fetchTokenizerPref).mockResolvedValue({ tokenizer: 'size/4', options: ['size/4'] });
});

afterEach(() => vi.restoreAllMocks());

describe('#16 — a read answered after a newer one', () => {
  it('a filter changed mid-read keeps the filtered result', async () => {
    const all = deferred<McpCallsResponse>();
    vi.mocked(api.fetchMcpCalls).mockImplementationOnce(() => all.promise).mockResolvedValueOnce(calls('filtered'));
    const store = useObservabilityStore.getState();
    const first = store.loadMcpCalls('p');
    store.setFilter({ server: 'pw' });
    await vi.waitFor(() => expect(useObservabilityStore.getState().aggregates[0]?.toolName).toBe('filtered'));
    all.resolve(calls('unfiltered'));
    await first;
    expect(useObservabilityStore.getState().aggregates[0].toolName).toBe('filtered');
  });

  it("the project left behind does not replace the current project's attribution", async () => {
    const a = deferred<TokenAttributionResponse>();
    const itemOf = (label: string): TokenAttributionItem => ({ kind: 'skill', label, path: `/${label}`, bytes: 4, approxTokens: 1, contentHash: label });
    vi.mocked(api.fetchTokenAttribution).mockImplementationOnce(() => a.promise).mockResolvedValueOnce({ items: [itemOf('b')] });
    const store = useObservabilityStore.getState();
    const loadA = store.loadTokenAttribution('a');
    await store.loadTokenAttribution('b');
    a.resolve({ items: [itemOf('a')] });
    await loadA;
    expect(useObservabilityStore.getState().attribution.map((i) => i.label)).toEqual(['b']);
  });

  it('an answer after the panel left is dropped', async () => {
    const a = deferred<McpCallsResponse>();
    vi.mocked(api.fetchMcpCalls).mockImplementationOnce(() => a.promise);
    const run = useObservabilityStore.getState().loadMcpCalls('a');
    useObservabilityStore.getState().reset();
    a.resolve(calls('late'));
    await run;
    expect(useObservabilityStore.getState().aggregates).toEqual([]);
  });
});

describe('#17 — a failed read', () => {
  it('shows the failure instead of the empty states', async () => {
    vi.mocked(api.fetchMcpCalls).mockRejectedValue(new Error('server down'));
    vi.mocked(api.fetchTokenAttribution).mockRejectedValue(new Error('server down'));
    render(<ObservabilityPanel projectSlug="p" />);
    expect(await screen.findByTestId('observability-mcp-error')).toBeTruthy();
    expect(screen.getByTestId('observability-timeline-error')).toBeTruthy();
    expect(await screen.findByTestId('observability-token-error')).toBeTruthy();
    expect(screen.queryByTestId('observability-mcp-empty')).toBeNull();
    expect(screen.queryByTestId('observability-timeline-empty')).toBeNull();
    expect(screen.queryByTestId('observability-token-empty')).toBeNull();
  });

  it('a failed exact count stays on its row — the list is not reported as failed', async () => {
    vi.mocked(api.fetchMcpCalls).mockResolvedValue(calls('t'));
    vi.mocked(api.fetchTokenAttribution).mockResolvedValue({
      items: [{ kind: 'skill', label: 'x', path: '/x', bytes: 4, approxTokens: 1, contentHash: 'h' }],
    });
    vi.mocked(api.fetchExactCount).mockRejectedValue(new Error('quota'));
    render(<ObservabilityPanel projectSlug="p" />);
    await screen.findByTestId('observability-token-row');
    await useObservabilityStore.getState().requestExactCount('p', useObservabilityStore.getState().attribution[0]);
    await waitFor(() => expect(screen.getByTestId('observability-token-failed')).toBeTruthy());
    expect(screen.queryByTestId('observability-token-error')).toBeNull();
    expect(screen.getByTestId('observability-token-row')).toBeTruthy();
  });
});

describe('#18 — elements with the same text', () => {
  it('are two rows with their own keys', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const same = (label: string, path: string): TokenAttributionItem => ({ kind: 'skill', label, path, bytes: 0, approxTokens: 0, contentHash: 'e3b0c442' });
    const props = { exactByHash: {}, exactPending: {}, contextWindow: 200_000, onRequestExact: () => {} };
    const { rerender } = render(<TokenAttributionChart items={[same('user: x', '/u/x'), same('project: x', '/p/x')]} {...props} />);
    rerender(<TokenAttributionChart items={[same('project: x', '/p/x'), same('user: x', '/u/x')]} {...props} />);
    const rows = screen.getAllByTestId('observability-token-row');
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.textContent?.includes('project: x'))).toEqual([true, false]);
    expect(errors.mock.calls.some((c) => String(c[0]).includes('same key'))).toBe(false);
  });
});
