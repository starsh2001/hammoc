import { useEffect, useState } from 'react';

/**
 * Story 66.4: true once `active` has stayed true for `delayMs`, false again the moment it turns
 * false. A list's refresh text and dimming wait this long, so an ordinary quick re-read (about a
 * tenth of a second) changes nothing on screen.
 */
export function useDelayedFlag(active: boolean, delayMs: number): boolean {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (!active) {
      setElapsed(false);
      return;
    }
    const timer = setTimeout(() => setElapsed(true), delayMs);
    return () => clearTimeout(timer);
  }, [active, delayMs]);
  return active && elapsed;
}
