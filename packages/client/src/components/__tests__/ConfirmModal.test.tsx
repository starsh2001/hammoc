/**
 * ConfirmModal — Escape handling (RU-13.6 v2 #8): Escape cancels the dialog only; a page's own
 * document-level Escape handler (e.g. "exit selection mode") must not run as well.
 */

import { useState } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ConfirmModal } from '../ConfirmModal';

describe('ConfirmModal Escape', () => {
  const pageEscape = vi.fn();
  const pageHandler = (e: KeyboardEvent) => {
    if (e.key === 'Escape') pageEscape();
  };

  afterEach(() => {
    document.removeEventListener('keydown', pageHandler);
    pageEscape.mockClear();
  });

  it('cancels the dialog without reaching a document Escape handler registered before it opened', () => {
    document.addEventListener('keydown', pageHandler);
    const onCancel = vi.fn();
    render(
      <ConfirmModal isOpen title="Delete" message="Delete 3 sessions?" confirmText="Go" onConfirm={vi.fn()} onCancel={onCancel} />,
    );

    fireEvent.keyDown(screen.getByRole('button', { name: 'Go' }), { key: 'Escape' });

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(pageEscape).not.toHaveBeenCalled();
  });

  it('leaves Escape to the page once closed', () => {
    document.addEventListener('keydown', pageHandler);
    const onCancel = vi.fn();
    render(
      <ConfirmModal isOpen={false} title="Delete" message="m" onConfirm={vi.fn()} onCancel={onCancel} />,
    );

    fireEvent.keyDown(document.body, { key: 'Escape' });

    expect(onCancel).not.toHaveBeenCalled();
    expect(pageEscape).toHaveBeenCalledTimes(1);
  });
});

/**
 * Focus return (RU-13.6 v2 #39): closing the dialog hands focus back to the element that opened
 * it, instead of letting it drop to the body.
 */
describe('ConfirmModal focus return', () => {
  function Harness({
    showTrigger = true,
    onCancelExtra,
  }: {
    showTrigger?: boolean;
    onCancelExtra?: () => void;
  }) {
    const [open, setOpen] = useState(false);
    return (
      <>
        {showTrigger && (
          <button type="button" onClick={() => setOpen(true)}>
            Open
          </button>
        )}
        <input aria-label="elsewhere" />
        <ConfirmModal
          isOpen={open}
          title="Release"
          message="Release this session?"
          confirmText="Go"
          cancelText="Stop"
          onConfirm={() => setOpen(false)}
          onCancel={() => {
            onCancelExtra?.();
            setOpen(false);
          }}
        />
      </>
    );
  }

  function openFromTrigger() {
    const trigger = screen.getByRole('button', { name: 'Open' });
    trigger.focus();
    fireEvent.click(trigger);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Go' }));
    return trigger;
  }

  it('returns focus to the opener when closed with Escape', () => {
    render(<Harness />);
    const trigger = openFromTrigger();

    fireEvent.keyDown(screen.getByRole('button', { name: 'Go' }), { key: 'Escape' });

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  // The header close (x) button is the one sitting next to the title (its label is translated).
  const pickers: Array<[string, () => HTMLElement]> = [
    ['cancel', () => screen.getByRole('button', { name: 'Stop' })],
    ['close (x)', () => screen.getByRole('heading', { name: 'Release' }).nextElementSibling as HTMLElement],
    ['confirm', () => screen.getByRole('button', { name: 'Go' })],
  ];

  it.each(pickers)('returns focus to the opener when closed with the %s button', (_label, pick) => {
    render(<Harness />);
    const trigger = openFromTrigger();

    fireEvent.click(pick());

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('does not restore focus to an opener that has left the document', () => {
    const { rerender } = render(<Harness />);
    const trigger = openFromTrigger();

    rerender(<Harness showTrigger={false} />);
    expect(trigger.isConnected).toBe(false);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Go' }), { key: 'Escape' });

    expect(document.activeElement).not.toBe(trigger);
  });

  it('keeps focus where the parent moved it while closing', () => {
    render(<Harness onCancelExtra={() => screen.getByRole('textbox', { name: 'elsewhere' }).focus()} />);
    openFromTrigger();

    fireEvent.keyDown(screen.getByRole('button', { name: 'Go' }), { key: 'Escape' });

    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'elsewhere' }));
  });
});
