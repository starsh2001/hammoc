import { describe, it, expect } from 'vitest';
import { statusName } from '../statusMatch';

describe('statusName', () => {
  it.each([
    ['Deferred', 'Deferred'],
    ['Deferred — scope revision first', 'Deferred'],
    ['On Hold - waiting on design', 'On Hold'],
    ['Deferred (2026-10-06)', 'Deferred'],
    ['Paused: owner review', 'Paused'],
    ['Re-opened', 'Re-opened'],
  ])('%j → %j', (status, name) => {
    expect(statusName(status)).toBe(name);
  });
});
