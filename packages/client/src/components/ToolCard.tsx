/**
 * ToolCard - Unified tool call card for both streaming and history
 * Renders identical UI regardless of data source (StreamingSegment or HistoryMessage).
 * [Source: Story 3.5/4.8 refactor - Unified tool card]
 */

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router-dom';
import { CheckCircle, XCircle, CircleDashed, ChevronRight, ChevronDown, Loader2, Files, ShieldCheck, ShieldX } from 'lucide-react';
import { ToolPathDisplay } from './ToolPathDisplay';
import { LazyDiffViewer } from './LazyDiffViewer';
import { ToolResultRenderer } from './ToolResultRenderer';
import { getToolIcon, getToolDisplayName, getToolDisplayInfo, formatDuration, parseToolChecklist, engineFailureReasonKey } from '../utils/toolUtils';
import { extractCodexFileDiffs } from '../utils/codexDiff';
import { openProjectFile } from '../utils/fileOpenUtils';
import { isImagePath } from '../utils/languageDetect';
import { useProjectStore } from '../stores/projectStore';
import { useImageViewerStore } from '../stores/imageViewerStore';
import { usePermissionTimeout } from '../hooks/usePermissionTimeout';
import { sanitizeToolResultContent } from '@hammoc/shared';
import type { ImageRef } from '@hammoc/shared';
import { PlanContent, PlanExitButtons, readPlanInput, type PlanExitMode } from './PlanApproval';
import { ProvisionalBadge } from './ProvisionalBadge';
import type { TaskChecklistRow } from '../utils/taskChecklist';

export type { PlanExitMode } from './PlanApproval';

export interface ToolCardProps {
  toolName: string;
  toolInput?: Record<string, unknown>;
  /** 'noResult' = a settled record holds the call but no result for it (the engine died
   *  before one was written) — whether it ran is unknown, so it reads neither done nor failed. */
  status: 'pending' | 'completed' | 'error' | 'denied' | 'noResult';
  /** Real-time timer start (ms timestamp, streaming pending only) */
  startedAt?: number;
  /** Final duration in ms (streaming completed) */
  duration?: number;
  /** Tool output text */
  output?: string;
  /** Pictures the tool produced (URL refs). Rendered inline as thumbnails that
   *  open the image viewer — a tool that answers with an image (Codex
   *  imageGeneration, MCP tools returning image content) has nothing useful to
   *  say in `output` alone. */
  images?: ImageRef[];
  /** Merged result output for collapsible display (Bash/Grep history) */
  resultOutput?: string;
  /** Whether the denial was user-initiated (vs tool failure) */
  isUserDenied?: boolean;
  /** Permission request status (streaming only) */
  permissionStatus?: 'waiting' | 'approved' | 'denied';
  /** Callback when user responds to permission request */
  onPermissionRespond?: (approved: boolean) => void;
  /** Callback for ExitPlanMode: approve with specific permission mode */
  onPlanModeExit?: (mode: PlanExitMode) => void;
  /** When true, render with background-flow styling (amber accents) */
  isBackgroundFlow?: boolean;
  /** Story 37.11/37.12: a CLI screen-scrape live estimate (not yet the file-parsed canonical) — shows a
   *  "preview" chip beside the tool name. Undefined/false for SDK + history cards (no chip). */
  provisional?: boolean;
  /** Replayed task list as of this call (see utils/taskChecklist). When present the card renders
   *  the whole list instead of its own one-line result, and reads as a task-list card. */
  taskChecklist?: TaskChecklistRow[];
}

/** Real-time elapsed timer for pending tool calls */
function ToolTimer({ startedAt, hidden }: { startedAt: number; hidden?: boolean }) {
  const { t } = useTranslation('chat');
  const [elapsed, setElapsed] = useState(() => Date.now() - startedAt);
  const pausedAtRef = useRef<number | null>(null);
  const offsetRef = useRef(0);
  /** The start the paused time is counted against. */
  const offsetStartRef = useRef(startedAt);

  useEffect(() => {
    // A new start (a tool progress event re-syncs it to "now − execution elapsed") already
    // leaves the permission wait out — the wait counted against the old start no longer
    // applies (RU-03.2.3 v2 #12).
    if (offsetStartRef.current !== startedAt) {
      offsetStartRef.current = startedAt;
      offsetRef.current = 0;
      if (pausedAtRef.current != null) pausedAtRef.current = Date.now();
    }
    if (hidden) {
      // Pause: remember when we paused
      pausedAtRef.current = Date.now();
      return;
    }
    // Resume: accumulate paused duration
    if (pausedAtRef.current != null) {
      offsetRef.current += Date.now() - pausedAtRef.current;
      pausedAtRef.current = null;
    }
    const interval = setInterval(() => {
      setElapsed(Date.now() - startedAt - offsetRef.current);
    }, 1000);
    return () => clearInterval(interval);
  }, [startedAt, hidden]);

  if (hidden) return null;

  return (
    <span className="text-xs text-gray-500 dark:text-gray-400 ml-auto" aria-label={t('tool.executionTime', { duration: formatDuration(elapsed) })}>
      {formatDuration(elapsed)}
    </span>
  );
}

