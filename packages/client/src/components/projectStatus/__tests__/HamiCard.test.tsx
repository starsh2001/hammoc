/**
 * Story 63.6: the Hami card — the name (opens Hami's screen, making the residence on
 * that click), the Hami news chips (or the introduction before a residence) and the
 * shared Hami input whose send starts a conversation on the server and moves to it.
 * Rendering creates and reads nothing.
 *
 * The summary hook is stubbed (its fetch/broadcast rules are
 * useRepresentativeSummary's own suite).
 */

import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ProjectInfo, RepresentativeSummary } from '@hammoc/shared';

const { mockNavigate, api, mockToastError, summaryState, emitMock } = vi.hoisted(() => ({
  mockNavigate: vi.fn(),
  api: { open: vi.fn(), startConversation: vi.fn(), newsRead: vi.fn() },
  mockToastError: vi.fn(),
  summaryState: { value: undefined as RepresentativeSummary | undefined },
  emitMock: vi.fn(),
}));

vi.mock('react-router-dom', async () => ({
  ...(await vi.importActual('react-router-dom')),
  useNavigate: () => mockNavigate,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (opts?.count !== undefined) return `${key}:${opts.count}`;
      if (opts?.name !== undefined) return `${key}:${opts.name}`;
      return key;
    },
  }),
}));
vi.mock('sonner', () => ({ toast: { error: mockToastError } }));
vi.mock('../../../services/api/representative', () => ({ representativeApi: api }));
vi.mock('../../../services/socket', () => ({
  getSocket: () => ({ connected: true, on: vi.fn(), off: vi.fn(), emit: emitMock }),
}));
vi.mock('../../../hooks/useRepresentativeSummary', () => ({
  useRepresentativeSummary: () => summaryState.value,
}));

import { HamiCard } from '../HamiCard';
import { useProjectStore } from '../../../stores/projectStore';
import { usePreferencesStore } from '../../../stores/preferencesStore';
import { useHamiTabStore } from '../../../stores/hamiTabStore';
import { ApiError } from '../../../services/api/client';

const residence = {
  originalPath: '/home/me/.hammoc/representative',
  projectSlug: 'res-slug',
  sessionCount: 0,
  lastModified: '2026-10-12T00:00:00Z',
  methodology: 'none',
  isBmadProject: false,
  isRepresentativeResidence: true,
} as ProjectInfo;
const billing = { projectSlug: 'p1', originalPath: 'C:/work/billing-app' } as ProjectInfo;

const renderCard = () => render(<MemoryRouter><HamiCard /></MemoryRouter>);
const card = () => screen.getByTestId('hami-card');
const nameButton = () => screen.getByTestId('hami-card-name');
const input = () => screen.getByTestId('hami-card-input') as HTMLTextAreaElement;
const sendButton = () => screen.getByTestId('hami-card-send');
const type = (value: string) => {
  fireEvent.change(input(), { target: { value, selectionStart: value.length, selectionEnd: value.length } });
  act(() => { input().setSelectionRange(value.length, value.length); fireEvent.select(input()); });
};
const pickBilling = async () => {
  type('look at @bil');
  const palette = await screen.findByTestId('project-mention-palette');
  fireEvent.click(within(palette).getByText('billing-app'));
};

