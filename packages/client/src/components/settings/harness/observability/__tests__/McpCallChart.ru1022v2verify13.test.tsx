// @vitest-environment jsdom
/**
 * RU-10.2.2 v2 #29 (verify13 신규-B) — a tool group whose calls all started and never
 * returned has no measured duration; the chart says "no response" instead of a 0ms
 * average. A mixed group keeps the measured average and names the unanswered calls.
 */

import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import type { McpCallAggregate } from '@hammoc/shared';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
    i18n: { language: 'en' },
  }),
}));

import { McpCallChart } from '../McpCallChart';

const row = (over: Partial<McpCallAggregate>): McpCallAggregate => ({
  serverName: 'pw', toolName: 'mcp__pw__click', count: 1, avgDurationMs: 0, errorCount: 0, ...over,
});

const renderChart = (aggregates: McpCallAggregate[]) =>
  render(<McpCallChart aggregates={aggregates} facets={[]} filter={{}} onFilterChange={vi.fn()} />);

describe('RU-10.2.2 v2 #29 — all-orphan group is not a 0ms average', () => {
  it('every call unanswered → "no response", no avg', () => {
    renderChart([row({ count: 1, avgDurationMs: 0, orphanCount: 1 })]);
    const rowEl = screen.getByTestId('observability-mcp-row');
    expect(screen.getByTestId('observability-mcp-no-response')).toHaveTextContent('harness.observability.mcp.noResponse');
    expect(rowEl).not.toHaveTextContent('harness.observability.mcp.avgMs');
    expect(screen.queryByTestId('observability-mcp-orphan-count')).toBeNull();
  });

  it('mixed group → measured average plus the unanswered count', () => {
    renderChart([row({ count: 3, avgDurationMs: 120, orphanCount: 1 })]);
    const rowEl = screen.getByTestId('observability-mcp-row');
    expect(rowEl).toHaveTextContent('harness.observability.mcp.avgMs:{"ms":120}');
    expect(screen.getByTestId('observability-mcp-orphan-count')).toHaveTextContent('harness.observability.mcp.orphanCount:{"count":1}');
    expect(screen.queryByTestId('observability-mcp-no-response')).toBeNull();
  });

  it('an answer without the field (older server) draws as before', () => {
    renderChart([row({ count: 2, avgDurationMs: 40 })]);
    expect(screen.getByTestId('observability-mcp-row')).toHaveTextContent('harness.observability.mcp.avgMs:{"ms":40}');
    expect(screen.queryByTestId('observability-mcp-no-response')).toBeNull();
    expect(screen.queryByTestId('observability-mcp-orphan-count')).toBeNull();
  });
});
