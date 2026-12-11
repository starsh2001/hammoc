/**
 * Story 30.7 (Task B.1): single source of truth for the
 * `SecretOnSharedDialog → Move to local / Replace with env-ref` action.
 *
 * The cross-panel dialog opened by `useSecretOnSharedDialogStore.open()`
 * delegates its first action click to this router. Two responsibilities:
 *
 *   1. `getActionLabelKey(domain)` — domain → i18n key matrix so the dialog
 *      can render the correct label without knowing the domain semantics
 *      (mcp/hook = `routeToLocal*`, command/agent = `replaceWithEnvRef*`).
 *
 *   2. `routeToLocal(...)` — domain → API call matrix. Pre-checks the
 *      project's share-scope for the would-be local file; if the file would
 *      still land as `shared` (because the project's `.gitignore` lacks the
 *      `*.local.*` pattern), surfaces a structured `gitignorePatternMissing`
 *      reason so the caller can open the gitignore-append guidance flow —
 *      unless the server says no pattern can help (git tracks the sibling, or
 *      a nested `!` rule re-includes it), which surfaces `siblingNotIgnorable`
 *      with that cause instead (RU-10.2.1 신규-A). A refusal the server gave a
 *      reason for (a coded 4xx) returns `serverRejected` with that code, status
 *      and details; only a `fetch` failure, an uncoded response or a 5xx returns
 *      `apiError` (RU-11.1.1 v2 verify21 new-A). Otherwise resolves `{ ok: true }`.
 *
 * The four-domain policy matrix is the Story 30.5 spike #3 result:
 *   - mcp     → this project's local scope in `~/.claude.json` (controller `{scope:'local'}`) —
 *               the engine's own local MCP place, private to this PC (RU-10.1.2 #7)
 *   - hook    → moved to `.claude/settings.local.json` (`{scope:'local'}`) — the original leaves
 *               the shared file (RU-11.3 v2 #5); a turned-off hook moves to this PC's local
 *               backup, and a new hook is created in the local file
 *   - command → `${ENV_REF}` substitution in body (`replace-secret-with-env-ref` route)
 *   - agent   → `${ENV_REF}` substitution in body (`replace-secret-with-env-ref` route)
 */

import { HARNESS_REQUIRED_LOCAL_PATTERN, type ShareScopeSharedReason } from '@hammoc/shared';
import { api, ApiError } from './api/client';
import { fetchShareScope } from './api/harnessShareScopeApi';
import { updateMcp } from './api/harnessMcpsApi';
import { useHarnessShareScopeStore } from '../stores/harnessShareScopeStore';

export type SecretOnSharedDomain = 'agent' | 'command' | 'hook' | 'mcp';

/**
 * Mapping is intentionally explicit (not derived) so the type-checker rejects
 * a partial update if a new domain ever lands.
 */
const ACTION_LABEL_KEYS: Record<SecretOnSharedDomain, string> = {
  mcp: 'harness.tools.secretOnShared.action.routeToLocalMcp',
  hook: 'harness.tools.secretOnShared.action.routeToLocalHook',
  command: 'harness.tools.secretOnShared.action.replaceWithEnvRefCommand',
  agent: 'harness.tools.secretOnShared.action.replaceWithEnvRefAgent',
};

export function getActionLabelKey(domain: SecretOnSharedDomain, ctx: { disabledByBackup?: boolean } = {}): string {
  // A turned-off hook moves to this PC's local backup, not `settings.local.json` (RU-11.3 v2 #22).
  if (domain === 'hook' && ctx.disabledByBackup) return 'harness.tools.secretOnShared.action.routeToLocalDisabledHook';
  return ACTION_LABEL_KEYS[domain];
}

/** The project file a hook or output style moves into. */
const LOCAL_SETTINGS_PATH = '.claude/settings.local.json';

export interface SecretDialogGuidance {
  /** i18n key of the dialog body — says where the action really puts the value. */
  bodyKey: string;
  /** Project file the action creates — named as a new file; null when none is made. */
  newFilePath: string | null;
}

/**
 * What the dialog tells the user the first action does, from where the save came
 * from and that card's state — the same destinations `routeToLocal` (and the output
 * style panel) writes to. Only a hook or output style lands in a project file, and
 * it is named new only when the server said it is not there yet (RU-11.3 v2 #22).
 */
