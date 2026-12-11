/**
 * Story 53.3, Task 7.2-⑴ — the runner-instance chip on the session-list row.
 * Sibling of SessionListItem.test.tsx (same direct-render idiom, ko locale).
 * The chip is NAME ONLY (state reads as chip × the status dot — AC1 forbids a
 * derived badge). It is an inert label: a click falls through to the row and
 * opens the session (Story 54.3's jump to the instance detail was dropped —
 * the badge drew mis-taps meant for the row).
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { SessionListItem } from '../SessionListItem';
import type { SessionListItem as SessionListItemType } from '@hammoc/shared';

const baseSession: SessionListItemType = {
  sessionId: 'session-runner',
  firstPrompt: '러너 칩 테스트',
  messageCount: 3,
  created: '2026-09-25T00:00:00Z',
  modified: '2026-09-25T00:00:00Z',
};

describe('SessionListItem runner chip (Story 53.3)', () => {
  it('renders the chip with the displayName when the session is runner-owned', () => {
    render(
      <SessionListItem
        session={{ ...baseSession, runnerOwner: { instanceId: 'inst-1', displayName: 'my-script #3' } }}
        onClick={vi.fn()}
      />
    );
    const chip = screen.getByTestId('session-runner-chip');
    expect(chip).toHaveTextContent('my-script #3');
    // Full name rides the title (labels are truncated via max-w).
    expect(chip).toHaveAttribute('title', 'my-script #3 러너가 쓰고 있는 세션');
    expect(chip).toHaveAttribute('aria-label', 'my-script #3 러너가 쓰고 있는 세션');
  });

  it('falls back to instanceId when displayName is absent (server ladder rung 3)', () => {
    render(
      <SessionListItem
        session={{ ...baseSession, runnerOwner: { instanceId: 'inst-fallback' } }}
        onClick={vi.fn()}
      />
    );
    expect(screen.getByTestId('session-runner-chip')).toHaveTextContent('inst-fallback');
  });

  it('renders no chip when the session is not runner-owned (hard constraint 2)', () => {
    render(<SessionListItem session={baseSession} onClick={vi.fn()} />);
    expect(screen.queryByTestId('session-runner-chip')).not.toBeInTheDocument();
  });

  it('is an inert label: a click opens the session like the rest of the row', () => {
    const onClick = vi.fn();
    render(
      <SessionListItem
        session={{ ...baseSession, runnerOwner: { instanceId: 'inst-1', displayName: 'my-script #3' } }}
        onClick={onClick}
      />
    );
    const chip = screen.getByTestId('session-runner-chip');
    expect(chip.tagName).toBe('SPAN');
    fireEvent.click(chip);
    expect(onClick).toHaveBeenCalledWith('session-runner');
  });

  it('keeps state signals orthogonal: chip + streaming dot coexist without a derived badge', () => {
    render(
      <SessionListItem
        session={{
          ...baseSession,
          isStreaming: true,
          runnerOwner: { instanceId: 'inst-1', displayName: 'my-script #3' },
        }}
        onClick={vi.fn()}
      />
    );
    const chip = screen.getByTestId('session-runner-chip');
    // Name only — no running/holding wording inside the chip.
    expect(chip).toHaveTextContent('my-script #3');
    expect(chip.textContent).not.toContain('실행');
    expect(chip.textContent).not.toContain('보유');
  });
});