describe('HamiCard', () => {
  const fetchProjects = vi.fn(async () => {});

  beforeEach(() => {
    vi.clearAllMocks();
    summaryState.value = undefined;
    useProjectStore.setState({ projects: [billing], fetchProjects });
    usePreferencesStore.setState({ preferences: {} });
    useHamiTabStore.setState({ draft: '', draftMentions: [] });
  });

  describe('looks', () => {
    it('#1 no residence: name, introduction and input, no chips — and rendering calls nothing', () => {
      renderCard();
      expect(nameButton()).toHaveAccessibleName('hami.tab.openScreen:Hami');
      expect(card()).toHaveTextContent('hami.tagline');
      expect(screen.getByTestId('hami-card-intro')).toHaveTextContent('hami.meetDescription');
      expect(input()).toHaveAttribute('placeholder', 'hami.inputPlaceholder:Hami');
      expect(screen.queryByTestId('hami-card-news')).not.toBeInTheDocument();
      expect(api.open).not.toHaveBeenCalled();
      expect(api.startConversation).not.toHaveBeenCalled();
      expect(document.activeElement).not.toBe(input());
    });

    it('#2 with a residence: the two news chips, a zero one dimmed, and the dashboard room joined', () => {
      useProjectStore.setState({ projects: [billing, residence] });
      summaryState.value = { decisions: 0, inProgress: 4, unread: 3 };
      renderCard();
      const news = screen.getByTestId('hami-card-news');
      expect(within(news).getByTestId('hami-news-decisions')).toHaveTextContent('dashboard.representativeDecisions:0');
      expect(within(news).getByTestId('hami-news-decisions')).toHaveAttribute('data-zero', 'true');
      expect(within(news).getByTestId('hami-news-unread')).toHaveTextContent('dashboard.representativeUnread:3');
      expect(news).not.toHaveTextContent('representativeInProgress');
      expect(screen.queryByTestId('hami-card-intro')).not.toBeInTheDocument();
      expect(emitMock).toHaveBeenCalledWith('dashboard:subscribe');
      // 2026-10-21: one row that scrolls sideways on a narrow card, like the news bar.
      expect(news).toHaveClass('overflow-x-auto');
      expect(news).not.toHaveClass('flex-wrap');
    });

    it('#3 a chip opens its page in the residence and reads nothing', () => {
      useProjectStore.setState({ projects: [billing, residence] });
      renderCard();
      fireEvent.click(screen.getByTestId('hami-news-decisions'));
      expect(mockNavigate).toHaveBeenCalledWith('/project/res-slug/decisions');
      fireEvent.click(screen.getByTestId('hami-news-unread'));
      expect(mockNavigate).toHaveBeenCalledWith('/project/res-slug/unread');
      expect(api.newsRead).not.toHaveBeenCalled();
      expect(api.open).not.toHaveBeenCalled();
    });

    it('#9 the input takes text and `@` only — no attachments, voice, `/` or `%` lists', () => {
      renderCard();
      type('/help %snip');
      expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
      expect(screen.queryByTestId('snippet-palette')).not.toBeInTheDocument();
      expect(card().querySelectorAll('input[type="file"]')).toHaveLength(0);
    });

    it('#10 shows the unsent text and chips the Hami tab left', async () => {
      useHamiTabStore.setState({ draft: 'look at @billing-app ', draftMentions: [{ slug: 'p1', name: 'billing-app' }] });
      renderCard();
      expect(input().value).toBe('look at @billing-app ');
      await waitFor(() => expect(screen.getByTestId('project-mention-chips')).toHaveTextContent('billing-app'));
    });

    it('#11 the old looks are gone', () => {
      useProjectStore.setState({ projects: [billing, residence] });
      summaryState.value = { decisions: 1, inProgress: 1, unread: 1, latest: { kind: 'decision', projectSlug: 'p', title: 'fix', at: 1 } };
      renderCard();
      expect(card()).not.toHaveAttribute('data-look');
      expect(screen.queryByTestId('hami-card-talk')).not.toBeInTheDocument();
      expect(screen.queryByTestId('hami-card-past')).not.toBeInTheDocument();
      expect(screen.queryByTestId('hami-summary-chips')).not.toBeInTheDocument();
      expect(card()).not.toHaveTextContent('hami.latest');
    });

    it('uses the renamed name on the card', () => {
      usePreferencesStore.setState({ preferences: { assistantName: 'Momo' } });
      renderCard();
      expect(card()).toHaveAccessibleName('hami.cardAriaLabel:Momo');
      expect(nameButton()).toHaveAccessibleName('hami.tab.openScreen:Momo');
    });
  });

  describe('the name opens Hami\'s screen', () => {
    it('#4 refreshes the list first when the residence was just created, then opens the conversation list', async () => {
      api.open.mockResolvedValue({ projectSlug: 'res-slug', projectPath: '/p', latestSessionId: null, created: true });
      const order: string[] = [];
      fetchProjects.mockImplementation(async () => { order.push('fetch'); });
      mockNavigate.mockImplementation(() => order.push('navigate'));
      renderCard();
      fireEvent.click(nameButton());
      await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/project/res-slug/sessions'));
      expect(order).toEqual(['fetch', 'navigate']);
    });

    it('goes straight there when the list has the residence; refreshes when it is missing', async () => {
      useProjectStore.setState({ projects: [billing, residence] });
      api.open.mockResolvedValue({ projectSlug: 'res-slug', projectPath: '/p', latestSessionId: 's1', created: false });
      const view = renderCard();
      fireEvent.click(nameButton());
      await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/project/res-slug/sessions'));
      expect(fetchProjects).not.toHaveBeenCalled();
      view.unmount();

      useProjectStore.setState({ projects: [billing] });
      renderCard();
      fireEvent.click(nameButton());
      await waitFor(() => expect(fetchProjects).toHaveBeenCalledTimes(1));
    });

    it('ignores repeat clicks while opening and toasts a failure', async () => {
      let reject!: (e: Error) => void;
      api.open.mockReturnValue(new Promise((_r, rj) => { reject = rj; }));
      renderCard();
      fireEvent.click(nameButton());
      fireEvent.click(nameButton());
      expect(api.open).toHaveBeenCalledTimes(1);
      expect(nameButton()).toBeDisabled();
      reject(new Error('boom'));
      await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('hami.openFailed:Hami'));
      expect(mockNavigate).not.toHaveBeenCalled();
      expect(nameButton()).not.toBeDisabled();
    });
  });

  describe('sending', () => {
    it('#5 `@` opens below the input; the send carries the reference line, clears, and moves to the new conversation', async () => {
      useProjectStore.setState({ projects: [billing, residence] });
      api.startConversation.mockResolvedValue({ projectSlug: 'res-slug', sessionId: 'new-1', created: false });
      renderCard();
      type('look at @bil');
      expect(await screen.findByTestId('project-mention-palette')).toHaveAttribute('data-placement', 'below');
      fireEvent.click(within(screen.getByTestId('project-mention-palette')).getByText('billing-app'));
      await act(async () => { fireEvent.click(sendButton()); });
      expect(api.startConversation).toHaveBeenCalledWith(expect.stringMatching(/^look at @billing-app\s*\n+.*billing-app = p1/s));
      expect(input().value).toBe('');
      expect(screen.queryByTestId('project-mention-chips')).not.toBeInTheDocument();
      expect(useHamiTabStore.getState().draftMentions).toEqual([]);
      expect(mockNavigate).toHaveBeenCalledWith('/project/res-slug/session/new-1');
      expect(fetchProjects).not.toHaveBeenCalled();
    });

    it.each([
      ['the residence was just created', { created: true }, [billing, residence]],
      ['the residence is missing from the list', { created: false }, [billing]],
    ])('#6 re-reads the project list before moving when %s', async (_label, extra, projects) => {
      useProjectStore.setState({ projects });
      api.startConversation.mockResolvedValue({ projectSlug: 'res-slug', sessionId: 'new-1', ...extra });
      const order: string[] = [];
      fetchProjects.mockImplementation(async () => { order.push('fetch'); });
      mockNavigate.mockImplementation(() => order.push('navigate'));
      renderCard();
      type('hello');
      await act(async () => { fireEvent.click(sendButton()); });
      expect(order).toEqual(['fetch', 'navigate']);
    });

    it.each([
      [new ApiError(403, 'REPRESENTATIVE_DISABLED', 'x'), 'hami.tab.error.disabled:Hami'],
      [new ApiError(409, 'PROJECT_RELOCATING', 'x'), 'hami.tab.error.relocating:Hami'],
      [new ApiError(502, 'REPRESENTATIVE_START_FAILED', 'x'), 'hami.tab.error.engine:Hami'],
      [new TypeError('network'), 'hami.tab.error.other:Hami'],
    ])('#7 a failed send (%s) stays, keeps the text and chips and says why', async (err, line) => {
      api.startConversation.mockRejectedValue(err);
      renderCard();
      await pickBilling();
      await act(async () => { fireEvent.click(sendButton()); });
      expect(screen.getByTestId('hami-card-send-error')).toHaveTextContent(line);
      expect(input().value).toBe('look at @billing-app ');
      expect(screen.getByTestId('project-mention-chips')).toBeInTheDocument();
      expect(mockNavigate).not.toHaveBeenCalled();
    });

    it('#8 blank text cannot be sent; while sending a second press sends nothing', async () => {
      renderCard();
      expect(sendButton()).toBeDisabled();
      type('   \n ');
      fireEvent.keyDown(input(), { key: 'Enter' });
      expect(api.startConversation).not.toHaveBeenCalled();

      let resolve!: (v: unknown) => void;
      api.startConversation.mockReturnValue(new Promise((r) => { resolve = r; }));
      type('hi');
      fireEvent.keyDown(input(), { key: 'Enter' });
      fireEvent.keyDown(input(), { key: 'Enter' });
      fireEvent.click(sendButton());
      expect(api.startConversation).toHaveBeenCalledTimes(1);
      expect(input()).toBeDisabled();
      expect(sendButton()).toBeDisabled();
      await act(async () => { resolve({ projectSlug: 'res-slug', sessionId: 'n', created: false }); });
    });

    it('Enter rules: Shift+Enter and composing do not send', () => {
      renderCard();
      type('hi');
      fireEvent.keyDown(input(), { key: 'Enter', shiftKey: true });
      fireEvent.keyDown(input(), { key: 'Enter', isComposing: true });
      expect(api.startConversation).not.toHaveBeenCalled();
    });
  });
});