export function describeSecretGuidance(
  origin: SecretOnSharedDomain | 'outputStyle',
  ctx: { disabledByBackup?: boolean; localSiblingExists?: boolean },
): SecretDialogGuidance {
  switch (origin) {
    case 'mcp':
      return { bodyKey: 'harness.tools.secretOnShared.bodyMcp', newFilePath: null };
    case 'command':
    case 'agent':
      return { bodyKey: 'harness.tools.secretOnShared.bodyEnvRef', newFilePath: null };
    case 'hook':
      if (ctx.disabledByBackup) return { bodyKey: 'harness.tools.secretOnShared.bodyDisabledHook', newFilePath: null };
      break;
    case 'outputStyle':
      break;
  }
  return {
    bodyKey: 'harness.tools.secretOnShared.body',
    newFilePath: ctx.localSiblingExists === false ? LOCAL_SETTINGS_PATH : null,
  };
}

/**
 * The pattern the project's `.gitignore` must contain so the sibling save is `local` — the
 * shared constant the server's MCP tool appends too (Story 61.10).
 */
export const REQUIRED_LOCAL_PATTERN = HARNESS_REQUIRED_LOCAL_PATTERN;

/**
 * Project-relative path of the would-be local sibling. For command/agent the
 * env-ref substitution writes back to the same file, and an MCP server goes to
 * the engine's `~/.claude.json` — outside the project, never shared (RU-10.1.2 #7)
 * — so there's nothing to pre-check.
 */
export function deriveSiblingRelativePath(
  domain: SecretOnSharedDomain,
  ctx: { hookEvent?: string; commandRelativePath?: string; agentName?: string; disabledByBackup?: boolean },
): string | null {
  // A turned-off hook goes to this PC's local backup, outside the project.
  if (domain === 'hook') return ctx.disabledByBackup ? null : LOCAL_SETTINGS_PATH;
  return null;
}

export interface RouteToLocalInput {
  domain: SecretOnSharedDomain;
  projectSlug: string;
  /** mcp: server name; hook: existing event name; command: relative .md path; agent: name. */
  card: {
    name?: string;
    relativePath?: string;
    hookEvent?: string;
    /** hook: the edited card's scope — a card already in the local file is saved where it is. */
    hookScope?: 'project' | 'local';
    /** hook: the edited card's position — a form save keeps that hook's fields outside the form. */
    hookGroupIndex?: number;
    hookIndex?: number;
    disabledByBackup?: boolean;
    matcher?: string;
    expectedMtime?: string;
    /** hook / command / agent: the card file's content version as read (RU-15.1 v2 #3) — sent beside `expectedMtime`. */
    expectedVersion?: string;
  };
  /** Original payload the panel was trying to save (hook: `hookConfig` from the form, or `hookRaw` from the raw editor). */
  payload: {
    mcpConfig?: unknown;
    hookConfig?: unknown;
    hookRaw?: string;
    /**
     * command / agent: the save the share-scope guard refused (`raw` alone, or
     * frontmatter and/or body) — substituted instead of the file on disk, which
     * holds neither that edit nor its secret (RU-11.3 v2 #3).
     */
    edit?: {
      frontmatter?: unknown;
      toolsState?: string;
      body?: string;
      raw?: string;
    };
  };
}

export type RouteToLocalResult =
  | { ok: true }
  | { ok: false; reason: 'gitignorePatternMissing'; siblingRelativePath: string }
  /**
   * The sibling stays shared whatever pattern `.gitignore` gets (git tracks it,
   * or a nested `!` rule re-includes it) — offering the pattern would loop.
   */
  | { ok: false; reason: 'siblingNotIgnorable'; siblingRelativePath: string; cause: ShareScopeSharedReason }
  /** The request never got a reasoned answer: `fetch` failed, the response had no code, or a 5xx. */
  | { ok: false; reason: 'apiError'; message: string }
  /**
   * The server refused with a reason (a coded 4xx) — e.g. a secret the substitution could
   * not replace, the card changed on disk, or an invalid request. Not a communication
   * failure, so a retry meets the same answer (RU-11.1.1 v2 verify21 new-A).
   */
  | { ok: false; reason: 'serverRejected'; status: number; code: string; message: string; details?: unknown }
  /** hook: the edited card's file changed since the editor read it — nothing was written. */
  | { ok: false; reason: 'stale' };

/**
 * Pre-checks share-scope when applicable, then dispatches to the correct
 * domain endpoint. Throws nothing — surface a structured reason so the
 * caller's UI can branch.
 */
