/**
 * Plan approval (ExitPlanMode) — the plan body and the mode-picking approval buttons.
 * One part for both places a plan approval is drawn: the tool card it attaches to in a
 * turn, and the independent approval card a request raised outside a turn gets
 * (RU-03.2.3 v2 verify20 #23 — that card fell back to a plain approval: the plan as
 * 200 characters of raw JSON and no mode to hand the conversation to).
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, ChevronDown, ShieldCheck, ShieldX } from 'lucide-react';
import type { PermissionMode } from '@hammoc/shared';
import { MarkdownRenderer } from './MarkdownRenderer';
import { PERMISSION_CYCLE } from './PermissionModeSelector';

/** A mode the plan-approval card can hand the conversation to: the permission chip's modes minus Plan. */
export type PlanExitMode = Exclude<PermissionMode, 'plan' | 'dontAsk'>;

/** Button copy per mode — named exactly like the chip ("Edits" = acceptEdits, "Auto" = classifier auto). */
const PLAN_EXIT_LABEL_KEYS: Record<PlanExitMode, { yes: string; approve: string }> = {
  default: { yes: 'tool.yesAsk', approve: 'tool.approveAsk' },
  acceptEdits: { yes: 'tool.yesEdits', approve: 'tool.approveEdits' },
  auto: { yes: 'tool.yesAuto', approve: 'tool.approveAuto' },
  bypassPermissions: { yes: 'tool.yesBypass', approve: 'tool.approveBypass' },
};

/** RU-03.2.3 v2 verify16 신규-A: the buttons read the chip's own cycle (minus Plan) so the card cannot
 *  drift from the chip again — it kept the pre-2026-06-14 four-mode set where "Auto" meant acceptEdits. */
const PLAN_EXIT_MODES: PlanExitMode[] = PERMISSION_CYCLE.filter(
  (m): m is PlanExitMode => m !== 'plan' && m !== 'dontAsk',
);

export const isPlanExitMode = (value: unknown): value is PlanExitMode =>
  typeof value === 'string' && (PLAN_EXIT_MODES as string[]).includes(value);

type AllowedPrompt = { tool: string; prompt: string };

/** The plan text and requested permissions an ExitPlanMode input carries. */
export function readPlanInput(toolInput: Record<string, unknown> | undefined): {
  planContent: string | null;
  allowedPrompts: AllowedPrompt[] | null;
} {
  return {
    planContent: typeof toolInput?.plan === 'string' ? toolInput.plan : null,
    allowedPrompts: Array.isArray(toolInput?.allowedPrompts) ? (toolInput!.allowedPrompts as AllowedPrompt[]) : null,
  };
}

/** ExitPlanMode: collapsible plan content and allowed prompts */
export function PlanContent({
  planContent,
  allowedPrompts,
  defaultExpanded = true,
}: {
  planContent: string | null;
  allowedPrompts: AllowedPrompt[] | null;
  defaultExpanded?: boolean;
}) {
  const { t } = useTranslation('chat');
  const [expanded, setExpanded] = useState(defaultExpanded);

  return (
    <div className="mt-2 border-t border-gray-300 dark:border-surface-line-strong pt-2">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="flex items-center gap-1 text-xs text-gray-500 dark:text-gray-300 hover:text-gray-700 dark:hover:text-gray-300 transition-colors"
        aria-expanded={expanded}
      >
        {expanded ? <ChevronDown className="w-3 h-3" aria-hidden="true" /> : <ChevronRight className="w-3 h-3" aria-hidden="true" />}
        <span>{t('tool.plan')}</span>
      </button>
      {expanded && (
        <div className="mt-1 max-h-64 overflow-y-auto rounded border border-gray-300 dark:border-surface-line-strong bg-white dark:bg-surface-page p-2">
          {planContent ? (
            <div className="text-xs">
              <MarkdownRenderer content={planContent} />
            </div>
          ) : (
            <p className="text-xs text-gray-500 dark:text-gray-400 italic">
              {t('tool.planEmpty')}
            </p>
          )}
        </div>
      )}

      {allowedPrompts && allowedPrompts.length > 0 && (
        <div className="mt-2">
          <p className="text-xs text-gray-500 dark:text-gray-300 font-medium mb-1">
            {t('tool.requestedPermissions')}
          </p>
          <ul className="space-y-0.5 text-xs text-gray-600 dark:text-gray-300">
            {allowedPrompts.map((ap, i) => (
              <li key={i} className="flex items-start gap-1.5">
                <span className="flex-shrink-0 mt-0.5">·</span>
                <span className="min-w-0">
                  <span className="font-mono text-blue-600 dark:text-blue-400">{ap.tool}</span>
                  {ap.prompt && <span className="ml-1 text-gray-500">— {ap.prompt}</span>}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** ExitPlanMode: one approval per mode the conversation can move to, and the reject. */
export function PlanExitButtons({
  onPick,
  onReject,
  disabled = false,
}: {
  onPick: (mode: PlanExitMode) => void;
  onReject: () => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation('chat');
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-gray-300 dark:border-surface-line-strong pt-2">
      {PLAN_EXIT_MODES.map((mode) => (
        <button
          key={mode}
          type="button"
          onClick={() => onPick(mode)}
          disabled={disabled}
          className="flex items-center gap-1 px-3 py-1 text-xs font-medium text-green-700 dark:text-green-400 bg-green-50 dark:bg-green-900/30 hover:bg-green-100 dark:hover:bg-green-900/50 rounded border border-green-200 dark:border-green-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          aria-label={t(PLAN_EXIT_LABEL_KEYS[mode].approve)}
        >
          <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
          {t(PLAN_EXIT_LABEL_KEYS[mode].yes)}
        </button>
      ))}
      <button
        type="button"
        onClick={onReject}
        disabled={disabled}
        className="flex items-center gap-1 px-3 py-1 text-xs font-medium text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-900/30 hover:bg-red-100 dark:hover:bg-red-900/50 rounded border border-red-200 dark:border-red-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        aria-label={t('tool.rejectContinuePlanning')}
        title={t('interactive.rejectStopsTurnHint')}
      >
        <ShieldX className="w-3.5 h-3.5" aria-hidden="true" />
        {t('tool.no')}
      </button>
    </div>
  );
}
