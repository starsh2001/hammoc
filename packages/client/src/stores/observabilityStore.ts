/**
 * Story 31.3: Observability store (Zustand).
 *
 * Holds the MCP-call aggregates/timeline + filter state, the token-attribution
 * items, a client-side exact-count cache (keyed by the server-provided content
 * hash), and the global tokenizer preference. MCP log data is append-only
 * server-side, so there is no STALE_WRITE concurrency here (unlike 31.2's
 * manifest save) — reads simply re-fetch.
 *
 * The two AC-B1.c percentages are derived by PURE helpers exported below
 * (window-relative via the shared `getContextUsagePercent`, and harness-total
 * relative). Components pass the current context-window size in; the store does
 * not depend on chatStore (keeps it decoupled + unit-testable).
 */

import { create } from 'zustand';
import {
  getContextUsagePercent,
  type McpCallAggregate,
  type McpCallFacet,
  type McpCallRecord,
  type McpCallSession,
  type ObservabilityQuery,
  type TokenAttributionItem,
  type ExactTokenCountResponse,
  type ObservabilityTokenizer,
  OBSERVABILITY_TOKENIZER_DEFAULT,
  OBSERVABILITY_TOKENIZER_OPTIONS,
} from '@hammoc/shared';
import {
  fetchMcpCalls,
  fetchTokenAttribution,
  fetchExactCount,
  fetchTokenizerPref,
  saveTokenizerPref,
} from '../services/api/observabilityApi';

/** Conservative fallback when no session has reported a context window yet. */
export const DEFAULT_CONTEXT_WINDOW = 200_000;

/** AC-B1.c (i) — element's share of the (effective) context window. */
export function windowPercent(tokens: number, contextWindow: number): number {
  return getContextUsagePercent(tokens, contextWindow > 0 ? contextWindow : DEFAULT_CONTEXT_WINDOW);
}

/** AC-B1.c (ii) — element's share of the harness system-prompt total. */
export function harnessSharePercent(tokens: number, totalTokens: number): number {
  if (totalTokens <= 0) return 0;
  return Math.round((tokens / totalTokens) * 100);
}

/**
 * Effective token count for an element: the exact count when it has been
 * fetched, otherwise the byte-based approximation (AC-B3.c fallback). `isExact`
 * drives the `~` prefix in the UI.
 */
export function effectiveTokens(
  item: TokenAttributionItem,
  exactByHash: Record<string, ExactTokenCountResponse>,
): { tokens: number; isExact: boolean } {
  const exact = exactByHash[item.contentHash];
  if (exact && !exact.failed) return { tokens: exact.tokens, isExact: true };
  return { tokens: item.approxTokens, isExact: false };
}

interface ObservabilityState {
  projectSlug?: string;

  // ---- MCP call log ----
  aggregates: McpCallAggregate[];
  timeline: McpCallRecord[];
  /** The period's (server, tool) pairs before the server / tool filters — the filter choices (RU-11.3 v2 #27). */
  facets: McpCallFacet[];
  /** The period's sessions before the session / server / tool filters — the session choices (RU-11.3 v2 #30). */
  sessions: McpCallSession[];
  filter: ObservabilityQuery;
  mcpLoading: boolean;
  mcpError?: string;

  // ---- token attribution ----
  attribution: TokenAttributionItem[];
  attrLoading: boolean;
  attrError?: string;
  /** contentHash → exact count result (client memoize). */
  exactByHash: Record<string, ExactTokenCountResponse>;
  /** contentHash → in-flight flag. */
  exactPending: Record<string, boolean>;

  // ---- tokenizer pref (AC-B4) ----
  tokenizer: ObservabilityTokenizer;
  tokenizerOptions: ObservabilityTokenizer[];

  // ---- actions ----
  loadMcpCalls: (projectSlug: string) => Promise<void>;
  setFilter: (patch: Partial<ObservabilityQuery>) => void;
  loadTokenAttribution: (projectSlug: string) => Promise<void>;
  requestExactCount: (projectSlug: string, item: TokenAttributionItem) => Promise<void>;
  loadTokenizerPref: () => Promise<void>;
  updateTokenizer: (tokenizer: ObservabilityTokenizer) => Promise<void>;
  reset: () => void;
}

// Each read is numbered per list; only the latest one's answer lands. A filter
// changed mid-read, or a project left behind, answered later and replaced the
// current result (RU-11.3 v2 #16). `reset()` (the panel leaving) drops both.
let mcpSeq = 0;
let attrSeq = 0;

