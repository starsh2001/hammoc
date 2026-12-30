/**
 * Story BS-49 — the shared warning dialog, and its two askers: a network share link and an
 * external image. With the switch off nothing is asked (blocked as before).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({ locate: vi.fn(), grantNetworkPath: vi.fn() }));
vi.mock('../../services/api/fileSystem', () => ({ fileSystemApi: api }));
const notices: string[] = [];
vi.mock('sonner', () => ({ toast: { error: (m: string) => notices.push(m), info: (m: string) => notices.push(m), success: vi.fn() } }));
const nav = vi.fn();
vi.mock('../../stores/fileStore', () => ({ useFileStore: { getState: () => ({ requestFileNavigation: nav }) } }));

import { askSecurityOverride, useSecurityOverrideStore } from '../../stores/securityOverrideStore';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { SecurityOverrideDialog } from '../../components/SecurityOverrideDialog';
import { openLinkTarget } from '../fileOpenUtils';
import { MarkdownRenderer } from '../../components/MarkdownRenderer';
import i18n from '../../i18n';

function setOverride(on: boolean) {
  usePreferencesStore.setState((s) => ({ preferences: { ...s.preferences, securityOverrideEnabled: on ? true : false } }));
}
const openAnyway = () => screen.getByRole('button', { name: i18n.t('common:securityOverride.openAnyway') });

beforeEach(() => {
  vi.clearAllMocks();
  notices.length = 0;
  setOverride(false);
  useSecurityOverrideStore.setState({ pending: null });
});
afterEach(() => cleanup());

describe('askSecurityOverride', () => {
  it('answers no at once while the switch is off', async () => {
    await expect(askSecurityOverride('externalImage', 'https://x/a.png')).resolves.toBe(false);
    expect(useSecurityOverrideStore.getState().pending).toBeNull();
  });

  it('shows the dialog with the target and answers the person', async () => {
    setOverride(true);
    render(<SecurityOverrideDialog />);
    const asked = askSecurityOverride('networkShare', '\\\\nas\\share\\a.txt');
    await waitFor(() => expect(screen.getByTestId('security-override-target').textContent).toBe('\\\\nas\\share\\a.txt'));
    fireEvent.click(openAnyway());
    await expect(asked).resolves.toBe(true);
    expect(screen.queryByTestId('security-override-target')).toBeNull();
  });
});

describe('network share link', () => {
  it('switch off: a notice, nothing asked or granted', async () => {
    await openLinkTarget('p', '\\\\nas\\share\\a.txt');
    expect(notices).toHaveLength(1);
    expect(api.grantNetworkPath).not.toHaveBeenCalled();
  });

  it('switch on: cancelled opens nothing; confirmed is granted then opened', async () => {
    setOverride(true);
    render(<SecurityOverrideDialog />);

    const cancelled = openLinkTarget('p', '\\\\nas\\share\\a.txt');
    await waitFor(() => screen.getByTestId('security-override-target'));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common:button.cancel') }));
    await cancelled;
    expect(api.grantNetworkPath).not.toHaveBeenCalled();
    expect(nav).not.toHaveBeenCalled();

    api.grantNetworkPath.mockResolvedValue({ granted: true });
    api.locate.mockResolvedValue({ kind: 'file', path: '\\\\nas\\share\\a.txt' });
    const opened = openLinkTarget('p', '\\\\nas\\share\\a.txt');
    await waitFor(() => screen.getByTestId('security-override-target'));
    fireEvent.click(openAnyway());
    await opened;
    expect(api.grantNetworkPath).toHaveBeenCalledWith('p', '//nas/share/a.txt');
    expect(nav).toHaveBeenCalledWith('p', '//nas/share/a.txt', undefined);
    expect(notices).toHaveLength(0);
  });
});

describe('external image', () => {
  const failImage = () => fireEvent.error(document.querySelector('img')!);

  it('switch off: the broken marker only', () => {
    render(<MarkdownRenderer content="![ext](https://example.com/a.png)" projectSlug="p" />);
    failImage();
    expect(screen.getByTestId('markdown-image-failed')).toBeTruthy();
    expect(screen.queryByTestId('markdown-image-relay')).toBeNull();
  });

  it('switch on: "show" asks, fetches through the relay with the screen header, shows the local copy', async () => {
    setOverride(true);
    const fetchSpy = vi.fn(async () => new Response(new Blob([new Uint8Array([1])], { type: 'image/png' })));
    vi.stubGlobal('fetch', fetchSpy);
    const createObjectURL = vi.fn(() => 'blob:relayed-1');
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const { unmount } = render(<><SecurityOverrideDialog /><MarkdownRenderer content="![ext](https://example.com/a.png)" projectSlug="p" /></>);
    failImage();
    fireEvent.click(screen.getByTestId('markdown-image-relay'));
    await waitFor(() => screen.getByTestId('security-override-target'));
    await act(async () => { fireEvent.click(openAnyway()); });
    await waitFor(() => expect(document.querySelector('img')?.getAttribute('src')).toBe('blob:relayed-1'));
    expect(fetchSpy).toHaveBeenCalledWith(
      `/api/projects/p/external-image?url=${encodeURIComponent('https://example.com/a.png')}`,
      expect.objectContaining({ headers: { 'X-Hammoc-Relay': '1' } }),
    );
    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:relayed-1');
    vi.unstubAllGlobals();
  });

  it('offers no relay for a non-web address (a broken project image)', () => {
    setOverride(true);
    render(<MarkdownRenderer content="![local](missing.png)" projectSlug="p" />);
    failImage();
    expect(screen.queryByTestId('markdown-image-relay')).toBeNull();
  });
});
