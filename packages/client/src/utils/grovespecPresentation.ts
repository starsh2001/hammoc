/**
 * GroveSpec status presentation map (Epic 42, Story 42.2)
 *
 * Single source of truth for how the 7-state GroveSpec node lifecycle renders
 * (legend dot / stacked-bar segment / pill classes + label i18n key + the next
 * workflow step). The overview summary legend consumes it now; the work-tree
 * card (Story 42.3) reuses the same map for its pills — do not inline these
 * classes in components.
 *
 * Node `status` arrives VERBATIM from disk (Story 42.1 contract): values
 * outside the enum (e.g. a legacy `in-progress`) and undefined must render
 * without crashing, so every lookup goes through the fallback-safe getter.
 *
 * Format 2 (GroveSpec 1.0) replaced the lifecycle with a three-state RECORD
 * (`planned · in-progress · built`) the runtime writes from the packages. The
 * two vocabularies share a word (`in-progress` is an opaque state in format 1),
 * so the reader names its format and each format keeps its own table — a
 * format-1 node never turns into a format-2 state by accident.
 */

import {
  GROVESPEC_NODE_STATUSES,
  GROVESPEC_RECORD_STATUSES,
  GROVESPEC_STATUS_NEXT_STEP,
  type GrovespecFormat,
  type GrovespecNextStep,
  type GrovespecNodeStatus,
  type GrovespecRecordStatus,
} from '@hammoc/shared';

/**
 * Story 61.13: the status → next-step table lives in @hammoc/shared (GROVESPEC_STATUS_NEXT_STEP —
 * the methodology tools read it too); the presentation rows below take their `nextStep` from it.
 */
export type { GrovespecNextStep };

export interface GrovespecStatusPresentation {
  /** False for out-of-enum verbatim values rendered with the gray fallback. */
  known: boolean;
  /** Label key under the `common` namespace. */
  labelKey: string;
  /** Legend / tree dot color classes. */
  dot: string;
  /** Distribution stacked-bar segment color classes. */
  bar: string;
  /** Status pill (badge) color classes. */
  pill: string;
  nextStep: GrovespecNextStep | null;
}

const PRESENTATION: Record<GrovespecNodeStatus, GrovespecStatusPresentation> = {
  sketch: {
    known: true,
    labelKey: 'overview.grovespecStatus.sketch',
    dot: 'bg-gray-400 dark:bg-gray-500',
    bar: 'bg-gray-400 dark:bg-gray-500',
    pill: 'bg-gray-100 dark:bg-surface-line-subtle text-gray-500 dark:text-gray-400',
    nextStep: GROVESPEC_STATUS_NEXT_STEP.sketch,
  },
  draft: {
    known: true,
    labelKey: 'overview.grovespecStatus.draft',
    dot: 'bg-gray-500',
    bar: 'bg-gray-500',
    pill: 'bg-gray-100 dark:bg-surface-subtle text-gray-600 dark:text-gray-200',
    nextStep: GROVESPEC_STATUS_NEXT_STEP.draft,
  },
  approved: {
    known: true,
    labelKey: 'overview.grovespecStatus.approved',
    dot: 'bg-blue-500',
    bar: 'bg-blue-500',
    pill: 'bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300',
    nextStep: GROVESPEC_STATUS_NEXT_STEP.approved,
  },
  implemented: {
    known: true,
    labelKey: 'overview.grovespecStatus.implemented',
    dot: 'bg-violet-500',
    bar: 'bg-violet-500',
    pill: 'bg-violet-100 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300',
    nextStep: GROVESPEC_STATUS_NEXT_STEP.implemented,
  },
  reviewed: {
    known: true,
    labelKey: 'overview.grovespecStatus.reviewed',
    dot: 'bg-teal-500',
    bar: 'bg-teal-500',
    pill: 'bg-teal-100 dark:bg-teal-900/30 text-teal-700 dark:text-teal-300',
    nextStep: GROVESPEC_STATUS_NEXT_STEP.reviewed,
  },
  fixed: {
    known: true,
    labelKey: 'overview.grovespecStatus.fixed',
    dot: 'bg-amber-500',
    bar: 'bg-amber-500',
    pill: 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300',
    nextStep: GROVESPEC_STATUS_NEXT_STEP.fixed,
  },
  done: {
    known: true,
    labelKey: 'overview.grovespecStatus.done',
    dot: 'bg-green-500',
    bar: 'bg-green-500',
    pill: 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300',
    nextStep: GROVESPEC_STATUS_NEXT_STEP.done,
  },
};

/**
 * Format 2's record. No row names a next step: a node is worked only through
 * the work package that holds it, and the runtime's own answer (`next`) says
 * which package step is due — a per-node step would be a second, guessed routing.
 */
const RECORD_PRESENTATION: Record<GrovespecRecordStatus, GrovespecStatusPresentation> = {
  planned: {
    known: true,
    labelKey: 'overview.grovespecRecord.planned',
    dot: 'bg-gray-400 dark:bg-gray-500',
    bar: 'bg-gray-400 dark:bg-gray-500',
    pill: 'bg-gray-100 dark:bg-surface-subtle text-gray-600 dark:text-gray-200',
    nextStep: null,
  },
  'in-progress': {
    known: true,
    labelKey: 'overview.grovespecRecord.inProgress',
    dot: 'bg-blue-500',
    bar: 'bg-blue-500',
    pill: 'bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300',
    nextStep: null,
  },
  built: {
    known: true,
    labelKey: 'overview.grovespecRecord.built',
    dot: 'bg-green-500',
    bar: 'bg-green-500',
    pill: 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300',
    nextStep: null,
  },
};

const FALLBACK: GrovespecStatusPresentation = {
  known: false,
  labelKey: 'overview.grovespecStatus.unknown',
  dot: 'bg-gray-400 dark:bg-gray-500',
  bar: 'bg-gray-400 dark:bg-gray-500',
  pill: 'bg-gray-100 dark:bg-surface-line-subtle text-gray-500 dark:text-gray-400',
  nextStep: null,
};

/** The status a finished node carries in each format — `done` (format 1), the record `built` (format 2). */
export const GROVESPEC_FINISHED_STATUS: Record<GrovespecFormat, string> = { '1': 'done', '2': 'built' };

export function getGrovespecStatusPresentation(
  status: string | undefined,
  format: GrovespecFormat = '1',
): GrovespecStatusPresentation {
  if (format === '2') {
    return status && (GROVESPEC_RECORD_STATUSES as readonly string[]).includes(status)
      ? RECORD_PRESENTATION[status as GrovespecRecordStatus]
      : FALLBACK;
  }
  if (status && (GROVESPEC_NODE_STATUSES as readonly string[]).includes(status)) {
    return PRESENTATION[status as GrovespecNodeStatus];
  }
  return FALLBACK;
}
