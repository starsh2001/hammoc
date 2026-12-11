/**
 * WeavedocOverview - WeaveDoc project overview page (Epic 45, Stories 45.2 · 45.3 · 45.4)
 *
 * Renders the WeaveDoc cards (summary + human turn + offers + mine browser +
 * materials / documents / open items) on top of ProjectOverviewPage for WeaveDoc
 * projects, mirroring the
 * GrovespecOverview skeleton. Server-side data-quality problems never surface as
 * the error card — the provider degrades into `parseErrors` inside a 200
 * response (Story 45.1), and even the version gate answers 200, so the error
 * card is for network/HTTP failures only.
 *
 * The version gate suppresses EVERY card (SM Decision 3). When a mine is
 * not schema v3, Story 45.1 skips content parsing entirely and every count in
 * the payload is zero — drawing the summary over those zeros would show a v2
 * mine as "0 truths · 0 conflicts ✔ cleared to ship", which is a positive false
 * claim, not a blank state. The mine browser hangs on the same gate for the same
 * reason: with no cards parsed it would draw a full mine as an empty one, and
 * the three detail cards for the same reason again — an unparsed mine would read
 * as "0 materials · 0 documents · nothing to rule on". The banner (plus the
 * parse-error list) is the only honest thing to draw over bytes the parser
 * refused to judge.
 *
 * The page owns the jump signals the human-turn card sends and the mine focus
 * it already had. They stay separate pieces of state because they land on
 * different cards (and the parse-error alert); a merged signal would make every
 * jump wake every receiver.
 *
 * Note that the two banners always appear TOGETHER on a blocked gate: the
 * provider pushes the gate verdict into `parseErrors` as well before returning
 * the skeleton, so the same `VER-*` code shows up once as a friendly banner and
 * once as a raw diagnostic row. That duplication is correct, and "gate blocked
 * with no parse errors" is a state the server cannot produce.
 */

import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, ChevronRight, HelpCircle, Info, PackageOpen } from 'lucide-react';
import {
  isWeavedocReattestNotice,
  type EngineProvider,
  type WeavedocMineVersion,
  type WeavedocParseError,
  type WeavedocStatus,
} from '@hammoc/shared';

import { useProjectStore } from '../stores/projectStore.js';
import { useMethodologyStatus } from '../hooks/useMethodologyStatus.js';
import { useDashboardLaunches } from '../hooks/useDashboardLaunches.js';
import type { WeavedocMineFocus } from '../utils/weavedocMine.js';
import type { WeavedocMaterialsFocus, WeavedocOpenFocus } from '../utils/weavedocArtifacts.js';
import { legacyReattestPrompt } from '../utils/weavedocActions.js';
import { startSessionWithPrompt } from '../utils/startSessionWithPrompt';

import { OverviewNotice } from '../components/overview/OverviewNotice';
import { ProjectOverviewPage } from './ProjectOverviewPage.js';
import { MethodologyLoadError } from '../components/overview/MethodologyLoadError.js';
import {
  MethodologyEngineSelect,
  useMethodologyEngineChoice,
} from '../components/overview/MethodologyEngineSelect.js';
import { WeavedocSummaryCard } from '../components/overview/weavedoc/WeavedocSummaryCard.js';
import { WeavedocHumanTurnCard } from '../components/overview/weavedoc/WeavedocHumanTurnCard.js';
import { WeavedocOfferCard } from '../components/overview/weavedoc/WeavedocOfferCard.js';
import { WeavedocMineBrowser } from '../components/overview/weavedoc/WeavedocMineBrowser.js';
import { WeavedocMaterialsCard } from '../components/overview/weavedoc/WeavedocMaterialsCard.js';
import { WeavedocSearchCard } from '../components/overview/weavedoc/WeavedocSearchCard.js';
import { WeavedocDocumentsCard } from '../components/overview/weavedoc/WeavedocDocumentsCard.js';
import { WeavedocOpenItemsCard } from '../components/overview/weavedoc/WeavedocOpenItemsCard.js';

/**
 * Migration doors, upstream's own refusal verbatim (versionGate): the in-place
 * migrator retired in WeaveDoc 0.6.15, so the current runtime's `upgrade`
 * subcommand no longer exists — the only paths are the PINNED bridge runtimes.
 * Version/commit literals, never translated — the bundled runtime's
 * `V1_BRIDGE` / `V2_BRIDGE` (artifact-contracts.mjs); since WeaveDoc 0.7.9 the
 * commits are the public repository's.
 */
