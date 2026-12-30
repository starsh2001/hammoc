/**
 * Preferences Routes
 * Global user preferences endpoints
 */

import { Router, Request, Response } from 'express';
import { preferencesService } from '../services/preferencesService.js';
import { notificationService } from '../services/notificationService.js';
import { webPushService } from '../services/webPushService.js';
import {
  applyPreferencesPatch,
  applyTelegramSettingsUpdate,
  buildGlobalInstructionsTemplate,
  readPreferencesView,
  readWebPushSettings,
  sanitizePreferencesResponse,
  setWebPushEnabled,
} from '../services/preferencesApplyService.js';
import type { ClaudeTurnLimitKey, HamiBubbleKind, NumericPreferenceKey, UpdateTelegramSettingsRequest, UserPreferences, WebPushSubscribeRequest } from '@hammoc/shared';
import { CLAUDE_TURN_LIMITS, isValidClaudeTurnLimit, isValidNumericPreference, LogLevel, normalizeHammocToolSelection, NUMERIC_PREFERENCE_RANGES } from '@hammoc/shared';
import { createLogger } from '../utils/logger.js';

const log = createLogger('preferences-routes');

const router = Router();

// GET /api/preferences/telegram — Get Telegram settings (masked)
router.get('/telegram', async (req: Request, res: Response) => {
  try {
    const settings = await preferencesService.getTelegramSettings();
    res.json(settings);
  } catch {
    res.status(500).json({
      error: { code: 'TELEGRAM_SETTINGS_READ_ERROR', message: req.t!('preferences.telegram.readError') },
    });
  }
});

// PATCH /api/preferences/telegram — Update Telegram settings
router.patch('/telegram', async (req: Request, res: Response) => {
  try {
    const {
      botToken, chatId, enabled, baseUrl, alwaysNotify,
      notifyPermission, notifyComplete, notifyError,
      notifyBackup,
    } = req.body as UpdateTelegramSettingsRequest;
    const update: UpdateTelegramSettingsRequest = {
      botToken, chatId, enabled, baseUrl, alwaysNotify,
      notifyPermission, notifyComplete, notifyError,
      notifyBackup,
    };

    if (update.botToken !== undefined && update.botToken !== null) {
      if (typeof update.botToken !== 'string' || update.botToken.trim().length === 0) {
        res.status(400).json({
          error: { code: 'INVALID_BOT_TOKEN', message: req.t!('preferences.telegram.invalidBotToken') },
        });
        return;
      }
    }

    if (update.chatId !== undefined && update.chatId !== null) {
      if (typeof update.chatId !== 'string' || update.chatId.trim().length === 0) {
        res.status(400).json({
          error: { code: 'INVALID_CHAT_ID', message: req.t!('preferences.telegram.invalidChatId') },
        });
        return;
      }
    }

    res.json(await applyTelegramSettingsUpdate(update));
  } catch {
    res.status(500).json({
      error: { code: 'TELEGRAM_SETTINGS_WRITE_ERROR', message: req.t!('preferences.telegram.writeError') },
    });
  }
});

// POST /api/preferences/telegram/test — Send test notification
router.post('/telegram/test', async (req: Request, res: Response) => {
  try {
    const overrides = req.body && (req.body.botToken || req.body.chatId)
      ? { botToken: req.body.botToken as string | undefined, chatId: req.body.chatId as string | undefined }
      : undefined;
    const result = await notificationService.sendTest(overrides);
    if (result.success) {
      res.json({ success: true });
    } else {
      res.json({ success: false, error: result.error });
    }
  } catch {
    res.status(500).json({
      success: false,
      error: req.t!('preferences.telegram.testError'),
    });
  }
});

// ── Web Push endpoints ───────────────────────────────────────────────

// GET /api/preferences/webpush — Get Web Push settings + VAPID public key
router.get('/webpush', async (_req: Request, res: Response) => {
  try {
    res.json(await readWebPushSettings());
  } catch {
    res.status(500).json({ error: { code: 'WEBPUSH_SETTINGS_READ_ERROR', message: 'Failed to read Web Push settings' } });
  }
});

// PATCH /api/preferences/webpush — Toggle Web Push enabled
router.patch('/webpush', async (req: Request, res: Response) => {
  try {
    const { enabled } = req.body as { enabled?: boolean };
    res.json(await setWebPushEnabled(enabled ?? false));
  } catch {
    res.status(500).json({ error: { code: 'WEBPUSH_SETTINGS_WRITE_ERROR', message: 'Failed to update Web Push settings' } });
  }
});

