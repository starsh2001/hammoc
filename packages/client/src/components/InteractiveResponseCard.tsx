/**
 * InteractiveResponseCard - Unified interactive response UI
 * Handles both permission requests (approve/deny) and AskUserQuestion (choices)
 * Supports up to 4 questions with 2-4 options each (SDK spec)
 * [Source: Story 7.1 - Task 4]
 */

import { useMemo, useState, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CheckCircle,
  XCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  X,
  Loader2,
  AlertCircle,
  MessageSquare,
  MinusCircle,
  Shield,
} from 'lucide-react';
import type { InteractiveChoice, InteractiveQuestion, InteractiveStatus } from '../stores/chatStore';
import { getToolDisplayName } from '../utils/toolUtils';
import { extractCodexFileDiffs } from '../utils/codexDiff';
import { choicePreviewMode, splitGridRuns } from '../utils/choicePreview';
import { LazyDiffViewer } from './LazyDiffViewer';
import { MarkdownRenderer } from './MarkdownRenderer';
import { PlanContent, PlanExitButtons, readPlanInput, type PlanExitMode } from './PlanApproval';

interface InteractiveResponseCardProps {
  /** Interaction type: permission approval or question response */
  type: 'permission' | 'question';
  /** Tool name for permission requests */
  toolName?: string;
  /** Tool input data */
  toolInput?: Record<string, unknown>;
  /** Available choices (for permission or single-question backward compat) */
  choices: InteractiveChoice[];
  /** All questions (for multi-question support) */
  questions?: InteractiveQuestion[];
  /** Whether multiple selections are allowed (single-question backward compat) */
  multiSelect?: boolean;
  /** Current status */
  status: InteractiveStatus;
  /** Response value (for responded/history state) */
  response?: string | string[] | Record<string, string | string[]>;
  /** A permission card's outcome once answered; unset when only the fact of an answer is known. */
  approved?: boolean;
  /** Error message (for error state) */
  errorMessage?: string;
  /** Callback when user responds. A plan approval (ExitPlanMode) answers with the picked
   * PlanExitMode as the value — the caller hands the conversation that mode, then approves. */
  onRespond?: (approved: boolean, value?: string | string[] | Record<string, string | string[]>) => void;
  /** Shown but not answerable right now (e.g. the chat input is locked) */
  disabled?: boolean;
  /** A runner launch from a conversation whose permission would leave the run waiting
   * for approvals: the approval picks the run level (Auto / Bypass) instead of a plain allow. */
  runLevelChoice?: boolean;
  /** Drawn in a conversation (default): the card keeps the assistant side's bubble width.
   * Outside one (decisions list) the card is the item's body and takes the item's width. */
  inConversation?: boolean;
  /** The project the question was asked in — the links and images in its text resolve there.
   * Unset in a conversation, where that is the open conversation's project. */
  projectSlug?: string | null;
}

/** The run levels a runner launch approval can pick — the approval's response value. */
const RUN_LEVEL_PICKS = ['auto', 'bypassPermissions'] as const;

/** Per-question answer state */
type AnswerMap = Record<number, string | string[]>;

/**
 * An option preview — verbatim on the monospace grid when its layout lives in its columns
 * (two-cell characters pinned to two cells, as the terminal the model drew for), else markdown
 * (prose and lists in the body font, code blocks monospaced).
 */
function ChoicePreviewBody({ text, projectSlug }: { text: string; projectSlug?: string | null }) {
  if (choicePreviewMode(text) === 'verbatim') {
    return (
      <pre
        className="m-0 font-mono text-sm leading-relaxed text-gray-800 dark:text-gray-200 whitespace-pre"
        data-testid="choice-preview"
        data-mode="verbatim"
      >
        {splitGridRuns(text).map((run, i) =>
          run.cells === 0
            ? run.text
            : [...run.text].map((ch, j) => (
                <span key={`${i}:${j}`} className={`inline-block text-center ${run.cells === 2 ? 'w-[2ch]' : 'w-[1ch]'}`}>{ch}</span>
              )),
        )}
      </pre>
    );
  }
  return (
    <div
      className="text-gray-800 dark:text-gray-200"
      data-testid="choice-preview"
      data-mode="markdown"
    >
      <MarkdownRenderer content={text} projectSlug={projectSlug} keepLineBreaks />
    </div>
  );
}

