/**
 * Builds the lists and dashboards shown on the glasses screen.
 *   Home: project list (Hami on top, then pinned projects, the rest by most recent conversation)
 *   Project dashboard: conversation count, pending decisions, unread, runners, git, board
 *   Conversation list: recent conversations within a project
 * A glasses list holds at most 20 lines, 63 bytes (UTF-8) per line.
 */
import path from 'node:path';
import type { ListItem, LoopOffer, NextStep } from './protocol.js';
import type { MethodologyActions, MethodologyOffers } from './methodology.js';
import type { DashboardProjectStatus, GitStatus, HamiSummary, HammocClient, MethodologyStatus, NewsItem, ProjectInfo, Residence } from './hammocClient.js';
import type { ConversationTarget } from './conversation.js';
import type { BmadStatusResponse, GrovespecAnyStatusResponse, WeavedocDerived, WeavedocStatus } from '@hammoc/shared';
import { truncate, truncateBytes } from './format.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('g2');

const MAX_ITEMS = 20;
const LABEL_MAX_BYTES = 63;
/** How long to reuse the "latest conversation time" that orders projects. Scanning every project takes 2-3 seconds. */
const RECENCY_TTL_MS = 60_000;
/** Per-project conversation and active counts (dashboard/status). Scanning every project takes over 2 seconds, so reuse briefly. */
const STATUS_TTL_MS = 60_000;

interface ProjectEntry {
  slug: string;
  name: string;
  path: string;
  isHami: boolean;
  pinned: boolean;
}

export class Directory {
  private residence: Residence | null = null;
  private news = new Map<string, NewsItem>();
  private projects = new Map<string, ProjectEntry>();
  private recency = new Map<string, string>();
  private recencyAt = 0;
  private statusCache: { at: number; items: DashboardProjectStatus[] } | null = null;
  /** The conversation lists last sent. open-session accepts only ids from here. */
  private conversations = new Map<string, ConversationTarget>();

  constructor(private readonly hammoc: HammocClient) {}

  async getResidence(): Promise<Residence> {
    this.residence ??= await this.hammoc.openResidence();
    return this.residence;
  }

  project(slug: string): ProjectEntry | undefined {
    return this.projects.get(slug);
  }

  conversation(id: string): ConversationTarget | undefined {
    return this.conversations.get(id);
  }

  /** Home list. summary is used to attach the alert count to the Hami line. */
  async listProjects(summary: HamiSummary | null): Promise<ListItem[]> {
    const residence = await this.getResidence();
    // Home always reads fresh (badges must reflect the current state). The dashboard reuses this value briefly.
    const [infos, status] = await Promise.all([this.hammoc.listProjects(), this.dashboardStatus(0)]);
    const statusBySlug = new Map(status.map((s) => [s.projectSlug, s]));

    this.projects.clear();
    const visible = infos.filter((p) => p.projectSlug === residence.projectSlug || (!p.hidden && p.sessionCount > 0));
    for (const p of visible) this.projects.set(p.projectSlug, toEntry(p, residence));
    await this.refreshRecency([...this.projects.keys()]);

    const ordered = [...this.projects.values()].sort((a, b) => {
      if (a.isHami !== b.isHami) return a.isHami ? -1 : 1;
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return (this.recency.get(b.slug) ?? '').localeCompare(this.recency.get(a.slug) ?? '');
    });

    return ordered.slice(0, MAX_ITEMS).map((p) => {
      const badges: string[] = [];
      if (p.isHami) {
        // Like the Hami card, count pending decisions and unread as a single alert count.
        const alerts = (summary?.decisions ?? 0) + (summary?.unread ?? 0);
        if (alerts) badges.push(`알림 ${alerts}`);
      } else {
        const s = statusBySlug.get(p.slug);
        if (s?.activeSessionCount) badges.push(`작업 ${s.activeSessionCount}`);
        if (s?.pendingInteractionCount) badges.push(`선택 대기 ${s.pendingInteractionCount}`);
        if (s?.unreadSessionCount) badges.push(`안읽음 ${s.unreadSessionCount}`);
        if (s?.runnerRunningCount) badges.push(`러너 ${s.runnerRunningCount}`);
      }
      return { id: p.slug, label: truncateBytes([p.name, ...badges].join(' · '), LABEL_MAX_BYTES) };
    });
  }

