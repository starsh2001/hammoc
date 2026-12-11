/**
 * Session-list sections (C-06-06) over display units (BS-34).
 *
 * Sections, in render order: pinned > active > unread > waiting > rest; a
 * session belongs to the first one it matches. A display unit is a session or
 * a group card for the sessions one runner instance tree used: the card goes
 * to the highest section any member reaches and counts once there, and its
 * members are never listed again elsewhere. Search results are one flat list.
 */
import type { SessionGroupMembership, SessionListItem } from '@hammoc/shared';

export type SessionSectionKey = 'pinned' | 'active' | 'unread' | 'waiting' | 'rest';

export const SESSION_SECTION_ORDER: SessionSectionKey[] = ['pinned', 'active', 'unread', 'waiting', 'rest'];

export type SessionDisplayUnit =
  | { kind: 'session'; session: SessionListItem }
  | { kind: 'group'; group: SessionGroupMembership; sessions: SessionListItem[] };

/** Index into SESSION_SECTION_ORDER of the first section a session matches. */
function sectionRank(s: SessionListItem): number {
  if (s.pinned) return 0;
  if (s.isStreaming) return 1;
  if (s.unread) return 2;
  if (s.isWaiting) return 3;
  return 4;
}

export function buildSessionSections(
  sessions: SessionListItem[],
  searching: boolean,
): Record<SessionSectionKey, SessionDisplayUnit[]> {
  const sections: Record<SessionSectionKey, SessionDisplayUnit[]> = {
    pinned: [], active: [], unread: [], waiting: [], rest: [],
  };
  if (searching) {
    sections.rest = sessions.map((session) => ({ kind: 'session', session }));
    return sections;
  }
  const units: SessionDisplayUnit[] = [];
  const byGroup = new Map<string, Extract<SessionDisplayUnit, { kind: 'group' }>>();
  for (const session of sessions) {
    // The first axis is the group card (runner outranks any later axis).
    const group = session.groups?.[0];
    if (!group) {
      units.push({ kind: 'session', session });
      continue;
    }
    const unit = byGroup.get(group.id);
    if (unit) unit.sessions.push(session);
    else {
      const created = { kind: 'group' as const, group, sessions: [session] };
      byGroup.set(group.id, created);
      units.push(created);
    }
  }
  for (const unit of units) {
    const members = unit.kind === 'group' ? unit.sessions : [unit.session];
    sections[SESSION_SECTION_ORDER[Math.min(...members.map(sectionRank))]].push(unit);
  }
  return sections;
}
