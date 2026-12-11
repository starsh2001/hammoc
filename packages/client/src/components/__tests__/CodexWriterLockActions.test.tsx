// @vitest-environment jsdom
/**
 * RU-08 v2 #19 — the writer-lock error card's quit-and-resend: offered only for a
 * found, non-Hammoc holder of a kept send; ends nothing before the person
 * confirms; never repeats by itself after a failed try.
 */
import { render, screen, fireEvent, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CodexWriterLockInfo, CodexWriterLockRetryResult } from '@hammoc/shared';
import { CodexWriterLockActions } from '../CodexWriterLockActions';
import { useChatStore } from '../../stores/chatStore';

// t returns the key plus its options, so program / pid can be asserted.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key} ${JSON.stringify(opts)}` : key),
  }),
}));

let ackWith: ((err: Error | null, result?: CodexWriterLockRetryResult) => void) | null = null;
const emit = vi.fn((_event: string, _data: unknown, ack: (err: Error | null, result?: CodexWriterLockRetryResult) => void) => {
  ackWith = ack;
});
const timeout = vi.fn(() => ({ emit }));
vi.mock('../../services/socket', () => ({
  getSocket: () => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn(), timeout }),
}));

const info = (over: Partial<CodexWriterLockInfo> = {}): CodexWriterLockInfo => ({
  sessionId: 's-1',
  holder: { kind: 'codex-app', pid: 40848 },
  canResend: true,
  detail: 'Codex RPC thread/resume failed: thread s-1 already has an active writer',
  ...over,
});

function confirmQuit() {
  fireEvent.click(screen.getByTestId('codex-writer-lock-resend'));
  // The confirm dialog names the program and the one process it ends.
  expect(screen.getByText(/codexWriterLock\.confirmMessage/).textContent).toContain('"pid":40848');
  fireEvent.click(screen.getAllByText(/^codexWriterLock\.resend$/).pop()!);
}

describe('CodexWriterLockActions', () => {
  beforeEach(() => {
    emit.mockClear();
    timeout.mockClear();
    ackWith = null;
  });

  it('nothing is ended before the person confirms; confirming asks for that pid only', () => {
    render(<CodexWriterLockActions info={info()} />);
    fireEvent.click(screen.getByTestId('codex-writer-lock-resend'));
    expect(emit).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByText(/^codexWriterLock\.resend$/).pop()!);
    expect(emit).toHaveBeenCalledWith('codex:writer-lock:retry', { sessionId: 's-1', pid: 40848 }, expect.any(Function));
  });

  it('a successful resend clears the card state and offers nothing more', () => {
    useChatStore.setState({ lastResultError: { subtype: 'error', result: 'x', codexWriterLock: info() } });
    render(<CodexWriterLockActions info={info()} />);
    confirmQuit();
    act(() => ackWith!(null, { ok: true }));
    expect(useChatStore.getState().lastResultError).toBeNull();
    expect(screen.getByTestId('codex-writer-lock-outcome').textContent).toContain('codexWriterLock.outcome.sent');
    expect(screen.queryByTestId('codex-writer-lock-resend')).toBeNull();
  });

  it('RU-01.2.1 v2 verify39 #52 the card leaves taking back the returned copy to the server\'s word to every viewer', () => {
    // The copy may sit in another tab's box, or in this one's through its saved draft:
    // the server's `codex:writer-lock:resent` (with the text) reaches all of them, so the
    // card's own answer signals nothing — a second signal would take back a second time.
    useChatStore.setState({ refusedInputResent: null });
    render(<CodexWriterLockActions info={info()} />);
    confirmQuit();
    act(() => ackWith!(null, { ok: true }));
    expect(useChatStore.getState().refusedInputResent).toBeNull();
  });

  it('a program that took it back: the outcome says so, no automatic repeat, the person can press again', () => {
    render(<CodexWriterLockActions info={info()} />);
    confirmQuit();
    act(() => ackWith!(null, { ok: false, reason: 'reacquired', holder: { kind: 'codex-app', pid: 50000 } }));
    expect(emit).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('codex-writer-lock-outcome').textContent).toContain('codexWriterLock.outcome.reacquired');
    fireEvent.click(screen.getByTestId('codex-writer-lock-resend'));
    expect(screen.getByText(/codexWriterLock\.confirmMessage/).textContent).toContain('"pid":50000');
  });

  it('RU-08 v2 verify36 #40 a card whose text already says the program took it back does not say it again', () => {
    render(<CodexWriterLockActions info={info({ reacquired: true })} />);
    confirmQuit();
    act(() => ackWith!(null, { ok: false, reason: 'reacquired', holder: { kind: 'codex-app', pid: 50000 } }));
    expect(screen.queryByTestId('codex-writer-lock-outcome')).toBeNull();
    // The press still lands: the button is back and names the new process.
    fireEvent.click(screen.getByTestId('codex-writer-lock-resend'));
    expect(screen.getByText(/codexWriterLock\.confirmMessage/).textContent).toContain('"pid":50000');
  });

  it('RU-08 v2 verify36 #40 a taken-back card still shows outcomes that say something else', () => {
    const { unmount } = render(<CodexWriterLockActions info={info({ reacquired: true })} />);
    confirmQuit();
    act(() => ackWith!(null, { ok: false, reason: 'still-held', holder: { kind: 'codex-app', pid: 40848 } }));
    expect(screen.getByTestId('codex-writer-lock-outcome').textContent).toContain('codexWriterLock.outcome.still-held');
    unmount();
    // Another program taking it back is not what the card text named.
    render(<CodexWriterLockActions info={info({ reacquired: true })} />);
    confirmQuit();
    act(() => ackWith!(null, { ok: false, reason: 'reacquired', holder: { kind: 'vscode', pid: 50001 } }));
    expect(screen.getByTestId('codex-writer-lock-outcome').textContent).toContain('codexWriterLock.outcome.reacquired');
  });

  it("no offer for Hammoc's own holder, a holder not found, or a send not kept — the upstream text stays folded", () => {
    const { rerender } = render(<CodexWriterLockActions info={info({ holder: { kind: 'hammoc', pid: 7 } })} />);
    expect(screen.queryByTestId('codex-writer-lock-resend')).toBeNull();
    expect(screen.getByTestId('codex-writer-lock-detail').textContent).toContain('already has an active writer');
    rerender(<CodexWriterLockActions key="none" info={info({ holder: null })} />);
    expect(screen.queryByTestId('codex-writer-lock-resend')).toBeNull();
    rerender(<CodexWriterLockActions key="kept" info={info({ canResend: false })} />);
    expect(screen.queryByTestId('codex-writer-lock-resend')).toBeNull();
  });

  it('a send no longer kept hides the button', () => {
    render(<CodexWriterLockActions info={info()} />);
    confirmQuit();
    act(() => ackWith!(null, { ok: false, reason: 'expired' }));
    expect(screen.queryByTestId('codex-writer-lock-resend')).toBeNull();
  });

  it('the error card carries the lock info into its segment', () => {
    useChatStore.setState({ streamingSegments: [] });
    useChatStore.getState().addResultError({ subtype: 'error', result: 'held', codexWriterLock: info() });
    expect(useChatStore.getState().streamingSegments.at(-1)).toMatchObject({ type: 'result_error', codexWriterLock: info() });
  });
});
