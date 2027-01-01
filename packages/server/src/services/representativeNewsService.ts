/**
 * Story 63.2: Hami news — the server's one list of what a person has not seen
 * yet, across every project (the residence and hidden projects included):
 *   · conversation / hamiReply — an unread mark whose details sidecar says the
 *     turn ended with nobody holding the conversation (or a one-step
 *     conversation run holding it); the residence's are Hami's replies;
 *   · runEnded   — a completed / aborted root run;
 *   · runStopped — a paused / error-paused run (members too).
 * Runner items come from hammoc_overview's classification (classifyOverview);
 * a machine query or a one-step conversation run at a tree's root is left out
 * by itself — its news is a conversation item or none — while the scripts its
 * turn started are runs of their own (SR-B v2 #24, runnerRunsView).
 *
 * Read state: a conversation item is read when its unread mark is cleared
 * (the same clear the screens use). A runner item's read lives in the
 * residence's `.hammoc/representative-state.json` — a baseline time plus the
 * keys read after it — so every device shares it, a restart keeps it and the
 * residence backup carries it. Without a residence there are no runner items
 * and nothing is written.
 *
 * Cost: the conversation side is an index per project, filled once from the
 * project scan and afterwards re-read only for the projects whose unread
 * files changed (invalidateProject — the unread write announces it) or whose
 * record folder came or went (one directory listing per computation). The
 * runner side is memory. The summary and the list share one computation, so
 * they always give the same number.
 */

import { existsSync } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import type {
  RepresentativeNewsItem,
  RepresentativeNewsList,
  RepresentativeNewsPreview,
  RepresentativeNewsReadRequest,
  RepresentativeNewsReadResponse,
  RunnerInterjectionCause,
} from '@hammoc/shared';
import { classifyOverview, defaultOverviewDeps, type ClassifiedOverview } from './hammocMcpOverviewTools.js';
import type { InstanceDescriptor } from './scriptRunner/scriptRunnerRegistry.js';
import type { SessionOwner } from './scriptRunner/sessionOwnership.js';
import { CheckpointStore } from './scriptRunner/checkpointStore.js';
import { isLeftOutRoot } from './runnerRunsView.js';
import { cutFlat } from './scriptRunner/policy.js';
import { projectService, setUnreadChangeListener, type UnreadDetail } from './projectService.js';
import { sessionService } from './sessionService.js';
import { lastTurnErrorStore } from './lastTurnErrorStore.js';
import { scriptRunnerHub } from './scriptRunnerHubService.js';
import { clearSessionUnread, notifyRepresentativeSummaryChanged, triggerDashboardStatusChange } from '../handlers/websocket.js';
import { getRepresentativeResidencePath, isRepresentativeResidenceSlug } from '../utils/representativeResidence.js';
import { projectSlugKey } from '../utils/claudeProjectSlug.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('representativeNewsService');

/**
 * List 100 — a list that piles up until a person marks all read, so well
 * above hammoc_overview's 20 per group. Preview 4000 chars — a screenful of
 * an answer. Error summary 500 — the sidecar keeps a gist, the error card the
 * full text.
 */
export const NEWS_LIMITS = { items: 100, previewChars: 4000, errorSummaryChars: 500 } as const;

export const REPRESENTATIVE_STATE_FILE = 'representative-state.json';

/** The residence state file — the news read record next to the retired `lastSeenAt`. */
export interface RepresentativeState {
  /** Story 60.5's retired "last seen" time — read once to seed `news.baselineAt`. */
  lastSeenAt?: string;
  news?: { baselineAt: string; readRuns: string[] };
  [key: string]: unknown;
}

// ── Turn-end source (AC 3) ──

/**
 * Who held a conversation when its turn ended (pure): nobody ⇒ conversation;
 * the holding member a machine query at a tree's root ⇒ machine; a one-step
 * conversation run at a tree's root ⇒ conversation; any other member — a
 * script such a root started included (SR-B v2 #24) — or a holder not found ⇒
 * run (an unknown holder is grouped with runs rather than flooding the news).
 * The ledger keys a holding tree by its root; the member that took the
 * conversation is `memberInstanceId`.
 */
export function classifyTurnSource(
  owner: Pick<SessionOwner, 'instanceId' | 'projectSlug' | 'memberInstanceId'> | undefined,
  describe: (projectSlug: string, instanceId: string) => Pick<InstanceDescriptor, 'parentInstanceId' | 'unattended' | 'conversationRun'> | undefined,
): UnreadDetail['source'] {
  if (!owner) return 'conversation';
  const holder = describe(owner.projectSlug, owner.memberInstanceId ?? owner.instanceId);
  if (!holder || !isLeftOutRoot(holder)) return 'run';
  return holder.unattended === true ? 'machine' : 'conversation';
}

