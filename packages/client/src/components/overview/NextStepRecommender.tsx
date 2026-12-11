/**
 * NextStepRecommender - Context-aware action recommendations for BMad projects.
 * Analyzes current project state and suggests the most relevant next steps
 * based on the BMad workflow (Document phase → Implementation phase).
 *
 * Each button records its action with the conversation it starts. While that
 * action has a conversation going the button opens it instead of starting the
 * step again (LaunchedWork); a bmad-auto run that has not ended shows above the
 * buttons and a step started meanwhile asks first. A start in flight (start-dev
 * waits on its status change) holds every button until it has sent.
 *
 * start-dev moves its story to In Progress only while the story still has the
 * status this screen showed — when another device or the CLI moved it, nothing
 * is written or started and the status is read again.
 */

import { OverviewNotice } from './OverviewNotice';
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  FileText,
  Lightbulb,
  Search,
  Users,
  ClipboardList,
  Blocks,
  Palette,
  LayoutDashboard,
  Code,
  CheckCircle,
  Wrench,
  ShieldCheck,
  Play,
  PlusCircle,
  ArrowRight,
  PartyPopper,
  Loader2,
} from 'lucide-react';
import { bmadRecommendationActionId, bmadStoryNum, type BmadStatusResponse, type EngineProvider } from '@hammoc/shared';

import { computeNextSteps, type NextStepRecommendation } from '../../utils/bmadRecommendations.js';
import { startSessionWithPrompt } from '../../utils/startSessionWithPrompt';
import { boardApi } from '../../services/api/board.js';
import { ApiError } from '../../services/api/client';
import { activeLoopRuns, BMAD_LOOP_LABEL, bmadLaunchRound, launchedSessionsFor } from '../../utils/dashboardLaunches';
import type { DashboardLaunches } from '../../hooks/useDashboardLaunches';
import { launchedRuns, launchedSessions, LaunchedWorkNotes, useLaunchGuard } from './LaunchedWork';

// ---------------------------------------------------------------------------
// Icon mapping
// ---------------------------------------------------------------------------

const ICON_MAP: Record<string, React.ComponentType<{ className?: string }>> = {
  'file-text': FileText,
  lightbulb: Lightbulb,
  search: Search,
  users: Users,
  clipboard: ClipboardList,
  blocks: Blocks,
  palette: Palette,
  layout: LayoutDashboard,
  code: Code,
  'check-circle': CheckCircle,
  wrench: Wrench,
  'shield-check': ShieldCheck,
  play: Play,
  'plus-circle': PlusCircle,
};

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function RecommendationButton({
  rec,
  onClick,
  disabled,
}: {
  rec: NextStepRecommendation;
  onClick: () => void;
  disabled?: boolean;
}) {
  const Icon = ICON_MAP[rec.iconKey] ?? ArrowRight;
  const isPrimary = rec.variant === 'primary';

  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`w-full flex items-center gap-3 px-4 py-3 rounded-lg transition-colors text-left ${
        disabled
          ? 'opacity-50 cursor-not-allowed'
          : `cursor-pointer ${
              isPrimary
                ? 'hover:bg-blue-100 dark:hover:bg-blue-900/30'
                : 'hover:bg-gray-100 dark:hover:bg-surface-subtle'
            }`
      } ${
        isPrimary
          ? 'bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-300'
          : 'bg-gray-100/80 dark:bg-surface-subtle/50 text-gray-700 dark:text-gray-200'
      }`}
    >
      <Icon className={`w-4 h-4 flex-shrink-0 ${isPrimary ? 'text-blue-600 dark:text-blue-400' : 'text-gray-500 dark:text-gray-400'}`} />
      <div className="min-w-0 flex-1">
        <span className="text-sm font-medium block">{rec.title}</span>
        <span className={`text-xs block break-words ${isPrimary ? 'text-blue-600/70 dark:text-blue-400/70' : 'text-gray-500 dark:text-gray-300'}`}>
          {rec.description}
        </span>
      </div>
      <ArrowRight className={`w-3.5 h-3.5 flex-shrink-0 ${isPrimary ? 'text-blue-400 dark:text-blue-500' : 'text-gray-400 dark:text-gray-500'}`} />
    </button>
  );
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

interface NextStepRecommenderProps {
  data: BmadStatusResponse;
  projectSlug: string;
  isRefreshing?: boolean;
  /** Dashboard engine override (MethodologyEngineSelect) — omitted = server chain. */
  engine?: EngineProvider;
  /** What the overview's launch buttons already have going (useDashboardLaunches). */
  launches?: DashboardLaunches;
  /** Read the status again (start-dev found the story moved since this screen showed it). */
  onRefresh?: () => void;
}