const BRIDGE_STEPS: Partial<Record<NonNullable<WeavedocMineVersion['code']>, string[]>> = {
  'VER-V2-UPGRADE': ['weavedoc bridge runtime v0.6.14 (commit ccdd8f8) — v2 → v3'],
  'VER-V1-BRIDGE': [
    'weavedoc bridge runtime v0.5.21 (commit a1c3687) — v1 → v2',
    'weavedoc bridge runtime v0.6.14 (commit ccdd8f8) — v2 → v3',
  ],
};

// ---------------------------------------------------------------------------
// Version banner
// ---------------------------------------------------------------------------

type VersionBannerKind = 'migration' | 'unsupported' | 'unreadable';

function bannerKind(code: WeavedocMineVersion['code']): VersionBannerKind {
  switch (code) {
    case 'VER-V1-BRIDGE':
    case 'VER-V2-UPGRADE':
      return 'migration';
    case 'VER-FUTURE':
    case 'VER-DISAGREE':
      return 'unsupported';
    default:
      // VER-NOT-INT, and the defensive "no code at all" case.
      return 'unreadable';
  }
}

const BANNER_CHROME: Record<
  VersionBannerKind,
  { box: string; icon: React.ComponentType<{ className?: string }>; iconClass: string; title: string; body: string }
> = {
  migration: {
    box: 'bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200',
    icon: PackageOpen,
    iconClass: 'text-amber-600 dark:text-amber-400',
    title: 'overview.weavedocVersion.migrationTitle',
    body: 'overview.weavedocVersion.migrationBody',
  },
  unsupported: {
    box: 'bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800 text-red-800 dark:text-red-200',
    icon: AlertTriangle,
    iconClass: 'text-red-600 dark:text-red-400',
    title: 'overview.weavedocVersion.unsupportedTitle',
    body: 'overview.weavedocVersion.unsupportedBody',
  },
  unreadable: {
    box: 'bg-gray-50 dark:bg-surface-raised border-gray-300 dark:border-surface-line text-gray-700 dark:text-gray-200',
    icon: HelpCircle,
    iconClass: 'text-gray-500 dark:text-gray-400',
    title: 'overview.weavedocVersion.unknownTitle',
    body: 'overview.weavedocVersion.unknownBody',
  },
};

/**
 * Display and guidance only — the dashboard never runs the mine's own CLI
 * (Epic 45 hard constraint 7), so the migration command is shown as a string to
 * copy, not as a button. All three variants print the two measured version
 * numbers, because the reason the gate closed lives in exactly those numbers.
 */
