import { useEffect, useRef } from 'react';

/**
 * Module-level flag to prevent overlays from interfering with each other.
 * When an overlay closes programmatically (X button, Escape) and calls
 * history.back(), the resulting popstate event should NOT trigger other
 * overlays to close.
 */
let _programmaticBack = false;

/** Auto-incrementing ID so each pushState gets a unique overlay identifier. */
let _nextOverlayId = 0;

/**
 * Intercepts browser back/forward navigation for overlay management.
 * - Open:    pushState adds an overlay history entry (with unique ID)
 * - Back:    popstate closes the overlay; forward entry remains for reopen
 * - Forward: popstate reopens the overlay ONLY if the entry's ID matches
 * - Normal close (X, Escape): history.back() removes the entry cleanly
 */
export function useOverlayBackHandler(
  isOpen: boolean,
  onClose: () => void,
  onReopen?: () => void,
  /** When true, skip all history manipulation (e.g. sidebar mode on desktop) */
  disabled?: boolean,
) {
  const isOpenRef = useRef(isOpen);
  const stateRef = useRef<'idle' | 'pushed' | 'popped'>('idle');
  /** The unique ID of the history entry this overlay last pushed. */
  const myIdRef = useRef<number | null>(null);
  isOpenRef.current = isOpen;

  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  const pushEntry = () => {
    const id = ++_nextOverlayId;
    myIdRef.current = id;
    window.history.pushState({ __overlay: true, __overlayId: id }, '');
    stateRef.current = 'pushed';
  };

  // Persistent popstate listener (survives open/close toggles)
  useEffect(() => {
    const handlePopState = (e: PopStateEvent) => {
      if (disabledRef.current) return;
      // Skip popstate events triggered by another overlay's programmatic close
      if (_programmaticBack) return;

      const destinationId: unknown = e.state?.__overlayId;
      if (
        destinationId === myIdRef.current &&
        !isOpenRef.current &&
        onReopen
      ) {
        // Forward into THIS overlay's entry while closed → reopen
        stateRef.current = 'pushed';
        onReopen();
      } else if (
        isOpenRef.current &&
        stateRef.current === 'pushed' &&
        // Entries are pushed in opening order, so ids grow up the stack. Landing on
        // this overlay's entry or one above it (back from an overlay opened on top
        // of this one) leaves this one open — only overlays above the destination close.
        !(typeof destinationId === 'number' && myIdRef.current !== null && destinationId >= myIdRef.current)
      ) {
        // Back from overlay state → close
        stateRef.current = 'popped';
        onClose();
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [onClose, onReopen]);

  // Back asked this overlay to close, but it is still open — the editor's
  // unsaved-changes prompt was cancelled. Back consumed its entry, so put one back:
  // without it the next back skips the overlay and leaves the page beneath it.
  useEffect(() => {
    if (!disabled && isOpen && stateRef.current === 'popped') pushEntry();
  });

  // Push/pop history entry when overlay opens/closes
  useEffect(() => {
    if (disabled) {
      // Clean up any existing overlay entry when switching to disabled
      if (stateRef.current === 'pushed') {
        stateRef.current = 'idle';
        _programmaticBack = true;
        window.history.back();
        const reset = () => {
          _programmaticBack = false;
          window.removeEventListener('popstate', reset);
        };
        window.addEventListener('popstate', reset);
      }
      return;
    }

    if (isOpen) {
      if (stateRef.current !== 'pushed') pushEntry();
    } else if (stateRef.current === 'pushed') {
      // Closed normally (X, Escape) — remove the overlay entry
      stateRef.current = 'idle';
      // Story 63.5: a move made from inside the overlay (a link in Hami's tab) already
      // left its entry — went past it, or replaced it. Going back now would undo that move.
      if (window.history.state?.__overlayId !== myIdRef.current) return;
      _programmaticBack = true;
      window.history.back();
      // Reset flag after the popstate event from this back() is processed.
      // The reset listener is registered after all overlay handlers (which were
      // registered earlier during mount), so it fires last — ensuring all
      // handlers see the flag as true before it's cleared.
      const reset = () => {
        _programmaticBack = false;
        window.removeEventListener('popstate', reset);
      };
      window.addEventListener('popstate', reset);
    }
    // If 'popped' (closed via back), the forward entry stays for reopen
  }, [isOpen, disabled]);
}
