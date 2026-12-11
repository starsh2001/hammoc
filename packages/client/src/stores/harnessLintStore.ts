/**
 * Story 30.2 (Task 4.2): client store for the static harness lint.
 *
 * Single source of truth for the per-section count badges (skill / mcp /
 * hook / command / agent), the per-card inline markers, and the detail list
 * panel. Wires into the existing `harness:external-change` socket event with
 * a 300ms debounce so a single re-evaluation covers a burst of file writes
 * (the chokidar `awaitWriteFinish` 200ms + this debounce are the two layers
 * that gate redundant `evaluate()` calls).
 *
 * Self-write loop avoidance: the prefs toggle in `toggleRule()` goes through
 * `preferencesService.updatePreferences` — the same `pendingLocalWrites`
 * window the file watcher already honors (Story 30.1 AC2.c). No new
 * self-write guard is introduced.
 *
 * The watcher drops the workbench's own writes too, so a save made in a
 * workbench editor brings no event: the workbench calls `scheduleReload()`
 * when a card list changes after its load (RU-11.3 v2 #2).
 */

import { create } from 'zustand';
import {
  LINT_RULE_DEFAULTS,
  type HarnessExternalChangeEvent,
  type LintCardDomain,
  type LintIssue,
  type LintRuleId,
} from '@hammoc/shared';
import { ApiError } from '../services/api/client';
import { fetchLint } from '../services/api/harnessLintApi';
import { preferencesApi } from '../services/api/preferences';

/** ms — single re-evaluation absorbs a burst of file writes. */
const DEBOUNCE_MS = 300;

/**
 * File paths that, when changed, require a lint re-evaluation. Anything
 * outside this list is dropped — chat-session writes, prompt history, and the
 * other watcher-emitting paths must not retrigger lint.
 *
 * Keys are matched as **prefixes** against the watcher payload's `path`:
 * relative to the project's `.claude/` folder (POSIX), except the siblings the
 * watcher names itself — the project-root `.mcp.json` comes as `.mcp.json`
 * (RU-11.3 v2 #1). Example: `'skills/'` covers every `SKILL.md` write under
 * any skill directory.
 */
const LINT_INPUT_PREFIXES: readonly string[] = [
  // Skills — bundle files don't change lint inputs but SKILL.md frontmatter does.
  'skills/',
  // MCP — the project-root `.mcp.json` (and `.claude/.mcp.json`, same relative path).
  '.mcp.json',
  'mcp.disabled.json',
  // Hooks live inside settings.json / settings.local.json + the disabled-backup variants.
  'settings.json',
  'settings.local.json',
  'hooks.disabled.json',
  // Commands — every .md file under `commands/` (recursive).
  'commands/',
  // Agents — flat `.md` files under `agents/`.
  'agents/',
];

/** Discriminator paths emitted by the watcher's namespace trick (Story 30.1). */
const GITIGNORE_DISCRIMINATOR = '../.gitignore';

interface HarnessLintStoreState {
  issues: LintIssue[];
  rulePreferences: Record<LintRuleId, boolean>;
  isLoading: boolean;
  error: string | null;
  /** Tracked so the prefetch hook can detect slug switches. */
  lastProjectSlug?: string;
  /** Internal — the active debounce timer (or undefined when idle). */
  _debounceTimer?: ReturnType<typeof setTimeout>;

  load(projectSlug: string): Promise<void>;
  handleExternalChange(payload: HarnessExternalChangeEvent, projectSlug: string): void;
  /** Debounced `load()` of the project — one re-evaluation for a burst of changes. */
  scheduleReload(projectSlug: string): void;
  toggleRule(ruleId: LintRuleId, enabled: boolean): Promise<void>;
  /** Aggregate count of error/warn issues per card domain. */
  countsByDomain(): Record<LintCardDomain, { error: number; warn: number }>;
  /** Issues attached to a single card on a given domain (and scope, when the card has one). */
  issuesForCard(
    domain: LintCardDomain,
    cardName: string,
    cardScope?: LintIssue['cardScope'],
    cardPluginKey?: string,
  ): LintIssue[];
  reset(): void;
}

function emptyCounts(): Record<LintCardDomain, { error: number; warn: number }> {
  return {
    skill: { error: 0, warn: 0 },
    mcp: { error: 0, warn: 0 },
    hook: { error: 0, warn: 0 },
    command: { error: 0, warn: 0 },
    agent: { error: 0, warn: 0 },
  };
}

