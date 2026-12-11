import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { FileText, CheckCircle, XCircle, Circle, FolderOpen, ArrowUpRight, ChevronDown } from 'lucide-react';
import {
  bmadDocumentEntries,
  type BmadDocuments,
  type BmadAuxDocument,
  type BmadDocumentEntry,
  type DirEntry,
  type EngineProvider,
} from '@hammoc/shared';
import type { TFunction } from 'i18next';

import { useFileStore } from '../../stores/fileStore.js';
import { startSessionWithPrompt } from '../../utils/startSessionWithPrompt';
import { launchedSessionsFor } from '../../utils/dashboardLaunches';
import type { DashboardLaunches } from '../../hooks/useDashboardLaunches';
import { launchedSessions, LaunchedWorkNotes, useLaunchGuard, type LaunchedWork } from './LaunchedWork';

interface DocumentStatusCardProps {
  documents: BmadDocuments;
  auxiliaryDocuments: BmadAuxDocument[];
  projectSlug: string;
  /** Dashboard engine override (MethodologyEngineSelect) — omitted = server chain. */
  engine?: EngineProvider;
  /** What the overview's launch buttons already have going (useDashboardLaunches). */
  launches?: DashboardLaunches;
}

/**
 * A "create" button's action id — the one the Hammoc methodology tools give the same work
 * (methodologyDashboardActions `bmad-doc:<key>`), recorded with the conversation it starts.
 */
const createDocActionId = (key: string) => `bmad-doc:${key}`;

const AUX_DOC_LABEL_KEYS: Record<string, string> = {
  stories: 'document.stories',
  qa: 'document.qa',
};

function getAuxDocLabel(type: string, t: TFunction): string {
  const key = AUX_DOC_LABEL_KEYS[type];
  return key ? t(key) : type;
}

// Story 61.13: the row order and the "create" agent table live in @hammoc/shared
// (bmadDocumentEntries) — the Hammoc methodology tools offer the same create actions.
type DocEntry = BmadDocumentEntry;

/** Group labels for visual separation */
const GROUP_CORE = new Set(['prd', 'architecture']);

/** Recursive tree renderer for DirEntry[] */
function EntryTree({
  entries,
  basePath,
  onOpenFile,
  expandedDocs,
  toggleDoc,
  keyPrefix,
}: {
  entries: DirEntry[];
  basePath: string;
  onOpenFile: (path: string) => void;
  expandedDocs: Set<string>;
  toggleDoc: (key: string) => void;
  keyPrefix: string;
}) {
  return (
    <div className="space-y-0.5">
      {entries.map((entry) => {
        const entryKey = `${keyPrefix}/${entry.name}`;
        if (entry.isDir && entry.children) {
          const isExpanded = expandedDocs.has(entryKey);
          return (
            <div key={entry.name}>
              <button
                onClick={() => toggleDoc(entryKey)}
                className="text-xs text-gray-600 dark:text-gray-300 hover:underline cursor-pointer inline-flex items-center gap-1"
              >
                {entry.name}/
                <span className="text-gray-500 dark:text-gray-400">{entry.children.length}개</span>
                <ChevronDown
                  className={`w-3 h-3 text-gray-500 dark:text-gray-400 transition-transform ${isExpanded ? 'rotate-180' : ''}`}
                />
              </button>
              {isExpanded && (
                <div className="mt-0.5 ml-4">
                  <EntryTree
                    entries={entry.children}
                    basePath={basePath ? `${basePath}/${entry.name}` : entry.name}
                    onOpenFile={onOpenFile}
                    expandedDocs={expandedDocs}
                    toggleDoc={toggleDoc}
                    keyPrefix={entryKey}
                  />
                </div>
              )}
            </div>
          );
        }
        return (
          <button
            key={entry.name}
            onClick={() => onOpenFile(basePath ? `${basePath}/${entry.name}` : entry.name)}
            className="block text-xs text-left text-gray-600 dark:text-gray-300 hover:underline cursor-pointer"
          >
            {entry.name}
          </button>
        );
      })}
    </div>
  );
}