export async function routeToLocal(input: RouteToLocalInput): Promise<RouteToLocalResult> {
  const sibling = deriveSiblingRelativePath(input.domain, input.card);

  // Pre-flight gitignore check only applies to hook sibling saves.
  // Command/agent rewrite the same file (no sibling) and an MCP server goes to
  // `~/.claude.json`, so `.gitignore` is irrelevant there — the existing
  // share-scope verdict on the original file already drove the dialog open.
  if (sibling !== null) {
    try {
      const scope = await fetchShareScope(input.projectSlug, [sibling]);
      if (scope.cards[sibling] === 'shared') {
        const cause = scope.sharedReasons?.[sibling];
        return cause
          ? { ok: false, reason: 'siblingNotIgnorable', siblingRelativePath: sibling, cause }
          : { ok: false, reason: 'gitignorePatternMissing', siblingRelativePath: sibling };
      }
    } catch (err) {
      // Share-scope read failed (network etc.) — treat as apiError. The
      // sibling save itself would also fail; surfacing the same reason keeps
      // the toast wording stable.
      return { ok: false, reason: 'apiError', message: extractMessage(err) };
    }
  }

  try {
    switch (input.domain) {
      case 'mcp': {
        if (!input.card.name) throw new Error('mcp routeToLocal requires card.name');
        await updateMcp(
          input.card.name,
          { scope: 'project', projectSlug: input.projectSlug },
          {
            // Sibling-save passes `config` via the `{scope:'local'}` body
            // branch — see `harnessMcpController.update`.
            config: input.payload.mcpConfig as never,
            scope: 'local' as never,
          } as never,
        );
        return { ok: true };
      }
      case 'hook': {
        if (!input.card.hookEvent) throw new Error('hook routeToLocal requires card.hookEvent');
        if (input.card.hookGroupIndex === undefined || input.card.hookIndex === undefined) {
          // A new hook (no card): created in the local file — there is no original to move.
          await api.post('/harness/hooks', {
            scope: 'local',
            projectSlug: input.projectSlug,
            event: input.card.hookEvent,
            ...(input.payload.hookRaw !== undefined
              ? { raw: input.payload.hookRaw }
              : { config: input.payload.hookConfig, ...(input.card.matcher ? { matcher: input.card.matcher } : {}) }),
          });
          return { ok: true };
        }
        // Hooks route through a direct PUT to the controller's `{scope:'local'}`
        // body branch — the existing harness API client only exposes the
        // narrow `updateHook` signature, so we hit the endpoint by hand here.
        // The path names the original card: a shared one is moved — saved to
        // the local file and removed from the shared one (RU-11.3 v2 #5) — so
        // both a form and a raw save carry the card file's generation, which
        // keeps the removal off a hook that moved into that slot. A form save
        // keeps the card's fields outside the form; a raw save sends the
        // typed JSON as is.
        const query = new URLSearchParams({ scope: input.card.hookScope ?? 'project', projectSlug: input.projectSlug });
        if (input.card.disabledByBackup) query.set('disabledByBackup', 'true');
        const generation = {
          expectedMtime: input.card.expectedMtime,
          ...(input.card.expectedVersion !== undefined ? { expectedVersion: input.card.expectedVersion } : {}),
        };
        await api.put(
          `/harness/hooks/${encodeURIComponent(input.card.hookEvent)}/${input.card.hookGroupIndex}/${input.card.hookIndex}?${query.toString()}`,
          input.payload.hookRaw !== undefined
            ? { raw: input.payload.hookRaw, ...generation, scope: 'local' }
            : { config: input.payload.hookConfig, matcher: input.card.matcher, ...generation, scope: 'local' },
        );
        return { ok: true };
      }
      case 'command': {
        if (!input.card.relativePath) {
          throw new Error('command routeToLocal requires card.relativePath');
        }
        await api.post('/harness/commands/replace-secret-with-env-ref', {
          scope: 'project',
          projectSlug: input.projectSlug,
          relativePath: input.card.relativePath,
          expectedMtime: input.card.expectedMtime,
          // RU-15.1 v2 #3: the content version beside the mtime (same-mtime external writes).
          ...(input.card.expectedVersion !== undefined ? { expectedVersion: input.card.expectedVersion } : {}),
          ...(input.payload.edit ? { edit: input.payload.edit } : {}),
        });
        return { ok: true };
      }
      case 'agent': {
        if (!input.card.name) throw new Error('agent routeToLocal requires card.name');
        await api.post('/harness/agents/replace-secret-with-env-ref', {
          scope: 'project',
          projectSlug: input.projectSlug,
          name: input.card.name,
          expectedMtime: input.card.expectedMtime,
          ...(input.card.expectedVersion !== undefined ? { expectedVersion: input.card.expectedVersion } : {}),
          ...(input.payload.edit ? { edit: input.payload.edit } : {}),
        });
        return { ok: true };
      }
      default: {
        const _exhaustive: never = input.domain;
        return _exhaustive;
      }
    }
  } catch (err) {
    // The server may surface HARNESS_SECRET_ON_SHARED if the sibling is
    // still shared (because the share-scope pre-check raced with a
    // `.gitignore` edit). Reuse the gitignore guidance flow in that case
    // so the user sees a consistent narrative.
    if (err instanceof ApiError && err.code === 'HARNESS_SECRET_ON_SHARED' && sibling !== null) {
      return { ok: false, reason: 'gitignorePatternMissing', siblingRelativePath: sibling };
    }
    if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE' && input.domain === 'hook') {
      return { ok: false, reason: 'stale' };
    }
    if (isServerRefusal(err)) {
      return {
        ok: false,
        reason: 'serverRejected',
        status: err.status,
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      };
    }
    return { ok: false, reason: 'apiError', message: extractMessage(err) };
  }
}

