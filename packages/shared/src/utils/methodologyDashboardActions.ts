/**
 * Story 61.13: the methodology dashboards' launch buttons as one action list — what the overview
 * screens offer right now, in screen order, with the same conditions and the same first message —
 * shared by the Hammoc methodology tools (`hammoc_methodology_next_steps` lists it,
 * `hammoc_methodology_action_run` plans one entry of it). The screens keep calling the underlying
 * judgments directly (computeNextSteps / bmadDocumentEntries / computeGrovespecNextSteps /
 * computeWeavedocOffers / the open-item partitions and prompts); this module only lines up their
 * results, so a button and its action can never disagree.
 *
 * Action ids name the TARGET, never a list position: a story number, a node id, a conflict id, an
 * offer key, and for the WeaveDoc items that carry no id (human-queue entries, questions, gaps) a
 * short deterministic hash of their text (and file). A re-read that drops an earlier item leaves
 * every other id as it was, and an id whose target changed state stops resolving.
 *
 * Pure (browser and Node alike — no `crypto`): the input is the methodology-status envelope.
 */

import type { BmadStatusResponse } from '../types/bmadStatus.js';
import { isGrovespecV2, type GrovespecAnyStatusResponse, type GrovespecStatusResponseV2 } from '../types/grovespecStatusV2.js';
import type { MethodologyStatusEnvelope } from '../types/methodologyStatus.js';
import type { Methodology } from '../types/project.js';
import type { WeavedocStatus } from '../types/weavedocStatus.js';
import {
  bmadDocumentEntries,
  bmadStoryNum,
  computeBmadNextSteps,
  type BmadBlockedStory,
  type BmadRecommendation,
} from './bmadNextSteps.js';
import { computeGrovespecNextSteps, type GrovespecRecommendation } from './grovespecNextSteps.js';
import { computeGrovespecNextStepsV2 } from './grovespecV2.js';
import {
  WEAVEDOC_CANDIDATE_RULINGS,
  WEAVEDOC_CONFLICT_RULINGS,
  conflictRulingPrompt,
  deltaConfirmPrompt,
  gapDispositionPrompt,
  humanQueueRulingPrompt,
  legacyReattestPrompt,
  questionAnswerPrompt,
  weavedocHumanQueueFile,
  type WeavedocConflictRuling,
  type WeavedocDeltaConfirmMode,
  type WeavedocGapDisposition,
} from './weavedocActions.js';
import { computeWeavedocOffers, type WeavedocOffer } from './weavedocOffers.js';
import {
  isWeavedocReattestNotice,
  partitionGaps,
  partitionHumanQueue,
  partitionQuestions,
} from './weavedocOpenItems.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type MethodologyDashboardActionKind =
  | 'bmad-step'
  | 'bmad-create-doc'
  | 'grovespec-step'
  | 'weavedoc-offer'
  | 'weavedoc-conflict'
  | 'weavedoc-human-queue'
  | 'weavedoc-delta'
  | 'weavedoc-question'
  | 'weavedoc-gap'
  | 'weavedoc-reattest';

/** Every argument an action can take — the person's judgment, never made up by the caller. */
export const METHODOLOGY_ACTION_ARG_NAMES = ['ruling', 'candidateSource', 'mode', 'disposition', 'text'] as const;
export type MethodologyActionArgName = (typeof METHODOLOGY_ACTION_ARG_NAMES)[number];
export type MethodologyActionArgs = Partial<Record<MethodologyActionArgName, string>>;

export interface MethodologyActionArgSpec {
  name: MethodologyActionArgName;
  /** False only for `candidateSource`, which the ruling decides. */
  required: boolean;
  /** Allowed values, in the screen's button order; absent = free text. */
  values?: string[];
  note?: string;
}

/** The status the screen sets before it sends (only BMad start-dev: the story → In Progress). */
export interface MethodologyActionStatusChange {
  /** Board story id (`story-<number>`). */
  storyId: string;
  from: string;
  to: string;
}

export interface MethodologyDashboardAction {
  id: string;
  kind: MethodologyDashboardActionKind;
  /** The screen draws this button as the primary one. */
  primary: boolean;
  /** First messages before snippet expansion, sent in order — absent when the arguments shape it. */
  messages?: string[];
  statusChange?: MethodologyActionStatusChange;
  /** Arguments the action needs (absent = none). */
  args?: MethodologyActionArgSpec[];
  /** What the action acts on, as the screen shows it (story label, node path, the item's text). */
  target?: string;
  /** Source file of a WeaveDoc human-queue entry. */
  file?: string;
}