// POST /api/preferences/webpush/subscribe — Register a push subscription
router.post('/webpush/subscribe', async (req: Request, res: Response) => {
  try {
    const { subscription, userAgent } = req.body as WebPushSubscribeRequest;
    if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
      res.status(400).json({ error: { code: 'INVALID_SUBSCRIPTION', message: 'Invalid push subscription' } });
      return;
    }
    await webPushService.subscribe(subscription, userAgent);
    res.json({ success: true, subscriptionCount: webPushService.getSubscriptionCount() });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to save push subscription';
    const isValidation = message.includes('Invalid push endpoint');
    res.status(isValidation ? 400 : 500).json({
      error: { code: isValidation ? 'INVALID_ENDPOINT' : 'WEBPUSH_SUBSCRIBE_ERROR', message },
    });
  }
});

// DELETE /api/preferences/webpush/subscribe — Remove a push subscription
router.delete('/webpush/subscribe', async (req: Request, res: Response) => {
  try {
    const { endpoint } = req.body as { endpoint: string };
    if (!endpoint) {
      res.status(400).json({ error: { code: 'INVALID_ENDPOINT', message: 'Endpoint is required' } });
      return;
    }
    const removed = await webPushService.unsubscribe(endpoint);
    res.json({ success: removed, subscriptionCount: webPushService.getSubscriptionCount() });
  } catch {
    res.status(500).json({ error: { code: 'WEBPUSH_UNSUBSCRIBE_ERROR', message: 'Failed to remove push subscription' } });
  }
});

// POST /api/preferences/webpush/test — Send test push notification
router.post('/webpush/test', async (_req: Request, res: Response) => {
  try {
    const result = await webPushService.sendTest();
    res.json(result);
  } catch {
    res.status(500).json({ success: false, error: 'Failed to send test push notification' });
  }
});

// GET /api/preferences/system-prompt — Get system prompt sections (no project required)
router.get('/system-prompt', async (_req: Request, res: Response) => {
  res.json(await buildGlobalInstructionsTemplate('claude'));
});

// GET /api/preferences/codex-instructions — Codex instruction sections (Story 44.6).
// Codex counterpart of /system-prompt above — fixed sections + the codex user
// area. Provider-fixed assembly: NO engineMode/engineType axis on this surface.
router.get('/codex-instructions', async (_req: Request, res: Response) => {
  res.json(await buildGlobalInstructionsTemplate('codex'));
});

// GET /api/preferences — Read all preferences (with env var overrides)
router.get('/', async (req: Request, res: Response) => {
  try {
    res.json(await readPreferencesView());
  } catch {
    res.status(500).json({ error: { code: 'PREFERENCES_READ_ERROR', message: req.t!('preferences.readError') } });
  }
});

/** Story 63.5: the kinds of Hami news a bubble can tell (the hamiBubbles keys). */
const HAMI_BUBBLE_KINDS: ReadonlySet<string> = new Set<HamiBubbleKind>([
  'decision', 'conversationEnded', 'errorStopped', 'runEnded', 'hamiReply',
] satisfies HamiBubbleKind[]);

/** Story 63.5: an object of known kinds mapped to booleans. */
function isHamiBubbles(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.entries(value).every(([kind, on]) => HAMI_BUBBLE_KINDS.has(kind) && typeof on === 'boolean');
}

/** A log level name — "ERROR" … "VERBOSE" (the enum's reverse "0".."4" entries are not names). */
function isLogLevelName(value: unknown): boolean {
  return typeof value === 'string'
    && Object.prototype.hasOwnProperty.call(LogLevel, value)
    && typeof LogLevel[value as keyof typeof LogLevel] === 'number';
}

/**
 * RU-13.1 v2 verify10 new-A: every top-level preferences key, at run time. Typed as a record over
 * keyof UserPreferences so a key added to the type without this list (or a stray key here) fails
 * the build.
 */
