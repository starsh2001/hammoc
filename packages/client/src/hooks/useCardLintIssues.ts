/**
 * Story 30.2 (Task 5.6): single-source-of-truth issue lookup for the lint marker.
 *
 * Each of the 5 harness panels (Skill / Mcp / Hook / Command / Agent) calls
 * this hook with its own (domain, cardName) and gets back the LintIssue list
 * to feed `<LintMarker />`. The lookup logic lives here so a future change
 * to issue identity (e.g. adding `cardScope` filtering, hook event bucketing)
 * only edits one file.
 */

import { issueMatchesCard, useHarnessLintStore } from '../stores/harnessLintStore';
import type { LintCardDomain, LintIssue } from '@hammoc/shared';

/**
 * `cardScope`: pass it for the domains whose cards are one per scope (agent /
 * command / hook) — a same-name card of another scope is another file whose
 * diagnostics are not this card's (RU-11.3 v2 #20). Skill and MCP cards merge
 * every scope's source under one name, so they omit it. `cardPluginKey`: a
 * plugin card's own plugin key — another plugin's same-name card has its own
 * diagnostics (RU-10.2.1 v2 #20).
 */
export function useCardLintIssues(
  domain: LintCardDomain,
  cardName: string,
  cardScope?: LintIssue['cardScope'],
  cardPluginKey?: string,
): LintIssue[] {
  // Subscribe only to the array reference — zustand re-renders the consumer
  // when `issues` is replaced. Running `.filter` *outside* the selector keeps
  // the new-array-per-render from being treated as state churn (which would
  // loop forever in React strict mode).
  const issues = useHarnessLintStore((s) => s.issues);
  return issues.filter((i) => issueMatchesCard(i, domain, cardName, cardScope, cardPluginKey));
}

/**
 * All lint issues for a given sub-section domain — used by the per-panel
 * `<LintIssueList />` rendered at the top of each panel (AC1.b). Same
 * subscribe-only-to-`issues` discipline as `useCardLintIssues` so a click on
 * a single row doesn't churn other panels.
 */
export function useDomainLintIssues(domain: LintCardDomain): LintIssue[] {
  const issues = useHarnessLintStore((s) => s.issues);
  return issues.filter((i) => i.cardDomain === domain);
}

/**
 * Default activation handler — scroll the card root into view. Each panel
 * passes a stable card-root ref via the second argument.
 *
 * Field-level focus (`location.kind === 'path'`) is left to the panel's own
 * expand/focus hook because the `path: ['mcpServers', name, 'command']` →
 * DOM ref mapping is panel-specific. The marker still surfaces the rule +
 * message in its tooltip so users see what's wrong without a click.
 */
export function activateCardScroll(
  cardEl: HTMLElement | null,
  options: { expand?: () => void } = {},
): void {
  options.expand?.();
  if (cardEl) {
    cardEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    // Brief flash so the user can locate the card after a long scroll.
    cardEl.classList.add('lint-marker-target-flash');
    setTimeout(() => cardEl.classList.remove('lint-marker-target-flash'), 1200);
  }
}