  /** A few lines of project dashboard. */
  async dashboard(
    slug: string,
    summary: string,
    methodologyActions?: MethodologyActions,
    /** Methodology status can take over 10 seconds to read. Called to show the rest first. */
    onPartial?: (partial: { name: string; lines: string[]; defaultEngine?: 'claude' | 'codex' }) => void,
  ): Promise<{ name: string; lines: string[]; isHami?: boolean; defaultEngine?: 'claude' | 'codex'; nextSteps?: NextStep[]; loops?: LoopOffer[] }> {
    const p = this.projects.get(slug);
    if (!p) throw new Error('프로젝트 목록이 오래됐습니다. 홈에서 다시 골라 주세요');
    const defaultEngine = (await this.hammoc.projectSettings(slug).catch(() => null))?.effectiveProvider;
    if (p.isHami) return { name: p.name, isHami: true, defaultEngine, lines: summary ? summary.split('\n') : ['요약을 불러오는 중'] };

    const methodologyPromise = this.hammoc.methodologyStatus(slug).catch(() => undefined);
    const [status, git, board] = await Promise.all([
      this.dashboardStatus(STATUS_TTL_MS).then((all) => all.find((s) => s.projectSlug === slug)),
      this.hammoc.gitStatus(slug).catch(() => undefined),
      this.hammoc.boardItems(slug).catch(() => undefined),
    ]);
    const rest = this.restLines(status, git, board);
    onPartial?.({ name: p.name, lines: rest, defaultEngine });

    const methodology = await methodologyPromise;
    // Methodology progress matters most, so put it on top.
    const lines: string[] = methodology ? methodologyLines(methodology) : [];
    let offers: MethodologyOffers | undefined;
    if (methodology && methodologyActions) {
      try {
        offers = await methodologyActions.offers(slug, methodology);
      } catch (error) {
        log.warn(`${slug}: could not read next steps / loops: ${String(error)}`);
      }
    }
    lines.push(...rest);
    return { name: p.name, lines, defaultEngine, ...(offers ? { nextSteps: offers.nextSteps, loops: offers.loops } : {}) };
  }

  /** dashboard/status. Uses the cached value as-is if it was fetched within maxAgeMs. */
  private async dashboardStatus(maxAgeMs: number): Promise<DashboardProjectStatus[]> {
    if (this.statusCache && Date.now() - this.statusCache.at < maxAgeMs) return this.statusCache.items;
    try {
      const items = await this.hammoc.dashboardStatus();
      this.statusCache = { at: Date.now(), items };
      return items;
    } catch {
      return this.statusCache?.items ?? [];
    }
  }

  /** Conversation count, git, and board lines (the ones that read quickly) */
  private restLines(status: DashboardProjectStatus | undefined, git: GitStatus | undefined, board: Array<{ status: string }> | undefined): string[] {
    const out: string[] = [];
    const conv = [`대화 ${status?.totalSessionCount ?? '?'}개`];
    if (status?.activeSessionCount) conv.push(`응답 중 ${status.activeSessionCount}`);
    if (status?.pendingInteractionCount) conv.push(`선택 대기 ${status.pendingInteractionCount}`);
    if (status?.unreadSessionCount) conv.push(`안읽음 ${status.unreadSessionCount}`);
    if (status?.runnerRunningCount) conv.push(`러너 ${status.runnerRunningCount}`);
    out.push(conv.join(' · '));

    if (git?.initialized) {
      const changed = (git.staged?.length ?? 0) + (git.unstaged?.length ?? 0) + (git.untracked?.length ?? 0);
      const sync = [git.ahead ? `앞섬 ${git.ahead}` : '', git.behind ? `뒤짐 ${git.behind}` : ''].filter(Boolean).join(' ');
      out.push(`git: ${git.branch ?? '?'} · 변경 ${changed}${sync ? ` · ${sync}` : ''}`);
    } else if (git) {
      out.push('git: 없음');
    }

    if (board) {
      const open = board.filter((i) => !/^(closed?|done)$/i.test(i.status)).length;
      out.push(`보드: 열린 항목 ${open} / 전체 ${board.length}`);
    }
    return out;
  }