export function NextStepRecommender({ data, projectSlug, isRefreshing, engine, launches, onRefresh }: NextStepRecommenderProps) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const { phase, recommendations, blockedStories } = computeNextSteps(data);
  // A start in flight — the second click while start-dev waits on its status
  // change would otherwise start a second conversation for the same story.
  const startingRef = useRef(false);
  const [starting, setStarting] = useState(false);
  const loopWork = launchedRuns(launches ? activeLoopRuns(launches.runs, [BMAD_LOOP_LABEL]) : []);

  const handleAction = async (rec: NextStepRecommendation) => {
    if (startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    try {
      await startAction(rec);
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  };

  // Confirming the overlap dialog starts what this card offers then, not what it offered when asked.
  const { launch, dialog: launchedDialog } = useLaunchGuard(projectSlug, (id) => {
    const rec = recommendations.find((r) => bmadRecommendationActionId(r) === id);
    return rec && !isRefreshing ? () => void handleAction(rec) : null;
  });

  const startAction = async (rec: NextStepRecommendation) => {
    // Approved story → transition to In Progress before starting dev session,
    // on the condition that it still has the status this screen showed.
    if (rec.id === 'start-dev' && rec.storyFile) {
      const shown = data.epics.flatMap((e) => e.stories).find((s) => s.file === rec.storyFile)?.status;
      try {
        await boardApi.updateStoryStatus(projectSlug, `story-${bmadStoryNum(rec.storyFile)}`, 'In Progress', shown);
      } catch (err) {
        if (err instanceof ApiError && err.code === 'STORY_STATUS_CONFLICT') {
          toast.error(t('nextSteps.startDevMoved'));
          onRefresh?.();
          return;
        }
        console.warn('Failed to transition story to In Progress:', err);
      }
    }

    // taskCommand is the primary prompt — a `%snippet` that already bundles any
    // agent activation. agentCommand is a legacy optional pre-step; when present
    // it becomes the first turn and the task follows as a chain turn. The send
    // fires here (server-side), so pressing Back during navigation can't cancel it.
    // The prompt form is engine-agnostic: the snippet expands to the BMad slash
    // command, which Claude expands natively and the bundled `bmad-*` wrapper
    // skills carry as a description literal for Codex — so an explicit engine
    // pick only PINS the engine, it never rewrites the prompt.
    const sessionId = startSessionWithPrompt({
      projectSlug,
      prompt: rec.agentCommand || rec.taskCommand,
      followUps: rec.agentCommand ? [rec.taskCommand] : undefined,
      engine,
      origin: bmadRecommendationActionId(rec),
      originRound: bmadLaunchRound(data, bmadRecommendationActionId(rec)) ?? undefined,
    });
    navigate(`/project/${projectSlug}/session/${encodeURIComponent(sessionId)}`);
  };

  const isCompleted = phase.phase === 'completed';

  return (
    <div className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
        <h2 className="font-semibold text-gray-900 dark:text-white">
          {isCompleted ? t('nextSteps.title') : t('nextSteps.tasks')}
        </h2>
        <span className={`text-xs px-2 py-0.5 rounded-full ${
          isCompleted
            ? 'bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400'
            : 'bg-blue-100 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400'
        }`}>
          {isCompleted && <PartyPopper className="w-3 h-3 inline-block mr-1 -mt-0.5" />}
          <span>{phase.label}</span>
        </span>
        {/* Blocked stories — shown above the actions: what the workflow is waiting on */}
        {blockedStories.length > 0 && (
          <OverviewNotice title={t('nextSteps.blockedTitle')} count={blockedStories.length} testId="bmad-blocked-notice">
            <ul className="space-y-1.5 mb-2">
              {blockedStories.map((b) => (
                <li key={b.file} className="text-xs text-gray-700 dark:text-gray-200">
                  <span className="font-semibold">Story {b.storyNum}</span>
                  {b.title && <span className="text-gray-600 dark:text-gray-300">{` · ${b.title}`}</span>}
                  <span className="block text-gray-500 dark:text-gray-400">{b.status}</span>
                </li>
              ))}
            </ul>
            <p className="text-xs text-gray-600 dark:text-gray-300">{t('nextSteps.blockedHint')}</p>
          </OverviewNotice>
        )}
      </div>

      {/* Recommendation buttons */}
      <div className="space-y-2">
        {isRefreshing && (
          <div className="flex items-center gap-2 px-3 py-2 text-xs text-blue-600 dark:text-blue-400">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>{t('nextSteps.refreshing')}</span>
          </div>
        )}
        {loopWork && loopWork.length > 0 && (
          <div data-testid="bmad-next-loop-active">
            <p className="px-1 text-xs text-amber-800 dark:text-amber-200">{t('overview.launched.loopActive')}</p>
            <LaunchedWorkNotes projectSlug={projectSlug} work={loopWork} />
          </div>
        )}
        {recommendations.map((rec) => {
          const actionId = bmadRecommendationActionId(rec);
          const sessionWork = launchedSessions(
            launches ? launchedSessionsFor(launches.sessions, actionId, Date.now(), bmadLaunchRound(data, actionId)) : []
          );
          return (
            <div key={rec.id}>
              <RecommendationButton
                rec={rec}
                onClick={() => launch(sessionWork, loopWork, () => void handleAction(rec), actionId)}
                disabled={isRefreshing || starting}
              />
              <LaunchedWorkNotes projectSlug={projectSlug} work={sessionWork} opens onForget={launches?.forgetSession} />
            </div>
          );
        })}
      </div>
      {launchedDialog}
    </div>
  );
}
