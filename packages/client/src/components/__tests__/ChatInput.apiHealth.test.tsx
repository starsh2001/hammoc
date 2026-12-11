/**
 * Claude API health warning on send (RU-13.6 verify7 new-C).
 *
 * The server's API health probe watches the Claude API only. A Codex conversation does not go
 * through it, so a Claude outage must not warn that a Codex message may not be delivered.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'sonner';
import { ChatInput } from '../ChatInput';
import { useChatStore } from '../../stores/chatStore';

vi.mock('../../hooks/useWebSocket', () => ({
  useWebSocket: vi.fn(() => ({
    connectionStatus: 'connected',
    isConnected: true,
    isReconnecting: false,
    reconnectAttempt: 0,
    lastError: null,
    connect: vi.fn(),
    disconnect: vi.fn(),
  })),
}));

vi.mock('../../hooks/useIsMobile', () => ({
  useIsMobile: () => false,
}));

// The Codex control row fetches its model list on mount.
vi.mock('../../services/api/client', () => ({
  api: { get: vi.fn(async () => ({ models: [] })), patch: vi.fn(async () => ({})) },
}));

describe('ChatInput — Claude API health warning', () => {
  const onSend = vi.fn();

  beforeEach(() => {
    vi.spyOn(toast, 'warning');
    useChatStore.getState().setApiHealth({ healthy: false, lastCheckedAt: new Date().toISOString(), error: '503' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useChatStore.setState({ apiHealth: null });
    useChatStore.getState().setCurrentSessionProvider('claude');
  });

  async function send() {
    const user = userEvent.setup();
    render(<ChatInput onSend={onSend} />);
    await user.type(screen.getByRole('textbox'), 'hello');
    await user.keyboard('{Enter}');
    expect(onSend).toHaveBeenCalled();
  }

  it('warns on a Claude send while the Claude API is unhealthy', async () => {
    useChatStore.getState().setCurrentSessionProvider('claude');
    await send();
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('Claude API'), expect.objectContaining({ id: 'api-health-warning' }));
  });

  it('does not warn on a Codex send — the probe says nothing about Codex', async () => {
    useChatStore.getState().setCurrentSessionProvider('codex');
    await send();
    expect(toast.warning).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: 'api-health-warning' }));
  });
});
