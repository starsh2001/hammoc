/**
 * BS-47 — a new Hami conversation's first screen: the greeting, what is going on
 * now only when something is, and four examples that fill the input (never send).
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { RepresentativeSummary } from '@hammoc/shared';

const { summaryState, emitMock } = vi.hoisted(() => ({
  summaryState: { value: undefined as RepresentativeSummary | undefined },
  emitMock: vi.fn(),
}));

vi.mock('../../../hooks/useRepresentativeSummary', () => ({ useRepresentativeSummary: () => summaryState.value }));
vi.mock('../../../services/socket', () => ({
  getSocket: () => ({ connected: true, on: vi.fn(), off: vi.fn(), emit: emitMock }),
}));

import { HamiWelcome } from '../HamiWelcome';
import { HamiNewsBar } from '../HamiNewsBar';
import { useChatStore } from '../../../stores/chatStore';

describe('HamiWelcome', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    summaryState.value = undefined;
    useChatStore.setState({ inputRestore: null });
  });

  it('greets and offers four examples; quiet means no "right now" row', () => {
    summaryState.value = { decisions: 0, inProgress: 0, unread: 0 };
    render(<HamiWelcome />);
    expect(screen.getByText('무엇을 맡길까요?')).toBeInTheDocument();
    expect(screen.queryByTestId('hami-welcome-now')).not.toBeInTheDocument();
    for (const key of ['overview', 'decisions', 'delegate', 'schedule']) {
      expect(screen.getByTestId(`hami-example-${key}`)).toBeInTheDocument();
    }
  });

  it('shows the summary chips and the latest item while something is going on, live on the dashboard room', () => {
    summaryState.value = { decisions: 2, inProgress: 3, unread: 0, latest: { kind: 'inProgress', projectSlug: 'p', title: 'smartsleep 야간 빌드', at: 1 } };
    render(<HamiWelcome />);
    const now = screen.getByTestId('hami-welcome-now');
    expect(now).toHaveTextContent('지금 Hammoc에서는');
    expect(now).toHaveTextContent('알림 2');
    expect(now).toHaveTextContent('진행 중 3');
    expect(now).toHaveTextContent('smartsleep 야간 빌드');
    expect(emitMock).toHaveBeenCalledWith('dashboard:subscribe');
  });

  it("Story 63.3 — its notifications chip matches the news bar's, from the same summary (decisions + unread)", () => {
    summaryState.value = { decisions: 4, inProgress: 1, unread: 7 };
    render(<MemoryRouter><HamiNewsBar projectSlug="res" /><HamiWelcome /></MemoryRouter>);
    const now = screen.getByTestId('hami-welcome-now');
    expect(now).toHaveTextContent('알림 11');
    expect(now).not.toHaveTextContent('선택 대기');
    expect(now).not.toHaveTextContent('안 읽음');
    expect(screen.getByTestId('hami-news-notifications')).toHaveTextContent('알림 11');
  });

  it('an example fills the input in place of its text — nothing is sent', () => {
    render(<HamiWelcome />);
    fireEvent.click(screen.getByTestId('hami-example-decisions'));
    expect(useChatStore.getState().inputRestore).toMatchObject({ text: '내 답을 기다리는 승인·질문 정리해줘', replace: true });
    expect(emitMock).not.toHaveBeenCalledWith('chat:send', expect.anything());
  });

  describe('RU-03.2.1 v2 verify33 #41 — the seed fallback reason (no silent fallback, 44.2 AC3)', () => {
    afterEach(() => { useChatStore.setState({ providerSeedNotice: null }); });

    it('says why the conversation starts on Claude when the first engine Codex is not logged in / not installed', () => {
      useChatStore.setState({ providerSeedNotice: { configured: 'codex', reason: 'codex-not-authenticated' } });
      const { unmount } = render(<HamiWelcome />);
      expect(screen.getByTestId('hami-welcome-seed-notice')).toHaveTextContent('기본 엔진 Codex 미로그인 — Claude로 시작합니다.');
      expect(screen.getByTestId('hami-welcome-seed-notice')).toHaveAttribute('aria-live', 'polite');
      unmount();
      useChatStore.setState({ providerSeedNotice: { configured: 'codex', reason: 'codex-not-installed' } });
      render(<HamiWelcome />);
      expect(screen.getByTestId('hami-welcome-seed-notice')).toHaveTextContent('기본 엔진 Codex 미설치 — Claude로 시작합니다.');
    });

    it('says it starts on Codex when Claude comes first but is not connected', () => {
      useChatStore.setState({ providerSeedNotice: { configured: 'claude', reason: 'claude-not-connected' } });
      render(<HamiWelcome />);
      expect(screen.getByTestId('hami-welcome-seed-notice')).toHaveTextContent('기본 엔진 Claude 미연결 — Codex로 시작합니다.');
    });

    it('draws nothing when the first engine was usable', () => {
      useChatStore.setState({ providerSeedNotice: null });
      render(<HamiWelcome />);
      expect(screen.queryByTestId('hami-welcome-seed-notice')).not.toBeInTheDocument();
    });
  });
});
