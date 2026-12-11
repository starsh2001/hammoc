/**
 * Notification Service — orchestrates Telegram and Web Push alerts
 * Sends notifications only when no screen is viewing the conversation (or alwaysNotify is on);
 * Story 63.5: with the assistant on, also not while a person is active at any screen.
 * Supports dynamic reconfiguration via reload() for UI-driven settings changes.
 */

import { config } from '../config/index.js';
import { preferencesService } from './preferencesService.js';
import { webPushService } from './webPushService.js';
import { viewerPresence } from './viewerPresenceService.js';
import { SUPPORTED_LANGUAGES, resolveAssistantEnabled } from '@hammoc/shared';
import type {
  BackupRunFailureReason,
  EngineFallbackEvent,
  LimitAutoResumeRefusalKind,
  PromptScheduleTarget,
  RunnerInterjectionCause,
  TelegramSettings,
} from '@hammoc/shared';
import i18next from '../i18n.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('notificationService');

/**
 * What a backup round reports (Story 49.2 AC6). Counts and ids only — never stderr, never a
 * source path, because these values are handed to Telegram, which is a third party.
 */
export interface BackupNotificationInput {
  status: 'succeeded' | 'partial' | 'failed';
  /** restic's short snapshot id. Absent on failure, present on success AND on partial. */
  snapshotId?: string;
  filesNew?: number;
  filesChanged?: number;
  dataAdded?: number;
  /** Source files restic could not read — the thing that makes a round `partial`. */
  errorCount?: number;
  /** Config entries left out because nothing classified them. Prompts "please take a look". */
  unclassifiedCount?: number;
  failureReason?: BackupRunFailureReason;
  retryable?: boolean;
}

/**
 * What a mass-loss detection reports (Story 49.5 AC3). The interval is carried as two
 * timestamps, never as file paths — the third-party rule again: how many, and between
 * which two snapshots, is the whole message; the detailed listing belongs to the diff
 * screen behind the login, not to a Telegram body.
 */
export interface MassLossNotificationInput {
  /** Exhaustive removed-file count for the interval. */
  removed: number;
  /** Epoch ms of the interval's two snapshots, when known. */
  fromTime?: number;
  toTime?: number;
}

/**
 * What a restore round reports (Story 49.4 Task 4.5). Same third-party rules as the backup
 * input: no restic stderr, no source paths — counts, an id, and a localized reason only.
 */
export interface RestoreNotificationInput {
  status: 'succeeded' | 'partial' | 'failed';
  snapshotId?: string;
  filesRestored?: number;
  /** Items restic could not write back (open handles etc.) — what makes a round `partial`. */
  errorCount?: number;
  failureReason?: BackupRunFailureReason;
  retryable?: boolean;
}

/**
 * What the limit auto-resume trigger reports (Story 50.3 AC4). ONE event kind with two
 * shapes: `scheduled` (a reservation was booked — carries the fire time) and `skipped`
 * (a limit turn died but nothing could be booked — carries the reason). Gated by the
 * EXISTING error toggle (SM Decision 8): both are follow-up information about a limit
 * ERROR turn, so they ride the same switch — no new toggle, no new channel.
 */
export type LimitAutoResumeNotificationInput =
  /** `transient` marks the 529-family flat retry — same event, different wording. */
  | { status: 'scheduled'; fireAt: number; transient?: boolean }
  | { status: 'skipped'; cause: LimitAutoResumeSkipCause }
  /** Story 59.3 (AC10): the firing did not resume the instance — an interjection holds it. */
  | { status: 'held'; runName: string; cause?: RunnerInterjectionCause }
  /** Story 59.3 (AC10): the firing resumed `runName` but left these held members stopped. */
  | { status: 'held-members'; runName: string; members: Array<{ name: string; cause?: RunnerInterjectionCause }> };

/**
 * Why a limit auto-resume booked nothing (RU-13.3 v2 #38) — the notice words it in the
 * person's language. The decision's English `reason` stays for the record and the log.
 */
export type LimitAutoResumeSkipCause =
  | { code: 'retry-cap'; cap: number }
  | { code: 'unresolved' }
  /** The ledger refused the reservation — its refusal kind. */
  | { code: 'create-refused'; refusal: LimitAutoResumeRefusalKind };

/** A conversation notice's judgment: send it, or hold it back because a screen
 * views the conversation / the assistant tells an active person (RU-15.1 v2 #14). */
export type NotifyVerdict = 'notify' | 'viewing' | 'assistant';

/** Story 59.3 (AC7/AC8): a script run stopped because a message reached a
 * conversation it was working in, and waits for a person's resume. */
export interface RunnerInterjectionPauseNotificationInput {
  projectSlug: string;
  instanceId: string;
  runName: string;
  /** Absent = nothing known (the generic wording, no link). */
  cause?: RunnerInterjectionCause;
}

/** The prompt schedule fired a conversation turn (RU-13.3 v2 #24 — notification matrix N-14). */
export interface ScheduledTurnNotice {
  /** The booked prompt's head (a schedule has no name of its own). */
  promptHead: string;
  /** The booked fire time (epoch ms). */
  fireAt: number;
}

/**
 * What a conversation notice (input required, complete, error) knows besides the session id
 * (RU-13.3 v2 #22·#24·#25). Absent fields leave the notice as it was before they existed.
 */
export interface ConversationNoticeContext {
  /** The conversation's project — the link opens the conversation itself (N-01·02·03·05·06). */
  projectSlug?: string;
  /** The turn is a schedule firing (N-14). */
  schedule?: ScheduledTurnNotice;
  /** What the engine fallback did with this failed turn (N-17). */
  fallback?: EngineFallbackEvent;
}

/** A script run ended on its own (RU-13.3 v2 #6 — N-11). */
export interface RunnerFinishedNotificationInput {
  projectSlug: string;
  instanceId: string;
  runName: string;
  /** The one conversation a one-step conversation run held — the link opens it instead of
   * the runner (RU-13.3 v2 #32 — N-18). */
  sessionId?: string;
}

/** A script run stopped on an error a person has to deal with (RU-13.3 v2 #6 — N-12). */
export interface RunnerErrorPauseNotificationInput {
  projectSlug: string;
  instanceId: string;
  runName: string;
  /** The stop reason as the runner recorded it. */
  reason?: string;
  /** As in {@link RunnerFinishedNotificationInput} (#32). */
  sessionId?: string;
}

/**
 * Why a booked prompt did not run (RU-13.3 v2 #38): a code the notice words in the person's
 * language, and the values it names. The ledger's `lastError` keeps the English diagnostic
 * (the AI schedule tool and the log read it); a person is told this instead — never an
 * internal id. `detail` is an outside error message, quoted after the translated line.
 */
export type ScheduleFailureCause =
  | { code: 'project-unregistered' }
  | { code: 'project-retargeted' }
  | { code: 'clamp-refused' }
  | { code: 'session-gone' }
  | { code: 'chain-cap'; count: number }
  | { code: 'chain-content-limit' }
  | { code: 'relocating' }
  | { code: 'held-interjection-unrecorded'; run: string }
  | { code: 'session-spawn-failed'; detail: string }
  | { code: 'runner-not-restored' }
  | { code: 'runner-resume-refused'; detail: string }
  | { code: 'unexpected'; detail: string }
  | { code: 'missed-grace'; hours: number };