  /** Recent conversations within a project. */
  async listSessions(slug: string): Promise<ListItem[]> {
    const p = this.projects.get(slug);
    if (!p) throw new Error('프로젝트 목록이 오래됐습니다. 홈에서 다시 골라 주세요');
    const sessions = await this.hammoc.listSessions(slug, MAX_ITEMS);
    return sessions.slice(0, MAX_ITEMS).map((s) => {
      const title = conversationTitle(s.name || s.firstPrompt);
      // Status marks from the web list: ● responding · ? pending decision · • unread
      const mark = s.isStreaming ? '● ' : s.hasPendingQuestion || s.isAwaitingAnswer ? '? ' : s.unread ? '• ' : '';
      const id = `${slug}/${s.sessionId}`;
      this.conversations.set(id, {
        sessionId: s.sessionId,
        projectSlug: slug,
        projectPath: p.path,
        title: truncate(`${p.name} · ${title}`, 40),
        provider: s.provider ?? 'claude',
      });
      return { id, label: truncateBytes(`${mark}${title}`, LABEL_MAX_BYTES) };
    });
  }

  /** Hami alerts (news not yet seen). */
  async listNews(): Promise<ListItem[]> {
    const items = await this.hammoc.news();
    this.news = new Map(items.map((n) => [n.id, n]));
    return items.slice(0, MAX_ITEMS).map((n) => {
      const where = n.projectName ?? this.projects.get(n.projectSlug)?.name ?? n.projectSlug;
      const failed = n.outcome && n.outcome !== 'success' && n.outcome !== 'unknown';
      // Same names as the kind chips on the Hammoc alerts screen
      const kind =
        n.kind === 'runEnded' ? '실행 끝남' : n.kind === 'runStopped' ? '실행 멈춤' : n.kind === 'hamiReply' ? 'Hami 답장' : failed ? '오류' : '대화 끝남';
      const label = `${failed ? '! ' : ''}${kind} · ${where} · ${conversationTitle(n.title ?? '')}`;
      return { id: n.id, label: truncateBytes(label, LABEL_MAX_BYTES) };
    });
  }

  /**
   * Open an alert. Returns the conversation info for alerts tied to a conversation, or preview text
   * for those without one (runners). Opening marks it read (same as opening it in the web UI).
   */
  async openNews(id: string): Promise<{ conversation?: ConversationTarget; title: string; text: string }> {
    const n = this.news.get(id);
    if (!n) throw new Error('알림 목록이 오래됐습니다. 다시 열어 주세요');
    this.hammoc.markNewsRead({ id: n.id, at: n.at }).catch((e) => log.warn(`could not mark news read: ${e}`));
    const where = n.projectName ?? this.projects.get(n.projectSlug)?.name ?? n.projectSlug;
    const title = truncate(`${where} · ${conversationTitle(n.title ?? '')}`, 40);
    const project = this.projects.get(n.projectSlug);
    if (n.sessionId) {
      return { conversation: { sessionId: n.sessionId, projectSlug: n.projectSlug, ...(project ? { projectPath: project.path } : {}), title }, title, text: '' };
    }
    const preview = await this.hammoc.newsPreview(id).catch(() => ({}) as { text?: string; lastLog?: string });
    const state = n.state ? `상태: ${n.state}\n` : '';
    return { title, text: `${state}${preview.text ?? preview.lastLog ?? '(내용 없음)'}` };
  }

  /** Latest conversation time per project. Used only to order the home list. */
  private async refreshRecency(slugs: string[]): Promise<void> {
    if (Date.now() - this.recencyAt < RECENCY_TTL_MS && slugs.every((s) => this.recency.has(s))) return;
    await Promise.all(
      slugs.map(async (slug) => {
        try {
          const [latest] = await this.hammoc.listSessions(slug, 1);
          if (latest) this.recency.set(slug, latest.modified);
        } catch {
          // Even if one project fails, still order the rest.
        }
      }),
    );
    this.recencyAt = Date.now();
  }
}

