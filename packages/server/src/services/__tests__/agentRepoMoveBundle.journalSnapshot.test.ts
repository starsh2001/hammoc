/**
 * The shared look at the move journals a project list takes: one read per key inside a
 * read's scope, a fresh read outside it, after it ends, and from work that leaves it.
 */
import { describe, expect, it, vi } from 'vitest';
import { inJournalSnapshot, outsideJournalSnapshot, withJournalSnapshot } from '../agentRepoMoveBundle.js';

describe('journal snapshot scope', () => {
  it('loads each key once inside a scope', async () => {
    const load = vi.fn(async () => 'journals');
    await withJournalSnapshot(async () => {
      await Promise.all([inJournalSnapshot('k', load), inJournalSnapshot('k', load)]);
      await inJournalSnapshot('k', load);
      await inJournalSnapshot('other', load);
    });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('loads every time outside a scope, and afresh in each new scope', async () => {
    const load = vi.fn(async () => 'journals');
    await inJournalSnapshot('k', load);
    await inJournalSnapshot('k', load);
    await withJournalSnapshot(() => inJournalSnapshot('k', load));
    await withJournalSnapshot(() => inJournalSnapshot('k', load));
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('a nested scope joins the outer one', async () => {
    const load = vi.fn(async () => 'journals');
    await withJournalSnapshot(async () => {
      await inJournalSnapshot('k', load);
      await withJournalSnapshot(() => inJournalSnapshot('k', load));
    });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('work left running after the scope ends reads afresh', async () => {
    const load = vi.fn(async () => 'journals');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let leftover!: Promise<unknown>;
    await withJournalSnapshot(async () => {
      await inJournalSnapshot('k', load);
      leftover = gate.then(() => inJournalSnapshot('k', load));
    });
    release();
    await leftover;
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('work run outside the scope reads afresh while the scope is open', async () => {
    const load = vi.fn(async () => 'journals');
    await withJournalSnapshot(async () => {
      await inJournalSnapshot('k', load);
      await outsideJournalSnapshot(() => inJournalSnapshot('k', load));
      await inJournalSnapshot('k', load);
    });
    expect(load).toHaveBeenCalledTimes(2);
  });
});
