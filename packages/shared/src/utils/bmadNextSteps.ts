/**
 * Story 61.13: the BMad dashboard's next-step judgment, shared by the overview screen
 * (NextStepRecommender via the client's bmadRecommendations layer, DocumentStatusCard) and the
 * Hammoc methodology tools — one phase judgment, one recommendation list, one document table,
 * so the screen and the tools never recommend different steps or build different prompts.
 *
 * Pure: the input is the bmad-status payload. Wording is NOT produced here — titles,
 * descriptions and phase labels come back as `common` namespace i18n keys (+ params) that the
 * client translates; text the screen never translated (a story label, `Story N`) comes back
 * verbatim.
 *
 * Workflow phases:
 *  1. pre-prd          — PRD does not exist yet; offer supplementary docs + PRD creation
 *  2. pre-architecture — PRD exists but Architecture does not; offer arch + optional FE docs
 *  3. implementation   — both gates (PRD + Architecture) exist; story-level cycle
 *  4. completed        — every planned story is Done
 */

import type {
  BmadDocuments,
  BmadStatusResponse,
  BmadStoryStatus,
  BmadSupplementaryDoc,
  DirEntry,
} from '../types/bmadStatus.js';
import { statusMatches } from './statusMatch.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type BmadPhase = 'pre-prd' | 'pre-architecture' | 'implementation' | 'completed';
export type BmadActionVariant = 'primary' | 'secondary';

/** `common` namespace key of each phase label. */
export const BMAD_PHASE_LABEL_KEYS: Record<BmadPhase, string> = {
  'pre-prd': 'phase.prePrd',
  'pre-architecture': 'phase.preArchitecture',
  implementation: 'phase.implementation',
  completed: 'phase.completed',
};

export interface BmadRecommendation {
  /** Stable per phase (React key, and the dashboard action id's first half). */
  id: string;
  /** `common` namespace key of the button title. */
  titleKey: string;
  /** `common` namespace key of the one-liner — absent when `descriptionText` carries it. */
  descriptionKey?: string;
  descriptionParams?: Record<string, string>;
  /** Untranslated one-liner (a story label, `Story N`). */
  descriptionText?: string;
  /** Agent to activate before the task (legacy, non-snippet actions only — no recommendation sets it today). */
  agentCommand?: string;
  /** %snippet reference (includes agent) or raw command (requires agentCommand) */
  taskCommand: string;
  variant: BmadActionVariant;
  /** Key used by the UI component to pick a lucide icon */
  iconKey: string;
  /** Related story file name (implementation phase only) */
  storyFile?: string;
}

/**
 * A story whose status is non-terminal but not a recognized workflow status
 * (e.g. "Deferred", "Blocked", "On Hold"). Such a story would otherwise wedge
 * the implementation phase — it is neither Done (so the project is not
 * "completed") nor actionable (so no per-story recommendation is generated),
 * and it suppresses the "create next story" fallback. We surface it separately
 * so the UI can explain *why* the workflow paused, and the recommender skips
 * past it to keep suggesting the next real step.
 */
export interface BmadBlockedStory {
  /** Story number extracted from the file name (e.g. "5.8") */
  storyNum: string;
  /** Story file name */
  file: string;
  /** Story title if it could be parsed from the header */
  title?: string;
  /** The raw, unrecognized status string — this *is* the reason it is skipped */
  status: string;
}

