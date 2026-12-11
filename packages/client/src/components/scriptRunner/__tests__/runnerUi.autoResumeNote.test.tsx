import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { RunnerAutoResume } from '@hammoc/shared';
import { RunnerAutoResumeNote } from '../runnerUi';

// RU-15.2 v2 #29: the note's hint names what the reservation waits out — a
// transient-error retry is not a usage-limit reset, and a reservation booked
// before the cause was recorded names neither.
describe('RunnerAutoResumeNote hint', () => {
  const fireAt = Date.now() + 3_600_000;
  const hintOf = (autoResume: RunnerAutoResume) => {
    render(<RunnerAutoResumeNote autoResume={autoResume} />);
    return screen.getByTestId('runner-auto-resume-note').getAttribute('title') ?? '';
  };

  it('a usage-limit reservation says the limit resets', () => {
    expect(hintOf({ scheduleId: 's', fireAt, cause: 'usage-limit' })).toContain('사용량 한도');
  });

  it('a transient-error reservation says it retries, not a usage limit', () => {
    const hint = hintOf({ scheduleId: 's', fireAt, cause: 'transient' });
    expect(hint).toContain('서버가 일시적으로 응답하지 못해');
    expect(hint).not.toContain('사용량 한도');
  });

  it('a reservation without a recorded cause names no cause', () => {
    const hint = hintOf({ scheduleId: 's', fireAt });
    expect(hint).toContain('멈춘 작업을 이어 가도록');
    expect(hint).not.toContain('사용량 한도');
  });

  it('the visible text names no cause', () => {
    render(<RunnerAutoResumeNote autoResume={{ scheduleId: 's', fireAt, cause: 'transient' }} />);
    expect(screen.getByTestId('runner-auto-resume-note')).toHaveTextContent('자동 재개');
  });
});
