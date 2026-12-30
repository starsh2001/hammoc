/**
 * Story 61.9: the global-preference steps the settings screen's routes run, as server functions
 * the routes and the Hammoc MCP settings tools share (hard constraint 4) — the save of a
 * preferences patch with every after-step it triggers, the Telegram / Web Push saves with the
 * notification reload, and the global system-prompt / Codex-instructions templates.
 *
 * Bindings are referenced inside function bodies only (40.3/40.4 import-cycle discipline).
 */

import type {
  TelegramSettingsApiResponse,
  UpdateTelegramSettingsRequest,
  UserPreferences,
  WebPushSettingsApiResponse,
} from '@hammoc/shared';
import { preferencesService } from './preferencesService.js';
import { notificationService } from './notificationService.js';
import { webPushService } from './webPushService.js';
import { diskSpaceMonitor } from './diskSpaceMonitor.js';
import { representativeService } from './representativeService.js';
import { hammocMcpService } from './hammocMcpService.js';
import { invalidateI18nCache } from '../middleware/i18n.js';
import { revokeNetworkShareGrants } from '../utils/networkShareGrants.js';
import { revokeHtmlPreviewGrants } from './htmlPreviewAssetService.js';
import {
  SECTION_BMAD,
  SECTION_CLI,
  SECTION_CODEX_IDENTITY,
  SECTION_CODEX_QUESTIONS,
  SECTION_COMMON,
  SECTION_SDK,
  TEMPLATE_VARIABLES,
} from './workspaceContext.js';
import { broadcastPreferencesChange, refreshChainCap } from '../handlers/websocket.js';
import { applyLogLevelPreference, createLogger } from '../utils/logger.js';

const log = createLogger('preferencesApply');

/**
 * Strip the Telegram bot token from a wholesale preferences payload. The
 * dedicated /telegram endpoint masks it and the socket broadcast drops the
 * whole telegram object — the generic GET/PATCH responses were the one
 * surface still shipping the credential in plaintext.
 */
export function sanitizePreferencesResponse<T extends { telegram?: { botToken?: string } }>(prefs: T): T {
  if (!prefs.telegram || prefs.telegram.botToken === undefined) return prefs;
  const { botToken: _botToken, ...telegramRest } = prefs.telegram;
  return { ...prefs, telegram: telegramRest };
}

/** Fields an environment variable overrides (the screen disables their control). */
export function preferencesOverrides(): string[] {
  const overrides: string[] = [];
  if (process.env.CHAT_TIMEOUT_MS) overrides.push('chatTimeoutMs');
  return overrides;
}

/** The settings screen's preferences view (GET /api/preferences): effective values, no bot token, `_overrides`. */
export async function readPreferencesView(): Promise<UserPreferences & { _overrides: string[] }> {
  const preferences = await preferencesService.getEffectivePreferences();
  return { ...sanitizePreferencesResponse(preferences), _overrides: preferencesOverrides() };
}

/**
 * Save a preferences patch (shallow merge, null clears a key) and run every after-step the
 * change triggers: open MCP sessions re-match their tools, the language cache, the live server
 * log level, the notification service, the disk-space judgment, the representative's name file,
 * and the multi-device broadcast (to every browser but `originSocketId`). Conditions read the
 * patch's own keys, as the route always did. Returns the saved preferences (unsanitized).
 * `opts.expect`: preferencesService.writePreferences's — a throw there saves nothing.
 */
export async function applyPreferencesPatch(
  patch: Partial<UserPreferences>,
  opts: { originSocketId?: string; expect?: (existing: UserPreferences) => void } = {},
): Promise<UserPreferences> {
  const updated = opts.expect ? await preferencesService.writePreferences(patch, opts.expect) : await preferencesService.writePreferences(patch);
  // Multi-device sync: push the change to the other connected browsers. Broadcast BEFORE any
  // awaited after-step: the snapshot is this save's and saves complete in lock order, but a
  // broadcast sent after an await let a later save's snapshot go out first — this older one
  // then rolled the other screens back.
  broadcastPreferencesChange(updated, opts.originSocketId);
  // Story 61.2: open MCP sessions re-match their visible tools to the new global default.
  if ('hammocToolsDefault' in patch) await hammocMcpService.refreshToolVisibility();
  // Invalidate cached language when preference changes
  if (patch.language) {
    invalidateI18nCache();
  }
  // Story BS-6: apply a server log level change at runtime (no restart). The field
  // persisted automatically via the wholesale writePreferences merge above; here we
  // additionally push it to the live logger — null (cleared, e.g. by a backup restore's
  // replacement patch) back to the default, a non-level left as it is, never a throw.
  if (patch.debugServerLogLevel !== undefined) applyLogLevelPreference(patch.debugServerLogLevel);
  // Reload notification service when telegram/webPush settings change via the merge endpoint,
  // so the in-memory service state matches the newly persisted file. Story 63.5: the
  // assistant switch too — the phone-notification judgement reads it.
  if (patch.telegram !== undefined || patch.webPush !== undefined || 'assistantEnabled' in patch) {
    await notificationService.reload();
  }
  // A disk-space threshold applies at once: judge the volumes again now
  // rather than at the next 30-second check (null clears back to default).
  if ('diskSpaceWarnGb' in patch || 'diskSpaceCriticalGb' in patch) {
    void diskSpaceMonitor.checkNow();
  }
  // BS-45: a renamed representative learns its name in the next conversation.
  // The save already succeeded — a failed rewrite is logged, not returned.
  if ('assistantName' in patch) {
    void representativeService.refreshIdentity().catch((err) => {
      log.warn('Representative name file not refreshed:', err);
    });
  }
  // The synchronous chain-push check (MCP, schedules, runner reports, engine fallback)
  // reads a cap snapshot — refresh it now, or those paths keep enforcing the old cap
  // until the next chat send.
  if ('chainMaxItems' in patch) refreshChainCap(updated);
  // BS-49: the security-override switch off takes back what it let through — open network
  // share grants and HTML preview grants reaching past their folder — at once, not at expiry.
  if ('securityOverrideEnabled' in patch && updated.securityOverrideEnabled === false) {
    revokeNetworkShareGrants();
    revokeHtmlPreviewGrants('elevated');
  }
  return updated;
}