function toEntry(p: ProjectInfo, residence: Residence): ProjectEntry {
  const isHami = p.projectSlug === residence.projectSlug;
  return {
    slug: p.projectSlug,
    name: isHami ? 'Hami' : path.basename(p.originalPath.replace(/[\\/]+$/, '')),
    path: p.originalPath,
    isHami,
    pinned: p.pinned === true,
  };
}

/** 10-cell text progress bar. */
export function progressBar(done: number, total: number): string {
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  // Round down: the bar is full only when everything is done.
  const filled = total > 0 ? Math.floor((done / total) * 10) : 0;
  return `${'■'.repeat(filled)}${'□'.repeat(10 - filled)} ${pct}% (${done}/${total})`;
}

/** GroveSpec node statuses (sketch → draft → approved → implemented → reviewed → fixed → done) */
const GROVESPEC_STATUS_LABEL: Record<string, string> = {
  sketch: '스케치',
  draft: '초안',
  approved: '승인',
  implemented: '구현',
  reviewed: '검토',
  fixed: '수정',
  // GroveSpec 1.0 (format 2): a node's status is a record, the work is the package's.
  planned: '계획',
  'in-progress': '진행 중',
};

/**
 * Render the web dashboard's progress as a few glasses lines. Computed the same way as the Hammoc UI.
 *   GroveSpec: server-computed derived.progress (done nodes / all nodes; format 2: built nodes)
 *   BMad: per epic, Done stories / max(planned, written), summed on the same basis as EpicProgressCard
 *   WeaveDoc: no progress bar. Shows truth and material counts plus open items.
 */
export function methodologyLines(m: MethodologyStatus): string[] {
  if (!m.status) return [];
  switch (m.methodology) {
    case 'grovespec': {
      const s = m.status as GrovespecAnyStatusResponse;
      const progress = s.derived?.progress;
      if (!progress) return ['GroveSpec'];
      const lines = [`GroveSpec ${progressBar(progress.done, progress.total)}`];
      // Format 2 counts record statuses, its finished one is `built`.
      const v2 = s.format === '2';
      const counts = Object.entries(((v2 ? s.derived?.recordCounts : s.derived?.statusCounts) ?? {}) as Record<string, number>)
        .filter(([status, n]) => n > 0 && status !== (v2 ? 'built' : 'done'))
        .map(([status, n]) => `${GROVESPEC_STATUS_LABEL[status] ?? status} ${n}`);
      if (counts.length) lines.push(counts.join(' · '));
      return lines;
    }
    case 'bmad': {
      const epics = (m.status as BmadStatusResponse).epics ?? [];
      let done = 0;
      let total = 0;
      let epicsDone = 0;
      for (const epic of epics) {
        const epicDone = epic.stories.filter((st) => /^done$/i.test(st.status)).length;
        const epicTotal = Math.max(epic.plannedStories ?? epic.stories.length, epic.stories.length);
        done += epicDone;
        total += epicTotal;
        if (epicTotal > 0 && epicDone >= epicTotal) epicsDone++;
      }
      return [`BMad ${progressBar(done, total)}`, `에픽 ${epics.length}개 중 완료 ${epicsDone}`];
    }
    case 'weavedoc': {
      const d = (m.status as WeavedocStatus).derived;
      if (!d) return ['WeaveDoc'];
      const open: Partial<WeavedocDerived['openItems']> = d.openItems ?? {};
      const items = [
        open.conflicts === null ? '충돌 ?' : open.conflicts ? `충돌 ${open.conflicts}` : '',
        open.questions ? `질문 ${open.questions}` : '',
        open.gaps ? `빈틈 ${open.gaps}` : '',
      ].filter(Boolean);
      return [
        `WeaveDoc 사실 ${d.counts?.truths ?? 0} · 자료 ${d.counts?.materials ?? 0}`,
        items.length ? `열린 항목: ${items.join(' · ')}` : '열린 항목 없음',
      ];
    }
    default:
      return [];
  }
}

/** Turn the first prompt into a one-line title, stripping markdown symbols and line breaks. */
export function conversationTitle(text: string): string {
  return (
    text
      .replace(/[*`#>"]/g, '')
      .replace(/\s+/g, ' ')
      .trim() || '(제목 없음)'
  );
}