function DocRow({
  doc,
  isDocExpanded,
  toggleDoc,
  handleOpenDoc,
  handleCreateDoc,
  expandedDocs,
  t,
  projectSlug,
  createWork,
  onForget,
}: {
  doc: DocEntry;
  isDocExpanded: boolean;
  toggleDoc: (key: string) => void;
  handleOpenDoc: (path: string) => void;
  handleCreateDoc: (doc: DocEntry) => void;
  expandedDocs: Set<string>;
  t: TFunction;
  projectSlug: string;
  /** Conversations the "create" button already has going (null = not known yet). */
  createWork: LaunchedWork[] | null;
  onForget?: (sessionId: string) => void;
}) {
  const hasShardedFiles = doc.sharded && doc.shardedFiles && doc.shardedFiles.length > 0;
  const isCore = GROUP_CORE.has(doc.key);

  return (
    <div>
      {/* Document row */}
      <div className={`flex items-center gap-2 py-1 px-2 -mx-2 rounded-md transition-colors ${
        isCore ? 'bg-gray-100/50 dark:bg-surface-subtle/30' : ''
      }`}>
        {doc.exists ? (
          <CheckCircle className={`w-4 h-4 flex-shrink-0 ${doc.optional ? 'text-green-400 dark:text-green-600' : 'text-green-600 dark:text-green-400'}`} />
        ) : doc.optional ? (
          <Circle className="w-4 h-4 text-gray-400 dark:text-gray-500 flex-shrink-0" />
        ) : (
          <XCircle className="w-4 h-4 text-red-600 dark:text-red-400 flex-shrink-0" />
        )}

        {/* Name */}
        {doc.exists && hasShardedFiles ? (
          <button
            onClick={() => toggleDoc(doc.key)}
            className="font-semibold text-gray-900 dark:text-white hover:underline cursor-pointer inline-flex items-center gap-1"
          >
            {doc.label}
            <ChevronDown
              className={`w-3 h-3 text-gray-500 dark:text-gray-400 transition-transform ${isDocExpanded ? 'rotate-180' : ''}`}
            />
          </button>
        ) : (
          <span className={
            doc.exists
              ? (doc.optional ? 'text-gray-700 dark:text-gray-200' : 'font-semibold text-gray-900 dark:text-white')
              : (doc.optional ? 'text-gray-500 dark:text-gray-400' : 'font-semibold text-gray-900 dark:text-gray-100')
          }>{doc.label}</span>
        )}

        {/* Sharded badge */}
        {hasShardedFiles && (
          <span className="text-xs px-1.5 py-0.5 bg-purple-100 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300 rounded">
            {t('document.sharded')}
          </span>
        )}

        {/* Spacer to push right items */}
        <span className="flex-1" />

        {/* Path link or status badges — right-aligned */}
        {!hasShardedFiles && doc.exists && (
          <button
            onClick={() => handleOpenDoc(doc.path)}
            className="text-xs text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:underline cursor-pointer truncate max-w-[50%]"
          >
            {doc.path}
          </button>
        )}
        {!doc.exists && !doc.optional && (
          <span className="text-xs px-2 py-0.5 bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 rounded-full">
            {t('document.writeRequired')}
          </span>
        )}
        {!doc.exists && doc.recommended && (
          <span className="text-xs px-2 py-0.5 bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300 rounded-full">
            {t('document.writeRecommended')}
          </span>
        )}
        {!doc.exists && doc.agentCommand && (
          <button
            onClick={() => handleCreateDoc(doc)}
            className={`p-0.5 rounded transition-colors cursor-pointer ${!doc.optional || doc.recommended ? 'bg-blue-100 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 hover:bg-blue-200 dark:hover:bg-blue-900/50' : 'bg-gray-100 dark:bg-surface-subtle/50 text-gray-400 dark:text-gray-500 hover:bg-gray-200 dark:hover:bg-surface-subtle hover:text-gray-500 dark:hover:text-gray-400'}`}
            title={t('document.writeGo')}
          >
            <ArrowUpRight className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
      {!doc.exists && doc.agentCommand && (
        <LaunchedWorkNotes projectSlug={projectSlug} work={createWork} opens onForget={onForget} />
      )}

      {/* Level 1: consolidated file + sharded directory tree */}
      {isDocExpanded && hasShardedFiles && (
        <div className="mt-1 ml-6 space-y-1">
          <button
            onClick={() => handleOpenDoc(doc.path)}
            className="block text-xs text-left text-gray-600 dark:text-gray-300 hover:underline cursor-pointer"
          >
            {doc.path}
          </button>
          <EntryTree
            entries={[{ name: `${doc.shardedPath}`, isDir: true, children: doc.shardedFiles! }]}
            basePath=""
            onOpenFile={handleOpenDoc}
            expandedDocs={expandedDocs}
            toggleDoc={toggleDoc}
            keyPrefix={doc.key}
          />
        </div>
      )}
    </div>
  );
}

export function DocumentStatusCard({
  documents,
  auxiliaryDocuments,
  projectSlug,
  engine,
  launches,
}: DocumentStatusCardProps) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const openFile = useFileStore((s) => s.requestFileNavigation);
  const [expandedDocs, setExpandedDocs] = useState<Set<string>>(new Set());
  const { launch, dialog: launchedDialog } = useLaunchGuard(projectSlug);
  const createWorkFor = (key: string) =>
    launchedSessions(launches ? launchedSessionsFor(launches.sessions, createDocActionId(key)) : []);

  const toggleDoc = (key: string) => {
    setExpandedDocs((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const handleCreateDoc = (doc: DocEntry) => {
    // A document work already going opens instead of starting a second one.
    launch(createWorkFor(doc.key), [], () => {
      // The slash command is the engine-agnostic form (native on Claude, a
      // wrapper-skill description literal on Codex) — the engine pick only pins.
      const sessionId = startSessionWithPrompt({
        projectSlug,
        prompt: doc.agentCommand!,
        engine,
        origin: createDocActionId(doc.key),
      });
      navigate(`/project/${projectSlug}/session/${encodeURIComponent(sessionId)}`);
    });
  };

  const handleOpenDoc = (docPath: string) => {
    openFile(projectSlug, docPath);
  };

  const orderedDocs = bmadDocumentEntries(documents);

  // Count completed required docs
  const totalRequired = orderedDocs.filter((d) => !d.optional).length;
  const doneRequired = orderedDocs.filter((d) => !d.optional && d.exists).length;

  return (
    <div
      role="region"
      aria-label={t('document.statusTitle')}
      className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5"
    >
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <FileText className="w-5 h-5 text-gray-600 dark:text-gray-300" />
          <h2 className="font-semibold text-gray-900 dark:text-white">{t('document.statusTitle')}</h2>
        </div>
        {totalRequired > 0 && (
          <span className="text-xs px-2 py-0.5 rounded-full bg-gray-100 dark:bg-surface-subtle text-gray-500 dark:text-gray-300">
            {t('document.requiredCount', { done: doneRequired, total: totalRequired })}
          </span>
        )}
      </div>

      <div className="space-y-1 text-sm">
        {/* All documents in workflow order: Brainstorming → Brief → PRD → Spec → Architecture */}
        {orderedDocs.map((doc) => (
          <DocRow
            key={doc.key}
            doc={doc}
            isDocExpanded={expandedDocs.has(doc.key)}
            toggleDoc={toggleDoc}
            handleOpenDoc={handleOpenDoc}
            handleCreateDoc={handleCreateDoc}
            expandedDocs={expandedDocs}
            t={t}
            projectSlug={projectSlug}
            createWork={createWorkFor(doc.key)}
            onForget={launches?.forgetSession}
          />
        ))}

        {/* Auxiliary Documents (stories, QA, etc.) */}
        {auxiliaryDocuments.length > 0 && (
          <div className="border-t border-gray-300 dark:border-surface-line mt-2 pt-2 space-y-1">
            <p className="text-[11px] uppercase tracking-wider font-medium text-gray-500 dark:text-gray-400 mb-1">{t('document.deliverables')}</p>
            {auxiliaryDocuments.map((doc) => {
              const hasFiles = doc.files && doc.files.length > 0;
              const isExpanded = expandedDocs.has(`aux-${doc.type}`);

              return (
                <div key={doc.type}>
                  <div className="flex items-center gap-2 py-1 px-2 -mx-2 rounded-md">
                    <FolderOpen className="w-4 h-4 text-gray-500 dark:text-gray-400 flex-shrink-0" />
                    {hasFiles ? (
                      <button
                        onClick={() => toggleDoc(`aux-${doc.type}`)}
                        className="text-gray-700 dark:text-gray-200 hover:underline cursor-pointer inline-flex items-center gap-1"
                      >
                        {getAuxDocLabel(doc.type, t)}
                        <ChevronDown
                          className={`w-3 h-3 text-gray-500 dark:text-gray-400 transition-transform ${isExpanded ? 'rotate-180' : ''}`}
                        />
                      </button>
                    ) : (
                      <span className="text-gray-700 dark:text-gray-200">{getAuxDocLabel(doc.type, t)}</span>
                    )}
                    <span className="text-xs text-gray-500 dark:text-gray-400">{t('document.count', { count: doc.fileCount })}</span>
                  </div>

                  {/* Expanded auxiliary file tree */}
                  {isExpanded && hasFiles && (
                    <div className="mt-1 ml-6">
                      <EntryTree
                        entries={doc.files!}
                        basePath={doc.path}
                        onOpenFile={handleOpenDoc}
                        expandedDocs={expandedDocs}
                        toggleDoc={toggleDoc}
                        keyPrefix={`aux-${doc.type}`}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
      {launchedDialog}
    </div>
  );
}