/**
 * Boot: run the server at the stored log level (the debug panel's choice outlives a restart —
 * it is authoritative once set). An unreadable preferences file keeps the default level;
 * boot never fails here.
 */
export async function applyStoredServerLogLevel(): Promise<void> {
  try {
    const prefs = await preferencesService.readPreferences();
    applyLogLevelPreference(prefs.debugServerLogLevel);
  } catch (err) {
    log.warn('Stored server log level not applied:', err);
  }
}

/** Save a Telegram settings update and reload the notification service (PATCH …/telegram). */
export async function applyTelegramSettingsUpdate(update: UpdateTelegramSettingsRequest): Promise<TelegramSettingsApiResponse> {
  const settings = await preferencesService.updateTelegramSettings(update);
  await notificationService.reload();
  return settings;
}

/** The Web Push settings view (GET …/webpush). */
export async function readWebPushSettings(): Promise<WebPushSettingsApiResponse> {
  const prefs = await preferencesService.readPreferences();
  const vapidPublicKey = await webPushService.getVapidPublicKey();
  return {
    enabled: prefs.webPush?.enabled ?? false,
    vapidPublicKey,
    subscriptionCount: webPushService.getSubscriptionCount(),
  };
}

/** Turn Web Push on or off and reload the notification service (PATCH …/webpush). */
export async function setWebPushEnabled(enabled: boolean): Promise<WebPushSettingsApiResponse> {
  // Atomic merge under the service's write lock (a separate read-then-write
  // here raced other PATCHes and dropped their keys).
  const updated = await preferencesService.updateObjectField('webPush', (current) => ({
    ...current,
    enabled,
  }));
  await notificationService.reload();
  const vapidPublicKey = await webPushService.getVapidPublicKey();
  return {
    enabled: updated.webPush?.enabled ?? false,
    vapidPublicKey,
    subscriptionCount: webPushService.getSubscriptionCount(),
  };
}

export interface ClaudeInstructionsTemplate {
  sections: { common: string; sdk: string; cli: string; bmad: string };
  userArea: string | undefined;
  variables: typeof TEMPLATE_VARIABLES;
}

export interface CodexInstructionsTemplate {
  sections: { identity: string; questions: string; bmad: string };
  userArea: string | undefined;
  variables: typeof TEMPLATE_VARIABLES;
}

/**
 * The global instructions template the settings screen's editor shows: the fixed sections (the
 * Codex `questions` section is sent only while `codexAsyncQuestions` is off — buildCodexInstructions), the
 * user area and the template variables. Claude = GET …/system-prompt; Codex = GET
 * …/codex-instructions (provider-fixed assembly — no engineMode/engineType axis, Story 44.6).
 * An unreadable preferences file means no user area.
 */
export async function buildGlobalInstructionsTemplate(engine: 'claude'): Promise<ClaudeInstructionsTemplate>;
export async function buildGlobalInstructionsTemplate(engine: 'codex'): Promise<CodexInstructionsTemplate>;
export async function buildGlobalInstructionsTemplate(
  engine: 'claude' | 'codex',
): Promise<ClaudeInstructionsTemplate | CodexInstructionsTemplate> {
  let userArea: string | undefined;
  try {
    const prefs = await preferencesService.readPreferences();
    userArea = engine === 'claude' ? prefs.customSystemPrompt : prefs.codexCustomInstructions;
  } catch { /* no user area */ }
  return engine === 'claude'
    ? { sections: { common: SECTION_COMMON, sdk: SECTION_SDK, cli: SECTION_CLI, bmad: SECTION_BMAD }, userArea, variables: TEMPLATE_VARIABLES }
    : { sections: { identity: SECTION_CODEX_IDENTITY, questions: SECTION_CODEX_QUESTIONS, bmad: SECTION_BMAD }, userArea, variables: TEMPLATE_VARIABLES };
}