export const useObservabilityStore = create<ObservabilityState>((set, get) => ({
  aggregates: [],
  timeline: [],
  facets: [],
  sessions: [],
  filter: {},
  mcpLoading: false,
  attribution: [],
  attrLoading: false,
  exactByHash: {},
  exactPending: {},
  tokenizer: OBSERVABILITY_TOKENIZER_DEFAULT,
  tokenizerOptions: [...OBSERVABILITY_TOKENIZER_OPTIONS],

  async loadMcpCalls(projectSlug) {
    const seq = ++mcpSeq;
    set({ mcpLoading: true, mcpError: undefined, projectSlug });
    try {
      const res = await fetchMcpCalls(projectSlug, get().filter);
      if (seq !== mcpSeq) return;
      set({ aggregates: res.aggregates, timeline: res.timeline, facets: res.facets, sessions: res.sessions ?? [], mcpLoading: false });
    } catch (err) {
      if (seq !== mcpSeq) return;
      set({ mcpLoading: false, mcpError: (err as Error).message });
    }
  },

  setFilter(patch) {
    const filter = { ...get().filter, ...patch };
    // Drop empty-string filters so they don't over-constrain the query.
    for (const k of ['server', 'tool', 'sessionId'] as const) {
      if (filter[k] === '') delete filter[k];
    }
    set({ filter });
    const slug = get().projectSlug;
    if (slug) void get().loadMcpCalls(slug);
  },

  async loadTokenAttribution(projectSlug) {
    const seq = ++attrSeq;
    set({ attrLoading: true, attrError: undefined, projectSlug });
    try {
      const res = await fetchTokenAttribution(projectSlug);
      if (seq !== attrSeq) return;
      set({ attribution: res.items, attrLoading: false });
    } catch (err) {
      if (seq !== attrSeq) return;
      set({ attrLoading: false, attrError: (err as Error).message });
    }
  },

  async requestExactCount(projectSlug, item) {
    const { exactByHash, exactPending } = get();
    // Already counted (success OR recorded failure) or in-flight → no-op.
    if (exactByHash[item.contentHash] || exactPending[item.contentHash]) return;
    set({ exactPending: { ...exactPending, [item.contentHash]: true } });
    try {
      const res = await fetchExactCount(projectSlug, {
        kind: item.kind,
        path: item.path,
        contentHash: item.contentHash,
      });
      // RU-10.2.2 v2 #14: file the count under the hash of the text the server
      // actually counted. A different hash means the list is stale — reload it
      // so the row picks up the new hash (and this count) instead of caching
      // the new text's number under the old text's hash.
      const countedHash = res.contentHash ?? item.contentHash;
      set((s) => ({
        exactByHash: { ...s.exactByHash, [countedHash]: res },
        exactPending: { ...s.exactPending, [item.contentHash]: false },
      }));
      if (countedHash !== item.contentHash) void get().loadTokenAttribution(projectSlug);
    } catch {
      // Treat a thrown request like a non-blocking failure (AC-B3.c) — the row
      // shows it; `attrError` is the list's own read failing (RU-11.3 v2 #17).
      set((s) => ({
        exactByHash: { ...s.exactByHash, [item.contentHash]: { tokens: 0, cached: false, failed: true } },
        exactPending: { ...s.exactPending, [item.contentHash]: false },
      }));
    }
  },

  async loadTokenizerPref() {
    try {
      const res = await fetchTokenizerPref();
      set({ tokenizer: res.tokenizer, tokenizerOptions: res.options });
    } catch {
      // keep defaults on failure.
    }
  },

  async updateTokenizer(tokenizer) {
    const prev = get().tokenizer;
    set({ tokenizer }); // optimistic
    try {
      const res = await saveTokenizerPref(tokenizer);
      set({ tokenizer: res.tokenizer, tokenizerOptions: res.options });
    } catch {
      set({ tokenizer: prev }); // revert on failure
    }
  },

  reset() {
    mcpSeq += 1;
    attrSeq += 1;
    set({
      projectSlug: undefined,
      aggregates: [],
      timeline: [],
      facets: [],
      sessions: [],
      filter: {},
      mcpLoading: false,
      mcpError: undefined,
      attribution: [],
      attrLoading: false,
      attrError: undefined,
      exactByHash: {},
      exactPending: {},
    });
  },
}));