/** Why a dashboard shows no launch button although its methodology has a status. */
export type MethodologyActionsUnavailable = 'no-status' | 'format-gate-closed' | 'mine-version-unsupported';

export interface MethodologyDashboardActionList {
  methodology: Methodology;
  /** The dashboard's phase id (BMad / GroveSpec / WeaveDoc phase); null when there is none. */
  phase: string | null;
  actions: MethodologyDashboardAction[];
  /** BMad only: stories parked in an unrecognized status (the screen's "waiting" notice). */
  blockedStories?: BmadBlockedStory[];
  unavailable?: MethodologyActionsUnavailable;
}

export type MethodologyDashboardActionPlan =
  | {
      ok: true;
      action: MethodologyDashboardAction;
      /** Messages to send in order, before snippet expansion. */
      messages: string[];
      statusChange?: MethodologyActionStatusChange;
    }
  | { ok: false; reason: 'unknown-action' | 'invalid-args'; error: string };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** 32-bit FNV-1a over UTF-16 code units, as 8 hex digits — stable on every runtime. */
export function methodologyItemHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * The WeaveDoc open items' action ids (Story BS-57: the board's WeaveDoc cards carry the same ids,
 * so a board row and `hammoc_methodology_action_run` name an item alike). A conflict has its own
 * id; a queue entry, question or gap is named by its text (a queue entry also by its file), so the
 * id holds while the text does.
 */
export function weavedocConflictActionId(conflict: { id: string }): string {
  return `weavedoc-conflict:${conflict.id}`;
}
export function weavedocHumanQueueActionId(entry: { file?: string; text: string }): string {
  return `weavedoc-human-queue:${methodologyItemHash(`${entry.file ?? ''}\n${entry.text}`)}`;
}
export function weavedocQuestionActionId(question: { text: string }): string {
  return `weavedoc-question:${methodologyItemHash(question.text)}`;
}
export function weavedocGapActionId(gap: { text: string }): string {
  return `weavedoc-gap:${methodologyItemHash(gap.text)}`;
}

/** A BMad next step's action id — the task's argument (a story number) names the target: `%develop-story 5.8` → `:5.8`. */
export function bmadRecommendationActionId(rec: Pick<BmadRecommendation, 'id' | 'taskCommand'>): string {
  const arg = rec.taskCommand.split(/\s+/)[1];
  return arg ? `bmad:${rec.id}:${arg}` : `bmad:${rec.id}`;
}

/** A GroveSpec next step's action id — a node step names its node, a work package its WP-N. */
export function grovespecRecommendationActionId(rec: GrovespecRecommendation): string {
  return rec.kind === 'node'
    ? `grovespec:${rec.step}:${rec.nodeId}`
    : rec.kind === 'package'
      ? `grovespec:package:${rec.packageId}`
      : `grovespec:${rec.kind}`;
}

/** A WeaveDoc offer's action id. */
export function weavedocOfferActionId(offer: Pick<WeavedocOffer, 'key'>): string {
  return `weavedoc-offer:${offer.key}`;
}

/**
 * What a step action works on while its step moves on: the BMad story (`bmad:<step>:<story>` →
 * `bmad:<story>`) or the GroveSpec node (`grovespec:<step>:<node>` → `grovespec:<node>`). Null for
 * an action that names no story or node.
 */
export function methodologyActionTarget(id: string): string | null {
  const parts = id.split(':');
  if ((parts[0] !== 'bmad' && parts[0] !== 'grovespec') || parts.length < 3) return null;
  return `${parts[0]}:${parts.slice(2).join(':')}`;
}

/**
 * The action a started one leaves its target at: BMad start-dev moves its story to In Progress
 * before it sends, so the screen offers that story as continue-dev from then on.
 */
export function methodologyActionSettledId(id: string): string {
  const startDev = 'bmad:start-dev:';
  return id.startsWith(startDev) ? `bmad:continue-dev:${id.slice(startDev.length)}` : id;
}

type Plan = (args: MethodologyActionArgs) => { messages: string[] } | { error: string };

interface Entry {
  action: MethodologyDashboardAction;
  plan: Plan;
}

const fixed = (messages: string[]): Plan => () => ({ messages });

interface Collected {
  phase: string | null;
  entries: Entry[];
  blockedStories?: BmadBlockedStory[];
  unavailable?: MethodologyActionsUnavailable;
}

/** Append unless an earlier entry already took the id (identical items act identically). */
function push(entries: Entry[], entry: Entry): void {
  if (!entries.some((e) => e.action.id === entry.action.id)) entries.push(entry);
}

