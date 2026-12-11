/**
 * RU-12.2 v2 verify34 new-A — the shared test setup answers canvas getContext with null
 * without jsdom's "Not implemented" console error. That console line, emitted while
 * collecting any test that really imports @xterm/xterm, crashes `vitest list`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('test setup canvas stub', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns null for a 2d context without writing to the console', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const canvas = document.createElement('canvas');

    expect(canvas.getContext('2d', { willReadFrequently: true })).toBeNull();
    expect(error).not.toHaveBeenCalled();
  });

  it('imports xterm without writing to the console', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.resetModules();

    await import('@xterm/xterm');

    expect(error).not.toHaveBeenCalled();
  });
});
