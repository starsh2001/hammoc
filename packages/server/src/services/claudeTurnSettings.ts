/**
 * The Claude turn settings every turn resolves the same way (RU-14.3 v2 #2):
 * the model / effort chain and the advanced settings from the preferences.
 * One resolution for the chat-send funnel (handleChatSend — browser sends,
 * chain drains, spawned turns) and the script runner's resume leg, which
 * drives its engine directly and used to carry none of it — so a script's
 * second prompt on a session ran on the engine's default model and effort,
 * and a user who turned auto-compaction off still got it on runner turns.
 */
import { isValidClaudeTurnLimit, type ChatOptions, type ClaudeTurnLimitKey, type ThinkingEffort, type UserPreferences } from '@hammoc/shared';
import { clampEffortForModel, supportsAdaptiveThinking } from '../utils/effortUtils.js';
import { createLogger } from '../utils/logger.js';
import { preferencesService } from './preferencesService.js';
import { projectService } from './projectService.js';
import { sessionService } from './sessionService.js';
import { resolveLedgerHoldInactivityMs } from './streamHandler.js';

const log = createLogger('claudeTurnSettings');

/**
 * BS-46: a turn that names no Claude model / effort takes the conversation's
 * explicit pick, then the project override, then the global default — the
 * chain the chat client resolves for its own sends. A turn the server starts
 * on its own (a schedule, a runner prompt, a tool-pushed message, the limit
 * auto-resume) carries none and used to fall to the engine's own default,
 * ignoring the project (§13.3: the default model applies to every
 * model-unspecified send). Unreadable settings never fail the turn — it runs
 * on the engine default, as before.
 *
 * RU-01.2.1 v2 #58: the recorded pick is for turns that say nothing about an
 * axis. An axis the person SENT at "Default" (`atDefault`) skips it and follows
 * the default chain (project → global, else the engine default) — that send
 * also clears the record, so a turn the server opens afterwards follows the
 * chain too. Same rule as Codex (RU-08 #48).
 *
 * `modelFromRecord` says the model came from that recorded pick (verify54): a
 * turn running on it runs on a model picked for the conversation, which the
 * turn-start signal tells a screen set back to "Default".
 */
export async function resolveClaudeModelEffort(args: {
  projectSlug: string;
  sessionId?: string;
  workingDirectory: string;
  isResuming: boolean;
  model?: string;
  effort?: ThinkingEffort;
  atDefault?: { model?: boolean; effort?: boolean };
}): Promise<{ model?: string; effort?: ThinkingEffort; modelFromRecord: boolean }> {
  let model = args.model || undefined;
  let effort = args.effort;
  let modelFromRecord = false;
  if (!model || !effort) {
    try {
      const recorded =
        args.isResuming && args.sessionId
          ? await sessionService.getSessionIndexEntry(args.projectSlug, args.sessionId).catch(() => null)
          : null;
      const defaults = await projectService.getEffectiveClaudeDefaults(args.workingDirectory);
      if (!model && !args.atDefault?.model && recorded?.claudeModel) {
        model = recorded.claudeModel;
        modelFromRecord = true;
      }
      model ||= defaults.model;
      effort ??= (args.atDefault?.effort ? undefined : recorded?.claudeEffort) ?? defaults.effort;
    } catch (err) {
      log.warn(`Claude default model/effort not resolved for ${args.sessionId ?? 'a new session'}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { model, effort, modelFromRecord };
}

/** A stored turn limit, or undefined (the engine default) when it is outside the accepted
 * range — a value saved before the range was checked, or restored from a backup, would
 * otherwise reach the SDK with the opposite meaning (`maxTurns: 0` = no limit). */
function turnLimit(prefs: UserPreferences, key: ClaudeTurnLimitKey): number | undefined {
  const value = prefs[key];
  return isValidClaudeTurnLimit(key, value) ? value : undefined;
}

/** The Claude options a turn's model, effort and the preferences make. */
export function claudeTurnConfig(
  prefs: UserPreferences,
  isBmadProject: boolean,
  model: string | undefined,
  effort: ThinkingEffort | undefined,
) {
  const effectiveEffort = clampEffortForModel(effort ?? prefs.defaultEffort, model);
  // Opus 4.7+ flipped `thinking.display` default to 'omitted' — ThinkingBlock UI stays blank
  // unless we explicitly opt in. For adaptive-thinking models, forward an explicit `thinking`
  // config based on the user's showThinkingBlocks preference (Hammoc default: true).
  // Legacy models (Sonnet 4.5, Opus 4.5, Haiku, Sonnet 4) keep the `maxThinkingTokens` path
  // since they don't accept `thinking.type: 'adaptive'`.
  const adaptiveCapable = supportsAdaptiveThinking(model);
  const showThinkingBlocks = prefs.showThinkingBlocks ?? true;
  const thinking = adaptiveCapable
    ? { type: 'adaptive' as const, display: (showThinkingBlocks ? 'summarized' : 'omitted') as 'summarized' | 'omitted' }
    : undefined;
  const options = {
    model,
    customSystemPrompt: prefs.customSystemPrompt,
    displayName: prefs.displayName,
    isBmadProject,
    // maxThinkingTokens: legacy path; SDK docs say it takes precedence for backward-compat,
    // which conflicts with adaptive mode on Opus 4.7+ (rejects enabled+budget). Skip on
    // adaptive-capable models so the explicit `thinking` field governs.
    ...(!adaptiveCapable && { maxThinkingTokens: turnLimit(prefs, 'maxThinkingTokens') }),
    ...(thinking && { thinking }),
    maxTurns: turnLimit(prefs, 'maxTurns'),
    maxBudgetUsd: turnLimit(prefs, 'maxBudgetUsd'),
    effort: effectiveEffort,
    // Ledger-hold watchdog: how long the turn stays held for background work
    // with no sign of life (rolling window), clamped and resolved to ms here.
    backgroundWatchdogMs: resolveLedgerHoldInactivityMs(prefs.backgroundWatchdogMinutes),
    enableFileCheckpointing: prefs.enableChatCheckpointing ?? true,
  } satisfies Partial<ChatOptions>;
  return { effort: effectiveEffort, adaptiveCapable, thinking, options };
}

/**
 * Everything a Claude turn on an existing session needs from the settings —
 * the engine's auto-compaction switch and the turn's options — for a caller
 * that drives the engine itself (the script runner's resume leg).
 *
 * `modelPicked` (RU-01.2.1 v2 verify54, #58): the turn runs on a model picked
 * for the conversation — the instance's engine model or the recorded pick, not
 * the default chain. The leg carries it on its turn-start signal like the
 * chat-send funnel does, so a screen set back to "Default" does not take the
 * turn's reported model as Default's name.
 */
export async function resolveClaudeTurnSettings(args: {
  projectSlug: string;
  sessionId: string;
  workingDirectory: string;
  model?: string;
}): Promise<{ autoCompactEnabled: boolean; modelPicked: boolean; options: ReturnType<typeof claudeTurnConfig>['options'] }> {
  const prefs = await preferencesService.getEffectivePreferences();
  const isBmadProject = await projectService.checkBmadProject(args.workingDirectory);
  const { model, effort, modelFromRecord } = await resolveClaudeModelEffort({ ...args, isResuming: true });
  return {
    autoCompactEnabled: prefs.autoCompactEnabled ?? true,
    modelPicked: !!args.model || modelFromRecord,
    options: claudeTurnConfig(prefs, isBmadProject, model, effort).options,
  };
}