// ---------------------------------------------------------------------------
// BMad — NextStepRecommender, then DocumentStatusCard
// ---------------------------------------------------------------------------

function collectBmad(status: BmadStatusResponse): Collected {
  const { phase, recommendations, blockedStories } = computeBmadNextSteps(status);
  const entries: Entry[] = [];
  for (const rec of recommendations) {
    const messages = rec.agentCommand ? [rec.agentCommand, rec.taskCommand] : [rec.taskCommand];
    let statusChange: MethodologyActionStatusChange | undefined;
    if (rec.id === 'start-dev' && rec.storyFile) {
      const story = status.epics.flatMap((e) => e.stories).find((s) => s.file === rec.storyFile);
      statusChange = { storyId: `story-${bmadStoryNum(rec.storyFile)}`, from: story?.status ?? '', to: 'In Progress' };
    }
    const target = rec.descriptionText ?? rec.descriptionParams?.label;
    push(entries, {
      action: {
        id: bmadRecommendationActionId(rec),
        kind: 'bmad-step',
        primary: rec.variant === 'primary',
        messages,
        ...(statusChange ? { statusChange } : {}),
        ...(target !== undefined ? { target } : {}),
      },
      plan: fixed(messages),
    });
  }
  for (const doc of bmadDocumentEntries(status.documents)) {
    if (doc.exists || !doc.agentCommand) continue;
    push(entries, {
      action: { id: `bmad-doc:${doc.key}`, kind: 'bmad-create-doc', primary: false, messages: [doc.agentCommand], target: doc.label },
      plan: fixed([doc.agentCommand]),
    });
  }
  return { phase, entries, blockedStories };
}

// ---------------------------------------------------------------------------
// GroveSpec — GrovespecNextStepCard (blocked behind a closed format gate)
// ---------------------------------------------------------------------------

function collectGrovespec(status: GrovespecAnyStatusResponse): Collected {
  const gate = status.formatVersion?.state;
  if (gate === 'mismatch' || gate === 'ambiguous') return { phase: null, entries: [], unavailable: 'format-gate-closed' };
  if (isGrovespecV2(status)) return collectGrovespecV2(status);
  const { phase, recommendations } = computeGrovespecNextSteps(status);
  const entries: Entry[] = [];
  recommendations.forEach((rec, index) => {
    const messages = [rec.skillCommand];
    const action: MethodologyDashboardAction =
      rec.kind === 'node'
        ? { id: grovespecRecommendationActionId(rec), kind: 'grovespec-step', primary: index === 0, messages, target: `${rec.nodeId} ${rec.breadcrumb}` }
        : rec.kind === 'package'
          ? { id: grovespecRecommendationActionId(rec), kind: 'grovespec-step', primary: index === 0, messages, target: `${rec.packageId} ${rec.nodeIds.join(' · ')} (model: ${rec.model})` }
          : {
            id: grovespecRecommendationActionId(rec),
            kind: 'grovespec-step',
            primary: index === 0,
            messages,
            ...(rec.filePath !== undefined ? { target: rec.filePath } : {}),
          };
    push(entries, { action, plan: fixed(messages) });
  });
  return { phase, entries };
}

/**
 * Format 2 (GroveSpec 1.0): the runtime's own answer, as the next-step card
 * offers it — its pick, or the diagnosis when it cannot decide, or a plan the
 * person may open over parked issues. The phase is the answer's kind.
 */
function collectGrovespecV2(status: GrovespecStatusResponseV2): Collected {
  const { next, offers } = computeGrovespecNextStepsV2(status);
  const entries: Entry[] = [];
  offers.forEach((offer, index) => {
    const messages = [offer.prompt];
    const pkg = offer.role === 'next' && next?.kind === 'package' ? status.packages.find((p) => p.id === next.target) : undefined;
    const action: MethodologyDashboardAction = {
      id: offer.actionId,
      kind: 'grovespec-step',
      primary: index === 0,
      messages,
      ...(pkg !== undefined && { target: `${[pkg.id, pkg.title].filter(Boolean).join(' ')} — ${pkg.nodes.join(' · ')} (model: ${pkg.model})` }),
    };
    push(entries, { action, plan: fixed(messages) });
  });
  return { phase: next === null ? 'runtime-error' : next.kind, entries };
}

// ---------------------------------------------------------------------------
// WeaveDoc — parse-notice re-attest, offer card, open-items card
// ---------------------------------------------------------------------------