function WeavedocVersionBanner({ version }: { version: WeavedocMineVersion }) {
  const { t } = useTranslation('common');
  const kind = bannerKind(version.code);
  const chrome = BANNER_CHROME[kind];
  const Icon = chrome.icon;
  const absent = t('overview.weavedocVersion.absent');

  return (
    <div
      role="alert"
      data-testid={`weavedoc-version-banner-${kind}`}
      className={`border rounded-xl p-4 ${chrome.box}`}
    >
      <div className="flex items-center gap-2 mb-1">
        <Icon className={`w-4 h-4 flex-shrink-0 ${chrome.iconClass}`} />
        <span className="text-sm font-medium">{t(chrome.title)}</span>
        {version.code && (
          <code className="text-[11px] font-mono opacity-70">{version.code}</code>
        )}
      </div>
      <p className="text-xs mb-2 opacity-90">{t(chrome.body)}</p>
      <p className="text-xs mb-2 opacity-80">
        {t('overview.weavedocVersion.versions', {
          project: version.projectVersion ?? absent,
          config: version.configVersion ?? absent,
        })}
      </p>
      {kind === 'migration' && (
        <div className="space-y-1">
          {(BRIDGE_STEPS[version.code ?? 'VER-V2-UPGRADE'] ?? []).map((step, i, steps) => (
            <code
              key={step}
              className="block text-xs font-mono px-2 py-1 rounded bg-black/5 dark:bg-black/30"
            >
              {steps.length > 1 ? `${i + 1}. ${step}` : step}
            </code>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Parse notices
// ---------------------------------------------------------------------------

/**
 * Notices, folded shut by default (ISSUE-131).
 *
 * A notice says the mine read CLEANLY and something was deliberately not counted
 * as evidence. The message is the tool's own diagnostic prose, printed verbatim
 * in the language the tool wrote it in, and on a real mine it read like this:
 * "verify-ledger legacy row(s) for m001-m015 … these materials stay unverified
 * until re-attested." Open by default, that box sat between the summary and the
 * work with the weight of a warning and none of the demands of one. Collapsed,
 * the claim survives — the row is still there, still counted, still one click
 * from its full text. Parse errors also use a collapsed disclosure, with their title and count
 * always visible because the affected statistics may be incomplete.
 *
 * Folded is no longer the whole answer, though. The diagnostic's own tail names
 * a procedure ("…until re-attested"), and WeaveDoc ships that procedure: a
 * verify re-attest pass, by risk priority, verdicts bound with `attest`. So the
 * ledger notice carries the button that starts it — the reader who opened the
 * fold to learn what was not counted leaves with the way to count it, instead
 * of a sentence to go compose (the ISSUE-131 rule, applied to the one notice
 * that has a runnable answer).
 */
function WeavedocParseNotices({
  notices,
  projectSlug,
  engine,
}: {
  notices: WeavedocParseError[];
  projectSlug: string;
  /** Dashboard engine override (MethodologyEngineSelect) — omitted = server chain. */
  engine?: EngineProvider;
}) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);

  // Dispatch first, navigate after — the send must survive a Back press.
  const runReattest = () => {
    const sessionId = startSessionWithPrompt({ projectSlug, prompt: legacyReattestPrompt(), engine });
    navigate(`/project/${projectSlug}/session/${encodeURIComponent(sessionId)}`);
  };

  return (
    <div
      data-testid="weavedoc-parse-notice"
      className="bg-gray-50 dark:bg-surface-raised border border-gray-300 dark:border-surface-line rounded-xl p-4"
    >
      <button
        data-testid="weavedoc-parse-notice-toggle"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        className="w-full flex items-center gap-2 text-left cursor-pointer"
      >
        <Info className="w-4 h-4 text-gray-500 dark:text-gray-400 flex-shrink-0" />
        <span className="text-sm font-medium text-gray-800 dark:text-gray-200">
          {t('overview.weavedocParseNoticeTitle')}
        </span>
        <span className="text-[11px] px-1.5 py-0.5 rounded-full font-mono bg-gray-100 dark:bg-surface-subtle text-gray-500 dark:text-gray-400">
          {notices.length}
        </span>
        <span className="flex-1" />
        <ChevronRight
          className={`w-4 h-4 text-gray-400 dark:text-gray-500 transition-transform ${
            open ? 'rotate-90' : ''
          }`}
        />
      </button>
      {open && (
        <div data-testid="weavedoc-parse-notice-body" className="mt-2">
          <p className="text-xs text-gray-600 dark:text-gray-400 mb-2">
            {t('overview.weavedocParseNoticeBody', { count: notices.length })}
          </p>
          <ul className="text-xs text-gray-600 dark:text-gray-300 space-y-1.5">
            {notices.map((e, i) => (
              <li key={`${e.file}-${i}`}>
                <code className="font-mono">{e.file}</code> ({e.source}
                {e.code ? ` · ${e.code}` : ''})
                <span className="block text-gray-500 dark:text-gray-400 mt-0.5">{e.message}</span>
                {/* The one notice with a runnable answer — judged in @hammoc/shared
                    (the methodology tools offer the same re-attest). */}
                {isWeavedocReattestNotice(e) && (
                  <button
                    data-testid={`weavedoc-parse-notice-action-${i}`}
                    onClick={runReattest}
                    title={t('overview.weavedocParseNoticeReattestHint')}
                    className="mt-1.5 text-[11px] px-2 py-0.5 rounded border border-gray-300 dark:border-surface-line bg-white dark:bg-surface-sunken text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle hover:border-gray-400 dark:hover:border-surface-line-hover cursor-pointer"
                  >
                    {t('overview.weavedocParseNoticeReattest')}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Parse errors
// ---------------------------------------------------------------------------

/**
 * Parse errors — always, on both axes. `code` is printed because a diagnostic
 * code is a contract string: it is the only text a user can search or quote
 * back verbatim. The message is printed too: the human-turn rows that read
 * "unknown" jump here, and the sentence is what says why the bundled runtime
 * could not answer — a file name alone does not.
 */
function WeavedocParseErrors({
  errors,
  focusNonce,
}: {
  errors: WeavedocParseError[];
  focusNonce: number | null;
}) {
  const { t } = useTranslation('common');
  const detailsRef = useRef<HTMLDetailsElement>(null);
  // Seeded with the signal present at MOUNT, as the documents card's is: this
  // alert unmounts when a refresh clears the errors, and remounting must not
  // read the last jump as a new one.
  const lastNonce = useRef(focusNonce);
  useEffect(() => {
    if (focusNonce === null || focusNonce === lastNonce.current) return;
    lastNonce.current = focusNonce;
    const details = detailsRef.current;
    if (!details) return;
    details.open = true;
    details.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [focusNonce]);

  return (
    <OverviewNotice
      role="alert"
      title={t('overview.weavedocParseErrorTitle')}
      count={errors.length}
      testId="weavedoc-parse-errors"
      detailsRef={detailsRef}
    >
      <p className="text-xs text-gray-600 dark:text-gray-300 mb-2">
        {t('overview.weavedocParseErrorBody', { count: errors.length })}
      </p>
      <ul className="text-xs text-gray-600 dark:text-gray-300 list-disc list-inside space-y-1.5">
        {errors.map((e, i) => (
          <li key={`${e.file}-${i}`}>
            <code className="font-mono">{e.file}</code> ({e.source}{e.code ? ` · ${e.code}` : ''})
            <span className="block text-gray-500 dark:text-gray-400 mt-0.5">{e.message}</span>
          </li>
        ))}
      </ul>
    </OverviewNotice>
  );
}

// ---------------------------------------------------------------------------
// Skeleton
// ---------------------------------------------------------------------------

function WeavedocSkeleton() {
  return (
    <div className="space-y-4 animate-pulse">
      {/* SummaryCard skeleton: truth distribution + secondary counts */}
      <div className="bg-gradient-to-r from-violet-50 to-indigo-50 dark:from-violet-950/30 dark:to-indigo-950/30 rounded-xl border border-violet-200 dark:border-violet-800/50 p-5">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-3 flex-wrap">
            <div className="h-7 w-24 bg-violet-200 dark:bg-violet-800 rounded-md" />
            <div className="h-4 w-32 bg-gray-200 dark:bg-surface-subtle rounded-full" />
          </div>
          <div className="h-8 w-32 bg-violet-200/70 dark:bg-violet-800/50 rounded" />
        </div>
        <div className="mt-3 h-2.5 bg-violet-100 dark:bg-violet-900/40 rounded-full" />
        <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="h-4 w-32 bg-violet-200/50 dark:bg-violet-800/30 rounded" />
          ))}
        </div>
        <div className="mt-3 pt-2 border-t border-violet-200/60 dark:border-violet-800/40 flex flex-wrap gap-x-6 gap-y-1">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-6 w-16 bg-violet-200/50 dark:bg-violet-800/30 rounded" />
          ))}
        </div>
      </div>

      <div className="h-5 w-48 bg-gray-200 dark:bg-surface-subtle rounded" />

      {/* OfferCard skeleton */}
      <div className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5 space-y-3">
        <div className="h-5 w-40 bg-gray-200 dark:bg-surface-subtle rounded" />
        <div className="h-4 w-full bg-gray-200 dark:bg-surface-subtle rounded" />
        <div className="h-4 w-2/3 bg-gray-200 dark:bg-surface-subtle rounded" />
      </div>

      {/* MineBrowser skeleton: sidebar + row list */}
      <div className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5">
        <div className="h-5 w-56 bg-gray-200 dark:bg-surface-subtle rounded mb-4" />
        <div className="grid grid-cols-1 lg:grid-cols-[220px_1fr] gap-5">
          <div className="space-y-2">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-6 bg-gray-200 dark:bg-surface-subtle rounded" />
            ))}
          </div>
          <div className="space-y-2">
            <div className="h-9 bg-gray-200 dark:bg-surface-subtle rounded-lg" />
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-12 bg-white/60 dark:bg-surface-sunken/60 rounded-lg" />
            ))}
          </div>
        </div>
      </div>

      {/* Materials card skeleton: header + rows */}
      <div className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5 space-y-2">
        <div className="h-5 w-32 bg-gray-200 dark:bg-surface-subtle rounded mb-3" />
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-6 bg-gray-200 dark:bg-surface-subtle rounded" />
        ))}
      </div>

      {/* Documents + open-items skeleton: header + section rows */}
      <div className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5 space-y-2">
        <div className="h-5 w-40 bg-gray-200 dark:bg-surface-subtle rounded mb-3" />
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="h-6 bg-gray-200 dark:bg-surface-subtle rounded" />
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Section
// ---------------------------------------------------------------------------

function WeavedocSection({
  data,
  isLoading,
  isRefreshing,
  error,
  retry,
  projectSlug,
}: {
  data: WeavedocStatus | null;
  isLoading: boolean;
  isRefreshing: boolean;
  error: string | null;
  retry: () => void;
  projectSlug: string;
}) {
  const { t } = useTranslation('common');
  // Dashboard-top run-engine override: everything below that launches a session
  // (offers, open-item actions, the reattest notice) dispatches with its answer.
  const engineState = useMethodologyEngineChoice(projectSlug);
  // What the offer buttons already have going.
  const launches = useDashboardLaunches(projectSlug);
  // Version axis and parse axis are independent: the banner below renders on
  // its own terms, while the cards hang on the gate.
  const gateOpen = data?.mineVersion.state === 'supported';
  // Runtime installed, `weavedoc init` not run: no mine to gate, so no version
  // banner — the offer card carries the one thing to do, init.
  const uninitialized = data?.mineVersion.state === 'uninitialized';
  // Two axes in one array. A diagnostic with no severity is an error — that is
  // the default every existing call site relies on — and only what actually
  // failed to parse may raise the alert. Notices are real information (a record
  // the reader deliberately did not count), so they render, just not as alarm.
  const parseErrors = (data?.parseErrors ?? []).filter((e) => (e.severity ?? 'error') === 'error');
  const parseNotices = (data?.parseErrors ?? []).filter((e) => e.severity === 'notice');
  // The full-text jump carries nothing but a bumped nonce — the browser owns
  // its four filter axes and only needs to be told "go, again if need be".
  const [mineFocus, setMineFocus] = useState<WeavedocMineFocus | null>(null);
  // The other human-turn rows: five land on an open-item section, the stale
  // row on the documents card, which has no inner state and needs the nonce only,
  // and the two effect rows on the materials card, which opens the rows they name
  // — or, when those two are unknown, on the parse-error alert, nonce only too.
  const [openFocus, setOpenFocus] = useState<WeavedocOpenFocus | null>(null);
  const [docsNonce, setDocsNonce] = useState<number | null>(null);
  const [parseErrorsNonce, setParseErrorsNonce] = useState<number | null>(null);
  const [materialsFocus, setMaterialsFocus] = useState<WeavedocMaterialsFocus | null>(null);

  return (
    <div className="px-6 pt-6 space-y-4">
      {/* Loading: show skeleton matching actual layout */}
      {isLoading && <WeavedocSkeleton />}

      {/* Error / stale notice (network/HTTP only — the provider itself never
          throws). ISSUE-124: red card only when nothing is cached. */}
      {error && (
        <MethodologyLoadError
          title={t('overview.weavedocLoadFailed')}
          error={error}
          retry={retry}
          hasData={data !== null}
        />
      )}

      {data && (
        <>
          {/* 0. run-engine override — scopes every launch surface below */}
          <MethodologyEngineSelect state={engineState} />

          {/* 1. version banner */}
          {!gateOpen && !uninitialized && <WeavedocVersionBanner version={data.mineVersion} />}

          {/* 2. summary — gate-gated. The full-text stat cell owns the mine
                 browser's full-text lens (ISSUE-131): the count is a statistic,
                 so it belongs among the statistics, and browsing is the only
                 thing it can lead to. */}
          {gateOpen && (
            <WeavedocSummaryCard
              data={data}
              isRefreshing={isRefreshing}
              onFullTextJump={() =>
                setMineFocus((prev) => ({ lens: 'fullText', nonce: (prev?.nonce ?? 0) + 1 }))
              }
            />
          )}

          {/* 3. parse errors — always, on both axes (see the component) */}
          {parseErrors.length > 0 && (
            <WeavedocParseErrors errors={parseErrors} focusNonce={parseErrorsNonce} />
          )}

          {/* 3b. notices — the mine read clean; something was deliberately not
                 counted. No `role="alert"`: nothing here needs interrupting for,
                 which is also why it opens folded (see the component). */}
          {parseNotices.length > 0 && (
            <WeavedocParseNotices
              notices={parseNotices}
              projectSlug={projectSlug}
              engine={engineState.engine}
            />
          )}

          {/* 4-5. human turn, then offers — what blocks you before what you can try */}
          {gateOpen && (
            <WeavedocHumanTurnCard
              data={data}
              onJump={(target) => {
                if (target === 'documents') {
                  setDocsNonce((prev) => (prev ?? 0) + 1);
                } else if (target === 'parseErrors') {
                  setParseErrorsNonce((prev) => (prev ?? 0) + 1);
                } else if (target === 'materialsPending' || target === 'materialsUnclear') {
                  const attention = target === 'materialsPending' ? 'pending' : 'unclear';
                  setMaterialsFocus((prev) => ({ attention, nonce: (prev?.nonce ?? 0) + 1 }));
                } else {
                  setOpenFocus((prev) => ({ section: target, nonce: (prev?.nonce ?? 0) + 1 }));
                }
              }}
            />
          )}
          {(gateOpen || uninitialized) && (
            <WeavedocOfferCard
              data={data}
              projectSlug={projectSlug}
              isRefreshing={isRefreshing}
              engine={engineState.engine}
              launches={launches}
            />
          )}

          {/* 6-8. the mine itself, materials first (WeaveDoc 0.11.0): one search
                over cards and the materials' own lines, then every original with
                how far it got, then the truth browser. Same gate as the cards
                above — a non-v3 mine was never content-parsed, so these would
                show a full mine as an empty one. */}
          {/* Keyed by project: a page kept alive across projects must not show
              one project's search or opened rows over another's (and a late
              answer must land in the instance that asked). */}
          {gateOpen && <WeavedocSearchCard key={`search-${projectSlug}`} data={data} projectSlug={projectSlug} />}
          {gateOpen && (
            <WeavedocMaterialsCard
              key={`materials-${projectSlug}`}
              data={data}
              projectSlug={projectSlug}
              focus={materialsFocus}
            />
          )}
          {gateOpen && (
            <WeavedocMineBrowser data={data} projectSlug={projectSlug} focus={mineFocus} />
          )}

          {/* 9-10. what came out of the mine, and what is left for a person to
                 rule on. Same gate as everything above. */}
          {gateOpen && (
            <WeavedocDocumentsCard
              data={data}
              projectSlug={projectSlug}
              scrollNonce={docsNonce}
            />
          )}
          {gateOpen && (
            <WeavedocOpenItemsCard
              data={data}
              projectSlug={projectSlug}
              focus={openFocus}
              engine={engineState.engine}
            />
          )}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export function WeavedocOverview() {
  const { projectSlug } = useParams<{ projectSlug: string }>();
  const { projects } = useProjectStore();
  const project = projects.find((p) => p.projectSlug === projectSlug);
  // First-class enum discriminator — no derived boolean (the deprecated
  // isBmadProject idiom is not repeated here).
  const isWeavedocProject = project?.methodology === 'weavedoc';

  const { status, methodology, isLoading, isRefreshing, error, retry } = useMethodologyStatus(
    isWeavedocProject ? projectSlug : undefined,
  );
  // The dispatcher (Story 43.3) routes here for STORE methodology === 'weavedoc',
  // but the endpoint re-resolves from disk — after an external transition (other
  // device / CLI) the envelope can carry a different methodology's payload, and
  // casting that into WeavedocStatus would crash the derived readers. Gate the
  // cast on the envelope's own discriminator; a mismatch renders the empty state
  // until the store catches up.
  const data = methodology === 'weavedoc' ? (status as WeavedocStatus | null) : null;

  return (
    <>
      {isWeavedocProject && projectSlug && (
        <>
          <WeavedocSection
            data={data}
            isLoading={isLoading}
            isRefreshing={isRefreshing}
            error={error}
            retry={retry}
            projectSlug={projectSlug}
          />
          {/* Visual separator between WeaveDoc and general sections */}
          <div className="mx-6 border-t border-gray-300 dark:border-surface-line" />
        </>
      )}
      <ProjectOverviewPage />
    </>
  );
}
