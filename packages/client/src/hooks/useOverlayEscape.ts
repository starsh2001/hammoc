import { useEffect, useRef } from 'react';

/**
 * Open overlays in the order they opened (quick panel, editor, diff, viewers, dialogs,
 * menus). The last one is on top — the one the user sees — and the only one Escape closes.
 * Every layer that closes on Escape through a document or window listener must be on this
 * stack: the handler stops the key, so a layer listening on its own would never hear it
 * when it opened over a stacked one.
 * A layer with `accepts` takes only the Escapes it accepts (the PC quick panel beside the
 * chat: only one pressed inside it) — any other Escape passes it by, so the chat input's
 * Escape still stops a response while that panel is open.
 */
const _stack: Array<{ onEscape: () => void; accepts: (e: KeyboardEvent) => boolean }> = [];

function handleKeyDown(e: KeyboardEvent) {
  // Something inside already used this Escape (the terminal sends it to the shell,
  // a rename field cancels, a dialog closes) — it is not a request to close.
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  for (let i = _stack.length - 1; i >= 0; i--) {
    const entry = _stack[i];
    if (!entry.accepts(e)) continue;
    e.preventDefault();
    e.stopImmediatePropagation();
    entry.onEscape();
    return;
  }
}

/**
 * Escape closes the topmost open overlay only. One document listener serves every
 * overlay, so which one handles the key no longer depends on listener registration
 * order (an overlay opened on top of another used to lose to the one underneath).
 */
export function useOverlayEscape(
  isOpen: boolean,
  onEscape: () => void,
  accepts?: (e: KeyboardEvent) => boolean,
) {
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const acceptsRef = useRef(accepts);
  acceptsRef.current = accepts;

  useEffect(() => {
    if (!isOpen) return;
    const entry = {
      onEscape: () => onEscapeRef.current(),
      accepts: (e: KeyboardEvent) => acceptsRef.current?.(e) ?? true,
    };
    _stack.push(entry);
    if (_stack.length === 1) document.addEventListener('keydown', handleKeyDown);
    return () => {
      _stack.splice(_stack.indexOf(entry), 1);
      if (_stack.length === 0) document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);
}