/** Collapsible tool result section */
function CollapsibleResult({ toolName, toolInput, result }: { toolName: string; toolInput?: Record<string, unknown>; result: string }) {
  const { t } = useTranslation('chat');
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="mt-2 border-t border-gray-300 dark:border-surface-line-strong pt-2">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="flex items-center gap-1 text-xs text-gray-500 dark:text-gray-300 hover:text-gray-700 dark:hover:text-gray-300 transition-colors"
        aria-expanded={expanded}
      >
        {expanded ? <ChevronDown className="w-3 h-3" aria-hidden="true" /> : <ChevronRight className="w-3 h-3" aria-hidden="true" />}
        <span>{t('tool.showResult')}</span>
      </button>
      {expanded && (
        <div className="mt-1">
          <ToolResultRenderer toolName={toolName} toolInput={toolInput} result={result} />
        </div>
      )}
    </div>
  );
}

/**
 * Thumbnails for images a tool returned. Mirrors the attachment strip on user
 * messages: thumbnail when one exists, full image otherwise, click to open the
 * viewer, and a text placeholder when the file cannot be fetched — a broken
 * <img> icon would read as "the tool failed" when it only means the file moved.
 */
function ToolImageStrip({ images }: { images: ImageRef[] }) {
  const { t } = useTranslation('chat');
  const [failed, setFailed] = useState<Set<number>>(() => new Set());

  return (
    <div className="mt-2 flex flex-wrap gap-2" data-testid="tool-result-images">
      {images.map((img, idx) =>
        img.url && !failed.has(idx) ? (
          <img
            key={`${img.url}-${idx}`}
            src={img.thumbnailUrl ?? img.url}
            alt={img.name || t('tool.producedImage', { index: idx + 1 })}
            className="max-w-[240px] max-h-[180px] rounded border border-gray-300 dark:border-surface-line-strong object-contain cursor-pointer hover:opacity-90"
            onClick={() => useImageViewerStore.getState().openImageViewerUrls(images, idx)}
            onError={() => setFailed((prev) => new Set(prev).add(idx))}
          />
        ) : (
          <div
            key={`${img.url}-${idx}`}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-gray-200 dark:bg-gray-600 rounded text-xs text-gray-500 dark:text-gray-300"
          >
            <span>{'\u{1F5BC}'}</span>
            <span className="[overflow-wrap:anywhere]">{img.name || t('tool.producedImage', { index: idx + 1 })}</span>
          </div>
        )
      )}
    </div>
  );
}

/** Extract diff data from Edit/Write tool input */
function extractDiffData(toolName: string, toolInput?: Record<string, unknown>) {
  const filePath = typeof toolInput?.file_path === 'string' ? toolInput.file_path : '';
  if (toolName === 'Edit') {
    const original = typeof toolInput?.old_string === 'string' ? toolInput.old_string : '';
    const modified = typeof toolInput?.new_string === 'string' ? toolInput.new_string : '';
    return { filePath, original, modified };
  }
  // Write
  const modified = typeof toolInput?.content === 'string' ? toolInput.content : '';
  return { filePath, original: '', modified };
}

/** Compute approximate line changes */
function computeLineChanges(original: string, modified: string): { added: number; removed: number } {
  const countLines = (s: string) => (s ? s.split('\n').length : 0);
  return {
    added: countLines(modified),
    removed: countLines(original),
  };
}

/** Strip SDK XML wrapper tags + <system-reminder> blocks from tool output */
function stripXmlWrapperTags(text: string | undefined): string | undefined {
  if (!text) return text;
  return sanitizeToolResultContent(text);
}

