/**
 * Story 63.4 (SM 결정 6) — a fill made just before moving to a new Hami
 * conversation survives the chat screen's order: the disabled loading input
 * leaves it, the real input takes it, and the new-session draft restore (which
 * only writes into an empty input) does not overwrite it. Real draft hook.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { ChatInput } from '../ChatInput';
import { useChatStore } from '../../stores/chatStore';

const h = vi.hoisted(() => ({
  params: { projectSlug: 'residence', sessionId: 'new-uuid' } as { projectSlug?: string; sessionId?: string },
  getPromptHistory: vi.fn(),
  savePromptHistory: vi.fn(),
}));

vi.mock('react-router-dom', () => ({ useParams: () => h.params }));
vi.mock('../../services/api/sessions', () => ({
  sessionsApi: { getPromptHistory: h.getPromptHistory, savePromptHistory: h.savePromptHistory },
}));
vi.mock('../../hooks/useWebSocket', () => ({ useWebSocket: () => ({ isConnected: true }) }));
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('../../services/api/client', () => ({ api: { get: vi.fn(), patch: vi.fn(async () => ({})) } }));

const seed = { text: '@web "Fix login" 대화(세션 s-1)에 이어서: ', mentions: [{ slug: 'slug-web', name: 'web' }] };

describe('ChatInput — a hand-off fill across the chat screen loading order', () => {
  beforeEach(() => {
    h.getPromptHistory.mockReset();
    h.savePromptHistory.mockReset().mockResolvedValue(undefined);
    useChatStore.setState({ inputRestore: null, isStreaming: false, isSessionLocked: false });
  });

  it('the real input of an unborn conversation keeps the fill over a late new-session draft', async () => {
    h.params = { projectSlug: 'residence-late', sessionId: 'new-1' };
    let resolveDraft!: (data: { history: string[]; draft: string }) => void;
    h.getPromptHistory.mockImplementation(() => new Promise((resolve) => { resolveDraft = resolve; }));

    act(() => { useChatStore.getState().fillInput(seed.text, seed.mentions); });
    const loading = render(<ChatInput onSend={vi.fn()} projectMentions actionsDisabled promptHistoryEnabled={false} />);
    expect(screen.getByRole('textbox')).toHaveValue('');
    loading.unmount();

    render(<ChatInput onSend={vi.fn()} projectMentions isUnbornSession />);
    const textarea = screen.getByRole('textbox');
    expect(textarea).toHaveValue(seed.text);
    expect(screen.getByTestId('project-mention-chip')).toHaveTextContent('web');

    await act(async () => { resolveDraft({ history: [], draft: 'an older new-conversation draft' }); });
    expect(textarea).toHaveValue(seed.text);
  });
});
