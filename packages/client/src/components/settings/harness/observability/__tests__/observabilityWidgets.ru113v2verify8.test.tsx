// @vitest-environment jsdom
/**
 * RU-11.3 v2 #30 — the MCP call chart's session filter (Story 31.3 AC-A2.a
 * "최근 N 세션 / 특정 세션"): one select offers all conversations, the recent
 * N choices and every session of the period; picking one sets the matching
 * query condition and clears the other.
 */

import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('../../../../../utils/formatters', () => ({
  formatTime: (v: number) => `time:${v}`,
  formatDateTime: (v: number) => `datetime:${v}`,
}));

import { McpCallChart } from '../McpCallChart';
import type { McpCallSession } from '@hammoc/shared';

const sessions: McpCallSession[] = [
  { sessionId: 'bbbbbbbb-2222', lastCallAt: 200, callCount: 1, name: 'Review run' },
  { sessionId: 'aaaaaaaa-1111', lastCallAt: 100, callCount: 4 },
];

const select = () => screen.getByTestId('observability-mcp-filter-session') as HTMLSelectElement;
const options = () => within(select()).getAllByRole('option') as HTMLOptionElement[];

describe('#30 — session filter', () => {
  it('offers all, the recent N choices and each session (name or short id + last call)', () => {
    render(<McpCallChart aggregates={[]} facets={[]} sessions={sessions} filter={{}} onFilterChange={vi.fn()} />);
    expect(options().map((o) => o.value)).toEqual([
      '',
      'recent:5',
      'recent:10',
      'recent:20',
      'session:bbbbbbbb-2222',
      'session:aaaaaaaa-1111',
    ]);
    expect(options()[4]).toHaveTextContent('Review run · datetime:200');
    expect(options()[5]).toHaveTextContent('aaaaaaaa · datetime:100');
    expect(select().value).toBe('');
  });

  it('picking a session sets sessionId and clears recentSessions', () => {
    const onFilterChange = vi.fn();
    render(<McpCallChart aggregates={[]} facets={[]} sessions={sessions} filter={{ recentSessions: 5 }} onFilterChange={onFilterChange} />);
    expect(select().value).toBe('recent:5');
    fireEvent.change(select(), { target: { value: 'session:aaaaaaaa-1111' } });
    expect(onFilterChange).toHaveBeenCalledWith({ sessionId: 'aaaaaaaa-1111', recentSessions: undefined });
  });

  it('picking recent N sets recentSessions and clears sessionId; all clears both', () => {
    const onFilterChange = vi.fn();
    render(<McpCallChart aggregates={[]} facets={[]} sessions={sessions} filter={{ sessionId: 'aaaaaaaa-1111' }} onFilterChange={onFilterChange} />);
    expect(select().value).toBe('session:aaaaaaaa-1111');
    fireEvent.change(select(), { target: { value: 'recent:10' } });
    expect(onFilterChange).toHaveBeenLastCalledWith({ sessionId: undefined, recentSessions: 10 });
    fireEvent.change(select(), { target: { value: '' } });
    expect(onFilterChange).toHaveBeenLastCalledWith({ sessionId: undefined, recentSessions: undefined });
  });

  it('a picked session with no calls in the new period stays selectable', () => {
    render(<McpCallChart aggregates={[]} facets={[]} sessions={[]} filter={{ sessionId: 'gone-1234567' }} onFilterChange={vi.fn()} />);
    expect(select().value).toBe('session:gone-1234567');
  });

  it('a single session that matches nothing shows the filtered empty state', () => {
    render(<McpCallChart aggregates={[]} facets={[]} sessions={[]} filter={{ sessionId: 'gone-1234567' }} onFilterChange={vi.fn()} />);
    expect(screen.getByTestId('observability-mcp-empty')).toHaveTextContent('harness.observability.mcp.emptyFiltered');
  });
});