export function ToolCard({
  toolName,
  toolInput,
  status,
  startedAt,
  duration,
  output: rawOutput,
  images,
  resultOutput: rawResultOutput,
  isUserDenied,
  permissionStatus,
  onPermissionRespond,
  onPlanModeExit,
  isBackgroundFlow,
  provisional,
  taskChecklist,
}: ToolCardProps) {
  const { t } = useTranslation('chat');
  const { projectSlug } = useParams<{ projectSlug: string }>();
  usePermissionTimeout(permissionStatus, onPermissionRespond);
  const output = stripXmlWrapperTags(rawOutput);
  const resultOutput = stripXmlWrapperTags(rawResultOutput);
  const [showDiffViewer, setShowDiffViewer] = useState(false);
  const [isPathExpanded, setIsPathExpanded] = useState(false);

  // A card carrying a replayed task list presents as a task-list card whatever
  // call produced it — a create/update is shown as the resulting list.
  const showsTaskList = !!taskChecklist && taskChecklist.length > 0;
  const displayToolName = showsTaskList ? 'TaskList' : toolName;

  const toolDisplayName = getToolDisplayName(displayToolName);
  const displayInfo = getToolDisplayInfo(toolName, toolInput);
  const ToolIcon = getToolIcon(displayToolName);

  const isEditWrite = toolName === 'Edit' || toolName === 'Write';
  const diffData = isEditWrite ? extractDiffData(toolName, toolInput) : null;
  const lineChanges = diffData ? computeLineChanges(diffData.original, diffData.modified) : null;

  // Codex file edits (live 'file_change' / restored 'apply_patch') carry their
  // patch content in the card input — surface it with the same diff affordance
  // Edit/Write gets, one row per touched file.
  const codexDiffs = useMemo(
    () =>
      toolName === 'file_change' || toolName === 'apply_patch'
        ? extractCodexFileDiffs(toolName, toolInput)
        : [],
    [toolName, toolInput]
  );
  const hasCodexDiffs = codexDiffs.length > 0;
  const [codexDiffIndex, setCodexDiffIndex] = useState<number | null>(null);
  const [expandedCodexPaths, setExpandedCodexPaths] = useState<ReadonlySet<number>>(() => new Set());
  const toggleCodexPath = useCallback((i: number) => {
    setExpandedCodexPaths((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  }, []);

  // Open file in editor panel
  const projectRoot = useProjectStore((s) => {
    const proj = s.projects.find((p) => p.projectSlug === projectSlug);
    return proj?.originalPath || '';
  });

  const handleOpenFile = useCallback(() => {
    const filePath = diffData?.filePath;
    if (!filePath || !projectSlug) return;
    openProjectFile(projectSlug, filePath, projectRoot);
  }, [diffData?.filePath, projectSlug, projectRoot]);

  const isDenied = status === 'denied';
  const isError = status === 'error';
  const isPending = status === 'pending';
  const isCompleted = status === 'completed';
  const isNoResult = status === 'noResult';
  // A failure reason the server wrote reads in the user's language (RU-08 v2 #42).
  const failureReasonKey = isError ? engineFailureReasonKey(output) : undefined;

  // ExitPlanMode: plan content and allowed prompts
  const isExitPlanMode = toolName === 'ExitPlanMode';
  const { planContent, allowedPrompts } = isExitPlanMode ? readPlanInput(toolInput) : { planContent: null, allowedPrompts: null };

  // Checklist rows. Preferred source is the replayed task list (whole list as of
  // this call); otherwise the card parses its own call — TodoWrite from its input,
  // a task tool from its result text. The result text arrives as `output` on the
  // live stream but as `resultOutput` on history reload (ToolCallCard passes
  // success results there), so accept either. Never build a checklist from an
  // error/denied card.
  const checklistItems = isDenied || isError
    ? null
    : showsTaskList
      ? taskChecklist!.map((row) => ({ id: row.id || undefined, content: row.subject, status: row.status }))
      : parseToolChecklist(toolName, toolInput, output || resultOutput);

  // Collapsible result: for completed tools except Edit/Write and any card that
  // already renders its result as a checklist. TodoWrite never shows the raw
  // result; the task-list tools fall back to the raw result only when their
  // text could not be parsed into checklist rows. A restored card opens its
  // result exactly as the live card did — from whichever field carries it.
  const completedResult = output || resultOutput;
  const showCollapsibleResult =
    isCompleted && completedResult && !isEditWrite && toolName !== 'TodoWrite' && !checklistItems;

  // Bash additionalParams for ToolPathDisplay (streaming completed)
  const bashAdditionalParams = toolName === 'Bash' && isCompleted && output
    ? [{ label: 'OUT', value: output }]
    : undefined;

  return (
    <>
      <div
        className="flex justify-start"
        role="listitem"
        aria-label={
          isDenied
            ? t('tool.rejectedAria', { name: toolDisplayName })
            : isError
              ? t('tool.failedAria', { name: toolDisplayName })
              : isPending
                ? t('tool.runningAria', { name: toolDisplayName })
                : isNoResult
                  ? t('tool.noResultAria', { name: toolDisplayName })
                  : t('tool.completedAria', { name: toolDisplayName })
        }
      >
        <div data-tool-card className={`max-w-[92%] md:max-w-[88%] rounded-lg p-3 border ${
          isDenied || isError
            ? 'bg-gray-100 dark:bg-surface-raised border-red-200 dark:border-red-800'
            : isBackgroundFlow
              ? 'bg-teal-50/70 dark:bg-surface-teal border-teal-300/70 dark:border-teal-900/70'
              : 'bg-gray-100 dark:bg-surface-raised border-gray-300 dark:border-surface-line'
        }`}>
          {/* Header: icon + name + status + duration */}
          <div className="flex items-center gap-2 min-w-0">
            <ToolIcon className="w-4 h-4 text-blue-500 flex-shrink-0" aria-hidden="true" />
            <span className="text-sm font-medium text-gray-700 dark:text-gray-200 min-w-0 truncate" title={toolDisplayName}>
              {toolDisplayName}
            </span>
            {provisional && <ProvisionalBadge />}
            {isDenied ? (
              <>
                <XCircle className="w-4 h-4 text-red-500" aria-hidden="true" />
                <span className="text-xs text-red-500 dark:text-red-400">
                  {isUserDenied ? t('tool.rejected') : t('tool.failed')}
                </span>
              </>
            ) : isError ? (
              <XCircle className="w-4 h-4 text-red-500" aria-hidden="true" />
            ) : isPending ? (
              <Loader2 className="w-4 h-4 text-blue-500 animate-spin flex-shrink-0" aria-hidden="true" />
            ) : isNoResult ? (
              <>
                <CircleDashed className="w-4 h-4 text-gray-400 flex-shrink-0" aria-hidden="true" />
                <span className="text-xs text-gray-500 dark:text-gray-400">{t('tool.noResult')}</span>
              </>
            ) : (
              <CheckCircle className="w-4 h-4 text-green-500" aria-hidden="true" />
            )}
            {/* Duration display */}
            {!isPending && duration != null && (
              <span className="text-xs text-gray-500 dark:text-gray-400 ml-auto" aria-label={t('tool.executionTime', { duration: formatDuration(duration) })}>
                {formatDuration(duration)}
              </span>
            )}
            {isPending && startedAt != null && (
              <ToolTimer startedAt={startedAt} hidden={permissionStatus !== undefined && permissionStatus !== 'approved'} />
            )}
          </div>

          {/* Path display for non-Edit/Write tools (Codex file-change cards render their own per-file rows) */}
          {displayInfo && !isEditWrite && !hasCodexDiffs && (
            <ToolPathDisplay
              displayInfo={displayInfo}
              toolName={toolName}
              toolInput={toolInput}
              additionalParams={bashAdditionalParams}
            />
          )}

          {/* Edit/Write: collapsible file path + open in editor + diff button */}
          {isEditWrite && diffData && lineChanges && (
            <div className="mt-1.5 text-xs text-gray-500 dark:text-gray-300 flex items-center gap-2">
              <button
                type="button"
                onClick={() => setIsPathExpanded(!isPathExpanded)}
                className="flex items-center gap-0.5 hover:text-gray-700 dark:hover:text-gray-200 transition-colors text-left flex-shrink-0"
                aria-expanded={isPathExpanded}
                aria-label={isPathExpanded ? t('tool.collapse') : t('tool.showFullPath')}
              >
                {isPathExpanded ? (
                  <ChevronDown className="w-3 h-3 flex-shrink-0" aria-hidden="true" />
                ) : (
                  <ChevronRight className="w-3 h-3 flex-shrink-0" aria-hidden="true" />
                )}
              </button>
              <button
                type="button"
                onClick={handleOpenFile}
                className={`hover:text-blue-500 dark:hover:text-blue-400 hover:underline transition-colors text-left min-w-0 ${isPathExpanded ? 'break-all' : 'truncate'}`}
                title={diffData.filePath && isImagePath(diffData.filePath)
                  ? t('tool.openImage', { defaultValue: 'Open image' })
                  : t('tool.openInEditor', { defaultValue: 'Open in editor' })}
              >
                {isPathExpanded ? diffData.filePath : diffData.filePath.split(/[/\\]/).pop() || diffData.filePath}
              </button>
              <button
                onClick={() => setShowDiffViewer(true)}
                className="group flex items-center gap-0.5 whitespace-nowrap hover:text-gray-700 dark:hover:text-gray-300 transition-colors"
                aria-label={t('tool.showDiff')}
                title={t('tool.clickToShowDiff')}
              >
                <span className="text-green-600 dark:text-green-400">+{lineChanges.added}</span>
                <span className="text-gray-400">/</span>
                <span className="text-red-600 dark:text-red-400">-{lineChanges.removed}</span>
                <Files className="w-3.5 h-3.5 ml-1.5 text-blue-500 dark:text-blue-400 group-hover:text-blue-600 dark:group-hover:text-blue-300 group-hover:scale-110 transition-all" aria-hidden="true" />
              </button>
            </div>
          )}

          {/* Codex file_change/apply_patch: one row per touched file, same affordances as Edit/Write */}
          {hasCodexDiffs && (
            <div className="mt-1.5 space-y-1">
              {codexDiffs.map((d, i) => {
                const isRowExpanded = expandedCodexPaths.has(i);
                const baseName = d.path.split(/[/\\]/).pop() || d.path;
                const moveBase = d.movePath ? d.movePath.split(/[/\\]/).pop() || d.movePath : null;
                return (
                  <div key={`${d.path}-${i}`} className="text-xs text-gray-500 dark:text-gray-300 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => toggleCodexPath(i)}
                      className="flex items-center gap-0.5 hover:text-gray-700 dark:hover:text-gray-200 transition-colors text-left flex-shrink-0"
                      aria-expanded={isRowExpanded}
                      aria-label={isRowExpanded ? t('tool.collapse') : t('tool.showFullPath')}
                    >
                      {isRowExpanded ? (
                        <ChevronDown className="w-3 h-3 flex-shrink-0" aria-hidden="true" />
                      ) : (
                        <ChevronRight className="w-3 h-3 flex-shrink-0" aria-hidden="true" />
                      )}
                    </button>
                    {d.kind && (
                      <span
                        className={`flex-shrink-0 font-mono ${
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
                    <button
                      type="button"
                      onClick={() => projectSlug && openProjectFile(projectSlug, d.movePath ?? d.path, projectRoot)}
                      className={`hover:text-blue-500 dark:hover:text-blue-400 hover:underline transition-colors text-left min-w-0 ${isRowExpanded ? 'break-all' : 'truncate'}`}
                      title={d.path}
                    >
                      {isRowExpanded ? d.path : baseName}
                    </button>
                    {moveBase && (
                      <span className={`min-w-0 ${isRowExpanded ? 'break-all' : 'truncate'}`} title={d.movePath}>
                        {`→ ${isRowExpanded ? d.movePath : moveBase}`}
                      </span>
                    )}
                    {d.hasContent && (
                      <button
                        onClick={() => setCodexDiffIndex(i)}
                        className="group flex items-center gap-0.5 whitespace-nowrap hover:text-gray-700 dark:hover:text-gray-300 transition-colors"
                        aria-label={t('tool.showDiff')}
                        title={t('tool.clickToShowDiff')}
                      >
                        <span className="text-green-600 dark:text-green-400">+{d.added}</span>
                        <span className="text-gray-400">/</span>
                        <span className="text-red-600 dark:text-red-400">-{d.removed}</span>
                        <Files className="w-3.5 h-3.5 ml-1.5 text-blue-500 dark:text-blue-400 group-hover:text-blue-600 dark:group-hover:text-blue-300 group-hover:scale-110 transition-all" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Checklist (TodoWrite + task-list tools: TaskCreate/TaskList/TaskGet) */}
          {checklistItems && checklistItems.length > 0 && (
            <ul className="mt-2 space-y-1 text-sm text-gray-600 dark:text-gray-300">
              {checklistItems.map((item, i) => (
                <li key={item.id ?? i} className="flex items-start gap-1.5">
                  <span
                    className={`flex-shrink-0 mt-0.5 ${
                      item.status === 'completed'
                        ? 'text-green-500'
                        : item.status === 'in_progress'
                          ? 'text-blue-500'
                          : ''
                    }`}
                  >
                    {item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '▸' : '○'}
                  </span>
                  <span className={`min-w-0 ${item.status === 'completed' ? 'line-through opacity-60' : ''}`}>
                    {item.content}
                  </span>
                </li>
              ))}
            </ul>
          )}

          {/* Pictures the tool produced — shown, not described. Click opens the
              full-size viewer, the same affordance as an attached image. */}
          {images && images.length > 0 && (
            <ToolImageStrip images={images} />
          )}

          {/* Collapsible result (live stream and history reload alike) */}
          {showCollapsibleResult && (
            <CollapsibleResult toolName={toolName} toolInput={toolInput} result={completedResult!} />
          )}

          {/* Error display */}
          {isError && (
            <div className="mt-2 text-xs text-red-500 border-t border-gray-300 dark:border-surface-line-strong pt-2 whitespace-pre-wrap break-words max-h-32 overflow-y-auto">
              {failureReasonKey ? t(failureReasonKey) : output ? output.slice(0, 500) : t('common:error.unknownError')}
            </div>
          )}

          {/* ExitPlanMode: plan content display */}
          {isExitPlanMode && (
            <PlanContent
              planContent={planContent}
              allowedPrompts={allowedPrompts}
              defaultExpanded
            />
          )}

          {/* ExitPlanMode: mode selection buttons */}
          {permissionStatus === 'waiting' && isExitPlanMode && onPlanModeExit && onPermissionRespond && (
            <PlanExitButtons onPick={onPlanModeExit} onReject={() => onPermissionRespond(false)} />
          )}

          {/* Permission approve/deny buttons (non-ExitPlanMode tools) */}
          {permissionStatus === 'waiting' && !isExitPlanMode && onPermissionRespond && (
            <div className="mt-2 flex items-center gap-2 border-t border-gray-300 dark:border-surface-line-strong pt-2">
              <button
                type="button"
                onClick={() => onPermissionRespond(true)}
                className="flex items-center gap-1 px-3 py-1 text-xs font-medium text-green-700 dark:text-green-400 bg-green-50 dark:bg-green-900/30 hover:bg-green-100 dark:hover:bg-green-900/50 rounded border border-green-200 dark:border-green-800 transition-colors"
                aria-label={t('tool.allowTool')}
              >
                <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
                {t('tool.allow')}
              </button>
              <button
                type="button"
                onClick={() => onPermissionRespond(false)}
                className="flex items-center gap-1 px-3 py-1 text-xs font-medium text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-900/30 hover:bg-red-100 dark:hover:bg-red-900/50 rounded border border-red-200 dark:border-red-800 transition-colors"
                aria-label={t('interactive.rejectStopsTurn')}
                title={t('interactive.rejectStopsTurnHint')}
              >
                <ShieldX className="w-3.5 h-3.5" aria-hidden="true" />
                {t('interactive.rejectStopsTurn')}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Fullscreen DiffViewer for Edit/Write */}
      {showDiffViewer && diffData && (
        <LazyDiffViewer
          filePath={diffData.filePath}
          original={diffData.original}
          modified={diffData.modified}
          fullscreen={true}
          responsiveLayout={true}
          onClose={() => setShowDiffViewer(false)}
          onReopen={() => setShowDiffViewer(true)}
          readOnly={true}
        />
      )}

      {/* Fullscreen DiffViewer for Codex file_change/apply_patch rows */}
      {codexDiffIndex != null && codexDiffs[codexDiffIndex] && (
        <LazyDiffViewer
          filePath={codexDiffs[codexDiffIndex].path}
          original={codexDiffs[codexDiffIndex].before}
          modified={codexDiffs[codexDiffIndex].after}
          fullscreen={true}
          responsiveLayout={true}
          onClose={() => setCodexDiffIndex(null)}
          onReopen={() => setCodexDiffIndex(codexDiffIndex)}
          readOnly={true}
        />
      )}
    </>
  );
}
