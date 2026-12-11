/**
 * Story 63.1: "is a person viewing this conversation" — judged from each
 * socket's own screen report (`presence:report`), not from session-room
 * membership. A room says what a socket should RECEIVE; a socket can sit in a
 * conversation's room with its tab hidden or its owner away, which is not
 * viewing.
 *
 * A socket views a conversation when its report names that conversation and
 * its screen is in the foreground with recent human input. Sockets that never
 * reported (an older client still open after an upgrade) view nothing.
 *
 * Kept free of socket.io so the judgement is testable on its own; the
 * websocket handler feeds reports in and reads the two judgements out.
 */

import type { PresenceReport } from '@hammoc/shared';

/** Shape check for an incoming report — anything else is ignored by the caller. */
export function isPresenceReport(value: unknown): value is PresenceReport {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  const idOrNull = (v: unknown) => v === null || typeof v === 'string';
  return idOrNull(r.sessionId)
    && idOrNull(r.projectSlug)
    && typeof r.foreground === 'boolean'
    && typeof r.active === 'boolean';
}

function viewedSession(report: PresenceReport | undefined): string | null {
  return report && report.sessionId && report.foreground && report.active ? report.sessionId : null;
}

export class ViewerPresenceService {
  private readonly reports = new Map<string, PresenceReport>();
  /** Per socket: the id a rekey retired, and the id that replaced it. */
  private readonly retiredIds = new Map<string, { from: string; to: string }>();
  /** Per card key: a notice held back because someone was viewing its conversation. */
  private readonly owed = new Map<string, { sessionId: string; notice: () => void }>();

  /**
   * A card opened while someone was viewing `sessionId`, so its notice was held back
   * (SR-A v2 #18's rule, for the cards kept outside the stream — a confirmation card, a
   * backup secret-input card: RU-01.2.1 v2 #39). The websocket's re-judge sends it the first
   * time nobody views the conversation. `key` names the card; a later owe under it replaces.
   */
  owe(key: string, sessionId: string, notice: () => void): void {
    this.owed.set(key, { sessionId, notice });
  }

  /** The card under `key` closed (answered, expired, cancelled, replaced): nothing is owed for it. */
  forgive(key: string): void {
    this.owed.delete(key);
  }

  /**
   * Take the held notices of the conversations `due` says to notify now — each one is
   * handed out once.
   */
  takeOwed(due: (sessionId: string) => boolean): Array<{ sessionId: string; notice: () => void }> {
    const taken: Array<{ sessionId: string; notice: () => void }> = [];
    for (const [key, entry] of this.owed) {
      if (!due(entry.sessionId)) continue;
      this.owed.delete(key);
      taken.push(entry);
    }
    return taken;
  }

  /**
   * Record a socket's report. Returns the conversation this socket has just
   * started viewing (it did not view it under the previous report), else null —
   * the moment an unread mark is cleared.
   */
  report(socketId: string, report: PresenceReport): string | null {
    const before = viewedSession(this.reports.get(socketId));
    // A report the client sent before it learned of a rekey still names the
    // retired id and means the conversation under its new id. Any other id
    // shows the client has moved on, so the retired id stops being translated.
    const retired = this.retiredIds.get(socketId);
    let sessionId = report.sessionId;
    if (retired && sessionId === retired.from) sessionId = retired.to;
    else this.retiredIds.delete(socketId);
    const next: PresenceReport = {
      sessionId,
      projectSlug: report.projectSlug,
      foreground: report.foreground,
      active: report.active,
    };
    this.reports.set(socketId, next);
    const after = viewedSession(next);
    return after && after !== before ? after : null;
  }

  /** Forget a disconnected socket. */
  remove(socketId: string): void {
    this.reports.delete(socketId);
    this.retiredIds.delete(socketId);
  }

  /**
   * A socket was put out of a conversation (viewer kick): its report naming that
   * conversation no longer counts — the kick is for a client that may never report
   * again. A report naming another conversation stays.
   */
  removeFromSession(socketId: string, sessionId: string): void {
    if (this.reports.get(socketId)?.sessionId === sessionId) this.remove(socketId);
  }

  /**
   * A conversation's id changed (stream rekey). The given sockets' reports that
   * name the old id now name the new one, so the gap until the client learns
   * the new id does not read as "nobody is viewing".
   *
   * These sockets are told the new id and move to it — a fork's too, though its
   * parent lives on — so until one reports the new id, a report from it that
   * still names the old id was sent before it learned the new one and is read
   * as the new id too.
   */
  rekey(socketIds: Iterable<string>, oldSessionId: string, newSessionId: string): void {
    for (const socketId of socketIds) {
      const report = this.reports.get(socketId);
      if (report?.sessionId === oldSessionId) {
        this.reports.set(socketId, { ...report, sessionId: newSessionId });
      }
      this.retiredIds.set(socketId, { from: oldSessionId, to: newSessionId });
    }
  }

  /** Judgement ⑴ as a count: sockets viewing this conversation. */
  countViewing(sessionId: string): number {
    let count = 0;
    for (const report of this.reports.values()) {
      if (viewedSession(report) === sessionId) count++;
    }
    return count;
  }

  /** Judgement ⑴: someone is viewing this conversation. */
  isViewing(sessionId: string): boolean {
    return this.countViewing(sessionId) > 0;
  }

  /** Judgement ⑵: a person is at some Hammoc screen (foreground and active). */
  isAnyoneActive(): boolean {
    for (const report of this.reports.values()) {
      if (report.foreground && report.active) return true;
    }
    return false;
  }
}

export const viewerPresence = new ViewerPresenceService();