/** The turn-end facts of the sidecar entry, cut to the sidecar's bound. */
export function cutErrorSummary(summary: string | undefined): string | undefined {
  if (!summary) return undefined;
  return summary.length <= NEWS_LIMITS.errorSummaryChars ? summary : `${cutFlat(summary, NEWS_LIMITS.errorSummaryChars)}…`;
}

// ── Item ids ──

const ID_SEP = '|';
const conversationId = (projectSlug: string, sessionId: string) => ['c', projectSlug, sessionId].join(ID_SEP);
const endedId = (projectSlug: string, instanceId: string) => ['e', projectSlug, instanceId].join(ID_SEP);
const stoppedId = (projectSlug: string, instanceId: string, at: number) => ['s', projectSlug, instanceId, String(at)].join(ID_SEP);

// ── Dependencies ──

export interface NewsDeps {
  /** Every project, the residence and hidden ones included. */
  scanProjects(): Promise<Array<{ projectSlug: string; originalPath: string }>>;
  /** The record folders' names under the engine's projects root — a directory listing, no
   * file read (RU-05.2 v2 #19). No root = none; another failure throws. */
  listRecordFolders(): Promise<string[]>;
  resolveProjectPath(projectSlug: string): Promise<string | null>;
  /** Whether a resolved project folder is on disk — a record folder that came mid-move still
   * names the folder its project left (RU-05.2 v2 verify10 #19). */
  projectPathExists(originalPath: string): Promise<boolean>;
  readUnreadSessions(originalPath: string): Promise<string[]>;
  readUnreadDetails(originalPath: string): Promise<Record<string, UnreadDetail>>;
  readSessionNames(originalPath: string): Promise<Record<string, string>>;
  /** First prompts of the named sessions (the sessions index). */
  readFirstPrompts(projectSlug: string, sessionIds: string[]): Promise<Map<string, string>>;
  /** The overview classification. `includeHidden` keeps the runs of projects whose runner tab
   * does not open (RU-05.2 v2 #23 hides them from view only) — the read record's "the run
   * still exists", so a hidden project's read keys survive until it returns (verify13 신규-A). */
  classify(includeHidden?: boolean): ClassifiedOverview;
  residenceExists(): boolean;
  readState(): Promise<RepresentativeState>;
  writeState(state: RepresentativeState): Promise<void>;
  /** The screens' unread clear (mark, `session:unread-change`, dashboard refresh) — a mark whose
   * turn ended after `endedNotAfter` stays (RU-05.2 v2 #3). True = the mark was cleared. */
  clearConversationUnread(projectSlug: string, sessionId: string, endedNotAfter: number): Promise<boolean>;
  /** The `representative:summary` broadcast — the list's change signal. */
  notifyChanged(): void;
  readLastTurnError(sessionId: string): Promise<{ result: string; errors?: string[] } | null>;
  /** The latest messages, newest end (sessionService.getSessionMessages). */
  readLatestMessages(projectSlug: string, sessionId: string, limit: number): Promise<Array<{ type: string; content: string }> | null>;
  readRunMeta(projectSlug: string, instanceId: string): { finalValue?: unknown; stateReason?: string } | null;
  lastLog(projectSlug: string, instanceId: string): string | undefined;
  /** A stopped run's interjection line as its runner row shows it — held, and the cause
   * with titles when known (RU-05.2 v2 #22). */
  interjectionNote(projectSlug: string, instanceId: string): Promise<{ held: boolean; cause?: RunnerInterjectionCause }>;
  /** A runner project's folder name, as the runs view names it — undefined when its root
   * does not resolve (RU-03.2.2 v2 #29). */
  runProjectName(projectSlug: string): Promise<string | undefined>;
  now(): number;
}

function stateFilePath(): string {
  return path.join(getRepresentativeResidencePath(), '.hammoc', REPRESENTATIVE_STATE_FILE);
}

/** The state as last read or written, keyed by its file (a home override moves it) —
 * the summary is rebuilt on every dashboard change and must not re-read it each time.
 * `stamp` is the file's mtime and size when cached (RU-05.2 v2 #5): a file replaced from
 * outside (a residence backup restore, a hand edit) is read again instead of being
 * overwritten later with the stale copy — a stat per read, not a read. */
