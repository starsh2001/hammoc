/**
 * BS-34 — session-list sections over display units: a runner group card lands
 * in the highest section any member reaches, counts once, and its members are
 * listed nowhere else; search stays one flat list.
 */
import { describe, expect, it } from 'vitest';
import type { SessionListItem } from '@hammoc/shared';
import { buildSessionSections } from '../sessionSections';

const G = { kind: 'runner' as const, id: 'tree-1', label: 'batch #1' };
const row = (sessionId: string, extra: Partial<SessionListItem> = {}): SessionListItem => ({
  sessionId,
  firstPrompt: sessionId,
  messageCount: 1,
  created: '2026-10-01T00:00:00Z',
  modified: '2026-10-01T00:00:00Z',
  ...extra,
});
const ids = (units: ReturnType<typeof buildSessionSections>[keyof ReturnType<typeof buildSessionSections>]) =>
  units.map((u) => (u.kind === 'session' ? u.session.sessionId : `group:${u.group.id}[${u.sessions.map((s) => s.sessionId).join(',')}]`));

describe('buildSessionSections (BS-34)', () => {
  it('collects a group in list order and puts the card where its highest member belongs', () => {
    const sections = buildSessionSections([
      row('free-new'),
      row('m1', { groups: [G], unread: true }),
      row('pinned-free', { pinned: true }),
      row('m2', { groups: [G], pinned: true }),
      row('m3', { groups: [G] }),
    ], false);
    expect(ids(sections.pinned)).toEqual(['group:tree-1[m1,m2,m3]', 'pinned-free']);
    expect(ids(sections.unread)).toEqual([]);
    expect(ids(sections.rest)).toEqual(['free-new']);
  });

  it('a group of plain members stays in the rest section and counts as one unit', () => {
    const sections = buildSessionSections([row('a', { groups: [G] }), row('b', { groups: [G] }), row('c')], false);
    expect(sections.rest).toHaveLength(2);
    expect(ids(sections.rest)).toEqual(['group:tree-1[a,b]', 'c']);
  });

  it('a streaming member lifts the card into the active section', () => {
    const sections = buildSessionSections([row('a', { groups: [G], isStreaming: true }), row('b', { groups: [G], isWaiting: true })], false);
    expect(ids(sections.active)).toEqual(['group:tree-1[a,b]']);
    expect(sections.waiting).toEqual([]);
  });

  it('search results ignore groups', () => {
    const sections = buildSessionSections([row('a', { groups: [G], pinned: true }), row('b')], true);
    expect(ids(sections.rest)).toEqual(['a', 'b']);
    expect(sections.pinned).toEqual([]);
  });
});