const PREFERENCE_KEYS: Readonly<Record<keyof UserPreferences, true>> = {
  theme: true, themeSyncEnabled: true, themePresetLight: true, themePresetDark: true, layoutMode: true, diffLayout: true,
  displayName: true, assistantName: true, assistantEnabled: true, securityOverrideEnabled: true, hamiBubbles: true, hammocToolsDefault: true,
  onboardingComplete: true, permissionMode: true, lastPermissionMode: true, engineMode: true, defaultProvider: true,
  codexDefaultModel: true, codexDefaultEffort: true, codexDefaultServiceTier: true, codexDefaultApprovalPolicy: true,
  codexDefaultSandboxPolicy: true, codexMaxAgentThreads: true, codexAsyncQuestions: true, lastCodexApprovalPolicy: true,
  lastCodexSandboxPolicy: true, codexCustomInstructions: true,
  cliShowThinkingSummaries: true, cliShowGenerationProgress: true, cliResumeChoice: true, cliBinaryPath: true,
  cliPtyMirror: true, cliMirrorThrottleMs: true, cliScreenStallMs: true,
  backgroundStopDelayMs: true, backgroundStaleNoticeMinutes: true, backgroundWatchdogMinutes: true,
  sdkIdleTimeoutMs: true, sdkMaxResidentEngines: true, backgroundProcessSurvival: true,
  commandFavorites: true, starFavorites: true, defaultModel: true, allowCreditOnlyModels: true, chatTimeoutMs: true,
  chainMaxItems: true, markdownDefaultMode: true, fileExplorerViewMode: true, telegram: true, webPush: true,
  customSystemPrompt: true, _systemPromptMigrated: true, _systemPromptMigrationDone: true,
  maxThinkingTokens: true, maxTurns: true, maxBudgetUsd: true, defaultEffort: true, showThinkingBlocks: true,
  cardEntranceAnimation: true, autoCompactEnabled: true, language: true, permissionSyncPolicy: true,
  sessionPermissionMemory: true, panelDefaultOpen: true, panelDefaultSide: true, autoApproveSafetyChecks: true,
  planModeBypassBehavior: true, enableChatCheckpointing: true, harnessLintRules: true, observabilityTokenizer: true,
  debugCliTrace: true, debugPtyDump: true, debugToolTrace: true, debugServerLogLevel: true, debugClientLogLevel: true,
  debugTestEndpoints: true, limitAutoResumeEnabled: true, transientAutoRetryEnabled: true, transientAutoRetryLimit: true,
  runnerUserSpawn: true, diskSpaceWarnGb: true, diskSpaceCriticalGb: true, largeFileThresholdMb: true,
};

/** The 400 message naming what `key` accepts. */
function numericPreferenceError(req: Request, key: NumericPreferenceKey): string {
  const { min, max, integer, off } = NUMERIC_PREFERENCE_RANGES[key];
  if (max === undefined) {
    return req.t!(off !== undefined ? 'preferences.invalidNumericPreferenceOffOrAtLeast' : 'preferences.invalidNumericPreferenceAtLeast', { key, min, off });
  }
  return req.t!(integer ? 'preferences.invalidNumericPreferenceInteger' : 'preferences.invalidNumericPreference', { key, min, max });
}

function isPreferenceKey(key: string): key is keyof UserPreferences {
  return Object.prototype.hasOwnProperty.call(PREFERENCE_KEYS, key);
}

/**
 * Split a PATCH body into the known-key patch and the keys it ignores (owner Q38 ⓐ): an unknown
 * key — a typo, a key an older version used, an array index, `__proto__` — is not saved, whatever
 * its value (null included), and the caller is told. Unknown keys already in the file stay.
 */
function splitPreferencesBody(body: unknown): { patch: Record<string, unknown>; ignoredKeys: string[] } {
  const patch: Record<string, unknown> = {};
  const ignoredKeys: string[] = [];
  if (typeof body !== 'object' || body === null) return { patch, ignoredKeys };
  for (const [key, value] of Object.entries(body)) {
    if (isPreferenceKey(key)) patch[key] = value;
    else ignoredKeys.push(key);
  }
  return { patch, ignoredKeys };
}

