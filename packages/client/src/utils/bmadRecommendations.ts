/**
 * BMad workflow recommendation engine — the client's translation layer.
 *
 * Story 61.13: the judgment (phase, recommendations, blocked stories) lives in @hammoc/shared
 * (`computeBmadNextSteps`) so the Hammoc methodology tools recommend exactly what this screen
 * does. Shared returns `common` namespace keys; this layer attaches the translated `title`,
 * `description` and phase `label` and keeps the export shape the overview cards import.
 */

import {
  BMAD_PHASE_LABEL_KEYS,
  computeBmadNextSteps,
  detectBmadPhase,
  type BmadActionVariant,
  type BmadBlockedStory,
  type BmadPhase,
  type BmadRecommendation,
  type BmadStatusResponse,
} from '@hammoc/shared';
import i18n from '../i18n';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Phase = BmadPhase;
export type ActionVariant = BmadActionVariant;

export interface NextStepRecommendation {
  /** Unique key for React list rendering */
  id: string;
  /** Short title shown on the button */
  title: string;
  /** One-liner describing the action */
  description: string;
  /** Agent to activate before task (legacy, non-snippet actions only) */
  agentCommand?: string;
  /** %snippet reference (includes agent) or raw command (requires agentCommand) */
  taskCommand: string;
  variant: ActionVariant;
  /** Key used by the UI component to pick a lucide icon */
  iconKey: string;
  /** Related story file name (implementation phase only) */
  storyFile?: string;
}

export interface PhaseInfo {
  phase: Phase;
  /** Human-readable label for the UI */
  label: string;
}

export type BlockedStory = BmadBlockedStory;

export interface NextStepResult {
  phase: PhaseInfo;
  recommendations: NextStepRecommendation[];
  /** Non-terminal stories in an unrecognized status (see {@link BmadBlockedStory}). */
  blockedStories: BlockedStory[];
}

// ---------------------------------------------------------------------------
// Translation
// ---------------------------------------------------------------------------

function phaseInfo(phase: Phase): PhaseInfo {
  return { phase, label: i18n.t(`common:${BMAD_PHASE_LABEL_KEYS[phase]}`) };
}

function translate(rec: BmadRecommendation): NextStepRecommendation {
  const { titleKey, descriptionKey, descriptionParams, descriptionText, ...rest } = rec;
  return {
    ...rest,
    title: i18n.t(`common:${titleKey}`),
    description:
      descriptionText ?? (descriptionKey ? i18n.t(`common:${descriptionKey}`, descriptionParams) : ''),
  };
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

export function detectPhase(data: BmadStatusResponse): PhaseInfo {
  return phaseInfo(detectBmadPhase(data));
}

export function computeNextSteps(data: BmadStatusResponse): NextStepResult {
  const { phase, recommendations, blockedStories } = computeBmadNextSteps(data);
  return { phase: phaseInfo(phase), recommendations: recommendations.map(translate), blockedStories };
}
