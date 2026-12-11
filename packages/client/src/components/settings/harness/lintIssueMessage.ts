import type { TFunction } from 'i18next';
import type { LintIssue } from '@hammoc/shared';

/**
 * Builds a lint issue's message for the detail list and the card marker.
 *
 * The server sends the raw scope id (`project` / `user` / `local` / `plugin`) in
 * `messageI18nVars.scope`; no screen shows those ids, so the scope is swapped for the
 * card domain's badge word ("Global", "전역", "グローバル") before interpolation.
 */
export function lintIssueMessage(t: TFunction, issue: LintIssue, defaultValue: string): string {
  const vars: Record<string, unknown> = { ...(issue.messageI18nVars ?? {}) };
  if (typeof vars.scope === 'string') {
    vars.scope = t(`harness.${issue.cardDomain}.scopeBadge.${vars.scope}`, { defaultValue: vars.scope });
  }
  return t(issue.messageI18nKey, { ...vars, defaultValue });
}