/** A booked prompt did not run (RU-13.3 v2 #7 — N-15). */
export interface ScheduleFailureNotificationInput {
  target: PromptScheduleTarget;
  promptHead: string;
  cause: ScheduleFailureCause;
}

/** Delay before re-reading settings a reload could not read before any read succeeded. */
const RELOAD_RETRY_MS = 10_000;

/** Longest user string (a title, a prompt head) a notice quotes. */
const NOTICE_TITLE_MAX = 60;
const NOTICE_PROMPT_HEAD_MAX = 40;

type NoticeT = (key: string, opts?: Record<string, unknown>) => string;

/** RU-13.3 v2 #38: a schedule failure's reason line in the notice's language. */
function scheduleFailureReasonText(t: NoticeT, cause: ScheduleFailureCause): string {
  const key = `notification.schedule.failed.reason.${cause.code}`;
  switch (cause.code) {
    case 'chain-cap':
      return t(key, { count: cause.count });
    case 'held-interjection-unrecorded':
      return t(key, { run: clip(cause.run, NOTICE_TITLE_MAX) });
    case 'session-spawn-failed':
    case 'runner-resume-refused':
    case 'unexpected':
      return t(key, { detail: cause.detail });
    case 'missed-grace':
      return t(key, { count: cause.hours });
    default:
      return t(key);
  }
}

/** RU-13.3 v2 #38: a limit auto-resume skip's reason line in the notice's language. */
function limitSkipReasonText(t: NoticeT, cause: LimitAutoResumeSkipCause): string {
  switch (cause.code) {
    case 'retry-cap':
      return t('notification.limitAutoResume.skipped.reason.retry-cap', { count: cause.cap });
    case 'unresolved':
      return t('notification.limitAutoResume.skipped.reason.unresolved');
    case 'create-refused':
      return t(`notification.limitAutoResume.skipped.reason.refused.${cause.refusal}`);
  }
}

function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/** {cause} of an interjection notice (Story 59.3, AC5) in the notice's language. */
export function interjectionCauseText(t: (key: string, opts?: Record<string, unknown>) => string, cause?: RunnerInterjectionCause): string {
  switch (cause?.by) {
    case 'person':
      return cause.sessionTitle
        ? t('notification.interjectionCause.person', { title: clip(cause.sessionTitle, NOTICE_TITLE_MAX) })
        : t('notification.interjectionCause.personUntitled');
    case 'agent':
      return cause.callerTitle
        ? t('notification.interjectionCause.agent', { title: clip(cause.callerTitle, NOTICE_TITLE_MAX) })
        : t('notification.interjectionCause.agentUntitled');
    case 'schedule':
      return cause.promptHead
        ? t('notification.interjectionCause.schedule', { head: clip(cause.promptHead, NOTICE_PROMPT_HEAD_MAX) })
        : t('notification.interjectionCause.scheduleUntitled');
    default:
      return t('notification.interjectionCause.unknown');
  }
}

/** Disk-space monitor (2026-10-11): one volume fell below a threshold. */
export interface DiskSpaceNotificationInput {
  /** The volume as people name it — `C:` on Windows, the mount path elsewhere. */
  label: string;
  level: 'low' | 'critical';
  freeBytes: number;
  /** The threshold it fell below. */
  thresholdBytes: number;
}

/** Human-readable byte size for notification bodies. */
export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

class NotificationService {
  // Telegram settings
  private effectiveBotToken: string;
  private effectiveChatId: string;
  private telegramEnabled: boolean;

  // Web Push settings
  private webPushEnabled: boolean;