export function InteractiveResponseCard({
  type,
  toolName,
  toolInput,
  choices,
  questions,
  multiSelect = false,
  status,
  response,
  approved,
  errorMessage,
  onRespond,
  disabled = false,
  runLevelChoice = false,
  inConversation = true,
  projectSlug,
}: InteractiveResponseCardProps) {
  const { t } = useTranslation('chat');
  // A person's reject stops the turn on every engine and every approval kind
  // (RU-03.2.3 v2 #15) — one label, set BEFORE the user clicks.
  // Codex file_change approval: the changes array carries the actual patch
  // content — the thing being judged. Rendered as per-file rows with an
  // inline diff, expanded by default for the common single-file case.
  const fileDiffs = useMemo(
    () => (type === 'permission' && toolName ? extractCodexFileDiffs(toolName, toolInput) : []),
    [type, toolName, toolInput]
  );
  const [openDiffIndex, setOpenDiffIndex] = useState<number | null>(() =>
    fileDiffs.length === 1 && fileDiffs[0].hasContent ? 0 : null
  );
  // Per-question answers (keyed by question index)
  const [answers, setAnswers] = useState<AnswerMap>({});
  // Per-question multi-select selections (keyed by question index)
  const [multiSelections, setMultiSelections] = useState<Record<number, Set<string>>>({});
  // Other input state: which question index has "Other" open
  const [otherOpenIndex, setOtherOpenIndex] = useState<number | null>(null);
  const [otherText, setOtherText] = useState('');
  /** A multiSelect question's own "Other" text, by question; a key present = its input is open. */
  const [multiOther, setMultiOther] = useState<Record<number, string>>({});
  const otherInputRef = useRef<HTMLInputElement>(null);
  // Expanded option previews, keyed `${qIndex}:${choice.value}`
  const [openPreviews, setOpenPreviews] = useState<Set<string>>(() => new Set());

  const isDisabled = status === 'responded' || status === 'sending' || disabled;
  const isSending = status === 'sending';
  const isError = status === 'error';
  const isResponded = status === 'responded';

  // Resolve question list: use questions prop, or build from legacy single-question props
  const resolvedQuestions: InteractiveQuestion[] = questions && questions.length > 0
    ? questions
    : type === 'question'
      ? [{
          question: (toolInput?.questions as Array<{ question: string }>)?.[0]?.question ?? '',
          header: (toolInput?.questions as Array<{ header: string }>)?.[0]?.header ?? t('interactive.defaultHeader'),
          choices,
          multiSelect,
        }]
      : [];

  // A plan approval raised outside a turn has no tool card to attach to: it is drawn here with
  // the tool card's own plan body and mode buttons (RU-03.2.3 v2 verify20 #23).
  const isPlanApproval = type === 'permission' && toolName === 'ExitPlanMode' && !runLevelChoice;
  const handlePlanExit = (mode: PlanExitMode) => {
    if (isDisabled) return;
    onRespond?.(true, mode);
  };

  const isMultiQuestion = resolvedQuestions.length > 1;
  const isSingleQuestion = resolvedQuestions.length === 1;

  // --- Permission handlers ---
  const handlePermissionResponse = (approved: boolean) => {
    if (isDisabled) return;
    onRespond?.(approved);
  };

  // --- Single question handlers (direct submit on click) ---
  const handleSingleChoiceClick = (choice: InteractiveChoice) => {
    if (isDisabled) return;
    if (choice.value === '__other__') {
      setOtherOpenIndex(0);
      setTimeout(() => otherInputRef.current?.focus(), 0);
      return;
    }
    if (resolvedQuestions[0]?.multiSelect) {
      setMultiSelections((prev) => {
        const current = new Set(prev[0] || []);
        if (current.has(choice.value)) current.delete(choice.value);
        else current.add(choice.value);
        return { ...prev, 0: current };
      });
    } else {
      onRespond?.(true, choice.value);
    }
  };

  // A multiSelect answer: the ticked options plus the question's own "Other" text, if any
  // (RU-03.2.3 v2 #7 — free text was offered only to single-select questions). The answer is a set:
  // text naming an already ticked option adds nothing (verify3 new-1).
  const multiAnswer = (qIndex: number): string[] => {
    const picks = Array.from(multiSelections[qIndex] || []);
    const text = (multiOther[qIndex] ?? '').trim();
    return text && !picks.includes(text) ? [...picks, text] : picks;
  };

  const handleSingleMultiSubmit = () => {
    const values = multiAnswer(0);
    if (values.length === 0 || isDisabled) return;
    onRespond?.(true, values);
  };

  const closeMultiOther = (qIndex: number) => setMultiOther((prev) => {
    const next = { ...prev };
    delete next[qIndex];
    return next;
  });

  const handleMultiOtherKeyDown = (e: React.KeyboardEvent, qIndex: number, standalone: boolean) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      // A lone question submits as its submit button would; in a set, the set's button submits.
      if (standalone) handleSingleMultiSubmit();
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      closeMultiOther(qIndex);
    }
  };

  // --- Multi-question handlers ---
  const handleMultiQuestionChoice = (qIndex: number, choice: InteractiveChoice) => {
    if (isDisabled) return;
    if (choice.value === '__other__') {
      setOtherOpenIndex(qIndex);
      setOtherText('');
      setTimeout(() => otherInputRef.current?.focus(), 0);
      return;
    }
    const q = resolvedQuestions[qIndex];
    if (q?.multiSelect) {
      setMultiSelections((prev) => {
        const current = new Set(prev[qIndex] || []);
        if (current.has(choice.value)) current.delete(choice.value);
        else current.add(choice.value);
        return { ...prev, [qIndex]: current };
      });
    } else {
      setAnswers((prev) => ({ ...prev, [qIndex]: choice.value }));
    }
  };

  const handleOtherSubmitForQuestion = (qIndex: number) => {
    const trimmed = otherText.trim();
    if (!trimmed || isDisabled) return;
    setAnswers((prev) => ({ ...prev, [qIndex]: trimmed }));
    setOtherOpenIndex(null);
    setOtherText('');
  };

  const handleOtherKeyDown = (e: React.KeyboardEvent, qIndex: number) => {
    // An Enter that confirms an IME composition (Japanese conversion, Korean syllable)
    // is not a submit — as in the chat input (RU-03.2.3 v2 #8).
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (isSingleQuestion) {
        // Single question: submit directly
        const trimmed = otherText.trim();
        if (trimmed && !isDisabled) onRespond?.(true, trimmed);
      } else {
        handleOtherSubmitForQuestion(qIndex);
      }
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      setOtherOpenIndex(null);
      setOtherText('');
    }
  };

  // Check if all multi-questions are answered
  const allMultiQuestionsAnswered = resolvedQuestions.every((q, i) => {
    if (q.multiSelect) {
      return multiAnswer(i).length > 0;
    }
    return answers[i] !== undefined;
  });

  const handleMultiQuestionSubmit = () => {
    if (!allMultiQuestionsAnswered || isDisabled) return;
    // Build answer map: question text → answer value
    const answerMap: Record<string, string | string[]> = {};
    resolvedQuestions.forEach((q, i) => {
      if (q.multiSelect) {
        answerMap[q.question] = multiAnswer(i);
      } else {
        answerMap[q.question] = answers[i] as string;
      }
    });
    onRespond?.(true, answerMap);
  };

  // --- Option preview ---
  // An option with a preview carries its own toggle at the right edge of its row; the
  // preview opens right under that option. Opening it is not answering (a single-select
  // option still answers on its own click), and it stays usable while the card is locked
  // or answered — looking is not answering.
  const previewKey = (qIndex: number, choice: InteractiveChoice) => `${qIndex}:${choice.value}`;
  const togglePreview = (key: string) => setOpenPreviews((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  /** The toggle at the right edge of an option row (rendered only for options with a preview). */
  const renderPreviewToggle = (qIndex: number, choice: InteractiveChoice) => {
    const key = previewKey(qIndex, choice);
    const isOpen = openPreviews.has(key);
    return (
      <button
        type="button"
        onClick={() => togglePreview(key)}
        aria-expanded={isOpen}
        aria-label={`${t('interactive.showPreview')}: ${choice.label}`}
        className={`flex shrink-0 items-center gap-1 self-stretch rounded-r-md border-l px-2.5 text-xs transition-colors
          ${isOpen
            ? 'border-gray-300 bg-gray-100 text-gray-800 dark:border-surface-line-strong dark:bg-surface-subtle dark:text-gray-100'
            : 'border-gray-200 text-gray-500 hover:bg-gray-100 hover:text-gray-700 dark:border-surface-line dark:text-gray-400 dark:hover:bg-surface-subtle dark:hover:text-gray-200'}`}
        data-testid="choice-preview-toggle"
      >
        <Eye className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{t('interactive.showPreview')}</span>
        {isOpen ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        )}
      </button>
    );
  };

  /** The opened preview, right under its option. */
  const renderPreviewPanel = (qIndex: number, choice: InteractiveChoice) => {
    if (!choice.preview || !openPreviews.has(previewKey(qIndex, choice))) return null;
    return (
      <div
        className="mt-1.5 mb-1 max-h-80 overflow-auto rounded-md border border-gray-200 bg-white p-3
          dark:border-surface-line dark:bg-surface-page"
        data-testid="choice-preview-panel"
      >
        <ChoicePreviewBody text={choice.preview} projectSlug={projectSlug} />
      </div>
    );
  };

  /** An answered (or history) card: the picked option's preview behind one labelled toggle. */
  const renderAnsweredPreview = (qIndex: number, choice: InteractiveChoice) => {
    if (!choice.preview) return null;
    const key = previewKey(qIndex, choice);
    const isOpen = openPreviews.has(key);
    return (
      <div className="min-w-0">
        <button
          type="button"
          onClick={() => togglePreview(key)}
          className="flex items-center gap-1 mt-1 max-w-full text-xs text-gray-500 hover:text-gray-700
            dark:text-gray-400 dark:hover:text-gray-200 transition-colors"
          aria-expanded={isOpen}
          data-testid="choice-preview-toggle"
        >
          {isOpen ? (
            <ChevronDown className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
          )}
          <span className="min-w-0 truncate">{`${t('interactive.showPreview')}: ${choice.label}`}</span>
        </button>
        {renderPreviewPanel(qIndex, choice)}
      </div>
    );
  };

  /** The option values a responded card answered for a question (none for an unanswered history card). */
  const answeredValues = (q: InteractiveQuestion): string[] => {
    if (!response) return [];
    if (typeof response === 'object' && !Array.isArray(response)) {
      const value = response[q.question];
      return value === undefined ? [] : Array.isArray(value) ? value : [value];
    }
    if (!isSingleQuestion) return [];
    return Array.isArray(response) ? response : [response];
  };
  const answersByQuestion = isResponded && type === 'question' ? resolvedQuestions.map(answeredValues) : [];

  // --- A closed question (answered, or a history question nobody answered) ---
  // Closing takes away what would answer again (option buttons, "Other", submit) — never
  // what was asked: the question text stays, so a question nobody saw can still be read
  // (RU-03.2.3 v2 #22). An answered question shows its own answer under it; an unanswered
  // one shows its options dimmed and unpressable.
  const renderClosedQuestion = (q: InteractiveQuestion, qIndex: number) => {
    const values = answersByQuestion[qIndex] ?? [];
    return (
      <div
        key={qIndex}
        className={qIndex > 0 ? 'mt-3 pt-3 border-t border-gray-100 dark:border-surface-line' : ''}
        data-testid="closed-question"
      >
        {isMultiQuestion && q.header && (
          <div className="mb-1 text-xs font-medium text-blue-500 dark:text-blue-400">{q.header}</div>
        )}
        <div className="text-sm text-gray-600 dark:text-gray-300" data-testid="question-text">
          <MarkdownRenderer content={q.question} projectSlug={projectSlug} keepLineBreaks />
        </div>
        {values.length > 0 && (
          <>
            <div className="flex items-center gap-2 mt-2 text-sm animate-fadeIn" aria-live="polite" data-testid="question-answer">
              <CheckCircle className="w-4 h-4 flex-shrink-0 text-blue-500" aria-hidden="true" />
              <span className="min-w-0 break-words text-gray-700 dark:text-gray-200">{values.join(', ')}</span>
            </div>
            {/* The picked option's preview stays, so it stays visible what the choice was made on */}
            {values.map((value) => {
              const choice = q.choices.find((c) => c.value === value);
              return choice ? <div key={choice.value}>{renderAnsweredPreview(qIndex, choice)}</div> : null;
            })}
          </>
        )}
        {!response && q.choices.length > 0 && (
          <div className="flex flex-wrap gap-2 mt-2" data-testid="unanswered-choices">
            {q.choices.map((choice) => (
              <button
                key={choice.value}
                type="button"
                disabled
                className="max-w-full min-w-0 px-3 py-1.5 text-left text-sm whitespace-normal break-words rounded-md border
                  border-gray-300 text-gray-700 dark:border-surface-line-strong dark:text-gray-200
                  opacity-50 cursor-not-allowed"
              >
                <span className="block">{choice.label}</span>
                {choice.description && (
                  <span className="block mt-0.5 text-xs text-gray-500 dark:text-gray-400">{choice.description}</span>
                )}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  };

  // --- Response summary ---
  const renderResponseSummary = () => {
    if (!isResponded) return null;

    if (type === 'permission') {
      // A run-level approval answers with the picked level. The outcome is the answer's
      // flag, never its display text — that text is in whatever language it was set in.
      const pickedLevel = runLevelChoice && RUN_LEVEL_PICKS.find((level) => level === response);
      const isApproved = pickedLevel ? true : approved;
      if (isApproved === undefined) {
        // Answered, but not known how (settled on reconnect after the engine moved on).
        return (
          <div className="flex items-center gap-2 mt-2 text-sm animate-fadeIn" aria-live="polite" data-testid="permission-outcome-unknown">
            <MinusCircle className="w-4 h-4 text-gray-400" aria-hidden="true" />
            {typeof response === 'string' && (
              <span className="text-gray-500 dark:text-gray-400">{response}</span>
            )}
          </div>
        );
      }
      return (
        <div className="flex items-center gap-2 mt-2 text-sm animate-fadeIn" aria-live="polite">
          {isApproved ? (
            <>
              <CheckCircle className="w-4 h-4 text-green-500" aria-hidden="true" />
              <span className="text-green-700 dark:text-green-400">
                {pickedLevel === 'auto'
                  ? t('interactive.ranAtAuto')
                  : pickedLevel === 'bypassPermissions'
                    ? t('interactive.ranAtBypass')
                    : t('interactive.approved')}
              </span>
            </>
          ) : (
            <>
              <XCircle className="w-4 h-4 text-red-500" aria-hidden="true" />
              <span className="text-red-700 dark:text-red-400">{t('interactive.rejected')}</span>
            </>
          )}
        </div>
      );
    }

    // Closed with no answer to show: every live transition to 'responded' carries
    // one, so this is a history question nobody answered.
    if (!response) {
      return (
        <div className="flex items-center gap-2 mt-2 text-sm animate-fadeIn" aria-live="polite">
          <MinusCircle className="w-4 h-4 text-gray-400" aria-hidden="true" />
          <span className="text-gray-500 dark:text-gray-400">{t('interactive.unanswered')}</span>
        </div>
      );
    }

    // Each question carries its own answer under it (renderClosedQuestion) — this line is
    // only for an answer that names no question (a plain-text result of a question set).
    if (answersByQuestion.some((values) => values.length > 0)) return null;
    return (
      <div className="flex items-center gap-2 mt-2 text-sm animate-fadeIn" aria-live="polite">
        <CheckCircle className="w-4 h-4 text-blue-500" aria-hidden="true" />
        <span className="min-w-0 text-gray-700 dark:text-gray-200">
          {typeof response === 'object' && !Array.isArray(response)
            ? Object.values(response).map((v) => Array.isArray(v) ? v.join(', ') : v).join(' | ')
            : Array.isArray(response)
              ? response.join(', ')
              : response}
        </span>
      </div>
    );
  };

  // --- Render a single question section ---
  const renderQuestionSection = (q: InteractiveQuestion, qIndex: number, standalone: boolean) => {
    const selectedForMulti = multiSelections[qIndex] || new Set<string>();
    const selectedSingle = answers[qIndex] as string | undefined;
    // When any single-select option carries a description (CLI now scrapes these off-screen, SDK
    // always had them), lay the options out as full-width cards with the description under each label
    // instead of bare wrapped buttons whose description only showed on hover — the "선택지가 단순" fix.
    // A preview needs the same full-width row for its toggle.
    const hasOptionDescriptions = q.choices.some((c) => c.description || c.preview);

    return (
      <div key={qIndex} className={!standalone && qIndex > 0 ? 'mt-4 pt-3 border-t border-gray-100 dark:border-surface-line' : ''}>
        {/* Question header (for multi-question, show per-question header) */}
        {!standalone && (
          <div className="flex items-center gap-1.5 mb-1">
            <span className="text-xs font-medium text-blue-500 dark:text-blue-400">{q.header}</span>
          </div>
        )}
        {/* The question is Markdown: an asker lays a decision out in sections, lists and tables
            (GroveSpec's FORMATS "Layout"), which plain text showed as one block of symbols.
            Line breaks inside a paragraph are still kept — a Codex question has no per-option
            description field, so askers list each option's explanation as lines under it. */}
        <div
          className="text-sm text-gray-600 dark:text-gray-300 mb-2"
          data-testid="question-text"
        >
          <MarkdownRenderer content={q.question} projectSlug={projectSlug} keepLineBreaks />
        </div>

        {q.multiSelect ? (
          /* Multi-select: checkboxes */
          <div className="space-y-1.5">
            {q.choices.map((choice) => {
              const isChecked = selectedForMulti.has(choice.value);
              const colors = isChecked
                ? 'border-blue-300 bg-blue-50 dark:border-blue-700 dark:bg-blue-900/20'
                : 'border-gray-300 dark:border-surface-line';
              const optionLabel = (framed: boolean) => (
                <label
                  className={`flex items-start gap-2 p-2 cursor-pointer transition-colors
                    ${framed ? 'min-w-0 flex-1 rounded-l-md' : `rounded-md border ${colors}`}
                    ${isChecked ? '' : 'hover:bg-gray-50 dark:hover:bg-surface-subtle/50'}
                    ${isDisabled ? 'opacity-50 cursor-not-allowed' : ''}`}
                >
                  <input
                    type="checkbox"
                    checked={isChecked}
                    onChange={() => standalone ? handleSingleChoiceClick(choice) : handleMultiQuestionChoice(qIndex, choice)}
                    disabled={isDisabled}
                    className="mt-0.5 rounded border-gray-300 text-blue-500 focus:ring-blue-500"
                    aria-label={choice.label}
                  />
                  <div className="min-w-0">
                    <span className="text-sm text-gray-700 dark:text-gray-200 break-words">{choice.label}</span>
                    {choice.description && (
                      <p className="text-xs text-gray-500 dark:text-gray-300 mt-0.5 break-words">{choice.description}</p>
                    )}
                  </div>
                </label>
              );
              return (
                <div key={choice.value}>
                  {choice.preview ? (
                    <div className={`flex min-w-0 items-stretch rounded-md border transition-colors ${colors}`}>
                      {optionLabel(true)}
                      {renderPreviewToggle(qIndex, choice)}
                    </div>
                  ) : (
                    optionLabel(false)
                  )}
                  {renderPreviewPanel(qIndex, choice)}
                </div>
              );
            })}
            {/* "Other" — the same free-text entry single-select questions get, hidden by the
                same rule; its text joins the ticked options (RU-03.2.3 v2 #7). */}
            {q.hasCustomOption !== false && (multiOther[qIndex] === undefined ? (
              <button
                onClick={() => !isDisabled && setMultiOther((prev) => ({ ...prev, [qIndex]: '' }))}
                disabled={isDisabled}
                className="block w-full px-3 py-2 text-left text-sm rounded-md border border-dashed
                  border-gray-300 hover:bg-gray-100 text-gray-500
                  dark:border-surface-line-strong dark:hover:bg-surface-subtle dark:text-gray-300
                  disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                aria-label={t('interactive.otherOption')}
              >
                {t('interactive.otherButton')}
              </button>
            ) : (
              <input
                autoFocus
                type="text"
                value={multiOther[qIndex]}
                onChange={(e) => setMultiOther((prev) => ({ ...prev, [qIndex]: e.target.value.slice(0, 1000) }))}
                onKeyDown={(e) => handleMultiOtherKeyDown(e, qIndex, standalone)}
                maxLength={1000}
                placeholder={t('interactive.otherPlaceholder')}
                disabled={isDisabled}
                className="w-full px-3 py-1.5 text-sm rounded-md border border-gray-300
                  dark:border-surface-line-strong dark:bg-surface-subtle dark:text-gray-200
                  focus:outline-none focus:ring-2 focus:ring-blue-500
                  disabled:opacity-50"
                aria-label={t('interactive.otherInputLabel')}
              />
            ))}
            {/* Single question multi-select: submit button */}
            {standalone && (
              <button
                onClick={handleSingleMultiSubmit}
                disabled={multiAnswer(qIndex).length === 0 || isDisabled}
                className="flex items-center gap-1.5 px-4 py-2 text-sm rounded-md
                  bg-blue-500 hover:bg-blue-600 text-white
                  disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                aria-label={t('interactive.submitSelection')}
              >
                {isSending ? (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Check className="w-4 h-4" aria-hidden="true" />
                )}
                <span>{t('interactive.submit')}</span>
              </button>
            )}
          </div>
        ) : (
          /* Single select: full-width option cards (label + description) when descriptions exist,
             else the original compact wrapped buttons for simple yes/no-style questions. */
          <div className={hasOptionDescriptions ? 'flex flex-col gap-1.5' : 'flex flex-wrap gap-2'}>
            {q.choices.map((choice) => {
              const isPicked = !standalone && selectedSingle === choice.value;
              const colors = isPicked
                ? 'border-blue-400 bg-blue-50 text-blue-700 dark:border-blue-600 dark:bg-blue-900/30 dark:text-blue-300'
                : 'border-gray-300 text-gray-700 dark:border-surface-line-strong dark:text-gray-200';
              const optionButton = (framed: boolean) => (
                <button
                  onClick={() => standalone ? handleSingleChoiceClick(choice) : handleMultiQuestionChoice(qIndex, choice)}
                  disabled={isDisabled}
                  className={`text-sm transition-colors text-left whitespace-normal break-words
                    ${framed
                      ? 'min-w-0 flex-1 rounded-l-md px-3 py-2'
                      : `rounded-md border ${colors} ${hasOptionDescriptions ? 'block w-full px-3 py-2' : 'px-3 py-1.5 max-w-full min-w-0'}`}
                    ${isPicked ? '' : 'hover:bg-gray-100 dark:hover:bg-surface-subtle'}
                    disabled:opacity-50 disabled:cursor-not-allowed`}
                  aria-label={choice.label}
                  title={choice.description}
                >
                  <span className={hasOptionDescriptions ? 'block font-medium' : undefined}>{choice.label}</span>
                  {hasOptionDescriptions && choice.description && (
                    <span className="block text-xs font-normal text-gray-500 dark:text-gray-400 mt-0.5 break-words">
                      {choice.description}
                    </span>
                  )}
                </button>
              );
              return (
                <div key={choice.value} className={hasOptionDescriptions ? 'min-w-0' : 'max-w-full min-w-0'}>
                  {choice.preview ? (
                    <div className={`flex min-w-0 items-stretch rounded-md border ${colors}`}>
                      {optionButton(true)}
                      {renderPreviewToggle(qIndex, choice)}
                    </div>
                  ) : (
                    optionButton(false)
                  )}
                  {renderPreviewPanel(qIndex, choice)}
                </div>
              );
            })}
            {/* "Other" option — hidden when the question explicitly says free text is not
                supported (CLI modals without a "Type something" row, e.g. the resume confirm
                menu). Undefined (SDK questions) keeps it visible. */}
            {q.hasCustomOption !== false && (
              <button
                onClick={() => standalone
                  ? handleSingleChoiceClick({ label: t('interactive.other'), value: '__other__' })
                  : handleMultiQuestionChoice(qIndex, { label: t('interactive.other'), value: '__other__', description: undefined })}
                disabled={isDisabled}
                className={`text-sm rounded-md border border-dashed
                  border-gray-300 hover:bg-gray-100 text-gray-500
                  dark:border-surface-line-strong dark:hover:bg-surface-subtle dark:text-gray-300
                  disabled:opacity-50 disabled:cursor-not-allowed transition-colors
                  ${hasOptionDescriptions ? 'block w-full px-3 py-2 text-left' : 'px-3 py-1.5'}`}
                aria-label={t('interactive.otherOption')}
              >
                {t('interactive.otherButton')}
              </button>
            )}
          </div>
        )}

        {/* "Other" text input for this question */}
        {otherOpenIndex === qIndex && (
          <div className="flex gap-2 mt-2">
            <input
              ref={otherInputRef}
              type="text"
              value={otherText}
              onChange={(e) => setOtherText(e.target.value.slice(0, 1000))}
              onKeyDown={(e) => handleOtherKeyDown(e, qIndex)}
              maxLength={1000}
              placeholder={t('interactive.otherPlaceholder')}
              disabled={isDisabled}
              className="flex-1 px-3 py-1.5 text-sm rounded-md border border-gray-300
                dark:border-surface-line-strong dark:bg-surface-subtle dark:text-gray-200
                focus:outline-none focus:ring-2 focus:ring-blue-500
                disabled:opacity-50"
              aria-label={t('interactive.otherInputLabel')}
            />
            <button
              onClick={() => {
                if (standalone) {
                  const trimmed = otherText.trim();
                  if (trimmed && !isDisabled) onRespond?.(true, trimmed);
                } else {
                  handleOtherSubmitForQuestion(qIndex);
                }
              }}
              disabled={!otherText.trim() || isDisabled}
              className="px-3 py-1.5 text-sm rounded-md bg-blue-500 hover:bg-blue-600 text-white
                disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              aria-label={t('interactive.submitOther')}
            >
              {t('interactive.send')}
            </button>
          </div>
        )}

        {/* Show selected "Other" answer for multi-question */}
        {!standalone && typeof answers[qIndex] === 'string' && !q.choices.some((c) => c.value === answers[qIndex]) && (
          <div className="mt-1 text-xs text-blue-600 dark:text-blue-400">
            {t('interactive.otherResponse', { response: answers[qIndex] })}
          </div>
        )}
      </div>
    );
  };

  // Header text — friendly tool label (codex snake_case identifiers map to
  // "Command"/"File Change"/… via the shared toolUtils presentation layer)
  const headerText = type === 'permission'
    ? t('interactive.permissionRequest', { toolName: toolName ? getToolDisplayName(toolName) : toolName })
    : isMultiQuestion
      ? t('interactive.defaultHeader')
      : resolvedQuestions[0]?.header || t('interactive.defaultHeader');

  return (
    <div
      className={`${inConversation ? 'max-w-[80%]' : 'w-full'} rounded-lg border shadow-sm bg-gray-50 dark:bg-surface-raised animate-fadeInUp motion-reduce:animate-none`}
      role="group"
      aria-labelledby={`interactive-header-${toolName || 'question'}`}
      data-testid="interactive-response-card"
    >
      {/* Header */}
      <div className="flex items-center gap-2 px-4 py-3 border-b border-gray-100 dark:border-surface-line">
        {type === 'permission' ? (
          <Shield className="w-4 h-4 text-amber-500" aria-hidden="true" />
        ) : (
          <MessageSquare className="w-4 h-4 text-blue-500" aria-hidden="true" />
        )}
        <span
          id={`interactive-header-${toolName || 'question'}`}
          className="min-w-0 text-sm font-medium text-gray-700 dark:text-gray-200"
        >
          {headerText}
        </span>
        {isSending && (
          <Loader2 className="w-4 h-4 text-blue-500 animate-spin ml-auto" aria-label={t('interactive.sending')} />
        )}
      </div>

      {/* Body */}
      <div className="px-4 py-3">
        {/* Permission mode: description + Approve/Reject buttons */}
        {isPlanApproval && (
          <div className="mb-3" data-testid="plan-approval">
            <PlanContent {...readPlanInput(toolInput)} defaultExpanded />
            {!isResponded && (
              <PlanExitButtons onPick={handlePlanExit} onReject={() => handlePermissionResponse(false)} disabled={isDisabled} />
            )}
          </div>
        )}
        {type === 'permission' && !isPlanApproval && toolInput && (
          fileDiffs.length > 0 ? (
            // Codex file_change approval: per-file rows with the actual patch
            // content inline — what is being approved, not just where.
            <div className="mb-3 space-y-1" data-testid="approval-file-diffs">
              {fileDiffs.map((d, i) => (
                <div key={`${d.path}-${i}`}>
                  <div className="flex items-center gap-2 min-w-0 text-sm text-gray-600 dark:text-gray-300">
                    {d.hasContent && (
                      <button
                        type="button"
                        onClick={() => setOpenDiffIndex(openDiffIndex === i ? null : i)}
                        className="flex-shrink-0 hover:text-gray-800 dark:hover:text-gray-100 transition-colors"
                        aria-expanded={openDiffIndex === i}
                        aria-label={t('tool.showDiff')}
                      >
                        {openDiffIndex === i ? (
                          <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
                        )}
                      </button>
                    )}
                    {d.kind && (
                      <span
                        className={`flex-shrink-0 font-mono text-xs ${
                          d.kind === 'add'
                            ? 'text-green-600 dark:text-green-400'
                            : d.kind === 'delete'
                              ? 'text-red-600 dark:text-red-400'
                              : 'text-blue-600 dark:text-blue-400'
                        }`}
                      >
                        [{d.kind}]
                      </span>
                    )}
                    <span className="min-w-0 truncate" title={d.path}>{d.path}</span>
                    {d.hasContent && (
                      <span className="flex-shrink-0 text-xs whitespace-nowrap">
                        <span className="text-green-600 dark:text-green-400">+{d.added}</span>
                        <span className="text-gray-400">/</span>
                        <span className="text-red-600 dark:text-red-400">-{d.removed}</span>
                      </span>
                    )}
                  </div>
                  {openDiffIndex === i && d.hasContent && (
                    <div className="mt-1 h-56 overflow-hidden rounded border border-gray-200 dark:border-surface-line">
                      <LazyDiffViewer
                        filePath={d.path}
                        original={d.before}
                        modified={d.after}
                        layout="inline"
                        responsiveLayout={false}
                        readOnly={true}
                      />
                    </div>
                  )}
                </div>
              ))}
            </div>
          ) : (
          <p className="text-sm text-gray-600 dark:text-gray-300 mb-3 line-clamp-3">
            {typeof toolInput.command === 'string'
              ? toolInput.command
              : typeof toolInput.file_path === 'string'
                ? toolInput.file_path
                : typeof toolInput.prompt === 'string'
                  ? toolInput.prompt
                  : Array.isArray(toolInput.changes)
                    // Codex file_change approval fallback: extraction came up
                    // empty (e.g. entries without paths) — keep the flat
                    // summary of the changes array ({path, kind:{type}, diff})
                    ? (toolInput.changes as Array<{ path?: string; kind?: { type?: string } | string }>)
                        .map((c) => {
                          const kind = typeof c.kind === 'string' ? c.kind : c.kind?.type;
                          return `${kind ? `[${kind}] ` : ''}${c.path ?? ''}`.trim();
                        })
                        .filter(Boolean)
                        .join(', ')
                    : JSON.stringify(toolInput).slice(0, 200)}
          </p>
          )
        )}
        {type === 'permission' && runLevelChoice && !isResponded && (
          <div data-testid="run-level-choice">
            <p className="text-xs text-gray-500 dark:text-gray-400 mb-2">{t('interactive.runLevelHint')}</p>
            <div className="flex flex-wrap gap-2">
              <button
                onClick={() => !isDisabled && onRespond?.(true, 'auto')}
                disabled={isDisabled}
                data-testid="run-level-auto"
                className="flex items-center gap-1.5 px-4 py-2 text-sm rounded-md border
                  bg-green-50 hover:bg-green-100 text-green-700 border-green-200
                  dark:bg-green-900/20 dark:hover:bg-green-900/40 dark:text-green-400 dark:border-green-800
                  disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                <Check className="w-4 h-4" aria-hidden="true" />
                {t('interactive.runAtAuto')}
              </button>
              <button
                onClick={() => !isDisabled && onRespond?.(true, 'bypassPermissions')}
                disabled={isDisabled}
                data-testid="run-level-bypass"
                className="flex items-center gap-1.5 px-4 py-2 text-sm rounded-md border
                  bg-amber-50 hover:bg-amber-100 text-amber-800 border-amber-200
                  dark:bg-amber-900/20 dark:hover:bg-amber-900/40 dark:text-amber-300 dark:border-amber-800
                  disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                <Check className="w-4 h-4" aria-hidden="true" />
                {t('interactive.runAtBypass')}
              </button>
              <button
                onClick={() => handlePermissionResponse(false)}
                disabled={isDisabled}
                className="flex items-center gap-1.5 px-4 py-2 text-sm rounded-md border
                  bg-red-50 hover:bg-red-100 text-red-700 border-red-200
                  dark:bg-red-900/20 dark:hover:bg-red-900/40 dark:text-red-400 dark:border-red-800
                  disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                aria-label={t('interactive.rejectStopsTurn')}
                title={t('interactive.rejectStopsTurnHint')}
              >
                <X className="w-4 h-4" aria-hidden="true" />
                {t('interactive.rejectStopsTurn')}
              </button>
            </div>
          </div>
        )}
        {type === 'permission' && !runLevelChoice && !isPlanApproval && !isResponded && (
          <div className="flex gap-2">
            <button
              onClick={() => handlePermissionResponse(true)}
              disabled={isDisabled}
              className="flex items-center gap-1.5 px-4 py-2 text-sm rounded-md border
                bg-green-50 hover:bg-green-100 text-green-700 border-green-200
                dark:bg-green-900/20 dark:hover:bg-green-900/40 dark:text-green-400 dark:border-green-800
                disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              aria-label={t('interactive.approve')}
            >
              {isSending ? (
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              ) : (
                <Check className="w-4 h-4" aria-hidden="true" />
              )}
              <span>{t('interactive.approve')}</span>
            </button>
            <button
              onClick={() => handlePermissionResponse(false)}
              disabled={isDisabled}
              className="flex items-center gap-1.5 px-4 py-2 text-sm rounded-md border
                bg-red-50 hover:bg-red-100 text-red-700 border-red-200
                dark:bg-red-900/20 dark:hover:bg-red-900/40 dark:text-red-400 dark:border-red-800
                disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              aria-label={t('interactive.rejectStopsTurn')}
              title={t('interactive.rejectStopsTurnHint')}
            >
              {isSending ? (
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              ) : (
                <X className="w-4 h-4" aria-hidden="true" />
              )}
              <span>{t('interactive.rejectStopsTurn')}</span>
            </button>
          </div>
        )}

        {/* Question mode: single or multi-question */}
        {type === 'question' && !isResponded && (
          <div>
            {resolvedQuestions.map((q, i) =>
              renderQuestionSection(q, i, isSingleQuestion)
            )}

            {/* Multi-question submit button */}
            {isMultiQuestion && (
              <button
                onClick={handleMultiQuestionSubmit}
                disabled={!allMultiQuestionsAnswered || isDisabled}
                className="flex items-center gap-1.5 px-4 py-2 mt-4 text-sm rounded-md
                  bg-blue-500 hover:bg-blue-600 text-white
                  disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                aria-label={t('interactive.submitAll')}
              >
                {isSending ? (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Check className="w-4 h-4" aria-hidden="true" />
                )}
                <span>{t('interactive.submitProgress', { count: Object.keys(answers).length + Object.values(multiSelections).filter((s) => s.size > 0).length, total: resolvedQuestions.length })}</span>
              </button>
            )}
          </div>
        )}

        {type === 'question' && isResponded && resolvedQuestions.map(renderClosedQuestion)}
        {/* Response summary (responded state) */}
        {renderResponseSummary()}

        {/* Error message */}
        {isError && errorMessage && (
          <div className="flex items-center gap-2 mt-2 text-sm text-red-600 dark:text-red-400" role="alert">
            <AlertCircle className="w-4 h-4 flex-shrink-0" aria-hidden="true" />
            <span>{errorMessage}</span>
          </div>
        )}
      </div>
    </div>
  );
}
