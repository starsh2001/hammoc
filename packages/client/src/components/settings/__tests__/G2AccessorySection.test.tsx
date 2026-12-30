/**
 * Settings › Accessories › G2 (ISSUE-193). Assertions ride data-testids and API calls, not
 * locale text.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { G2Status } from '@hammoc/shared';
import { G2AccessorySection } from '../G2AccessorySection';
import { g2Api } from '../../../services/api/g2Api';
import { ApiError } from '../../../services/api/client';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('qrcode', () => ({ default: { toDataURL: vi.fn(async () => 'data:image/png;base64,QR') } }));
vi.mock('../../../services/api/g2Api', () => ({
  g2Api: {
    status: vi.fn(),
    update: vi.fn(),
    saveSonioxKey: vi.fn(),
    verifySonioxKey: vi.fn(),
    deleteSonioxKey: vi.fn(),
    pairing: vi.fn(),
    resetIdentity: vi.fn(),
  },
}));

const base: G2Status = {
  enabled: false,
  relay: 'disconnected',
  relayUrl: 'wss://relay.hammoc.dev',
  defaultRelayUrl: 'wss://relay.hammoc.dev',
  clients: 0,
  hasSonioxKey: false,
};

const api = vi.mocked(g2Api);

describe('G2AccessorySection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.status.mockResolvedValue(base);
  });

  it('turning it on sends enabled: true and shows the relay state the server returns', async () => {
    api.update.mockResolvedValue({ ...base, enabled: true, relay: 'connected', clients: 1 });
    render(<G2AccessorySection />);
    const toggle = await screen.findByTestId('g2-enabled');
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(api.update).toHaveBeenCalledWith({ enabled: true }));
    await waitFor(() => expect(screen.getByTestId('g2-enabled')).toBeChecked());
    expect(screen.getByTestId('g2-relay-state').textContent).toContain('1');
  });

  it('a Soniox key is saved only through the verifying call; a rejection is shown and nothing is marked saved', async () => {
    api.saveSonioxKey.mockRejectedValueOnce(new ApiError(400, 'SONIOX_KEY_REJECTED', 'Soniox 임시 키 발급 실패 401'));
    render(<G2AccessorySection />);
    const input = await screen.findByTestId('g2-soniox-key');
    fireEvent.change(input, { target: { value: 'bad-key' } });
    fireEvent.click(screen.getByTestId('g2-soniox-save'));
    await waitFor(() => expect(api.saveSonioxKey).toHaveBeenCalledWith('bad-key'));
    expect(await screen.findByText(/401/)).toBeInTheDocument();
    expect(screen.queryByTestId('g2-soniox-saved')).toBeNull();

    api.saveSonioxKey.mockResolvedValueOnce({ ...base, hasSonioxKey: true, sonioxKeyHint: 'abcd' });
    fireEvent.change(screen.getByTestId('g2-soniox-key'), { target: { value: 'good-key' } });
    fireEvent.click(screen.getByTestId('g2-soniox-save'));
    expect(await screen.findByTestId('g2-soniox-saved')).toHaveTextContent('abcd');
    expect(screen.queryByTestId('g2-soniox-key')).toBeNull();
  });

  it('the pairing QR is fetched only when asked for, and closing drops it', async () => {
    api.pairing.mockResolvedValue({ text: '{"v":1}' });
    render(<G2AccessorySection />);
    await screen.findByTestId('g2-pairing-show');
    expect(api.pairing).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('g2-pairing-show'));
    expect(await screen.findByTestId('g2-pairing-qr')).toBeInTheDocument();
    expect(api.pairing).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTestId('g2-pairing-close'));
    expect(screen.queryByTestId('g2-pairing-qr')).toBeNull();
    expect(screen.getByTestId('g2-pairing-show')).toBeInTheDocument();
  });

  it('new keys need a confirmation first', async () => {
    api.resetIdentity.mockResolvedValue(base);
    render(<G2AccessorySection />);
    fireEvent.click(await screen.findByTestId('g2-reset-open'));
    expect(api.resetIdentity).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog');
    const confirm = Array.from(dialog.querySelectorAll('button')).at(-1)!;
    fireEvent.click(confirm);
    await waitFor(() => expect(api.resetIdentity).toHaveBeenCalledOnce());
  });

  it('a relay address that is not wss:// is not sent', async () => {
    render(<G2AccessorySection />);
    const input = await screen.findByTestId('g2-relay-url');
    fireEvent.change(input, { target: { value: 'ws://my-relay' } });
    fireEvent.click(input.parentElement!.querySelector('button')!);
    expect(api.update).not.toHaveBeenCalled();

    api.update.mockResolvedValue({ ...base, relayUrl: 'wss://my-relay.example.com' });
    fireEvent.change(input, { target: { value: 'wss://my-relay.example.com' } });
    fireEvent.click(input.parentElement!.querySelector('button')!);
    await waitFor(() => expect(api.update).toHaveBeenCalledWith({ relayUrl: 'wss://my-relay.example.com' }));
  });
});