  // Shared settings
  private baseUrl: string;
  private shouldNotifyPermission: boolean;
  private shouldNotifyComplete: boolean;
  private shouldNotifyError: boolean;
  /** Story 49.2: backup round result (success / partial / failure). */
  private shouldNotifyBackup: boolean;
  private alwaysNotify: boolean;
  /** Story 63.5: the assistant switch (synced, global) as of the last reload — absent = on. */
  private assistantEnabled: boolean;
  /**
   * Whether a reload has ever read the stored settings (RU-13.3 v2 #9). Until then the fields
   * above are the constructor's stand-ins (web push off, Telegram from env only), not the
   * person's settings — a boot read that failed once (an EBUSY lock) used to leave them in
   * force until the next notification-settings save.
   */
  private loaded = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    // Initial config from env vars (preferences not yet loaded at startup)
    this.effectiveBotToken = config.telegram.botToken;
    this.effectiveChatId = config.telegram.chatId;
    this.telegramEnabled = config.telegram.enabled;
    this.webPushEnabled = false;
    this.baseUrl = '';
    this.shouldNotifyPermission = true;
    this.shouldNotifyComplete = true;
    this.shouldNotifyError = true;
    this.shouldNotifyBackup = true;
    this.alwaysNotify = false;
    this.assistantEnabled = true;
  }

  /**
   * Reload configuration from preferences + env vars.
   * Called after settings are updated via UI,
   * and once during server startup to load preferences.
   */
  async reload(): Promise<void> {
    try {
      // Strict read: readPreferences() answers DEFAULTS on a transient read
      // failure (EBUSY lock at boot), which this method would then cache as
      // "everything disabled" for the whole process lifetime. The strict
      // variant throws instead, landing in the catch below — current config
      // kept, as the comment there always claimed.
      const prefs = await preferencesService.readPreferencesStrict();
      const telegram: TelegramSettings = prefs.telegram ?? {};

      // Telegram
      this.effectiveBotToken = telegram.botToken ?? config.telegram.botToken;
      this.effectiveChatId = telegram.chatId ?? config.telegram.chatId;
      this.telegramEnabled = (telegram.enabled ?? false) && !!this.effectiveBotToken && !!this.effectiveChatId;
      this.baseUrl = telegram.baseUrl ?? process.env.BASE_URL ?? '';

      // Web Push
      this.webPushEnabled = prefs.webPush?.enabled ?? false;

      // Shared notification type toggles
      this.shouldNotifyPermission = telegram.notifyPermission ?? true;
      this.shouldNotifyComplete = telegram.notifyComplete ?? true;
      this.shouldNotifyError = telegram.notifyError ?? true;
      this.shouldNotifyBackup = telegram.notifyBackup ?? true;
      this.alwaysNotify = telegram.alwaysNotify ?? false;
      this.assistantEnabled = resolveAssistantEnabled(prefs);
      this.loaded = true;
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
    } catch (err) {
      // If preferences can't be read, keep current config. Before the first successful read
      // that config is the constructor's stand-ins, so read again shortly (RU-13.3 v2 #9).
      if (!this.loaded && !this.retryTimer) {
        logger.warn(`notification settings unreadable, retrying: ${err instanceof Error ? err.message : String(err)}`);
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          void this.reload();
        }, RELOAD_RETRY_MS);
        this.retryTimer.unref?.();
      }
    }
  }

  /** Read the stored settings if no read has succeeded yet — before a notice is judged. */
  private async ensureLoaded(): Promise<void> {
    if (!this.loaded) await this.reload();
  }

  /** Get the configured base URL for building access links */
  getBaseUrl(): string {
    return this.baseUrl;
  }

  /**
   * Determine if a conversation's phone notification (Telegram, Web Push) should
   * be sent. `socketCount` is how many screens are viewing the conversation
   * (Story 63.1 — shown, foreground and recently used, per viewerPresenceService),
   * not how many sockets sit in its room. In order: alwaysNotify → send; someone
   * viewing it → don't; with the assistant on, a person active at any screen
   * (Story 63.5 — the screen tells them, Hami's badge and bubble) → don't;
   * otherwise send. With the assistant off, the 63.1 rule as it was.
   */
  shouldNotify(socketCount: number): boolean {
    return this.notifyVerdict(socketCount) === 'notify';
  }

  /** {@link shouldNotify}'s judgment with the reason it holds a notice back —
   * 'viewing' (a screen views the conversation) or 'assistant' (the assistant
   * is on and a person is active at a screen) — for a caller that logs it. */
  notifyVerdict(socketCount: number): NotifyVerdict {
    if (this.alwaysNotify) return 'notify';
    if (socketCount > 0) return 'viewing';
    return this.assistantEnabled && viewerPresence.isAnyoneActive() ? 'assistant' : 'notify';
  }

  // ── Telegram delivery ──────────────────────────────────────────────

  /** Send a Telegram message (best-effort, silent fail) */
  private async sendTelegram(message: string): Promise<void> {
    if (!this.telegramEnabled || !this.effectiveBotToken || !this.effectiveChatId) return;
    try {
      const telegramBase = process.env.BOT_API_BASE_URL || 'https://api.telegram.org';
      const apiUrl = `${telegramBase}/bot${this.effectiveBotToken}/sendMessage`;
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: this.effectiveChatId,
          text: message,
          parse_mode: 'HTML',
        }),
      });
      if (!response.ok) {
        // Still best-effort, but never SILENT: a parse-entity 400 used to
        // swallow "input required" alerts with no trace at all.
        const body = await response.json().catch(() => ({}));
        const desc = (body as Record<string, string>).description || `HTTP ${response.status}`;
        logger.warn(`Telegram send rejected: ${desc}`);
      }
    } catch (err) {
      // Delivery is best-effort — log and move on.
      logger.warn(`Telegram send failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ── Web Push delivery ──────────────────────────────────────────────

  /** Send a Web Push notification (best-effort, silent fail) */
  private async sendPush(title: string, body: string, url?: string, tag?: string): Promise<void> {
    if (!this.webPushEnabled) return;
    try {
      await webPushService.sendPush({ title, body, url, tag });
    } catch {
      // Silent fail — notifications are best-effort
    }
  }

  // ── Shared helpers ─────────────────────────────────────────────────

  /** Resolve the user's preferred language for notification messages */
  private async resolveLanguage(): Promise<string> {
    try {
      const prefs = await preferencesService.readPreferences();
      if (prefs.language && SUPPORTED_LANGUAGES.includes(prefs.language as typeof SUPPORTED_LANGUAGES[number])) {
        return prefs.language;
      }
    } catch { /* fallback to 'en' */ }
    return 'en';
  }

  /**
   * RU-13.3 v2 #34: a server time shown to a person — in their language, in the server's
   * zone, with that zone named ("(server time — UTC)"), the rule the schedule list and the
   * auto-resume banner already follow. The phone a notice reaches is the likeliest place
   * to sit in another zone than the server; an unnamed server time reads as local time.
   */
  private serverTime(t: (key: string, opts?: Record<string, unknown>) => string, lang: string, ms: number): string {
    return t('notification.serverTime', {
      time: new Date(ms).toLocaleString(lang),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  }

  /** Build an access link suffix if baseUrl is configured */
  private buildLink(): string {
    return this.baseUrl ? `\n\n🔗 ${this.baseUrl}` : '';
  }

  /**
   * The Telegram link to an in-app path — the base URL joined with it, or the plain base-URL
   * link when the path is unknown. No base URL, no link (Telegram needs an absolute address).
   */
  private buildPathLink(path: string | undefined): string {
    return path && this.baseUrl ? `\n\n🔗 ${this.baseUrl.replace(/\/+$/, '')}${path}` : this.buildLink();
  }

  /** The in-app path of a conversation, when its project is known. */
  private conversationPath(sessionId: string, projectSlug: string | undefined): string | undefined {
    return projectSlug
      ? `/project/${encodeURIComponent(projectSlug)}/session/${encodeURIComponent(sessionId)}`
      : undefined;
  }

  /**
   * The lines a conversation notice adds for its context (RU-13.3 v2 #24·#25): the schedule
   * that fired the turn, and what the engine fallback did with a failed one.
   */
  private contextLines(t: (key: string, opts?: Record<string, unknown>) => string, lang: string, ctx: ConversationNoticeContext | undefined): string[] {
    const lines: string[] = [];
    if (ctx?.schedule) {
      lines.push(t('notification.scheduledTurn', {
        head: clip(ctx.schedule.promptHead, NOTICE_PROMPT_HEAD_MAX),
        time: this.serverTime(t, lang, ctx.schedule.fireAt),
      }));
    }
    const fallback = ctx?.fallback;
    if (fallback) {
      const engine = t(`notification.engineFallback.engine.${fallback.toProvider}`);
      lines.push(fallback.outcome === 'moved'
        ? t('notification.engineFallback.moved', { engine })
        : t(`notification.engineFallback.skipped.${fallback.skipReason ?? 'unavailable'}`, { engine }));
    }
    return lines;
  }

  /**
   * The path a conversation notice links to: the conversation the work went on in — the
   * fallback's new conversation when the failed turn was moved (N-17), else this one.
   */
  private conversationNoticePath(sessionId: string, ctx: ConversationNoticeContext | undefined): string | undefined {
    const fallback = ctx?.fallback;
    if (fallback?.outcome === 'moved' && fallback.toSessionId) {
      return this.conversationPath(fallback.toSessionId, fallback.projectSlug || ctx?.projectSlug);
    }
    return this.conversationPath(sessionId, ctx?.projectSlug);
  }

  /** Escape HTML special characters for Telegram HTML parse_mode */
  private escapeHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  /** Strip HTML tags for plain-text push body */
  private stripHtml(text: string): string {
    return text.replace(/<[^>]+>/g, '');
  }

  // ── Notification methods ───────────────────────────────────────────

  /**
   * Notify that user input is needed (permission or AskUserQuestion). The link opens the
   * waiting conversation when its project is known (RU-13.3 v2 #22 — N-01·02·03); the web
   * push link is always an in-app path, never the base URL's origin (#19).
   */
  async notifyInputRequired(sessionId: string, toolName: string, prompt?: string, ctx?: ConversationNoticeContext): Promise<void> {
    await this.ensureLoaded();
    if (!this.shouldNotifyPermission) {
      logger.debug(`notifyInputRequired skipped (disabled): session=${sessionId} tool=${toolName}`);
      return;
    }
    logger.info(`notifyInputRequired: session=${sessionId} tool=${toolName} telegram=${this.telegramEnabled} push=${this.webPushEnabled}`);
    const lang = await this.resolveLanguage();
    const t = i18next.getFixedT(lang);
    const emoji = toolName === 'AskUserQuestion' ? '❓' : '🔐';
    const label = toolName === 'AskUserQuestion' ? t('notification.question.title') : t('notification.permission.title');
    // Escape: the prompt is model-authored text — a literal `<` or `&` in a
    // question made Telegram reject the whole message as unparseable HTML.
    const detail = prompt ? `\n${this.escapeHtml(prompt)}` : '';
    const path = this.conversationPath(sessionId, ctx?.projectSlug);

    await Promise.allSettled([
      this.sendTelegram(`${emoji} <b>${label}</b>\nSession: <code>${sessionId}</code>${detail}${this.buildPathLink(path)}`),
      this.sendPush(
        `${emoji} ${label}`,
        prompt ? prompt.slice(0, 200) : `Session: ${sessionId}`,
        path ?? '/',
        `input-${sessionId}`,
      ),
    ]);
  }

  /**
   * Story 64.2: an AI's request is waiting on a human confirmation card in `sessionId`. The
   * permission-request switch and the caller's "is someone viewing" rule, like an approval
   * card's notice; a localized title and body (the approval notice's title is fixed to the
   * permission wording). The link opens the requesting conversation, where the card is.
   * Story 64.3: the body by card kind — resume a run / change a setting / pick a run level.
   * Story 64.4: a tool-call card raised because other work runs where it acts says so.
   * Story 64.5: so does one asking for a reservation on another project's conversation.
   * ISSUE-170: and one a Codex conversation's narrow sandbox raised.
   */
  async notifyConfirmationRequired(input: {
    sessionId: string;
    projectSlug: string;
    action: 'runner-resume' | 'tool-call' | 'run-level';
    /** The run, the tool or the launch the card is about. */
    subject: string;
    /** tool-call: raised because other work runs in the project it changes (Story 64.4). */
    inProgress?: boolean;
    /** tool-call: a reservation on another project's conversation (Story 64.5). */
    otherProjectSchedule?: boolean;
    /** tool-call: raised only because a Codex conversation without full access changes something of no project (ISSUE-170). */
    narrowSandbox?: boolean;
  }): Promise<void> {
    await this.ensureLoaded();
    if (!this.shouldNotifyPermission) {
      logger.debug(`notifyConfirmationRequired skipped (disabled): session=${input.sessionId}`);
      return;
    }
    logger.info(`notifyConfirmationRequired: session=${input.sessionId} telegram=${this.telegramEnabled} push=${this.webPushEnabled}`);
    const lang = await this.resolveLanguage();
    const t = i18next.getFixedT(lang);
    const subject = clip(input.subject, NOTICE_TITLE_MAX);
    const [title, body] =
      input.action === 'tool-call' && input.otherProjectSchedule
        ? [t('notification.confirmation.scheduleTitle'), t('notification.confirmation.schedule', { project: subject })]
        : input.action === 'tool-call' && input.inProgress
        ? [t('notification.confirmation.worktreeTitle'), t('notification.confirmation.worktree', { tool: subject })]
        : input.action === 'tool-call' && input.narrowSandbox
        ? [t('notification.confirmation.toolCallTitle'), t('notification.confirmation.narrowSandbox', { tool: subject })]
        : input.action === 'tool-call'
        ? [t('notification.confirmation.toolCallTitle'), t('notification.confirmation.toolCall', { tool: subject })]
        : input.action === 'run-level'
          ? [t('notification.confirmation.runLevelTitle'), t('notification.confirmation.runLevel', { launch: subject })]
          : [t('notification.confirmation.title'), t('notification.confirmation.runnerResume', { run: subject })];
    const path = this.conversationPath(input.sessionId, input.projectSlug)!;

    await Promise.allSettled([
      this.sendTelegram(`✋ <b>${title}</b>\n${this.escapeHtml(body)}${this.buildPathLink(path)}`),
      this.sendPush(`✋ ${title}`, body.slice(0, 200), path, `confirmation-${input.sessionId}`),
    ]);
  }

  /**
   * Notify that streaming completed successfully, optionally quoting the turn's last user
   * message and its last assistant message — the two together tell which message the answer
   * is for, when several conversations finish while the phone is away.
   */
  async notifyComplete(sessionId: string, lastContent?: string, lastUserMessage?: string, ctx?: ConversationNoticeContext): Promise<void> {
    await this.ensureLoaded();
    if (!this.shouldNotifyComplete) {
      logger.debug(`notifyComplete skipped (disabled): session=${sessionId}`);
      return;
    }
    logger.info(`notifyComplete: session=${sessionId} telegram=${this.telegramEnabled} push=${this.webPushEnabled}`);
    const lang = await this.resolveLanguage();
    const t = i18next.getFixedT(lang);
    const context = this.contextLines(t, lang, ctx);
    const path = this.conversationNoticePath(sessionId, ctx);

    // Telegram (HTML). Cut before escaping — a cut through `&amp;` leaves a bare `&`, and
    // Telegram rejects the whole message as unparseable HTML.
    const quote = (label: string, text: string, max: number) =>
      `\n\n<b>${label}</b>\n<pre>${this.escapeHtml(text.length > max ? `${text.slice(0, max)}…` : text)}</pre>`;
    let telegramMsg = `✅ <b>${t('notification.complete.title')}</b>\nSession: <code>${sessionId}</code>`;
    for (const line of context) telegramMsg += `\n${this.escapeHtml(line)}`;
    if (lastUserMessage) telegramMsg += quote(t('notification.complete.lastUserMessage'), lastUserMessage, 200);
    if (lastContent) telegramMsg += quote(t('notification.complete.lastMessage'), lastContent, 500);
    telegramMsg += this.buildPathLink(path);

    // Push (plain text): the context, the message as one short line, then the answer
    const pushBody = [
      ...context,
      lastUserMessage ? `${t('notification.complete.lastUserMessage')} ${clip(lastUserMessage, NOTICE_TITLE_MAX)}` : '',
      lastContent ?? '',
    ].filter(Boolean).join('\n').slice(0, 200) || `Session: ${sessionId}`;

    await Promise.allSettled([
      this.sendTelegram(telegramMsg),
      this.sendPush(
        `✅ ${t('notification.complete.title')}`,
        pushBody,
        path ?? '/',
        `complete-${sessionId}`,
      ),
    ]);
  }

  /**
   * Notify that an error occurred during streaming. With the engine fallback's decision in
   * `ctx` the notice says where the message went (or why it stayed) and links the conversation
   * the work goes on in (RU-13.3 v2 #25 — N-17).
   */
  async notifyError(sessionId: string, error: string, ctx?: ConversationNoticeContext): Promise<void> {
    await this.ensureLoaded();
    if (!this.shouldNotifyError) {
      logger.debug(`notifyError skipped (disabled): session=${sessionId}`);
      return;
    }
    logger.info(`notifyError: session=${sessionId} telegram=${this.telegramEnabled} push=${this.webPushEnabled}`);
    const lang = await this.resolveLanguage();
    const t = i18next.getFixedT(lang);
    const context = this.contextLines(t, lang, ctx);
    const path = this.conversationNoticePath(sessionId, ctx);
    const contextText = context.map((line) => `\n${line}`).join('');

    await Promise.allSettled([
      // Error strings routinely contain `<` (e.g. "Unexpected token '<'") —
      // escape or Telegram rejects the alert exactly when it matters.
      this.sendTelegram(`❌ <b>${t('notification.error.title')}</b>\nSession: <code>${sessionId}</code>\n${this.escapeHtml(error)}${this.escapeHtml(contextText)}${this.buildPathLink(path)}`),
      this.sendPush(
        `❌ ${t('notification.error.title')}`,
        // The context first: a long error must not cut off where the work went.
        [...context, error].join('\n').slice(0, 200),
        path ?? '/',
        `error-${sessionId}`,
      ),
    ]);
  }

  /** Story 50.3: limit auto-resume outcome — scheduled (with fire time) or skipped (with reason). */
  async notifyLimitAutoResume(input: LimitAutoResumeNotificationInput): Promise<void> {
    await this.ensureLoaded();
    if (!this.shouldNotifyError) {
      logger.debug(`notifyLimitAutoResume skipped (disabled): status=${input.status}`);
      return;
    }
    logger.info(`notifyLimitAutoResume: status=${input.status} telegram=${this.telegramEnabled} push=${this.webPushEnabled}`);
    const lang = await this.resolveLanguage();
    const t = i18next.getFixedT(lang);

    let title: string;
    let body: string;
    switch (input.status) {
      case 'scheduled':
        title = t('notification.limitAutoResume.scheduled.title');
        body = t(
          input.transient
            ? 'notification.limitAutoResume.scheduled.transientBody'
            : 'notification.limitAutoResume.scheduled.body',
          { time: this.serverTime(t, lang, input.fireAt) },
        );
        break;
      case 'skipped':
        title = t('notification.limitAutoResume.skipped.title');
        body = t('notification.limitAutoResume.skipped.body', { reason: limitSkipReasonText(t, input.cause) });
        break;
      case 'held':
        title = t('notification.limitAutoResume.held.title');
        body = t('notification.limitAutoResume.held.body', {
          run: clip(input.runName, NOTICE_TITLE_MAX),
          cause: interjectionCauseText(t, input.cause),
        });
        break;
      case 'held-members':
        title = t('notification.limitAutoResume.heldMembers.title');
        body = t('notification.limitAutoResume.heldMembers.body', {
          run: clip(input.runName, NOTICE_TITLE_MAX),
          members: input.members
            .map((m) => t('notification.limitAutoResume.heldMembers.member', {
              name: clip(m.name, NOTICE_TITLE_MAX),
              cause: interjectionCauseText(t, m.cause),
            }))
            .join(', '),
        });
        break;
    }
    const emoji = input.status === 'scheduled' ? '⏰' : '⚠️';

    await Promise.allSettled([
      this.sendTelegram(`${emoji} <b>${title}</b>\n${this.escapeHtml(body)}${this.buildLink()}`),
      this.sendPush(
        `${emoji} ${title}`,
        body.slice(0, 200),
        '/',
        'limit-auto-resume',
      ),
    ]);
  }

  /**
   * Story 59.3 (AC7/AC8): a script run stopped on a message that reached its
   * conversation and waits for a person's resume. Rides the permission-request
   * toggle (it asks for a person, like a permission prompt); the caller has
   * already applied the "someone has the conversation open" rule. The link
   * opens the conversation the message reached — its banner holds the resume.
   */
  async notifyRunnerInterjectionPause(input: RunnerInterjectionPauseNotificationInput): Promise<void> {
    await this.ensureLoaded();
    if (!this.shouldNotifyPermission) {
      logger.debug(`notifyRunnerInterjectionPause skipped (disabled): run=${input.runName}`);
      return;
    }
    logger.info(`notifyRunnerInterjectionPause: run=${input.runName} telegram=${this.telegramEnabled} push=${this.webPushEnabled}`);
    const lang = await this.resolveLanguage();
    const t = i18next.getFixedT(lang);

    const title = t('notification.runnerInterjection.title');
    const body = t('notification.runnerInterjection.body', {
      run: clip(input.runName, NOTICE_TITLE_MAX),
      cause: interjectionCauseText(t, input.cause),
    });
    const sessionTitle = input.cause?.sessionTitle;
    const conversation = sessionTitle
      ? `\n${t('notification.runnerInterjection.conversation', { title: clip(sessionTitle, NOTICE_TITLE_MAX) })}`
      : '';
    const path = input.cause
      ? `/project/${encodeURIComponent(input.projectSlug)}/session/${encodeURIComponent(input.cause.sessionId)}`
      : undefined;
    const link = path && this.baseUrl ? `\n\n🔗 ${this.baseUrl.replace(/\/+$/, '')}${path}` : this.buildLink();

    await Promise.allSettled([
      this.sendTelegram(`⏸️ <b>${title}</b>\n${this.escapeHtml(body)}${this.escapeHtml(conversation)}${link}`),
      this.sendPush(
        `⏸️ ${title}`,
        `${body}${conversation}`.slice(0, 200),
        path ?? '/',
        `runner-interjection-${input.instanceId}`,
      ),
    ]);
  }

  /**
   * Disk-space monitor (2026-10-11): a volume fell below a disk-space
   * threshold. The monitor sends one per escalation. It rides the error
   * toggle like the limit auto-resume notice — a full disk fails turns the
   * way an error does — and a threshold of 0 turns the warning itself off.
   * Machine-level, so sent whether or not a browser is open.
   */
  async notifyDiskSpace(input: DiskSpaceNotificationInput): Promise<void> {
    await this.ensureLoaded();
    if (!this.shouldNotifyError) {
      logger.debug(`notifyDiskSpace skipped (disabled): volume=${input.label} level=${input.level}`);
      return;
    }
    logger.info(`notifyDiskSpace: volume=${input.label} level=${input.level} telegram=${this.telegramEnabled} push=${this.webPushEnabled}`);
    const lang = await this.resolveLanguage();
    const t = i18next.getFixedT(lang);

    const title = t(`notification.diskSpace.${input.level}.title`);
    const body = t(`notification.diskSpace.${input.level}.body`, {
      drive: input.label,
      free: formatBytes(input.freeBytes),
      threshold: formatBytes(input.thresholdBytes),
    });
    const emoji = input.level === 'critical' ? '🚨' : '⚠️';

    await Promise.allSettled([
      this.sendTelegram(`${emoji} <b>${title}</b>\n${this.escapeHtml(body)}${this.buildLink()}`),
      // One tag per volume: a later alert for the same drive replaces the earlier one.
      this.sendPush(`${emoji} ${title}`, body.slice(0, 200), '/', `disk-space-${input.label}`),
    ]);
  }

  /**
   * A script run ended on its own (RU-13.3 v2 #6 — notification matrix N-11): once per run,
   * its name and result, linked to the project's runner hub — or to the conversation a
   * one-step conversation run held (#32 — N-18). The complete toggle — the run's
   * steps send no complete notice of their own (N-13). Machine-level like a backup result: a
   * run is started and walked away from, so no viewer rule.
   */
  async notifyRunnerFinished(input: RunnerFinishedNotificationInput): Promise<void> {
    await this.ensureLoaded();
    if (!this.shouldNotifyComplete) {
      logger.debug(`notifyRunnerFinished skipped (disabled): run=${input.runName}`);
      return;
    }
    logger.info(`notifyRunnerFinished: run=${input.runName} telegram=${this.telegramEnabled} push=${this.webPushEnabled}`);
    const lang = await this.resolveLanguage();
    const t = i18next.getFixedT(lang);
    const title = t('notification.runner.finished.title');
    const body = t('notification.runner.finished.body', { run: clip(input.runName, NOTICE_TITLE_MAX) });
    const path = input.sessionId
      ? this.conversationPath(input.sessionId, input.projectSlug)
      : `/project/${encodeURIComponent(input.projectSlug)}/runner`;

    await Promise.allSettled([
      this.sendTelegram(`🏁 <b>${title}</b>\n${this.escapeHtml(body)}${this.buildPathLink(path)}`),
      this.sendPush(`🏁 ${title}`, body.slice(0, 200), path, `runner-finished-${input.instanceId}`),
    ]);
  }

  /**
   * A script run stopped on an error no auto-resume will lift (RU-13.3 v2 #6 — N-12): its name
   * and stop reason, linked to the instance (or the held conversation, as N-11). The error toggle, no viewer rule (as N-11).
   */
  async notifyRunnerErrorPause(input: RunnerErrorPauseNotificationInput): Promise<void> {
    await this.ensureLoaded();
    if (!this.shouldNotifyError) {
      logger.debug(`notifyRunnerErrorPause skipped (disabled): run=${input.runName}`);
      return;
    }
    logger.info(`notifyRunnerErrorPause: run=${input.runName} telegram=${this.telegramEnabled} push=${this.webPushEnabled}`);
    const lang = await this.resolveLanguage();
    const t = i18next.getFixedT(lang);
    const title = t('notification.runner.errorPaused.title');
    const body = t('notification.runner.errorPaused.body', {
      run: clip(input.runName, NOTICE_TITLE_MAX),
      reason: input.reason ? clip(input.reason, 300) : t('notification.runner.errorPaused.noReason'),
    });
    const path = input.sessionId
      ? this.conversationPath(input.sessionId, input.projectSlug)
      : `/project/${encodeURIComponent(input.projectSlug)}/runner/${encodeURIComponent(input.instanceId)}`;

    await Promise.allSettled([
      this.sendTelegram(`🛑 <b>${title}</b>\n${this.escapeHtml(body)}${this.buildPathLink(path)}`),
      this.sendPush(`🛑 ${title}`, body.slice(0, 200), path, `runner-error-${input.instanceId}`),
    ]);
  }

  /**
   * Runs a restart could not restore, left stopped until a person releases them (RU-13.3 v2
   * #27 — N-28). One notice per project, linked to its runner hub (the restore-failure panel).
   */
  async notifyRunnerRestoreFailed(input: { projectSlug: string; count: number }): Promise<void> {
    await this.ensureLoaded();
    if (!this.shouldNotifyError) {
      logger.debug(`notifyRunnerRestoreFailed skipped (disabled): project=${input.projectSlug}`);
      return;
    }
    logger.info(`notifyRunnerRestoreFailed: project=${input.projectSlug} count=${input.count} telegram=${this.telegramEnabled} push=${this.webPushEnabled}`);
    const lang = await this.resolveLanguage();
    const t = i18next.getFixedT(lang);
    const title = t('notification.runner.restoreFailed.title');
    const body = t('notification.runner.restoreFailed.body', { count: input.count });
    const path = `/project/${encodeURIComponent(input.projectSlug)}/runner`;

    await Promise.allSettled([
      this.sendTelegram(`⚠️ <b>${title}</b>\n${this.escapeHtml(body)}${this.buildPathLink(path)}`),
      this.sendPush(`⚠️ ${title}`, body.slice(0, 200), path, `runner-restore-${input.projectSlug}`),
    ]);
  }

  /**
   * A booked prompt did not run (RU-13.3 v2 #7 — N-15): its prompt head and why, linked to
   * where it was meant to run. The error toggle, no viewer rule (nobody is in a schedule).
   */
  async notifyScheduleFailed(input: ScheduleFailureNotificationInput): Promise<void> {
    await this.ensureLoaded();
    if (!this.shouldNotifyError) {
      logger.debug(`notifyScheduleFailed skipped (disabled): target=${input.target.kind}`);
      return;
    }
    logger.info(`notifyScheduleFailed: target=${input.target.kind} telegram=${this.telegramEnabled} push=${this.webPushEnabled}`);
    const lang = await this.resolveLanguage();
    const t = i18next.getFixedT(lang);
    const title = t('notification.schedule.failed.title');
    const reason = scheduleFailureReasonText(t, input.cause);
    const body = input.promptHead
      ? t('notification.schedule.failed.body', { head: clip(input.promptHead, NOTICE_PROMPT_HEAD_MAX), reason })
      : t('notification.schedule.failed.bodyNoPrompt', { reason });
    const target = input.target;
    const slug = encodeURIComponent(target.projectSlug);
    const path =
      target.kind === 'session'
        ? this.conversationPath(target.sessionId, target.projectSlug)!
        : target.kind === 'runner-resume'
          ? `/project/${slug}/runner/${encodeURIComponent(target.instanceId)}`
          : `/project/${slug}`;

    await Promise.allSettled([
      this.sendTelegram(`⚠️ <b>${title}</b>\n${this.escapeHtml(body)}${this.buildPathLink(path)}`),
      this.sendPush(`⚠️ ${title}`, body.slice(0, 200), path, 'schedule-failed'),
    ]);
  }

  /**
   * The backup setup assistant put a secret-entry card in front of the person (RU-13.3 v2 #26 —
   * N-19): the request, never the secret. The permission toggle — it asks for a person like an
   * approval card; the caller applies the viewer rule. Links the conversation the card is in.
   */
  async notifyBackupSetupInput(input: { sessionId: string; projectSlug?: string }): Promise<void> {
    await this.ensureLoaded();
    if (!this.shouldNotifyPermission) {
      logger.debug(`notifyBackupSetupInput skipped (disabled): session=${input.sessionId}`);
      return;
    }
    logger.info(`notifyBackupSetupInput: session=${input.sessionId} telegram=${this.telegramEnabled} push=${this.webPushEnabled}`);
    const lang = await this.resolveLanguage();
    const t = i18next.getFixedT(lang);
    const title = t('notification.backupSetupInput.title');
    const body = t('notification.backupSetupInput.body');
    const path = this.conversationPath(input.sessionId, input.projectSlug);

    await Promise.allSettled([
      this.sendTelegram(`🔑 <b>${title}</b>\n${this.escapeHtml(body)}${this.buildPathLink(path)}`),
      this.sendPush(`🔑 ${title}`, body.slice(0, 200), path ?? '/', `backup-setup-input-${input.sessionId}`),
    ]);
  }

  /**
   * The Claude login's absolute deadline is a day away or already past (RU-13.3 v2 #8 — N-27):
   * past it every unattended turn (runner, schedule, auto-resume) fails on authentication. The
   * error toggle, no viewer rule; the caller sends it once per deadline.
   */
  async notifyClaudeSessionDeadline(input: { expiresAt: number; expired: boolean }): Promise<void> {
    await this.ensureLoaded();
    if (!this.shouldNotifyError) {
      logger.debug('notifyClaudeSessionDeadline skipped (disabled)');
      return;
    }
    logger.info(`notifyClaudeSessionDeadline: expired=${input.expired} telegram=${this.telegramEnabled} push=${this.webPushEnabled}`);
    const lang = await this.resolveLanguage();
    const t = i18next.getFixedT(lang);
    const key = input.expired ? 'expired' : 'soon';
    const title = t(`notification.claudeSession.${key}.title`);
    const body = t(`notification.claudeSession.${key}.body`, { time: this.serverTime(t, lang, input.expiresAt) });
    const path = '/settings/account';

    await Promise.allSettled([
      this.sendTelegram(`🔑 <b>${title}</b>\n${this.escapeHtml(body)}${this.buildPathLink(path)}`),
      this.sendPush(`🔑 ${title}`, body.slice(0, 200), path, 'claude-session-deadline'),
    ]);
  }

  /**
   * Story 49.2 (AC6): report the outcome of a backup round.
   *
   * Sent on the toggle alone (not the chat visibility precedent):
   * with no "only when the socket is disconnected" condition. A backup is a long-running
   * machine-level job the owner starts and walks away from, exactly like a queue run — the
   * chat rule exists for things the owner is already watching.
   *
   * What the body may contain: status, short snapshot id, file/byte counts, the count of
   * unclassified entries, and — on failure — a localized cause plus whether retrying can help.
   * What it must never contain: raw restic stderr, or the list of source paths. Telegram is a
   * third-party service, and those two are where a repository endpoint or a project layout
   * would leak into it.
   */
  async notifyBackupResult(input: BackupNotificationInput): Promise<void> {
    await this.ensureLoaded();
    if (!this.shouldNotifyBackup) {
      logger.debug(`notifyBackupResult skipped (disabled): status=${input.status}`);
      return;
    }
    logger.info(
      `notifyBackupResult: status=${input.status} telegram=${this.telegramEnabled} push=${this.webPushEnabled}`,
    );
    const lang = await this.resolveLanguage();
    const t = i18next.getFixedT(lang);

    const icon = input.status === 'succeeded' ? '💾' : input.status === 'partial' ? '⚠️' : '❌';
    const title = t(`notification.backup.${input.status}.title`);

    const lines: string[] = [t(`notification.backup.${input.status}.body`)];
    if (input.snapshotId) lines.push(t('notification.backup.detail.snapshot', { value: input.snapshotId }));
    if (typeof input.filesNew === 'number' || typeof input.filesChanged === 'number') {
      lines.push(
        t('notification.backup.detail.files', {
          added: input.filesNew ?? 0,
          changed: input.filesChanged ?? 0,
        }),
      );
    }
    if (typeof input.dataAdded === 'number') {
      lines.push(t('notification.backup.detail.data', { value: formatBytes(input.dataAdded) }));
    }
    if (input.errorCount && input.errorCount > 0) {
      lines.push(t('notification.backup.detail.unreadable', { count: input.errorCount }));
    }
    if (input.unclassifiedCount && input.unclassifiedCount > 0) {
      lines.push(t('notification.backup.detail.unclassified', { count: input.unclassifiedCount }));
    }
    if (input.failureReason) {
      lines.push(t(`notification.backup.reason.${input.failureReason}`));
      lines.push(
        input.retryable
          ? t('notification.backup.detail.retryable')
          : t('notification.backup.detail.notRetryable'),
      );
    }
    const body = lines.join('\n');
    const url = this.baseUrl ? `${this.baseUrl}/settings` : '/settings';

    await Promise.allSettled([
      this.sendTelegram(`${icon} <b>${title}</b>\n${body}\n\n${url}`),
      this.sendPush(`${icon} ${title}`, body, '/settings', `backup-${input.status}`),
    ]);
  }

  /**
   * Story 49.4 (Task 4.5): report the outcome of a RESTORE round.
   *
   * Rides the same `notifyBackup` toggle as the backup result — one event family, one
   * switch. The shape of the job is identical: a multi-GB restore is something the owner
   * starts and walks away from, exactly like a backup round. A separate toggle would be a
   * combination ("backup results yes, restore results no") no owner means.
   */
  async notifyRestoreResult(input: RestoreNotificationInput): Promise<void> {
    await this.ensureLoaded();
    if (!this.shouldNotifyBackup) {
      logger.debug(`notifyRestoreResult skipped (disabled): status=${input.status}`);
      return;
    }
    logger.info(
      `notifyRestoreResult: status=${input.status} telegram=${this.telegramEnabled} push=${this.webPushEnabled}`,
    );
    const lang = await this.resolveLanguage();
    const t = i18next.getFixedT(lang);

    const icon = input.status === 'succeeded' ? '♻️' : input.status === 'partial' ? '⚠️' : '❌';
    const title = t(`notification.restore.${input.status}.title`);

    const lines: string[] = [t(`notification.restore.${input.status}.body`)];
    if (input.snapshotId) lines.push(t('notification.backup.detail.snapshot', { value: input.snapshotId }));
    if (typeof input.filesRestored === 'number') {
      lines.push(t('notification.restore.detail.files', { count: input.filesRestored }));
    }
    if (input.errorCount && input.errorCount > 0) {
      lines.push(t('notification.restore.detail.unwritable', { count: input.errorCount }));
    }
    if (input.failureReason) {
      lines.push(t(`notification.backup.reason.${input.failureReason}`));
      lines.push(
        input.retryable
          ? t('notification.backup.detail.retryable')
          : t('notification.backup.detail.notRetryable'),
      );
    }
    const body = lines.join('\n');
    const url = this.baseUrl ? `${this.baseUrl}/settings` : '/settings';

    await Promise.allSettled([
      this.sendTelegram(`${icon} <b>${title}</b>\n${body}\n\n${url}`),
      this.sendPush(`${icon} ${title}`, body, '/settings', `restore-${input.status}`),
    ]);
  }

  /**
   * Story 49.3 (AC5): the backup has failed N times in a row — the streak just reached the
   * threshold. Sent at most once per streak (the settings service's notified flag enforces
   * that), because a message per failure is how an owner learns to ignore backup alerts.
   *
   * Rides the same `notifyBackup` toggle as the per-round result: one event family, one
   * switch — "results yes but streaks no" is not a combination an owner means. The body
   * carries the count and a pointer to the settings screen, never restic stderr or a path
   * (same third-party rule as notifyBackupResult).
   */
  async notifyBackupFailureStreak(count: number): Promise<void> {
    await this.ensureLoaded();
    if (!this.shouldNotifyBackup) {
      logger.debug(`notifyBackupFailureStreak skipped (disabled): count=${count}`);
      return;
    }
    logger.info(
      `notifyBackupFailureStreak: count=${count} telegram=${this.telegramEnabled} push=${this.webPushEnabled}`,
    );
    const lang = await this.resolveLanguage();
    const t = i18next.getFixedT(lang);

    const title = t('notification.backup.failureStreak.title');
    const body = `${t('notification.backup.failureStreak.body', { count })}\n${t('notification.backup.failureStreak.action')}`;
    const url = this.baseUrl ? `${this.baseUrl}/settings` : '/settings';

    await Promise.allSettled([
      this.sendTelegram(`🚨 <b>${title}</b>\n${body}\n\n${url}`),
      this.sendPush(`🚨 ${title}`, body, '/settings', 'backup-failure-streak'),
    ]);
  }

  /**
   * Story 49.3 (AC5, SM addition): a streak the owner WAS told about just ended in success.
   * Without this, "your backup keeps failing" would remain the owner's last knowledge of a
   * backup that has quietly recovered — a standing falsehood. Same toggle, same rules.
   */
  async notifyBackupRecovered(): Promise<void> {
    await this.ensureLoaded();
    if (!this.shouldNotifyBackup) {
      logger.debug('notifyBackupRecovered skipped (disabled)');
      return;
    }
    logger.info(
      `notifyBackupRecovered: telegram=${this.telegramEnabled} push=${this.webPushEnabled}`,
    );
    const lang = await this.resolveLanguage();
    const t = i18next.getFixedT(lang);

    const title = t('notification.backup.recovered.title');
    const body = t('notification.backup.recovered.body');
    const url = this.baseUrl ? `${this.baseUrl}/settings` : '/settings';

    await Promise.allSettled([
      this.sendTelegram(`💾 <b>${title}</b>\n${body}\n\n${url}`),
      this.sendPush(`💾 ${title}`, body, '/settings', 'backup-recovered'),
    ]);
  }

  /**
   * Story 49.5 (AC3): a mass loss was detected in one backup interval.
   *
   * Rides the `notifyBackup` toggle (the 49.4 `notifyRestoreResult` precedent: one event
   * family, one switch — and this alert is the epic's founding reason, so coupling it to
   * the family switch is deliberate: turning it off means turning backup notifications off).
   * The body carries the count, the interval's two snapshot times and the restore entry
   * point — never restic stderr, never individual paths (third-party rule).
   */
  async notifyMassLoss(input: MassLossNotificationInput): Promise<void> {
    await this.ensureLoaded();
    if (!this.shouldNotifyBackup) {
      logger.debug(`notifyMassLoss skipped (disabled): removed=${input.removed}`);
      return;
    }
    logger.info(
      `notifyMassLoss: removed=${input.removed} telegram=${this.telegramEnabled} push=${this.webPushEnabled}`,
    );
    const lang = await this.resolveLanguage();
    const t = i18next.getFixedT(lang);

    const title = t('notification.backup.massLoss.title');
    const lines: string[] = [t('notification.backup.massLoss.body', { count: input.removed })];
    if (typeof input.fromTime === 'number' && typeof input.toTime === 'number') {
      lines.push(
        t('notification.backup.massLoss.range', {
          from: new Date(input.fromTime).toLocaleString(lang),
          // The zone once, after the range (RU-13.3 v2 #34).
          to: this.serverTime(t, lang, input.toTime),
        }),
      );
    }
    lines.push(t('notification.backup.massLoss.action'));
    const body = lines.join('\n');
    const url = this.baseUrl ? `${this.baseUrl}/settings` : '/settings';

    await Promise.allSettled([
      this.sendTelegram(`🚨 <b>${title}</b>\n${body}\n\n${url}`),
      this.sendPush(`🚨 ${title}`, body, '/settings', 'backup-mass-loss'),
    ]);
  }

  /**
   * RU-13.4 v2 #12: the mass-loss check after a backup could not run, so the losses since
   * `since` were never judged. Sent once per stretch of failed checks (the settings ledger
   * decides "first"), on the same `notifyBackup` toggle as the alert it stands in for. The
   * body names the time only — never what failed (third-party rule).
   */
  async notifyLossDetectionFailed(since: number): Promise<void> {
    await this.ensureLoaded();
    if (!this.shouldNotifyBackup) {
      logger.debug('notifyLossDetectionFailed skipped (disabled)');
      return;
    }
    logger.info(
      `notifyLossDetectionFailed: telegram=${this.telegramEnabled} push=${this.webPushEnabled}`,
    );
    const lang = await this.resolveLanguage();
    const t = i18next.getFixedT(lang);

    const title = t('notification.backup.lossDetectionFailed.title');
    const body = `${t('notification.backup.lossDetectionFailed.body', {
      since: this.serverTime(t, lang, since),
    })}\n${t('notification.backup.lossDetectionFailed.action')}`;
    const url = this.baseUrl ? `${this.baseUrl}/settings` : '/settings';

    await Promise.allSettled([
      this.sendTelegram(`⚠️ <b>${title}</b>\n${body}\n\n${url}`),
      this.sendPush(`⚠️ ${title}`, body, '/settings', 'backup-loss-detection-failed'),
    ]);
  }

  /**
   * Send a test Telegram message.
   * Accepts optional overrides to test with unsaved values.
   * Priority: overrides > preferences > env vars
   */
  async sendTest(overrides?: { botToken?: string; chatId?: string }): Promise<{ success: boolean; error?: string }> {
    const prefs = await preferencesService.readPreferences();
    const telegram = prefs.telegram ?? {};

    const testBotToken = overrides?.botToken ?? telegram.botToken ?? config.telegram.botToken;
    const testChatId = overrides?.chatId ?? telegram.chatId ?? config.telegram.chatId;

    if (!testBotToken || !testChatId) {
      const lang = await this.resolveLanguage();
      const t = i18next.getFixedT(lang);
      return { success: false, error: t('notification.error.configRequired') };
    }

    try {
      const lang = await this.resolveLanguage();
      const t = i18next.getFixedT(lang);
      const telegramBase = process.env.BOT_API_BASE_URL || 'https://api.telegram.org';
      const apiUrl = `${telegramBase}/bot${testBotToken}/sendMessage`;
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: testChatId,
          text: `🔔 <b>Hammoc</b>\n${t('notification.test.message')}`,
          parse_mode: 'HTML',
        }),
      });

      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        const desc = (body as Record<string, string>).description || `HTTP ${response.status}`;
        return { success: false, error: desc };
      }

      return { success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      return { success: false, error: message };
    }
  }
}

/**
 * Extract question text with options from AskUserQuestion tool input.
 * Used by websocket.ts to build Telegram notification prompts.
 */
export function formatAskQuestionPrompt(input: Record<string, unknown>): string {
  const questions = input.questions as Array<{
    question: string;
    options?: Array<{ label: string; description?: string }>;
  }> | undefined;
  const q = questions?.[0];
  if (!q) return '';
  let prompt = q.question;
  if (q.options?.length) {
    prompt += '\n' + q.options.map((o, i) => `${i + 1}. ${o.label}`).join('\n');
  }
  return prompt;
}

export const notificationService = new NotificationService();
