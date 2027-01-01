/**
 * Story 66.4 (SM decision 6) — the "this tab just made this id" mark.
 */
import { describe, it, expect } from 'vitest';
import { createNewSessionId, takeCreatedSession } from '../createdSessions';
import { isUuid } from '../uuid';

describe('createdSessions', () => {
  it('makes a fresh conversation id each call', () => {
    const a = createNewSessionId();
    const b = createNewSessionId();
    expect(isUuid(a)).toBe(true);
    expect(a).not.toBe(b);
  });

  it('is claimed once — opening the same id again waits for the server', () => {
    const id = createNewSessionId();
    expect(takeCreatedSession(id)).toBe(true);
    expect(takeCreatedSession(id)).toBe(false);
  });

  it('knows nothing of ids it did not make (a prompt-first start, another tab, a reload)', () => {
    expect(takeCreatedSession('0f0e0d0c-0b0a-4000-8000-000000000000')).toBe(false);
  });
});
