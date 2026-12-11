/**
 * Story 63.1: the "is someone viewing this conversation" judgement — the
 * scenario table of the story's Testing section, socket.io-free.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { PresenceReport } from '@hammoc/shared';
import { ViewerPresenceService, isPresenceReport } from '../viewerPresenceService.js';

const S = 'session-s';
const T = 'session-t';

function view(sessionId: string | null, foreground = true, active = true): PresenceReport {
  return { sessionId, projectSlug: sessionId ? 'proj' : null, foreground, active };
}

describe('ViewerPresenceService', () => {
  let p: ViewerPresenceService;
  beforeEach(() => {
    p = new ViewerPresenceService();
  });

  it('#1 a PC socket showing S in the foreground and active views it', () => {
    expect(p.report('A', view(S))).toBe(S);
    expect(p.isViewing(S)).toBe(true);
    expect(p.countViewing(S)).toBe(1);
  });

  it('#2 the same socket going idle (owner away) stops viewing', () => {
    p.report('A', view(S));
    expect(p.report('A', view(S, true, false))).toBeNull();
    expect(p.isViewing(S)).toBe(false);
    expect(p.countViewing(S)).toBe(0);
  });

  it('#3 coming back to it is a not-viewing → viewing transition (the unread clear)', () => {
    p.report('A', view(S));
    p.report('A', view(S, true, false));
    expect(p.report('A', view(S))).toBe(S);
    expect(p.countViewing(S)).toBe(1);
  });

  it('#4 a hidden tab showing S does not view it', () => {
    expect(p.report('A', view(S, false, true))).toBeNull();
    expect(p.countViewing(S)).toBe(0);
  });

  it('#5 a phone that turned its screen off (hidden) stops viewing', () => {
    p.report('M', view(S));
    p.report('M', view(S, false, true));
    expect(p.isViewing(S)).toBe(false);
  });

  it('#6 two devices on S, one goes idle — still viewed by the other', () => {
    p.report('A', view(S));
    p.report('M', view(S));
    expect(p.countViewing(S)).toBe(2);
    p.report('A', view(S, true, false));
    expect(p.countViewing(S)).toBe(1);
    expect(p.isViewing(S)).toBe(true);
  });

  it('#7 a socket showing T does not view S it started in the background', () => {
    p.report('A', view(T));
    expect(p.isViewing(S)).toBe(false);
    expect(p.countViewing(S)).toBe(0);
    expect(p.isViewing(T)).toBe(true);
  });

  it('#8 a socket that never reported views nothing', () => {
    expect(p.isViewing(S)).toBe(false);
    expect(p.countViewing(S)).toBe(0);
    expect(p.isAnyoneActive()).toBe(false);
  });

  it('#9 a disconnected socket stops counting', () => {
    p.report('A', view(S));
    p.remove('A');
    expect(p.countViewing(S)).toBe(0);
    // Reporting again after a reconnect is a fresh start → a transition.
    expect(p.report('A', view(S))).toBe(S);
  });

  it('#9b a socket put out of a conversation stops counting for it, not for another (SR-D v2 #18)', () => {
    p.report('A', view(S));
    p.report('B', view(T));
    p.removeFromSession('A', S);
    p.removeFromSession('B', S);
    expect(p.countViewing(S)).toBe(0);
    expect(p.isViewing(T)).toBe(true);
  });

  it("#10 a rekey moves the given sockets' reports from S to S'", () => {
    p.report('A', view(S));
    p.report('B', view(S));
    p.rekey(['A'], S, "S'");
    expect(p.isViewing("S'")).toBe(true);
    expect(p.countViewing("S'")).toBe(1);
    expect(p.countViewing(S)).toBe(1); // B was not on the stream
    // The client then reports the new id — no transition (already viewing it).
    expect(p.report('A', view("S'"))).toBeNull();
    // A socket showing another conversation is not moved.
    p.report('C', view(T));
    p.rekey(['C'], S, "S''");
    expect(p.isViewing(T)).toBe(true);
    expect(p.isViewing("S''")).toBe(false);
  });

  // RU-01.2.2 v2 #2: a report sent before the client learned of the rekey.
  it('#10b a late report naming a retired id counts for the new id', () => {
    p.report('A', view(S));
    p.rekey(['A'], S, "S'");
    // Tab hidden, then back, both still naming the retired id S.
    p.report('A', view(S, false));
    expect(p.countViewing("S'")).toBe(0);
    expect(p.report('A', view(S))).toBe("S'");
    expect(p.countViewing("S'")).toBe(1);
    expect(p.countViewing(S)).toBe(0);
    // The client caught up — the retired id is no longer translated.
    expect(p.report('A', view("S'"))).toBeNull();
    p.report('A', view(T));
    p.report('A', view(S));
    expect(p.countViewing(S)).toBe(1);
    expect(p.countViewing("S'")).toBe(0);
  });

  // RU-01.2.2 v2 verify #2: a fork moves the screen to the fork too, so its
  // parent-id reports before it learns the fork id mean the fork; once it has
  // reported the fork, a parent report is the parent again (the parent lives on).
  it('#10c a fork rekey: a late parent report counts for the fork until the fork is reported', () => {
    p.report('A', view(S));
    p.rekey(['A'], S, 'F');
    p.report('A', view(S, false));
    expect(p.report('A', view(S))).toBe('F');
    expect(p.countViewing('F')).toBe(1);
    expect(p.countViewing(S)).toBe(0);
    p.report('A', view('F'));
    expect(p.report('A', view(S))).toBe(S);
    expect(p.countViewing(S)).toBe(1);
    expect(p.countViewing('F')).toBe(0);
  });

  it('#11 judgement ⑵: anyone in the foreground and active, on any screen', () => {
    p.report('A', view(null));
    expect(p.isAnyoneActive()).toBe(true);
    p.report('A', view(null, true, false));
    p.report('M', view(S, false, true));
    expect(p.isAnyoneActive()).toBe(false);
    p.report('M', view(S));
    expect(p.isAnyoneActive()).toBe(true);
  });

  it('#12 the same report repeated is not a transition', () => {
    expect(p.report('A', view(S))).toBe(S);
    expect(p.report('A', view(S))).toBeNull();
    // Switching conversations while viewing is a transition for the new one.
    expect(p.report('A', view(T))).toBe(T);
  });

  it('off the chat screen (null) views no conversation', () => {
    expect(p.report('A', view(null))).toBeNull();
    expect(p.countViewing(S)).toBe(0);
  });

  it('RU-01.2.1 v2 #39 an owed notice is handed out once, only for a conversation that is due', () => {
    const sent: string[] = [];
    p.owe('card-1', S, () => sent.push('card-1'));
    p.owe('card-2', T, () => sent.push('card-2'));
    for (const { notice } of p.takeOwed((id) => id === S)) notice();
    for (const { notice } of p.takeOwed((id) => id === S)) notice();
    expect(sent).toEqual(['card-1']);
    for (const { notice } of p.takeOwed(() => true)) notice();
    expect(sent).toEqual(['card-1', 'card-2']);
  });

  it('RU-01.2.1 v2 #39 a forgiven notice is never handed out; a later owe under the same key replaces', () => {
    const sent: string[] = [];
    p.owe('card-1', S, () => sent.push('first'));
    p.owe('card-1', S, () => sent.push('second'));
    p.owe('card-2', S, () => sent.push('closed'));
    p.forgive('card-2');
    for (const { notice } of p.takeOwed(() => true)) notice();
    expect(sent).toEqual(['second']);
  });
});

describe('isPresenceReport', () => {
  it('accepts strings or null for the ids and two booleans', () => {
    expect(isPresenceReport({ sessionId: 's', projectSlug: 'p', foreground: true, active: false })).toBe(true);
    expect(isPresenceReport({ sessionId: null, projectSlug: null, foreground: false, active: false })).toBe(true);
  });

  it('rejects anything else', () => {
    expect(isPresenceReport(null)).toBe(false);
    expect(isPresenceReport('s')).toBe(false);
    expect(isPresenceReport({ sessionId: 's', projectSlug: 'p', foreground: 'yes', active: true })).toBe(false);
    expect(isPresenceReport({ sessionId: 1, projectSlug: 'p', foreground: true, active: true })).toBe(false);
    expect(isPresenceReport({ projectSlug: 'p', foreground: true, active: true })).toBe(false);
  });
});
