/**
 * RU-13.3 v2 #8 (notification matrix N-27): the Claude login's absolute deadline — the
 * refresh token's, which no renewal crosses — reaches the phone, not only the screen banner.
 * Past it every unattended turn (runner, schedule, auto-resume) fails on authentication, and
 * a person who only watches the phone finds out from the stopped work.
 *
 * One unref'd hourly read of the credential file's deadline (the status poll's own read);
 * a deadline a day away or already past is told once. "Once" is per deadline value and per
 * process: a re-login writes a new deadline, which is told again in its own last day.
 */

import { cliService } from './cliService.js';
import { notificationService } from './notificationService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('claudeSessionDeadline');

/** How long before the deadline the notice goes out — the owner's "a day before". */
export const DEADLINE_NOTICE_LEAD_MS = 24 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;

export interface ClaudeSessionDeadlineWatcherDeps {
  /** Epoch ms of the login's absolute deadline, or null (API key, no credential, older file). */
  readDeadline(): Promise<number | null>;
  notify(input: { expiresAt: number; expired: boolean }): Promise<void>;
  now?: () => number;
}

export class ClaudeSessionDeadlineWatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  /** The deadline already told — a later read of the same value stays quiet. */
  private notifiedFor: number | null = null;

  constructor(private readonly deps: ClaudeSessionDeadlineWatcherDeps) {}

  /** Idempotent; the first check runs now (a server started inside the last day tells it at once). */
  start(): void {
    if (this.timer) return;
    void this.checkOnce();
    this.timer = setInterval(() => void this.checkOnce(), CHECK_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async checkOnce(): Promise<void> {
    try {
      const deadline = await this.deps.readDeadline();
      if (deadline === null || deadline === this.notifiedFor) return;
      const now = this.deps.now ? this.deps.now() : Date.now();
      if (deadline - now > DEADLINE_NOTICE_LEAD_MS) return;
      this.notifiedFor = deadline;
      await this.deps.notify({ expiresAt: deadline, expired: deadline <= now });
    } catch (err) {
      log.warn(`Claude login deadline check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export const claudeSessionDeadlineWatcher = new ClaudeSessionDeadlineWatcher({
  readDeadline: async () => (await cliService.readCredentialDeadlines()).sessionExpiresAt,
  notify: (input) => notificationService.notifyClaudeSessionDeadline(input),
});
