// @vitest-environment jsdom
/**
 * RU-11.3 v2 #27 · #28 — the MCP call chart and timeline.
 *
 *   #27 the server / tool choices come from the period's unfiltered pairs, so one
 *       server picked still offers the others; an empty answer under a filter says
 *       the filter matched nothing, not "no calls recorded".
 *   #28 a call from another day shows its date; one call's duration is not an "avg".
 */

import { render, screen, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('../../../../../utils/formatters', () => ({
  formatTime: (v: number) => `time:${v}`,
  formatDateTime: (v: number) => `datetime:${v}`,
}));

import { McpCallChart } from '../McpCallChart';
import { McpCallTimeline } from '../McpCallTimeline';
import type { McpCallFacet, McpCallRecord } from '@hammoc/shared';

const facets: McpCallFacet[] = [
  { serverName: 'pw', toolName: 'mcp__pw__click' },
  { serverName: 'hammoc', toolName: 'mcp__hammoc__list' },
  { serverName: null, toolName: 'Bash' },
];

const options = (testId: string) =>
  within(screen.getByTestId(testId)).getAllByRole('option').map((o) => (o as HTMLOptionElement).value);

describe('#27 — filter choices and the filtered empty state', () => {
  it('with one server picked, the others are still offered and tools narrow to it', () => {
    render(
      <McpCallChart
        aggregates={[{ serverName: 'pw', toolName: 'mcp__pw__click', count: 1, avgDurationMs: 1, errorCount: 0 }]}
        facets={facets}
        filter={{ server: 'pw' }}
        onFilterChange={vi.fn()}
      />,
    );
    expect(options('observability-mcp-filter-server')).toEqual(['', 'hammoc', 'pw']);
    expect(options('observability-mcp-filter-tool')).toEqual(['', 'mcp__pw__click']);
  });

  it('a built-in tool picked still offers every server', () => {
    render(<McpCallChart aggregates={[]} facets={facets} filter={{ tool: 'Bash' }} onFilterChange={vi.fn()} />);
    expect(options('observability-mcp-filter-server')).toEqual(['', 'hammoc', 'pw']);
  });

  it('a filter that matches nothing says so — not "no calls recorded"', () => {
    render(<McpCallChart aggregates={[]} facets={facets} filter={{ server: 'pw', tool: 'Bash' }} onFilterChange={vi.fn()} />);
    expect(screen.getByTestId('observability-mcp-empty')).toHaveTextContent('harness.observability.mcp.emptyFiltered');
  });

  it('no filter and no calls keeps the period empty state', () => {
    render(<McpCallChart aggregates={[]} facets={[]} filter={{ sinceDays: 7 }} onFilterChange={vi.fn()} />);
    expect(screen.getByTestId('observability-mcp-empty')).toHaveTextContent('harness.observability.mcp.empty');
  });

  it('the timeline says the same under a filter', () => {
    render(<McpCallTimeline timeline={[]} filtered />);
    expect(screen.getByTestId('observability-timeline-empty')).toHaveTextContent('harness.observability.timeline.emptyFiltered');
  });
});

describe('#28 — timeline row time and duration', () => {
  const rec = (over: Partial<McpCallRecord> = {}): McpCallRecord => ({
    id: 'tu1', projectSlug: 'p', sessionId: 'sess1234abcd', serverName: 'pw',
    toolName: 'mcp__pw__nav', startedAt: Date.now(), durationMs: 360,
    argBytes: 10, resultBytes: 20, success: true, ...over,
  });

  it('a call from another day shows its date; today\'s shows the time only', () => {
    const tenDaysAgo = Date.now() - 10 * 24 * 60 * 60 * 1000;
    render(<McpCallTimeline timeline={[rec(), rec({ id: 'tu2', startedAt: tenDaysAgo })]} />);
    const [today, older] = screen.getAllByTestId('observability-timeline-time');
    expect(today).toHaveTextContent(/^time:/);
    expect(older).toHaveTextContent(`datetime:${tenDaysAgo}`);
    // The full date and time on hover for every row.
    expect(today.getAttribute('title')).toMatch(/^datetime:/);
  });

  it('one call\'s duration uses the duration label, not the aggregate "avg"', () => {
    render(<McpCallTimeline timeline={[rec()]} />);
    const row = screen.getByTestId('observability-timeline-row');
    expect(row).toHaveTextContent('harness.observability.timeline.durationMs');
    expect(row).not.toHaveTextContent('harness.observability.mcp.avgMs');
  });
});
