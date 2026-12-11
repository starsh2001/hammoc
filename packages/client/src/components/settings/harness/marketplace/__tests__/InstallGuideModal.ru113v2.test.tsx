// @vitest-environment jsdom
/**
 * RU-11.3 v2 #29 — the add-marketplace guide does not offer the `<url>`
 * placeholder command for copying: with no URL the copy button is off and says
 * why; a typed URL turns it on and copies that command.
 */

import { render, screen, fireEvent, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { InstallGuideModal } from '../InstallGuideModal';

beforeEach(() => {
  Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
});

describe('RU-11.3 v2 #29 — no copy of the placeholder command', () => {
  it('empty (or blank) URL: copy is off, says why, and writes nothing', async () => {
    render(<InstallGuideModal mode="add" onClose={vi.fn()} />);
    const copy = screen.getByTestId('marketplace-modal-copy') as HTMLButtonElement;
    expect(copy.disabled).toBe(true);
    expect(screen.getByTestId('marketplace-modal-url-required')).toHaveTextContent('harness.marketplace.modal.addUrlRequired');
    fireEvent.change(screen.getByTestId('marketplace-modal-url-input'), { target: { value: '   ' } });
    expect(copy.disabled).toBe(true);
    await act(async () => { fireEvent.click(copy); });
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
  });

  it('a typed URL: copy is on and copies that command', async () => {
    render(<InstallGuideModal mode="add" onClose={vi.fn()} />);
    fireEvent.change(screen.getByTestId('marketplace-modal-url-input'), { target: { value: 'owner/repo' } });
    const copy = screen.getByTestId('marketplace-modal-copy') as HTMLButtonElement;
    expect(copy.disabled).toBe(false);
    expect(screen.queryByTestId('marketplace-modal-url-required')).toBeNull();
    await act(async () => { fireEvent.click(copy); });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('/plugin marketplace add owner/repo');
  });

  it('install mode is unchanged — copy is on', () => {
    render(<InstallGuideModal mode="install" entryKey="x@m" onClose={vi.fn()} />);
    expect((screen.getByTestId('marketplace-modal-copy') as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('RU-11.3 v2 #46 — the empty-URL hint is a description, not part of the name', () => {
  const NAME = 'harness.marketplace.modal.addUrlLabel';
  const HINT = 'harness.marketplace.modal.addUrlRequired';

  it('empty and blank URL: the name is just the label, the hint is the description', () => {
    render(<InstallGuideModal mode="add" onClose={vi.fn()} />);
    const input = screen.getByRole('textbox', { name: NAME });
    expect(input).toHaveAccessibleName(NAME);
    expect(input).toHaveAccessibleDescription(HINT);
    expect(screen.getByTestId('marketplace-modal-url-required').closest('label')).toBeNull();

    fireEvent.change(input, { target: { value: '   ' } });
    expect(screen.getByRole('textbox', { name: NAME })).toHaveAccessibleDescription(HINT);
  });

  it('a typed URL: the name stays the same and the description goes away', () => {
    render(<InstallGuideModal mode="add" onClose={vi.fn()} />);
    fireEvent.change(screen.getByTestId('marketplace-modal-url-input'), { target: { value: 'owner/repo' } });
    const input = screen.getByRole('textbox', { name: NAME });
    expect(input).toHaveAccessibleDescription('');
  });
});