function isLintInputPath(path: string): boolean {
  if (path === GITIGNORE_DISCRIMINATOR) return false;
  for (const prefix of LINT_INPUT_PREFIXES) {
    if (path === prefix || path.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Whether a lint issue belongs to the card. `cardScope` is given for the
 * domains whose cards are one per scope (agent / command / hook) — a card of
 * the same name in another scope is another file (RU-11.3 v2 #20). For a
 * plugin card `cardPluginKey` must name the card's own plugin: several plugins
 * can each ship a card of the same name, and an issue of one plugin is not the
 * other's (RU-10.2.1 v2 #20).
 */
export function issueMatchesCard(
  issue: LintIssue,
  domain: LintCardDomain,
  cardName: string,
  cardScope?: LintIssue['cardScope'],
  cardPluginKey?: string,
): boolean {
  return issue.cardDomain === domain
    && issue.cardName === cardName
    && (cardScope === undefined || issue.cardScope === cardScope)
    && (cardScope !== 'plugin' || issue.pluginKey === cardPluginKey);
}

// Each lint read is numbered; only the latest one's answer lands — a slower
// answer for the project left behind, or for an older read, would put another
// project's diagnostics on screen (RU-11.3 v2 #11).
let loadSeq = 0;

// Rule toggles run one at a time — overlapping toggles each sent the snapshot
// they started from, so the later answer to land reverted the other
// (RU-11.3 v2 #12). Each request carries the map the server is known to hold
// plus its own rule, never the optimistic value of a toggle still queued: that
// value would be stored by this request and stay stored if its own request
// then failed and rolled the screen back (RU-11.3 v2 N-1).
let toggleChain: Promise<void> = Promise.resolve();
/** The rule map the server holds, as far as this client knows (null before the first read). */
let confirmedRules: Record<LintRuleId, boolean> | null = null;

export const useHarnessLintStore = create<HarnessLintStoreState>((set, get) => ({
  issues: [],
  rulePreferences: { ...LINT_RULE_DEFAULTS } as Record<LintRuleId, boolean>,
  isLoading: false,
  error: null,

  async load(projectSlug) {
    const seq = ++loadSeq;
    // A switch of project drops the other project's diagnostics at once.
    const switched = get().lastProjectSlug !== projectSlug;
    set({
      isLoading: true,
      error: null,
      lastProjectSlug: projectSlug,
      ...(switched ? { issues: [] } : {}),
    });
    try {
      const result = await fetchLint({ scope: 'project', projectSlug });
      if (seq !== loadSeq) return;
      confirmedRules = { ...result.rulePreferences };
      set({
        issues: result.issues,
        rulePreferences: result.rulePreferences,
        isLoading: false,
        error: null,
      });
    } catch (err) {
      if (seq !== loadSeq) return;
      const message =
        err instanceof ApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      set({ isLoading: false, error: message });
    }
  },

  handleExternalChange(payload, projectSlug) {
    if (payload.scope !== 'project' || payload.projectSlug !== projectSlug) return;
    if (!isLintInputPath(payload.path)) return;
    get().scheduleReload(projectSlug);
  },

  scheduleReload(projectSlug) {
    const prev = get()._debounceTimer;
    if (prev !== undefined) clearTimeout(prev);

    const timer = setTimeout(() => {
      set({ _debounceTimer: undefined });
      // A reload scheduled for a project the workbench has since left is dropped.
      if (get().lastProjectSlug !== projectSlug) return;
      void get().load(projectSlug);
    }, DEBOUNCE_MS);
    set({ _debounceTimer: timer });
  },

  async toggleRule(ruleId, enabled) {
    // Optimistic — the count badges and markers re-render immediately so the
    // toggle feels instant. Roll back on persistence failure.
    const before = get().rulePreferences[ruleId];
    set((s) => ({ rulePreferences: { ...s.rulePreferences, [ruleId]: enabled } }));
    const run = toggleChain.then(async () => {
      const base = confirmedRules ?? get().rulePreferences;
      const next = { ...base, [ruleId]: enabled };
      try {
        await preferencesApi.update({ harnessLintRules: next });
        confirmedRules = next;
      } catch (err) {
        // Only this rule goes back — to what the server holds — and only if no
        // later toggle moved it since.
        if (get().rulePreferences[ruleId] === enabled) {
          const stored = confirmedRules ? confirmedRules[ruleId] : before;
          set((s) => ({ rulePreferences: { ...s.rulePreferences, [ruleId]: stored } }));
        }
        throw err;
      }
    });
    toggleChain = run.catch(() => undefined);
    await run;
    const slug = get().lastProjectSlug;
    if (slug) await get().load(slug);
  },

  countsByDomain() {
    const counts = emptyCounts();
    for (const issue of get().issues) {
      const slot = counts[issue.cardDomain];
      if (issue.severity === 'error') slot.error += 1;
      else slot.warn += 1;
    }
    return counts;
  },

  issuesForCard(domain, cardName, cardScope, cardPluginKey) {
    return get().issues.filter((i) => issueMatchesCard(i, domain, cardName, cardScope, cardPluginKey));
  },

  reset() {
    loadSeq += 1;
    confirmedRules = null;
    const prev = get()._debounceTimer;
    if (prev !== undefined) clearTimeout(prev);
    set({
      issues: [],
      rulePreferences: { ...LINT_RULE_DEFAULTS } as Record<LintRuleId, boolean>,
      isLoading: false,
      error: null,
      lastProjectSlug: undefined,
      _debounceTimer: undefined,
    });
  },
}));

// Exposed for unit tests only — lets a fixture flush the debounce timer
// without sleeping.
export const __testing__ = { DEBOUNCE_MS, isLintInputPath };
