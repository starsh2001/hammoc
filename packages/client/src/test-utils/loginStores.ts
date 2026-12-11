import { act, cleanup } from '@testing-library/react';

/**
 * Unmount every rendered screen and let the login stores' deferred "left" check run
 * (RU-08 v2 #49), so the next test starts with idle login stores that are not listening — a
 * login left running by the previous test would otherwise end (and emit its cancel) mid-test.
 * Call it first in `beforeEach`, before clearing mocks.
 */
export async function settleLoginStores(): Promise<void> {
  cleanup();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