// PATCH /api/preferences — Update preferences (merge)
router.patch('/', async (req: Request, res: Response) => {
  // Only known keys reach the save (RU-13.1 v2 verify10 new-A). The filter lives here, not in the
  // save or the apply service: a backup restore replays a snapshot's keys as they were, and the
  // MCP settings tools pass their own allow-listed patch.
  const { patch, ignoredKeys } = splitPreferencesBody(req.body);
  if (ignoredKeys.length > 0) log.warn(`PATCH /api/preferences ignored unknown keys: ${ignoredKeys.join(', ')}`);
  // BS-47: the assistant switch is a boolean, or null to clear back to "on".
  if ('assistantEnabled' in patch && patch.assistantEnabled !== null && typeof patch.assistantEnabled !== 'boolean') {
    res.status(400).json({ error: { code: 'INVALID_ASSISTANT_ENABLED', message: req.t!('preferences.invalidAssistantEnabled') } });
    return;
  }
  // BS-49: the security-override switch is a boolean, or null to clear back to "off".
  if ('securityOverrideEnabled' in patch && patch.securityOverrideEnabled !== null && typeof patch.securityOverrideEnabled !== 'boolean') {
    res.status(400).json({ error: { code: 'INVALID_SECURITY_OVERRIDE', message: req.t!('preferences.invalidSecurityOverride') } });
    return;
  }
  // Story 63.5: Hami's bubble switches — known kinds to booleans, or null to clear back to "all on".
  if ('hamiBubbles' in patch && patch.hamiBubbles !== null && !isHamiBubbles(patch.hamiBubbles)) {
    res.status(400).json({ error: { code: 'INVALID_HAMI_BUBBLES', message: req.t!('preferences.invalidHamiBubbles') } });
    return;
  }
  // Story BS-6: the server log level — a level name (what the debug panel lists), or null to
  // clear back to LOG_LEVEL / the default. Anything else would be saved and then shown as a
  // level the panel does not have.
  if ('debugServerLogLevel' in patch && patch.debugServerLogLevel !== null && !isLogLevelName(patch.debugServerLogLevel)) {
    res.status(400).json({ error: { code: 'INVALID_SERVER_LOG_LEVEL', message: req.t!('preferences.invalidServerLogLevel') } });
    return;
  }
  // Story 61.2: the global Hammoc tool bundles — a selection, or null to clear back to standard.
  if ('hammocToolsDefault' in patch && patch.hammocToolsDefault !== null) {
    const selection = normalizeHammocToolSelection(patch.hammocToolsDefault);
    if (!selection) {
      res.status(400).json({ error: { code: 'INVALID_HAMMOC_TOOLS', message: req.t!('preferences.invalidHammocTools') } });
      return;
    }
    patch.hammocToolsDefault = selection;
  }
  // The Claude turn limits — in their range, or null to clear back to the engine default
  // (the same range the settings boxes and the MCP settings tools enforce).
  for (const key of Object.keys(CLAUDE_TURN_LIMITS) as ClaudeTurnLimitKey[]) {
    if (key in patch && patch[key] !== null && !isValidClaudeTurnLimit(key, patch[key])) {
      const { min, max, integer } = CLAUDE_TURN_LIMITS[key];
      const message = req.t!(integer ? 'preferences.invalidClaudeTurnLimitInteger' : 'preferences.invalidClaudeTurnLimit', { key, min, max });
      res.status(400).json({ error: { code: 'INVALID_CLAUDE_TURN_LIMIT', message } });
      return;
    }
  }
  // RU-13.1 v2 verify16 new-A: the other numeric settings — in their shared range, or null to
  // clear back to the default. Outside it the server would run on a clamped or default value
  // while the response, the other devices and the settings screen carried the stored one.
  for (const key of Object.keys(NUMERIC_PREFERENCE_RANGES) as NumericPreferenceKey[]) {
    if (key in patch && patch[key] !== null && !isValidNumericPreference(key, patch[key])) {
      res.status(400).json({ error: { code: 'INVALID_NUMERIC_PREFERENCE', message: numericPreferenceError(req, key) } });
      return;
    }
  }
  try {
    // Multi-device sync: the origin browser is identified by a socket-id header and excluded
    // from the broadcast so it doesn't get its own echo (it already applied the change).
    const rawSocketId = req.header('x-hammoc-socket-id');
    const originSocketId = rawSocketId && rawSocketId.trim() ? rawSocketId.trim() : undefined;
    const updated = await applyPreferencesPatch(patch as Partial<UserPreferences>, { originSocketId });
    const response = sanitizePreferencesResponse(updated);
    // The ignored keys are named only when there were some — otherwise the response is unchanged.
    res.json(ignoredKeys.length > 0 ? { ...response, ignoredKeys } : response);
  } catch {
    res.status(500).json({ error: { code: 'PREFERENCES_WRITE_ERROR', message: req.t!('preferences.writeError') } });
  }
});

export default router;
