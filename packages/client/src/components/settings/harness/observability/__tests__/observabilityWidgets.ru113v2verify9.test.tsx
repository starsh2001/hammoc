// @vitest-environment jsdom
/**
 * RU-11.3 v2 verify9 신규-A — the chart's filtered empty state names exactly the
 * filters that are on. A conversation picked alone must point at "All
 * conversations", not tell the user to reset server and tool that are already
 * "All". Rendered with the real translations of all six languages.
 */

import { cleanup, render, screen } from '@testing-library/react';
import { afterAll, afterEach, describe, it, expect, vi } from 'vitest';
import i18n from '../../../../../i18n';
import { SUPPORTED_LANGUAGES } from '@hammoc/shared';
import { McpCallChart } from '../McpCallChart';
import type { ObservabilityQuery } from '@hammoc/shared';

const label = (key: string) => i18n.t(`settings:harness.observability.mcp.filter.${key}`);
const emptyText = (filter: ObservabilityQuery) => {
  render(<McpCallChart aggregates={[]} facets={[]} sessions={[]} filter={filter} onFilterChange={vi.fn()} />);
  return screen.getByTestId('observability-mcp-empty').textContent ?? '';
};

afterEach(cleanup);
afterAll(() => i18n.changeLanguage('ko'));

describe.each([...SUPPORTED_LANGUAGES])('verify9 신규-A — filtered empty state (%s)', (lng) => {
  it('a conversation alone names only "All conversations"', async () => {
    await i18n.changeLanguage(lng);
    const text = emptyText({ sessionId: 'gone-1234567' });
    expect(text).toContain(label('allSessions'));
    expect(text).not.toContain(label('allServers'));
    expect(text).not.toContain(label('allTools'));
  });

  it('server and conversation together name both', async () => {
    await i18n.changeLanguage(lng);
    const text = emptyText({ server: 'srv', sessionId: 'gone-1234567', recentSessions: undefined });
    expect(text).toContain(label('allServers'));
    expect(text).toContain(label('allSessions'));
    expect(text).not.toContain(label('allTools'));
  });

  it('server and tool name both and not conversations', async () => {
    await i18n.changeLanguage(lng);
    const text = emptyText({ server: 'srv', tool: 'search' });
    expect(text).toContain(label('allServers'));
    expect(text).toContain(label('allTools'));
    expect(text).not.toContain(label('allSessions'));
  });
});