let stateCache: { file: string; stamp: string; state: RepresentativeState } | undefined;
/** Bumped by every write — a read that started before one keeps the written record. */
let stateWrites = 0;

/** Test-only: forget the cached state file. */
export function resetRepresentativeStateCache(): void {
  stateCache = undefined;
}

/** The state file's mtime + size, or 'missing'. Other stat failures throw (RU-05.2 v2 #5). */
async function stateFileStamp(file: string): Promise<string> {
  try {
    const st = await fs.stat(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing';
    throw err;
  }
}

export function defaultNewsDeps(): NewsDeps {
  return {
    // Cyclic-import discipline: dereference bindings only when invoked.
    scanProjects: () => projectService.scanProjects(),
    listRecordFolders: async () => {
      try {
        const entries = await fs.readdir(projectService.getClaudeProjectsDir(), { withFileTypes: true });
        return entries.filter((e) => e.isDirectory()).map((e) => e.name);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
        throw err;
      }
    },
    resolveProjectPath: (slug) => projectService.resolveProjectPath(slug),
    projectPathExists: async (p) => {
      try {
        return (await fs.stat(p)).isDirectory();
      } catch {
        return false;
      }
    },
    readUnreadSessions: (p) => projectService.readUnreadSessions(p),
    readUnreadDetails: (p) => projectService.readUnreadDetails(p),
    readSessionNames: (p) => projectService.readSessionNames(p),
    readFirstPrompts: async (slug, ids) => {
      const entries = await sessionService.getSessionIndexEntries(slug, ids);
      return new Map([...entries].map(([id, e]) => [id, e.firstPrompt ?? '']));
    },
    classify: (includeHidden) =>
      classifyOverview(includeHidden ? { ...defaultOverviewDeps(), projectOpens: () => true } : defaultOverviewDeps()),
    residenceExists: () => existsSync(getRepresentativeResidencePath()),
    readState: async () => {
      const file = stateFilePath();
      const writes = stateWrites;
      const stamp = await stateFileStamp(file);
      if (stateCache?.file === file && stateCache.stamp === stamp) return stateCache.state;
      let state: RepresentativeState = {};
      if (stamp !== 'missing') {
        try {
          const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
          state = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as RepresentativeState) : {};
        } catch (err) {
          // Missing or broken = "no record". Any other read failure (a lock, a
          // permission) says nothing about the record (RU-05.2 v2 #5): it throws,
          // nothing is cached or seeded, and that computation shows no runner
          // news — the next one reads the file again.
          if (!(err instanceof SyntaxError) && (err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
        }
      }
      // A record written while this read was in flight is newer — keep it.
      if (stateWrites !== writes && stateCache?.file === file) return stateCache.state;
      stateCache = { file, stamp, state };
      return state;
    },
    writeState: async (state) => {
      const file = stateFilePath();
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
      await fs.rename(tmp, file);
      stateWrites++;
      stateCache = { file, stamp: await stateFileStamp(file).catch(() => ''), state };
    },
    clearConversationUnread: (slug, id, endedNotAfter) => clearSessionUnread(slug, id, { endedNotAfter }),
    notifyChanged: () => notifyRepresentativeSummaryChanged(),
    readLastTurnError: (id) => lastTurnErrorStore.read(id),
    readLatestMessages: async (slug, id, limit) => {
      const result = await sessionService.getSessionMessages(slug, id, { limit, offset: 0 });
      return result ? result.messages : null;
    },
    readRunMeta: (slug, id) => new CheckpointStore(slug, id).readMeta(),
    lastLog: (slug, id) => scriptRunnerHub.lastLogInMemory(slug, id),
    interjectionNote: (slug, id) => scriptRunnerHub.interjectionNote(slug, id),
    runProjectName: (slug) => scriptRunnerHub.projectName(slug),
    now: () => Date.now(),
  };
}

// ── The service ──

interface ConversationEntry {
  item: RepresentativeNewsItem;
  errorSummary?: string;
}

interface ProjectIndex {
  projectSlug: string;
  originalPath: string | null;
  entries: ConversationEntry[];
}

interface RunEntry {
  item: RepresentativeNewsItem;
}

/** The whole news before the cap — what the list, the summary and the reads share. */
export interface NewsSnapshot {
  classified: ClassifiedOverview;
  /** Sorted (errors and stops first, newest first in each group), uncapped. */
  items: RepresentativeNewsItem[];
  asOf: number;
}

const isUrgent = (item: RepresentativeNewsItem) =>
  item.kind === 'runStopped' || item.outcome === 'error' || item.outcome === 'timeout';

/** Errors and stops first, then the rest; newest first inside each group (pure). */
export function sortNews(items: RepresentativeNewsItem[]): RepresentativeNewsItem[] {
  return [...items].sort((a, b) => Number(isUrgent(b)) - Number(isUrgent(a)) || b.at - a.at);
}

function clip(text: string): { text: string; truncated: boolean } {
  return text.length <= NEWS_LIMITS.previewChars
    ? { text, truncated: false }
    : { text: `${cutFlat(text, NEWS_LIMITS.previewChars)}…`, truncated: true };
}

export class RepresentativeNewsService {
  /** Per project (slug key) conversation index; undefined until the first scan. */
  private index: Map<string, ProjectIndex> | undefined;
  private seeding: Promise<void> | undefined;
  /** Projects announced since their last read (slug key → slug as announced). */
  private dirty = new Map<string, string>();
  /** First prompts already resolved (slug key → session → prompt). */
  private prompts = new Map<string, Map<string, string>>();
  /** The re-read of announced projects in flight — a computation starting meanwhile
   * waits for it instead of answering from the old item times (an item read
   * checked against them would clear a newer, unseen turn end). */
  private refreshing: Promise<void> = Promise.resolve();
  /** Serializes state-file read-modify-writes. */
  private stateChain: Promise<unknown> = Promise.resolve();
  /** The record folders (slug key → name) the index last compared against (RU-05.2 v2 #19) —
   * the folder names, not the projects they resolve to, so a folder that resolves to none is
   * not re-read on every computation. */
  private folders: Map<string, string> | undefined;
  /** Record folders (slug keys) that came since the last compare and are queued for a re-read —
   * one whose project folder is not on disk yet is dropped from `folders` again, so the next
   * computation re-reads it (RU-05.2 v2 verify10 #19). */
  private appeared = new Set<string>();

  constructor(private readonly deps: NewsDeps = defaultNewsDeps()) {}

  /** An unread file (or its details) changed for this project — re-read it on next use. */
  invalidateProject(projectSlug: string): void {
    this.dirty.set(projectSlugKey(projectSlug), projectSlug);
  }

  /**
   * RU-05.2 v2 #2: a project moved to another folder (projectRelocationService).
   * Both slugs are re-read on next use — the old one resolves to no project and
   * its items go, the new one gets its marks — and the change is announced.
   */
  relocateProject(fromSlug: string, toSlug: string): void {
    this.invalidateProject(fromSlug);
    this.invalidateProject(toSlug);
    this.deps.notifyChanged();
  }

  /**
   * RU-05.2 v2 #18: a project was deleted (projectAdminService, once its record folder is
   * gone). A delete writes no unread file, so the unread signal never comes: the slug is
   * re-read on next use — it resolves to no project and its items go — and the change is
   * announced.
   */
  forgetProject(projectSlug: string): void {
    this.invalidateProject(projectSlug);
    this.deps.notifyChanged();
  }

  private async readProject(projectSlug: string, knownPath?: string | null): Promise<ProjectIndex> {
    const key = projectSlugKey(projectSlug);
    const originalPath = knownPath !== undefined ? knownPath : await this.deps.resolveProjectPath(projectSlug).catch(() => null);
    if (!originalPath) {
      // No project (deleted, or a relocation's old slug): its remembered first prompts go too.
      this.prompts.delete(key);
      return { projectSlug, originalPath: null, entries: [] };
    }
    const [ids, details] = await Promise.all([
      this.deps.readUnreadSessions(originalPath).catch(() => [] as string[]),
      this.deps.readUnreadDetails(originalPath).catch(() => ({}) as Record<string, UnreadDetail>),
    ]);
    // Only marks carrying a turn end the news may show: a mark from before this
    // sidecar existed has no source, and a run's / machine's turn end is not news.
    const news = ids.filter((id) => details[id]?.source === 'conversation');
    if (news.length === 0) {
      this.prompts.delete(key);
      return { projectSlug, originalPath, entries: [] };
    }
    const known = this.prompts.get(key) ?? new Map<string, string>();
    const missing = news.filter((id) => !known.has(id));
    const [names, firstPrompts] = await Promise.all([
      this.deps.readSessionNames(originalPath).catch(() => ({}) as Record<string, string>),
      missing.length > 0
        ? this.deps.readFirstPrompts(projectSlug, missing).catch(() => new Map<string, string>())
        : Promise.resolve(new Map<string, string>()),
    ]);
    const prompts = new Map<string, string>();
    for (const id of news) prompts.set(id, known.get(id) ?? firstPrompts.get(id) ?? '');
    this.prompts.set(key, prompts);
    const kind = isRepresentativeResidenceSlug(projectSlug) ? 'hamiReply' : 'conversation';
    const entries = news.map((sessionId): ConversationEntry => {
      const detail = details[sessionId];
      const name = names[sessionId];
      const title = (typeof name === 'string' ? name : '') || sessionService.truncateFirstPrompt(prompts.get(sessionId) ?? '', 120);
      return {
        item: {
          id: conversationId(projectSlug, sessionId),
          kind,
          projectSlug,
          ...(title ? { title } : {}),
          at: detail.endedAt,
          sessionId,
          outcome: detail.outcome,
        },
        ...(detail.errorSummary ? { errorSummary: detail.errorSummary } : {}),
      };
    });
    return { projectSlug, originalPath, entries };
  }

  /** The record folders now (slug key → name), or null when they cannot be listed. */
  private async recordFolders(): Promise<Map<string, string> | null> {
    try {
      return new Map((await this.deps.listRecordFolders()).map((name) => [projectSlugKey(name), name]));
    } catch (err) {
      log.warn(`news record-folder listing failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * RU-05.2 v2 #19: a project moved or deleted outside this server (the bundled move tool, a
   * shell) sends none of the in-server signals — the record folders are compared with the ones
   * last seen, and a slug whose folder went or came is re-read: the old one resolves to no
   * project and its items go, the new one brings the marks that moved with the folder.
   *
   * verify10 #19: a folder name coming or going does not always say where a project went. The
   * bundled move tool merges into a record folder that already exists (no name comes) and
   * deletes the old one last, and it renames a folder before rewriting the records inside (the
   * new name comes while it still names the folder the project left). So a folder that went
   * while it carried news — or a mark not yet read — re-reads every listed folder once (the
   * move went somewhere the names cannot tell; a rare event), and a folder that came is only
   * settled once its project folder is on disk (`settleAppeared`).
   */
  private async noteFolderChanges(): Promise<void> {
    const now = await this.recordFolders();
    if (!now) return;
    const before = this.folders;
    this.folders = now;
    if (!before) return;
    let wentWithNews = false;
    for (const [key, name] of before) {
      if (now.has(key)) continue;
      if (this.dirty.has(key) || (this.index?.get(key)?.entries.length ?? 0) > 0) wentWithNews = true;
      this.invalidateProject(name);
    }
    for (const [key, name] of now) {
      if (before.has(key)) continue;
      this.appeared.add(key);
      this.invalidateProject(name);
    }
    if (wentWithNews) for (const name of now.values()) this.invalidateProject(name);
  }

  /** verify10 #19: a re-read folder that came since the last compare stays unseen until its
   * project folder is on disk — the next computation re-reads it (a move's rewrite done). A
   * folder present at the first scan is never put back, so an old folder naming a gone
   * project is not re-read on every computation. */
  private async settleAppeared(read: ProjectIndex[], appeared: Set<string>): Promise<void> {
    await Promise.all(
      read.map(async (p) => {
        const key = projectSlugKey(p.projectSlug);
        if (!appeared.has(key)) return;
        const onDisk = p.originalPath !== null && (await this.deps.projectPathExists(p.originalPath).catch(() => false));
        if (!onDisk) this.folders?.delete(key);
      }),
    );
  }

  private async conversationIndex(): Promise<Map<string, ProjectIndex>> {
    if (!this.index) {
      this.seeding ??= (async () => {
        const index = new Map<string, ProjectIndex>();
        // Listed before the scan: a folder that comes between the two is only re-read once.
        const folders = await this.recordFolders();
        const projects = await this.deps.scanProjects().catch((err) => {
          log.warn(`news project scan failed: ${err instanceof Error ? err.message : String(err)}`);
          return [];
        });
        const read = await Promise.all(projects.map((p) => this.readProject(p.projectSlug, p.originalPath)));
        for (const p of read) index.set(projectSlugKey(p.projectSlug), p);
        this.folders = folders ?? new Map(projects.map((p) => [projectSlugKey(p.projectSlug), p.projectSlug]));
        this.index = index;
      })().finally(() => {
        this.seeding = undefined;
      });
      await this.seeding;
    } else {
      await this.noteFolderChanges();
    }
    const index = this.index!;
    if (this.dirty.size > 0) {
      const dirty = [...this.dirty];
      this.dirty.clear();
      const appeared = this.appeared;
      this.appeared = new Set();
      const run = this.refreshing.then(async () => {
        // The folder is resolved again, never taken from the index (RU-05.2 v2 #2):
        // a relocated project's old slug must stop reading its old folder.
        const read = await Promise.all(dirty.map(([key, slug]) => this.readProject(index.get(key)?.projectSlug ?? slug)));
        for (const p of read) index.set(projectSlugKey(p.projectSlug), p);
        await this.settleAppeared(read, appeared);
      });
      this.refreshing = run.catch(() => undefined);
      await run;
    } else {
      await this.refreshing;
    }
    return index;
  }

  /** The residence state, its news record seeded once (AC 4). Called inside the state chain. */
  private async newsState(): Promise<RepresentativeState & { news: { baselineAt: string; readRuns: string[] } }> {
    const state = await this.deps.readState();
    const news = state.news;
    if (news && typeof news.baselineAt === 'string' && Number.isFinite(Date.parse(news.baselineAt)) && Array.isArray(news.readRuns)) {
      // RU-05.2 v2 #20: a baseline in the future (an unbounded `upTo` written before reads
      // were bound to the server's time) would read every run still to end — it comes down
      // to now. A normal read never writes one, so nothing else changes.
      const now = this.deps.now();
      if (Date.parse(news.baselineAt) > now) {
        const lowered = { ...state, news: { ...news, baselineAt: new Date(now).toISOString() } };
        await this.deps.writeState(lowered);
        return lowered;
      }
      return state as RepresentativeState & { news: { baselineAt: string; readRuns: string[] } };
    }
    // First computation with a residence: start from the retired "last seen"
    // time, so the runs a person already saw do not pour in after deploy.
    const seen = typeof state.lastSeenAt === 'string' ? Date.parse(state.lastSeenAt) : NaN;
    const seeded = { ...state, news: { baselineAt: new Date(Number.isFinite(seen) ? seen : this.deps.now()).toISOString(), readRuns: [] } };
    await this.deps.writeState(seeded);
    return seeded;
  }

  private inStateChain<T>(op: () => Promise<T>): Promise<T> {
    const next = this.stateChain.then(op);
    this.stateChain = next.catch(() => undefined);
    return next;
  }

  /** Every runner item that can be news (time known, not a left-out root), read or not. */
  private runCandidates(classified: ClassifiedOverview): RunEntry[] {
    const out: RunEntry[] = [];
    for (const d of classified.ended) {
      const at = d.endedAt !== undefined ? Date.parse(d.endedAt) : NaN;
      if (isLeftOutRoot(d) || !Number.isFinite(at)) continue; // no time ⇒ counted as read
      out.push({
        item: { id: endedId(d.projectSlug, d.instanceId), kind: 'runEnded', projectSlug: d.projectSlug, title: d.displayName, at, instanceId: d.instanceId, state: d.state },
      });
    }
    for (const d of classified.stopped) {
      const at = d.stoppedAt !== undefined ? Date.parse(d.stoppedAt) : NaN;
      if (isLeftOutRoot(d) || !Number.isFinite(at)) continue;
      out.push({
        // The reason rides on the item: the screens tell a stop someone meant from an
        // error stop with the runner surfaces' own rule (RU-03.2.2 v2 #21).
        item: {
          id: stoppedId(d.projectSlug, d.instanceId, at), kind: 'runStopped', projectSlug: d.projectSlug, title: d.displayName, at, instanceId: d.instanceId, state: d.state,
          ...(d.stateReason !== undefined ? { stateReason: d.stateReason } : {}),
        },
      });
    }
    return out;
  }

  /**
   * The runner items with their project's folder name — a screen whose project list
   * leaves the project out (its folder gone, its root still resolving) names it by this,
   * not by the slug (RU-03.2.2 v2 #29). One lookup per project; a failed one names none.
   */
  private async withProjectNames(runs: RunEntry[]): Promise<RunEntry[]> {
    const names = new Map<string, Promise<string | undefined>>();
    const nameOf = (slug: string) => {
      let name = names.get(slug);
      if (!name) names.set(slug, (name = this.deps.runProjectName(slug).catch(() => undefined)));
      return name;
    };
    return Promise.all(runs.map(async (r) => {
      const projectName = await nameOf(r.item.projectSlug);
      return projectName !== undefined ? { ...r, item: { ...r.item, projectName } } : r;
    }));
  }

  /** One computation of the whole news — conversation index + memory + the residence state. */
  private async compute(): Promise<{
    snapshot: NewsSnapshot;
    conversations: ConversationEntry[];
    /** Unread runner items. */
    runs: RunEntry[];
  }> {
    const asOf = this.deps.now();
    // A failing source empties only its own items (the classifyOverview rule) —
    // the summary's other counts still go out.
    let conversations: ConversationEntry[] = [];
    try {
      conversations = [...(await this.conversationIndex()).values()].flatMap((p) => p.entries);
    } catch (err) {
      log.warn(`news conversations unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
    const classified = this.deps.classify();
    let runs: RunEntry[] = [];
    try {
      // No residence ⇒ no runner items and nothing written (Epic 60 hard constraint 6).
      if (this.deps.residenceExists()) {
        const { news } = await this.inStateChain(() => this.newsState());
        const baselineAt = Date.parse(news.baselineAt);
        const readRuns = new Set(news.readRuns);
        runs = this.runCandidates(classified).filter((r) => r.item.at > baselineAt && !readRuns.has(r.item.id));
        runs = await this.withProjectNames(runs);
      }
    } catch (err) {
      log.warn(`news runs unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
    const items = sortNews([...conversations.map((c) => c.item), ...runs.map((r) => r.item)]);
    return { snapshot: { classified, items, asOf }, conversations, runs };
  }

  /** The whole news before the cap (the summary's source). */
  async snapshot(): Promise<NewsSnapshot> {
    return (await this.compute()).snapshot;
  }

  /** GET /api/representative/news. */
  async list(): Promise<RepresentativeNewsList> {
    const { items, asOf } = await this.snapshot();
    return { items: items.slice(0, NEWS_LIMITS.items), omitted: Math.max(0, items.length - NEWS_LIMITS.items), asOf };
  }

  /** GET /api/representative/news/preview — null when the item is not (or no longer) news. Reads nothing as read. */
  async preview(id: string): Promise<RepresentativeNewsPreview | null> {
    const { conversations, runs } = await this.compute();
    const conversation = conversations.find((c) => c.item.id === id);
    if (conversation) {
      const { item } = conversation;
      let text: string | undefined;
      if (item.outcome === 'error' || item.outcome === 'timeout') {
        const card = await this.deps.readLastTurnError(item.sessionId!).catch(() => null);
        const fromCard = card ? [card.result, ...(card.errors ?? [])].filter((s) => s && s.trim()).join('\n') : '';
        text = fromCard || conversation.errorSummary;
      } else {
        const messages = await this.deps.readLatestMessages(item.projectSlug, item.sessionId!, 20).catch(() => null);
        text = [...(messages ?? [])].reverse().find((m) => m.type === 'assistant' && m.content.trim())?.content;
      }
      return text ? { id, ...clip(text) } : { id, truncated: false };
    }
    const run = runs.find((r) => r.item.id === id);
    if (!run) return null;
    const { item } = run;
    const lastLog = this.deps.lastLog(item.projectSlug, item.instanceId!);
    let text: string | undefined;
    /** Why a run an interjection holds stopped — the runner row's line (RU-05.2 v2 #22). */
    let held: Pick<RepresentativeNewsPreview, 'interjectionHeld' | 'interjection'> = {};
    if (item.kind === 'runEnded') {
      let meta: { finalValue?: unknown } | null = null;
      try {
        meta = this.deps.readRunMeta(item.projectSlug, item.instanceId!);
      } catch {
        meta = null; // an unreadable meta only loses the value
      }
      const value = meta?.finalValue;
      if (value !== undefined && value !== null) text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    } else {
      text = item.stateReason;
      // An unreadable hold only loses its line, like the log line and the reason.
      const note = await Promise.resolve()
        .then(() => this.deps.interjectionNote(item.projectSlug, item.instanceId!))
        .catch(() => undefined);
      if (note?.held) held = { interjectionHeld: true, ...(note.cause ? { interjection: note.cause } : {}) };
    }
    return { id, ...(text ? clip(text) : { truncated: false }), ...held, ...(lastLog ? { lastLog } : {}) };
  }

  /**
   * POST /api/representative/news/read. Items: read only when the server's
   * item time is not newer than the time the screen saw (a turn end or stop
   * since then stays unread — hard constraint 3). All: every item up to
   * `upTo` (the list's asOf), the ones the cap left out included.
   */
  async markRead(request: RepresentativeNewsReadRequest): Promise<RepresentativeNewsReadResponse> {
    const { snapshot, conversations } = await this.compute();
    const byId = new Map(snapshot.items.map((item) => [item.id, item]));
    const read: string[] = [];
    const refused: string[] = [];
    let targets: RepresentativeNewsItem[];
    let raiseBaselineTo: number | undefined;
    /** The time the screen saw each target at — the clear's bound (RU-05.2 v2 #3). */
    const seenAt = new Map<string, number>();
    // A screen cannot have seen past this computation (RU-05.2 v2 #20): the time a request
    // claims is bound to the server's own, so a future one neither reads runs still to end
    // nor clears a turn that ends after this read.
    const bound = (claimed: number) => Math.min(claimed, snapshot.asOf);
    if ('all' in request) {
      const upTo = bound(request.upTo);
      targets = snapshot.items.filter((item) => item.at <= upTo);
      raiseBaselineTo = upTo;
      for (const item of targets) seenAt.set(item.id, upTo);
    } else {
      targets = [];
      for (const { id, at: claimed } of request.items) {
        const item = byId.get(id);
        const at = bound(claimed);
        if (!item || item.at > at) refused.push(id);
        else {
          targets.push(item);
          seenAt.set(id, at);
        }
      }
    }
    const conversationIds = new Set(conversations.map((c) => c.item.id));
    let reReads = false;
    for (const item of targets.filter((t) => conversationIds.has(t.id))) {
      // The clear itself re-checks the turn-end time under the unread lock, so a
      // turn that ended after this snapshot stays unread (RU-05.2 v2 #3); a mark
      // that was not cleared — that newer turn end, a project no longer there
      // (RU-05.2 v2 #2), a failure — is refused, and the screen re-reads the list.
      const cleared = await this.deps.clearConversationUnread(item.projectSlug, item.sessionId!, seenAt.get(item.id)!).catch((err) => {
        log.warn(`news read could not clear ${item.sessionId}: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      });
      if (cleared) read.push(item.id);
      else {
        refused.push(item.id);
        // That re-read must find the project again (RU-05.2 v2 #19): whatever the refusal's
        // reason, its slug is re-read instead of answering from the same index entry.
        this.invalidateProject(item.projectSlug);
        reReads = true;
      }
    }
    const runTargets = targets.filter((t) => !conversationIds.has(t.id));
    if ((runTargets.length > 0 || raiseBaselineTo !== undefined) && this.deps.residenceExists()) {
      await this.inStateChain(async () => {
        const state = await this.newsState();
        // The runner items as they are NOW, not this request's opening snapshot — the
        // conversation clears above await, and a run that ended (and was read by another
        // screen) meanwhile must keep its read key (SR-D v2 #20). Hidden projects included:
        // a run out of view still exists, and its key must outlive the hiding (verify13 신규-A).
        const current = new Map(this.runCandidates(this.deps.classify(true)).map((r) => [r.item.id, r.item.at]));
        const baselineAt = Math.max(Date.parse(state.news.baselineAt), raiseBaselineTo ?? -Infinity);
        // Keep only keys of runner items that still exist and lie after the baseline.
        const keys = new Set([...state.news.readRuns, ...runTargets.map((t) => t.id)]);
        const readRuns = [...keys].filter((key) => {
          const at = current.get(key);
          return at !== undefined && at > baselineAt;
        });
        await this.deps.writeState({ ...state, news: { baselineAt: new Date(baselineAt).toISOString(), readRuns } });
      });
      read.push(...runTargets.map((t) => t.id));
      this.deps.notifyChanged();
    } else if (reReads) {
      this.deps.notifyChanged();
    }
    return { read, refused };
  }
}

export const representativeNewsService = new RepresentativeNewsService();

/**
 * Wire the unread writes' change signal (server boot, after the websocket layer):
 * every unread write — a turn end's mark or only its details, a screen's
 * clear, mark-all-read, the delete cleanup — re-reads that project's news,
 * announces the change on `representative:summary` and re-draws that project's
 * card (Story 66.6: its unread and error counts — a turn end that only rewrites
 * an already-unread conversation's details changes no mark). The listener slot
 * holds one function, so everything an unread write updates is done here.
 */
export function wireRepresentativeNewsSignals(service: Pick<RepresentativeNewsService, 'invalidateProject'> = representativeNewsService): void {
  setUnreadChangeListener((projectSlug) => {
    service.invalidateProject(projectSlug);
    notifyRepresentativeSummaryChanged();
    triggerDashboardStatusChange(projectSlug);
  });
}