export interface BmadNextStepsResult {
  phase: BmadPhase;
  recommendations: BmadRecommendation[];
  /** Non-terminal stories in an unrecognized status (see {@link BmadBlockedStory}). */
  blockedStories: BmadBlockedStory[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function findSupp(supplementary: BmadSupplementaryDoc[], key: string): BmadSupplementaryDoc | undefined {
  return supplementary.find((d) => d.key === key);
}

function suppExists(supplementary: BmadSupplementaryDoc[], key: string): boolean {
  return findSupp(supplementary, key)?.exists ?? false;
}

/** Collect all stories across all epics */
function allStories(data: BmadStatusResponse): BmadStoryStatus[] {
  return data.epics.flatMap((e) => e.stories);
}

/** Find the first story matching a status (or any of multiple statuses) */
function firstStoryByStatus(data: BmadStatusResponse, ...statuses: string[]): BmadStoryStatus | undefined {
  for (const epic of data.epics) {
    const found = epic.stories.find((s) => statuses.some((st) => statusMatches(s.status, st)));
    if (found) return found;
  }
  return undefined;
}

/**
 * Recognized non-terminal workflow statuses the recommender knows how to act on.
 * Anything outside this set (and not Done) is treated as "blocked/unrecognized".
 */
const ACTIONABLE_STATUSES = [
  'Review', 'Ready for Review', 'Ready for Done',
  'In Progress', 'InProgress',
  'Approved',
  'Draft',
];

/** True when the status maps to a known actionable workflow step. */
function isActionableStatus(status: string | null | undefined): boolean {
  return ACTIONABLE_STATUSES.some((st) => statusMatches(status, st));
}

/** Statuses at which the QA gate decides the next step. */
const REVIEW_STATUSES = ['Review', 'Ready for Review', 'Ready for Done'];

/** The QA gate decisions a step is routed by (the qa-gate template vocabulary). */
const GATE_DECISIONS = ['PASS', 'CONCERNS', 'FAIL', 'WAIVED'];

/**
 * A review-stage story whose gate carries a value outside the vocabulary — no
 * step is routed by it, so it waits on a person to fix the gate (the %bmad-auto
 * runtime stops on the same story with "unrecognized gate value").
 */
function hasUnroutableGate(s: BmadStoryStatus): boolean {
  return (
    s.gateResult !== undefined &&
    !GATE_DECISIONS.includes(s.gateResult) &&
    REVIEW_STATUSES.some((rs) => statusMatches(s.status, rs))
  );
}

/**
 * A story is "blocked" when its status is neither Done (terminal) nor any
 * recognized actionable status — e.g. a non-standard "Deferred" / "On Hold" —
 * or when its gate routes no step (see {@link hasUnroutableGate}).
 * These are skipped by the recommender and surfaced as a reason card.
 */
function isBlockedStory(s: BmadStoryStatus): boolean {
  return (!statusMatches(s.status, 'Done') && !isActionableStatus(s.status)) || hasUnroutableGate(s);
}

/** Collect all blocked stories across epics (see {@link BmadBlockedStory}). */
function findBlockedStories(data: BmadStatusResponse): BmadBlockedStory[] {
  return allStories(data)
    .filter(isBlockedStory)
    .map((s) => ({
      storyNum: bmadStoryNum(s.file),
      file: s.file,
      ...(s.title && { title: s.title }),
      status: hasUnroutableGate(s) ? `${s.status} (gate: ${s.gateResult})` : s.status,
    }));
}

/**
 * Extract the story id from its file name — "1.1" / "28.0.5" for a numbered
 * story ("1.1.story.md", "28.0.5.story.md"), "BS-42" for a standalone backlog
 * story ("BS-42.example.md"): the ids the board and the gates use.
 */
export function bmadStoryNum(file: string): string {
  return file.match(/^(\d+\.\d+(?:\.\d+)?|BS-\d+)/)?.[1] ?? file;
}

/** The story label the dashboard shows: `N. Title`, else the file name. */
function storyLabel(story: BmadStoryStatus): string {
  return story.title ? `${bmadStoryNum(story.file)}. ${story.title}` : story.file;
}

/**
 * True when some epic's PRD lists more stories than have been drafted — judged
 * per epic like the %bmad-auto runtime's draft pick, so an epic with extra
 * unplanned stories cannot mask another epic's missing one.
 */
export function bmadHasUndraftedPlannedStory(data: BmadStatusResponse): boolean {
  if (data.epics.some((e) => e.plannedStoryIds !== undefined)) return firstUndraftedPlannedId(data) !== undefined;
  return data.epics.some((e) => e.plannedStories !== undefined && e.stories.length < e.plannedStories);
}

/** Dotted story ids in numeric order (`1.2` < `1.10`, `1.1` < `1.1.1` < `1.2`). */
function compareStoryIds(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? -1) - (pb[i] ?? -1);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * The %bmad-auto runtime's draft pick: per planned epic in order, the first
 * planned id with no story file — compared by id, so an inserted story (1.1.1)
 * cannot fill a planned slot and a gap (1.2 missing beside 1.3) is named.
 */
function firstUndraftedPlannedId(data: BmadStatusResponse): string | undefined {
  const existing = new Set(allStories(data).map((s) => bmadStoryNum(s.file)));
  for (const epic of data.epics) {
    const next = (epic.plannedStoryIds ?? []).filter((id) => !existing.has(id)).sort(compareStoryIds)[0];
    if (next) return next;
  }
  return undefined;
}

/** Compute the next story number to draft based on existing stories */
export function bmadNextStoryNum(data: BmadStatusResponse): string {
  const planned = firstUndraftedPlannedId(data);
  if (planned) return planned;

  const stories = allStories(data);
  if (stories.length === 0) {
    // No stories yet — first epic's first story
    const firstEpic = data.epics[0];
    return firstEpic ? `${firstEpic.number}.1` : '1.1';
  }

  // Check for epics with gaps (plannedStories > actual stories) first.
  // An earlier epic with unfilled planned slots takes priority over the latest epic.
  for (const epic of data.epics) {
    const epicNum = typeof epic.number === 'number' ? epic.number : parseInt(String(epic.number), 10);
    if (isNaN(epicNum)) continue;
    if (epic.plannedStories && epic.stories.length < epic.plannedStories) {
      // Find the highest existing story number in this epic
      let maxInEpic = 0;
      for (const s of epic.stories) {
        const m = s.file.match(/^(\d+)\.(\d+)/);
        if (m) maxInEpic = Math.max(maxInEpic, parseInt(m[2], 10));
      }
      return `${epicNum}.${maxInEpic + 1}`;
    }
  }

  // No gaps found — find the highest story number and increment
  let maxEpic = 0;
  let maxStory = 0;
  for (const s of stories) {
    const m = s.file.match(/^(\d+)\.(\d+)/);
    if (m) {
      const e = parseInt(m[1], 10);
      const n = parseInt(m[2], 10);
      if (e > maxEpic || (e === maxEpic && n > maxStory)) {
        maxEpic = e;
        maxStory = n;
      }
    }
  }

  // Check if the current epic's planned stories are exhausted
  const currentEpic = data.epics.find((ep) => ep.number === maxEpic);
  if (currentEpic) {
    const currentEpicStoryCount = currentEpic.stories.length;
    const planned = currentEpic.plannedStories ?? currentEpicStoryCount;
    if (currentEpicStoryCount >= planned) {
      // Current epic is full — find the next epic
      const numericEpics = data.epics
        .map((ep) => (typeof ep.number === 'number' ? ep.number : parseInt(String(ep.number), 10)))
        .filter((n) => !isNaN(n) && n > maxEpic)
        .sort((a, b) => a - b);
      if (numericEpics.length > 0) {
        return `${numericEpics[0]}.1`;
      }
    }
  }

  return `${maxEpic}.${maxStory + 1}`;
}

// ---------------------------------------------------------------------------
// Phase detection
// ---------------------------------------------------------------------------

export function detectBmadPhase(data: BmadStatusResponse): BmadPhase {
  if (!data.documents.prd.exists) return 'pre-prd';
  if (!data.documents.architecture.exists) return 'pre-architecture';

  // Check if all planned work is complete
  const stories = allStories(data);
  const nonDoneStories = stories.filter((s) => !statusMatches(s.status, 'Done'));
  if (stories.length > 0 && nonDoneStories.length === 0 && !bmadHasUndraftedPlannedStory(data)) {
    return 'completed';
  }

  return 'implementation';
}

// ---------------------------------------------------------------------------
// Phase-specific recommendation builders
// ---------------------------------------------------------------------------

function buildPrePrdRecommendations(data: BmadStatusResponse): BmadRecommendation[] {
  const supp = data.documents.supplementary;
  const recs: BmadRecommendation[] = [];

  const hasBrainstorming = suppExists(supp, 'brainstorming');
  const hasBrief = suppExists(supp, 'brief');

  // PRD is promoted to primary only after project brief exists
  const prdVariant: BmadActionVariant = hasBrief ? 'primary' : 'secondary';

  // Brainstorming is only suggested when no Brief exists yet — once a Brief is
  // present, the discovery phase is considered done (or intentionally skipped).
  if (!hasBrainstorming && !hasBrief) {
    recs.push({
      id: 'brainstorming',
      titleKey: 'rec.brainstorming',
      descriptionKey: 'rec.brainstormingDesc',
      taskCommand: '%brainstorm',
      variant: 'primary',
      iconKey: 'lightbulb',
    });
  }

  if (!hasBrief) {
    recs.push({
      id: 'brief',
      titleKey: 'rec.projectBrief',
      descriptionKey: 'rec.projectBriefDesc',
      taskCommand: '%create-project-brief',
      variant: 'primary',
      iconKey: 'clipboard',
    });
  }

  // PRD creation (gate document)
  recs.push({
    id: 'create-prd',
    titleKey: 'rec.createPrd',
    descriptionKey: 'rec.createPrdDesc',
    taskCommand: '%create-prd',
    variant: prdVariant,
    iconKey: 'file-text',
  });

  // Secondary: other optional supplementary docs
  if (!suppExists(supp, 'market-research')) {
    recs.push({
      id: 'market-research',
      titleKey: 'rec.marketResearch',
      descriptionKey: 'rec.marketResearchDesc',
      taskCommand: '%market-research',
      variant: 'secondary',
      iconKey: 'search',
    });
  }

  if (!suppExists(supp, 'competitor-analysis')) {
    recs.push({
      id: 'competitor-analysis',
      titleKey: 'rec.competitorAnalysis',
      descriptionKey: 'rec.competitorAnalysisDesc',
      taskCommand: '%competitor-analysis',
      variant: 'secondary',
      iconKey: 'users',
    });
  }

  return recs;
}

function buildPreArchitectureRecommendations(data: BmadStatusResponse): BmadRecommendation[] {
  const supp = data.documents.supplementary;
  const recs: BmadRecommendation[] = [];

  const hasFESpec = suppExists(supp, 'front-end-spec');

  // Primary: Backend architecture (always available)
  recs.push({
    id: 'create-backend-arch',
    titleKey: 'rec.backendArch',
    descriptionKey: 'rec.backendArchDesc',
    taskCommand: '%create-backend-arch',
    variant: 'primary',
    iconKey: 'blocks',
  });

  // Frontend architecture (only when FE spec exists)
  if (hasFESpec) {
    recs.push({
      id: 'create-frontend-arch',
      titleKey: 'rec.feArch',
      descriptionKey: 'rec.feArchDesc',
      taskCommand: '%create-frontend-arch',
      variant: 'primary',
      iconKey: 'layout',
    });
  }

  // Full-stack architecture (always available)
  recs.push({
    id: 'create-fullstack-arch',
    titleKey: 'rec.fullstackArch',
    descriptionKey: 'rec.fullstackArchDesc',
    taskCommand: '%create-fullstack-arch',
    variant: 'primary',
    iconKey: 'blocks',
  });

  // Secondary: FE spec (if not exists)
  if (!hasFESpec) {
    recs.push({
      id: 'fe-spec',
      titleKey: 'rec.feSpec',
      descriptionKey: 'rec.feSpecDesc',
      taskCommand: '%create-frontend-spec',
      variant: 'secondary',
      iconKey: 'palette',
    });
  }

  return recs;
}

/**
 * Find the first review-status story matching specific gate results.
 */
function firstReviewStoryByGate(
  data: BmadStatusResponse,
  options: { gates: (string | undefined)[] },
): BmadStoryStatus | undefined {
  for (const epic of data.epics) {
    const found = epic.stories.find((s) => {
      if (!REVIEW_STATUSES.some((rs) => statusMatches(s.status, rs))) return false;
      if (!options.gates.includes(s.gateResult)) return false;
      return true;
    });
    if (found) return found;
  }
  return undefined;
}

function buildImplementationRecommendations(data: BmadStatusResponse): BmadRecommendation[] {
  const recs: BmadRecommendation[] = [];

  // Discover stories at each workflow stage.
  // A FAIL/CONCERNS gate has two possible next steps (Dev applies fixes, or QA
  // re-reviews after fixes). BMad keeps Status and the gate value identical in
  // both cases, so we don't guess — Priority 2 emits both actions.
  const qaDoneStory = firstReviewStoryByGate(data, { gates: ['PASS', 'WAIVED'] });
  const qaGatedStory = firstReviewStoryByGate(data, { gates: ['FAIL', 'CONCERNS'] });
  const reviewStory = firstReviewStoryByGate(data, { gates: [undefined] });
  const inProgressStory = firstStoryByStatus(data, 'In Progress', 'InProgress');
  const approvedStory = firstStoryByStatus(data, 'Approved');
  const draftStory = firstStoryByStatus(data, 'Draft');

  const stories = allStories(data);
  const nonDoneStories = stories.filter((s) => !statusMatches(s.status, 'Done'));

  // Recommendations follow reverse workflow order (finish what's closest to done first)

  // Priority 1: QA passed/waived — mark Done
  if (qaDoneStory) {
    const num = bmadStoryNum(qaDoneStory.file);
    const label = storyLabel(qaDoneStory);

    recs.push({
      id: 'commit-and-mark-done',
      titleKey: 'rec.commitAndMarkDone',
      descriptionText: label,
      taskCommand: `%commit-and-done ${num}`,
      variant: 'primary',
      iconKey: 'git-commit',
      storyFile: qaDoneStory.file,
    });
    recs.push({
      id: 'mark-done',
      titleKey: 'rec.markDone',
      descriptionKey: 'rec.markDoneDesc',
      taskCommand: `%mark-done ${num}`,
      variant: 'secondary',
      iconKey: 'check-circle',
      storyFile: qaDoneStory.file,
    });
    recs.push({
      id: 'request-qa-review',
      titleKey: 'rec.requestQAReview',
      descriptionText: label,
      taskCommand: `%qa-review ${num}`,
      variant: 'secondary',
      iconKey: 'rotate-ccw',
      storyFile: qaDoneStory.file,
    });
  }

  // Priority 2: QA gate is FAIL/CONCERNS. The next step depends on the story's
  // qa-fix marker for THIS gate (gateFixState, matched server-side):
  //  - 'applied' (Dev addressed this gate)   → request QA re-review (only)
  //  - 'needed'  (QA flagged, not addressed)  → apply QA fixes (only)
  //  - undefined (no marker: legacy story or external project) → show BOTH and
  //    let the user pick, since we can't tell whether fixes were applied.
  if (qaGatedStory) {
    const num = bmadStoryNum(qaGatedStory.file);
    const label = storyLabel(qaGatedStory);
    const hasPrior = recs.length > 0;
    const state = qaGatedStory.gateFixState;

    const applyFixesRec: BmadRecommendation = {
      id: 'review-apply-fixes',
      titleKey: 'rec.applyQaFixes',
      descriptionText: label,
      taskCommand: `%apply-qa-fixes ${num}`,
      variant: hasPrior ? 'secondary' : 'primary',
      iconKey: 'wrench',
      storyFile: qaGatedStory.file,
    };
    const reReviewRec: BmadRecommendation = {
      id: 'review-fixed',
      titleKey: 'rec.qaReview',
      descriptionKey: 'rec.qaReviewDesc',
      descriptionParams: { label },
      taskCommand: `%qa-review ${num}`,
      variant: hasPrior ? 'secondary' : 'primary',
      iconKey: 'check-circle',
      storyFile: qaGatedStory.file,
    };

    if (state === 'applied') {
      recs.push(reReviewRec);
    } else if (state === 'needed') {
      recs.push(applyFixesRec);
    } else {
      // No marker for the current gate → offer both; apply-fixes leads.
      recs.push(applyFixesRec);
      recs.push({ ...reReviewRec, variant: 'secondary' });
    }
  }

  // Priority 4: Ready for Review (no gate) — request QA
  if (reviewStory) {
    const num = bmadStoryNum(reviewStory.file);
    const label = storyLabel(reviewStory);
    const hasPrior = recs.length > 0;

    recs.push({
      id: 'review-story',
      titleKey: 'rec.qaReview',
      descriptionKey: 'rec.qaReviewDesc',
      descriptionParams: { label },
      taskCommand: `%qa-review ${num}`,
      variant: hasPrior ? 'secondary' : 'primary',
      iconKey: 'check-circle',
      storyFile: reviewStory.file,
    });
  }

  // Priority 5: In Progress — continue development
  if (inProgressStory) {
    const num = bmadStoryNum(inProgressStory.file);
    const label = storyLabel(inProgressStory);
    const hasPrior = recs.length > 0;

    recs.push({
      id: 'continue-dev',
      titleKey: 'rec.continueDev',
      descriptionText: label,
      taskCommand: `%develop-story ${num}`,
      variant: hasPrior ? 'secondary' : 'primary',
      iconKey: 'code',
      storyFile: inProgressStory.file,
    });
  }

  // Priority 6: Approved — validate (two variants) then start development
  if (approvedStory) {
    const num = bmadStoryNum(approvedStory.file);
    const label = storyLabel(approvedStory);
    const hasPrior = recs.length > 0;

    // 6a: Start development (primary action)
    recs.push({
      id: 'start-dev',
      titleKey: 'rec.startDev',
      descriptionText: label,
      taskCommand: `%develop-story ${num}`,
      variant: hasPrior ? 'secondary' : 'primary',
      iconKey: 'play',
      storyFile: approvedStory.file,
    });

    // 6b: Validate and fix — validate then fix all issues
    recs.push({
      id: 'validate-fix-approved-story',
      titleKey: 'rec.validateAndFixStory',
      descriptionText: label,
      taskCommand: `%validate-and-fix ${num}`,
      variant: 'secondary',
      iconKey: 'shield-check',
      storyFile: approvedStory.file,
    });

    // 6c: Validate only — no fix, approve after user fixes
    recs.push({
      id: 'validate-approved-story',
      titleKey: 'rec.validateStoryOnly',
      descriptionText: label,
      taskCommand: `%validate-story ${num}`,
      variant: 'secondary',
      iconKey: 'shield-check',
      storyFile: approvedStory.file,
    });
  }

  // Priority 7: Draft — validate story (two variants)
  // Skip if any earlier-stage story (Priority 1-6) already produced recommendations:
  // "next action" should focus on the most-advanced live story, not span two workflow stages.
  if (draftStory && recs.length === 0) {
    const num = bmadStoryNum(draftStory.file);
    const label = storyLabel(draftStory);
    const hasPrior = recs.length > 0;

    // 7a: Validate and fix — validate then fix all issues
    recs.push({
      id: 'validate-fix-story',
      titleKey: 'rec.validateAndFixStory',
      descriptionText: label,
      taskCommand: `%validate-and-fix ${num}`,
      variant: hasPrior ? 'secondary' : 'primary',
      iconKey: 'shield-check',
      storyFile: draftStory.file,
    });

    // 7b: Validate only — no fix, approve after user fixes
    recs.push({
      id: 'validate-story',
      titleKey: 'rec.validateStoryOnly',
      descriptionText: label,
      taskCommand: `%validate-story ${num}`,
      variant: 'secondary',
      iconKey: 'shield-check',
      storyFile: draftStory.file,
    });
  }

  // Priority 8: Create next story — only when no *actionable* work is in flight
  // and the PRD still lists an undrafted story (the %bmad-auto draft boundary).
  // Blocked/unrecognized-status stories (e.g. "Deferred") are skipped here and
  // surfaced as a reason card instead, so a parked story cannot wedge the
  // workflow by suppressing the next-story suggestion — but once every planned
  // story is drafted, only the parked list remains: a number past the plan
  // would be invented.
  const actionableNonDone = nonDoneStories.filter((s) => !isBlockedStory(s));
  if (actionableNonDone.length === 0 && (stories.length === 0 || bmadHasUndraftedPlannedStory(data))) {
    const nextNum = bmadNextStoryNum(data);
    recs.push({
      id: 'create-story',
      titleKey: stories.length === 0 ? 'rec.createFirstStory' : 'rec.createNextStory',
      descriptionText: `Story ${nextNum}`,
      taskCommand: `%draft-story ${nextNum}`,
      variant: 'primary',
      iconKey: 'plus-circle',
    });
  }

  return recs;
}

function buildCompletedRecommendations(): BmadRecommendation[] {
  return [
    {
      id: 'brainstorm-features',
      titleKey: 'rec.newFeatureBrainstorm',
      descriptionKey: 'rec.newFeatureBrainstormDesc',
      taskCommand: '%brainstorm',
      variant: 'primary',
      iconKey: 'lightbulb',
    },
    {
      id: 'new-epic',
      titleKey: 'rec.addNewEpic',
      descriptionKey: 'rec.addNewEpicDesc',
      taskCommand: '%brownfield-create-epic',
      variant: 'primary',
      iconKey: 'plus-circle',
    },
    {
      id: 'add-brownfield-story',
      titleKey: 'rec.addStoryToEpic',
      descriptionKey: 'rec.addStoryToEpicDesc',
      taskCommand: '%brownfield-create-story',
      variant: 'secondary',
      iconKey: 'file-text',
    },
  ];
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export function computeBmadNextSteps(data: BmadStatusResponse): BmadNextStepsResult {
  const phase = detectBmadPhase(data);

  let recommendations: BmadRecommendation[];
  switch (phase) {
    case 'pre-prd':
      recommendations = buildPrePrdRecommendations(data);
      break;
    case 'pre-architecture':
      recommendations = buildPreArchitectureRecommendations(data);
      break;
    case 'implementation':
      recommendations = buildImplementationRecommendations(data);
      break;
    case 'completed':
      recommendations = buildCompletedRecommendations();
      break;
  }

  // Surface blocked stories only during implementation — the phase where
  // per-story status drives recommendations. (In "completed" every story is
  // Done by definition, and the document phases don't scan story status.)
  const blockedStories = phase === 'implementation' ? findBlockedStories(data) : [];

  return { phase, recommendations, blockedStories };
}

// ---------------------------------------------------------------------------
// Document card — the "create" button table
// ---------------------------------------------------------------------------

/** Agent command that creates each document (the document card's "create" button). */
export const BMAD_CREATE_DOC_AGENT: Record<string, string> = {
  brainstorming: '/BMad:agents:analyst',
  'market-research': '/BMad:agents:analyst',
  'competitor-analysis': '/BMad:agents:analyst',
  brief: '/BMad:agents:analyst',
  prd: '/BMad:agents:pm',
  'front-end-spec': '/BMad:agents:ux-expert',
  architecture: '/BMad:agents:architect',
  'ui-architecture': '/BMad:agents:architect',
};

/** Documents that show "recommended" instead of "required" while the PRD is missing */
const RECOMMENDED_DOCS = new Set(['brainstorming', 'brief']);

/** One row of the document card, in card order. */
export interface BmadDocumentEntry {
  key: string;
  label: string;
  exists: boolean;
  path: string;
  /** Present when the card offers a "create" button for the missing document. */
  agentCommand?: string;
  sharded?: boolean;
  shardedPath?: string;
  shardedFiles?: DirEntry[];
  optional?: boolean;
  recommended?: boolean;
}

/** The document card's rows in card order (supplementary → PRD → FE docs → architecture). */
export function bmadDocumentEntries(documents: BmadDocuments): BmadDocumentEntry[] {
  const suppMap = new Map<string, BmadSupplementaryDoc>();
  for (const doc of documents.supplementary ?? []) {
    suppMap.set(doc.key, doc);
  }

  const suppOrder = ['brainstorming', 'market-research', 'competitor-analysis', 'brief'];
  const suppOrderAfterPrd = ['front-end-spec', 'ui-architecture'];

  const entries: BmadDocumentEntry[] = [];

  for (const key of suppOrder) {
    const doc = suppMap.get(key);
    if (doc) entries.push({ key: doc.key, label: doc.label, exists: doc.exists, path: doc.path, optional: true, agentCommand: BMAD_CREATE_DOC_AGENT[doc.key], recommended: !documents.prd.exists && RECOMMENDED_DOCS.has(doc.key) });
  }

  entries.push({
    key: 'prd',
    label: 'PRD',
    exists: documents.prd.exists,
    path: documents.prd.path,
    agentCommand: BMAD_CREATE_DOC_AGENT.prd,
    sharded: documents.prd.sharded,
    shardedPath: documents.prd.shardedPath,
    shardedFiles: documents.prd.shardedFiles,
  });

  for (const key of suppOrderAfterPrd) {
    const doc = suppMap.get(key);
    if (doc) entries.push({ key: doc.key, label: doc.label, exists: doc.exists, path: doc.path, optional: true, agentCommand: BMAD_CREATE_DOC_AGENT[doc.key] });
  }

  entries.push({
    key: 'architecture',
    label: 'Architecture',
    exists: documents.architecture.exists,
    path: documents.architecture.path,
    agentCommand: BMAD_CREATE_DOC_AGENT.architecture,
    sharded: documents.architecture.sharded,
    shardedPath: documents.architecture.shardedPath,
    shardedFiles: documents.architecture.shardedFiles,
  });

  return entries;
}