const HUMAN_QUEUE_GROUPS = ['userOnly', 'recommended', 'machine', 'untagged'] as const;
const DELTA_MODES: readonly WeavedocDeltaConfirmMode[] = ['itemized', 'blanket'];
const GAP_DISPOSITIONS: readonly WeavedocGapDisposition[] = ['fill', 'accept'];

function collectWeavedoc(status: WeavedocStatus): Collected {
  const entries: Entry[] = [];

  // The parse notices sit above every card, and render whatever the version gate says.
  if ((status.parseErrors ?? []).some(isWeavedocReattestNotice)) {
    const messages = [legacyReattestPrompt()];
    push(entries, { action: { id: 'weavedoc-reattest', kind: 'weavedoc-reattest', primary: false, messages }, plan: fixed(messages) });
  }

  const initialized = status.mineVersion.state !== 'uninitialized';
  if (initialized && status.mineVersion.state !== 'supported') {
    return { phase: null, entries, unavailable: 'mine-version-unsupported' };
  }

  const { phase, offers } = computeWeavedocOffers(status);
  for (const offer of offers) {
    const messages = [offer.skillCommand];
    push(entries, {
      action: { id: weavedocOfferActionId(offer), kind: 'weavedoc-offer', primary: offer.primary === true, messages },
      plan: fixed(messages),
    });
  }
  // No mine yet: the init offer is the whole list.
  if (!initialized) return { phase, entries };

  // Open items, in the card's section order: conflicts, human queue, delta, questions, gaps.
  if (status.machineState.conflictsState !== 'unknown') {
    for (const conflict of status.machineState.conflicts) {
      // One value per candidate: its material id, or `<id>#<n>` (n-th candidate
      // from that material, 1-based) when one material supplies several — the
      // bare id could not say which of them the person picked.
      const perSource = new Map<string, number>();
      for (const c of conflict.candidates) perSource.set(c.source, (perSource.get(c.source) ?? 0) + 1);
      const seen = new Map<string, number>();
      const labeled = conflict.candidates.map((candidate) => {
        const n = (seen.get(candidate.source) ?? 0) + 1;
        seen.set(candidate.source, n);
        return { label: perSource.get(candidate.source)! > 1 ? `${candidate.source}#${n}` : candidate.source, candidate };
      });
      const sources = labeled.map((l) => l.label);
      const rulings = WEAVEDOC_CONFLICT_RULINGS.filter(
        (r) => sources.length > 0 || !WEAVEDOC_CANDIDATE_RULINGS.includes(r),
      );
      const args: MethodologyActionArgSpec[] = [
        { name: 'ruling', required: true, values: [...rulings] },
        ...(sources.length > 0
          ? [{
              name: 'candidateSource' as const,
              required: false,
              values: sources,
              note: `Required with ${WEAVEDOC_CANDIDATE_RULINGS.join(' / ')} (the winning candidate); not allowed with the other rulings.`,
            }]
          : []),
      ];
      push(entries, {
        action: {
          id: weavedocConflictActionId(conflict),
          kind: 'weavedoc-conflict',
          primary: false,
          args,
          target: conflict.candidates.map((c) => c.claim).join(' | '),
        },
        plan: (a) => {
          const ruling = a.ruling as WeavedocConflictRuling;
          const needsCandidate = WEAVEDOC_CANDIDATE_RULINGS.includes(ruling);
          if (needsCandidate && a.candidateSource === undefined) {
            return { error: `ruling "${ruling}" names a winning candidate — pass \`candidateSource\` (one of: ${sources.join(', ')}).` };
          }
          if (!needsCandidate && a.candidateSource !== undefined) {
            return { error: `ruling "${ruling}" acts on the whole entry — \`candidateSource\` is not allowed with it.` };
          }
          return {
            messages: [
              conflictRulingPrompt({
                conflictId: conflict.id,
                ruling,
                ...(a.candidateSource !== undefined
                  ? { candidate: labeled.find((l) => l.label === a.candidateSource)!.candidate }
                  : {}),
              }),
            ],
          };
        },
      });
    }
  }

  const humanQueue = partitionHumanQueue(status.verify.humanQueue);
  for (const group of HUMAN_QUEUE_GROUPS) {
    for (const entry of humanQueue[group]) {
      const messages = [humanQueueRulingPrompt(entry.text, weavedocHumanQueueFile(entry, status.config.paths.truths))];
      push(entries, {
        action: {
          id: weavedocHumanQueueActionId(entry),
          kind: 'weavedoc-human-queue',
          primary: false,
          messages,
          target: entry.text,
          ...(entry.file !== undefined ? { file: entry.file } : {}),
        },
        plan: fixed(messages),
      });
    }
  }

  if (status.changelog.unconfirmedBlocks.length > 0) {
    push(entries, {
      action: {
        id: 'weavedoc-delta',
        kind: 'weavedoc-delta',
        primary: false,
        args: [{ name: 'mode', required: true, values: [...DELTA_MODES] }],
      },
      plan: (a) => ({ messages: [deltaConfirmPrompt(a.mode as WeavedocDeltaConfirmMode)] }),
    });
  }

  for (const question of partitionQuestions(status.questions).waiting) {
    push(entries, {
      action: {
        id: weavedocQuestionActionId(question),
        kind: 'weavedoc-question',
        primary: false,
        args: [{ name: 'text', required: true, note: "The person's answer, in their words." }],
        target: question.text,
      },
      plan: (a) =>
        (a.text ?? '').trim() === ''
          ? { error: '`text` (the answer) is empty.' }
          : { messages: [questionAnswerPrompt(question.text, a.text!)] },
    });
  }

  const gaps = partitionGaps(status.gaps);
  for (const gap of [...gaps.open, ...gaps.openLowConf]) {
    push(entries, {
      action: {
        id: weavedocGapActionId(gap),
        kind: 'weavedoc-gap',
        primary: false,
        args: [{ name: 'disposition', required: true, values: [...GAP_DISPOSITIONS] }],
        target: gap.text,
      },
      plan: (a) => ({ messages: [gapDispositionPrompt(gap.text, a.disposition as WeavedocGapDisposition)] }),
    });
  }

  return { phase, entries };
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

function collect(envelope: MethodologyStatusEnvelope): Collected {
  if (envelope.status === null) return { phase: null, entries: [], ...(envelope.methodology !== 'none' ? { unavailable: 'no-status' as const } : {}) };
  switch (envelope.methodology) {
    case 'bmad':
      return collectBmad(envelope.status as BmadStatusResponse);
    case 'grovespec':
      return collectGrovespec(envelope.status as GrovespecAnyStatusResponse);
    case 'weavedoc':
      return collectWeavedoc(envelope.status as WeavedocStatus);
    default:
      return { phase: null, entries: [] };
  }
}

/** The dashboard's launch actions right now, in screen order. */
export function methodologyDashboardActions(envelope: MethodologyStatusEnvelope): MethodologyDashboardActionList {
  const { phase, entries, blockedStories, unavailable } = collect(envelope);
  return {
    methodology: envelope.methodology,
    phase,
    actions: entries.map((e) => e.action),
    ...(blockedStories ? { blockedStories } : {}),
    ...(unavailable ? { unavailable } : {}),
  };
}

/**
 * Plan one action: the messages to send and the status to set first. Refuses an id the dashboard
 * does not offer now, an argument the action does not take, a value outside the allowed set, a
 * missing required argument, and an empty answer — nothing is ever filled in for the person.
 */
export function methodologyDashboardActionPlan(
  envelope: MethodologyStatusEnvelope,
  actionId: string,
  args: MethodologyActionArgs = {},
): MethodologyDashboardActionPlan {
  const entry = collect(envelope).entries.find((e) => e.action.id === actionId);
  if (!entry) return { ok: false, reason: 'unknown-action', error: `"${actionId}" is not an action the dashboard offers now.` };
  const specs = entry.action.args ?? [];
  for (const name of METHODOLOGY_ACTION_ARG_NAMES) {
    const value = args[name];
    if (value === undefined) continue;
    const spec = specs.find((s) => s.name === name);
    if (!spec) return { ok: false, reason: 'invalid-args', error: `"${actionId}" takes no \`${name}\`.` };
    if (spec.values && !spec.values.includes(value)) {
      return { ok: false, reason: 'invalid-args', error: `\`${name}\` must be one of: ${spec.values.join(', ')}.` };
    }
  }
  for (const spec of specs) {
    if (spec.required && args[spec.name] === undefined) {
      return {
        ok: false,
        reason: 'invalid-args',
        error: `"${actionId}" needs \`${spec.name}\`${spec.values ? ` (one of: ${spec.values.join(', ')})` : ''}.`,
      };
    }
  }
  const planned = entry.plan(args);
  if ('error' in planned) return { ok: false, reason: 'invalid-args', error: planned.error };
  return {
    ok: true,
    action: entry.action,
    messages: planned.messages,
    ...(entry.action.statusChange ? { statusChange: entry.action.statusChange } : {}),
  };
}
