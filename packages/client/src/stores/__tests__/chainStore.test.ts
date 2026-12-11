/**
 * chainStore Tests
 * [Source: Story 24.2 - Task 9.1]
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { useChainStore } from '../chainStore';
import type { PromptChainItem } from '@hammoc/shared';

const mockItems: PromptChainItem[] = [
  { id: 'chain-1', content: '/dev', status: 'pending', createdAt: 1000 },
  { id: 'chain-2', content: '/test', status: 'sending', createdAt: 2000 },
];

describe('chainStore', () => {
  beforeEach(() => {
    useChainStore.setState({ sessionId: null, chainItems: [] });
  });

  it('initializes with empty chainItems', () => {
    expect(useChainStore.getState().chainItems).toEqual([]);
  });

  it('setChainItems updates state', () => {
    useChainStore.getState().setChainItems(mockItems);
    expect(useChainStore.getState().chainItems).toEqual(mockItems);
  });

  it('setChainItems replaces existing items', () => {
    useChainStore.getState().setChainItems(mockItems);
    const newItems: PromptChainItem[] = [
      { id: 'chain-3', content: '/build', status: 'pending', createdAt: 3000 },
    ];
    useChainStore.getState().setChainItems(newItems);
    expect(useChainStore.getState().chainItems).toEqual(newItems);
  });

  it('clearChainItems resets to empty array', () => {
    useChainStore.getState().setChainItems(mockItems);
    useChainStore.getState().clearChainItems();
    expect(useChainStore.getState().chainItems).toEqual([]);
  });

  it('bindSession clears items when switching sessions', () => {
    useChainStore.getState().bindSession('session-a');
    useChainStore.getState().setChainItems(mockItems);
    useChainStore.getState().bindSession('session-b');
    expect(useChainStore.getState().sessionId).toBe('session-b');
    expect(useChainStore.getState().chainItems).toEqual([]);
  });

  it('applyUpdate applies items when sessionId matches', () => {
    useChainStore.getState().bindSession('session-a');
    useChainStore.getState().applyUpdate('session-a', mockItems);
    expect(useChainStore.getState().chainItems).toEqual(mockItems);
  });

  it('applyUpdate drops items when sessionId mismatches', () => {
    useChainStore.getState().bindSession('session-a');
    useChainStore.getState().applyUpdate('session-b', mockItems);
    expect(useChainStore.getState().chainItems).toEqual([]);
  });

  // docs/code-review/RU-01.2.1.verify43.v2.md 신규-A (#53): every chain:update says whether a
  // failure stopped the chain — an update without it means the chain runs again.
  it('applyUpdate keeps the stop the update carries, and an update without one lifts it', () => {
    useChainStore.getState().bindSession('session-a');
    useChainStore.getState().applyUpdate('session-a', mockItems, { cause: 'item', failedItemId: 'f1' });
    expect(useChainStore.getState().halt).toEqual({ cause: 'item', failedItemId: 'f1' });
    useChainStore.getState().applyUpdate('session-a', mockItems);
    expect(useChainStore.getState().halt).toBeNull();
    useChainStore.getState().applyUpdate('session-a', mockItems, { cause: 'turn' });
    useChainStore.getState().bindSession('session-b');
    expect(useChainStore.getState().halt).toBeNull();
  });
});