/**
 * A refusal the server gave a reason for: the API client sets a code only from the
 * server's own error body (an HTML proxy page or a dropped connection has none), and
 * a 5xx is the server failing, not refusing.
 */
function isServerRefusal(err: unknown): err is ApiError {
  return err instanceof ApiError && err.code !== 'UNKNOWN_ERROR' && err.status >= 400 && err.status < 500;
}

/** i18n key + params telling the user why the sibling stays shared and what to change in git. */
export function describeSiblingNotIgnorable(
  siblingRelativePath: string,
  cause: ShareScopeSharedReason,
): { key: string; params: Record<string, string | number> } {
  return cause.kind === 'tracked'
    ? {
        key: 'harness.tools.shareBadge.siblingNotIgnorable.tracked',
        params: { sibling: siblingRelativePath },
      }
    : {
        key: 'harness.tools.shareBadge.siblingNotIgnorable.negated',
        params: { sibling: siblingRelativePath, source: cause.source, line: cause.line, pattern: cause.pattern },
      };
}

/**
 * What a command / agent editor shows when the env-ref substitution was not written —
 * the server's reason when it gave one, the communication-error sentence only when it
 * did not (RU-11.1.1 v2 verify21 new-A). A changed file is not here: the editor sends
 * that to its stale banner, as for a refused plain save.
 */
export function describeEnvRefFailure(
  result: Exclude<RouteToLocalResult, { ok: true }>,
): { key: string; params?: Record<string, string | number> } | { text: string } {
  if (result.reason !== 'serverRejected') return { key: 'harness.tools.secretOnShared.routing.apiErrorToast' };
  if (result.code === 'HARNESS_SECRET_ON_SHARED') {
    // The server's own sentence ("move it to a *.local.* sibling") is the hook / MCP
    // advice; a command or agent keeps the file, so it names what is left to fix by hand.
    const lines = (result.details as { lines?: unknown } | undefined)?.lines;
    const located = Array.isArray(lines) ? lines.filter((n): n is number => typeof n === 'number') : [];
    return located.length > 0
      ? { key: 'harness.tools.secretOnShared.routing.secretRemains', params: { lines: located.join(', ') } }
      : { key: 'harness.tools.secretOnShared.routing.secretRemainsUnlocated' };
  }
  return { text: result.message };
}

function extractMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * Story 30.7 (Task D.3): client-side wrapper for the `.gitignore` append
 * endpoint. Append-only; idempotent on the server side (the server skips
 * when the pattern is already present).
 *
 * The server notes the `.gitignore` write as its own, so the watcher sends no
 * `../.gitignore` event — the share-scope verdicts are re-read here instead,
 * or the badges keep the verdicts from before the pattern (RU-11.3 v2 #14).
 */
export async function appendGitignorePattern(
  projectSlug: string,
  pattern: string,
): Promise<{ success: true; appended: boolean }> {
  const result = await api.post<{ success: true; appended: boolean }>(
    `/harness/share-scope/${encodeURIComponent(projectSlug)}/append-gitignore`,
    { pattern },
  );
  if (result.appended) {
    // A failed re-read leaves the verdicts as they were — the append itself succeeded.
    void useHarnessShareScopeStore.getState().reloadAll(projectSlug).catch(() => undefined);
  }
  return result;
}
