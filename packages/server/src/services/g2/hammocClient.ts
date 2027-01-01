/**
 * ISSUE-193: the G2 module's Hammoc client — ported from the G2 bridge (`bridge/src/hammoc.ts`).
 *
 * It talks to this very server over loopback the way the web screen does: REST plus socket.io,
 * carrying a session cookie. The bridge got that cookie by logging in with the Hammoc password;
 * inside the server there is no password to hold — the cookie is minted in-process by the same
 * cookie library a login uses (`mintAuthenticatedSessionCookie`), and minted again whenever a
 * password change invalidates it (401 / socket `Unauthorized`). Requests from Node carry no
 * Origin header, so the origin guard lets them through like the bridge's.
 *
 * Every dependency on Hammoc's wire protocol stays in this file (the bridge's rule), so the
 * rest of the module — conversation, directory, decisions — is the bridge's code unchanged.
 */
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { io, type Socket } from 'socket.io-client';
import type { PendingDecision, SubscriptionRateLimit } from '@hammoc/shared';

/** Hammoc `RepresentativeSummary` (packages/shared/src/types/project.ts) — the fields used. */
export interface HamiSummary {
  decisions: number;
  inProgress: number;
  unread: number;
  latest?: {
    kind: 'decision' | 'inProgress' | 'unread';
    projectSlug: string;
    title?: string;
    at: number;
  };
}

export type HammocState = 'connecting' | 'connected' | 'error';

/** POST /api/representative/open response (the Hami residence). */
export interface Residence {
  projectSlug: string;
  projectPath: string;
  latestSessionId?: string | null;
}

/** GET /api/projects item (ProjectInfo) — the fields used. */
export interface ProjectInfo {
  projectSlug: string;
  originalPath: string;
  lastModified: string;
  sessionCount: number;
  hidden?: boolean;
  pinned?: boolean;
}

/** GET /api/projects/:slug/sessions item (SessionListItem) — the fields used. */
export interface SessionListItem {
  sessionId: string;
  firstPrompt: string;
  modified: string;
  name?: string;
  isStreaming?: boolean;
  hasPendingQuestion?: boolean;
  isAwaitingAnswer?: boolean;
  /** A turn ended while nobody was watching (the web list's blue dot). */
  unread?: boolean;
  /** Absent means claude. */
  provider?: string;
}

export interface DashboardProjectStatus {
  projectSlug: string;
  /** Conversations with a turn running now. */
  activeSessionCount?: number;
  totalSessionCount: number;
  /** Cards waiting for a person (questions, approvals, confirmations) — the web card's "awaiting selection". */
  pendingInteractionCount?: number;
  unreadSessionCount?: number;
  runnerRunningCount?: number;
}

export interface GitStatus {
  initialized: boolean;
  branch?: string;
  ahead?: number;
  behind?: number;
  staged?: unknown[];
  unstaged?: unknown[];
  untracked?: unknown[];
}

/**
 * Run settings riding on chat:send. model / effort go without modelExplicit / effortExplicit,
 * so they apply to that turn only and are not recorded on the session. Hammoc remembers
 * permissionMode as the session's permission at the end of the turn.
 */
export interface RunOverrides {
  /** A new session's engine. Never sent for an existing session (its record decides). */
  provider?: 'claude' | 'codex';
  permissionMode?: string;
  model?: string;
  effort?: string;
}

/** Hami news (RepresentativeNewsItem) — the fields used. */
export interface NewsItem {
  id: string;
  kind: 'conversation' | 'hamiReply' | 'runEnded' | 'runStopped';
  projectSlug: string;
  projectName?: string;
  title?: string;
  at: number;
  sessionId?: string;
  outcome?: 'success' | 'error' | 'timeout' | 'aborted' | 'unknown';
  state?: string;
}

/** GET /api/projects/:slug/settings — the fields used. */
export interface ProjectSettings {
  effectivePermissionMode?: string;
  effectiveProvider?: 'claude' | 'codex';
  grovespecLoopMax?: number | null;
  bmadLoopMax?: number | null;
}

export interface RunnerInstanceRow {
  instanceId: string;
  label?: string;
  state: string;
}

/** methodology-status response. The status shape differs per methodology (Hammoc shared types). */
export interface MethodologyStatus {
  methodology: 'bmad' | 'grovespec' | 'weavedoc' | 'none' | string;
  status: unknown;
}

/** Socket events of a joined conversation that the module uses. */
export const SESSION_EVENTS = [
  'message:chunk',
  'message:complete',
  'tool:call',
  'permission:request',
  'permission:resolved',
  'result:error',
  'error',
  'stream:status',
  'stream:history',
  'stream:buffer-replay',
  'session:stream-change',
  // Opening a new session sends the new id to the sending socket.
  'session:created',
  // This turn's question (also the ones sent from another screen such as the web UI).
  'user:message',
] as const;
export type SessionEventName = (typeof SESSION_EVENTS)[number];

/**
 * The payload fields of SESSION_EVENTS this module reads. Each event carries only some of them,
 * so every reader checks the field it uses before trusting it.
 */
export interface SessionEventData {
  sessionId?: string;
  provider?: string;
  /** stream:buffer-replay — the last turn's events, and whether that turn is still running. */
  events?: ReplayedSessionEvent[];
  turnOpen?: boolean;
  /** stream:history — the recorded messages. */
  messages?: unknown[];
  messageId?: string;
  content?: string;
  role?: string;
  timestamp?: string;
  /** tool:call */
  name?: string;
  startedAt?: number;
  /** result:error */
  result?: string;
  subtype?: string;
  /** error */
  message?: string;
  code?: string;
  /** stream:status · session:stream-change */
  active?: boolean;
}

/** One event of a stream:buffer-replay. */
export interface ReplayedSessionEvent {
  event: string;
  data: SessionEventData;
}

interface HammocEvents {
  state: [state: HammocState, message?: string];
  summary: [summary: HamiSummary];
  /** The decision inbox (raw decisions:list items). */
  decisions: [items: PendingDecision[]];
  /** Claude subscription usage (rateLimit:update). */
  rateLimit: [data: SubscriptionRateLimit];
  session: [event: SessionEventName, data: SessionEventData];
}

export interface HammocClientOptions {
  /** This server's loopback origin, e.g. `http://127.0.0.1:3000`. */
  origin: () => string;
  /** A fresh authenticated session cookie (Cookie header form). */
  mintCookie: () => Promise<string>;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export class HammocClient extends EventEmitter<HammocEvents> {
  private cookie = '';
  private socket: Socket | null = null;
  private stopped = false;
  state: HammocState = 'connecting';
  lastError = '';
  summary: HamiSummary | null = null;
  /** The decision inbox, raw (decisions:list items). */
  decisions: any[] = [];
  /** Claude subscription usage (SubscriptionRateLimit). The server sends the last value on connect. */
  rateLimit: any = null;

  constructor(private readonly options: HammocClientOptions) {
    super();
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.setState('connecting');
    try {
      await this.login();
      this.summary = await this.fetchSummary();
      this.emit('summary', this.summary);
      this.connectSocket();
    } catch (error) {
      this.setState('error', errorMessage(error));
      throw error;
    }
  }

  stop(): void {
    this.stopped = true;
    this.socket?.removeAllListeners();
    this.socket?.disconnect();
    this.socket = null;
  }

  /** The bridge logged in with the password here; in-process the cookie is minted. */
  async login(): Promise<void> {
    this.cookie = await this.options.mintCookie();
  }

  async fetchSummary(): Promise<HamiSummary> {
    return this.request<HamiSummary>('GET', '/api/representative/summary');
  }

  async listProjects(): Promise<ProjectInfo[]> {
    const res = await this.request<{ projects: ProjectInfo[] }>('GET', '/api/projects');
    return res.projects;
  }

  /** A project's conversations. Running and pinned ones first, then most recent. */
  async listSessions(projectSlug: string, limit: number): Promise<SessionListItem[]> {
    const res = await this.request<{ sessions: SessionListItem[] }>(
      'GET',
      `/api/projects/${encodeURIComponent(projectSlug)}/sessions?limit=${limit}`,
    );
    return res.sessions;
  }

  async news(): Promise<NewsItem[]> {
    return (await this.request<{ items: NewsItem[] }>('GET', '/api/representative/news')).items;
  }

  async newsPreview(id: string): Promise<{ text?: string; lastLog?: string }> {
    return this.request('GET', `/api/representative/news/preview?id=${encodeURIComponent(id)}`);
  }

  async markNewsRead(item: { id: string; at: number }): Promise<void> {
    await this.request('POST', '/api/representative/news/read', { items: [item] });
  }

  /** Opens the Hami residence (creates it when absent). */
  async openResidence(): Promise<Residence> {
    return this.request<Residence>('POST', '/api/representative/open');
  }

  /** Starts a new Hami conversation; the server runs the turn with the residence's settings. */
  async startHamiConversation(content: string): Promise<{ projectSlug: string; sessionId: string }> {
    return this.request('POST', '/api/representative/conversations', { content });
  }

  /** Joins a conversation's stream: the running turn's events and history arrive. */
  joinSession(sessionId: string, projectSlug: string): void {
    this.joinProject(projectSlug);
    this.socket?.emit('session:join', sessionId, projectSlug);
  }

  /** The project room: joined to receive the turn-ended session:stream-change. */
  joinProject(projectSlug: string): void {
    this.socket?.emit('project:join', projectSlug);
  }

  leaveSession(sessionId: string, projectSlug: string): void {
    this.socket?.emit('session:leave', sessionId);
    this.socket?.emit('project:leave', projectSlug);
  }

  /**
   * Continues an existing conversation. Left empty, the permission mode, model and engine are
   * decided by the server from the conversation and project settings.
   */
  sendChat(sessionId: string, workingDirectory: string, content: string, run: RunOverrides = {}): void {
    this.socket?.emit('chat:send', { content, workingDirectory, sessionId, resume: true, ...run });
  }

  /** Opens a new session under a chosen id (like the web dashboard's startSessionWithPrompt). */
  startSessionWithId(sessionId: string, workingDirectory: string, content: string, run: RunOverrides = {}): void {
    this.socket?.emit('chat:send', { content, workingDirectory, sessionId, resume: false, ...run });
  }

  /** Queues a message for the conversation's next turn. */
  chainAdd(sessionId: string, workingDirectory: string, content: string): void {
    this.socket?.emit('chain:add', { sessionId, content, workingDirectory });
  }

  /** Opens a new session in a project. The new id arrives on this socket as session:created. */
  startSession(workingDirectory: string, content: string, run: RunOverrides = {}): void {
    this.socket?.emit('chat:send', { content, workingDirectory, ...run });
  }

  /** Per-project conversation counts, pending choices and unread counts (GET /api/dashboard/status). */
  async dashboardStatus(): Promise<DashboardProjectStatus[]> {
    return (await this.request<{ projects: DashboardProjectStatus[] }>('GET', '/api/dashboard/status')).projects;
  }

  async gitStatus(projectSlug: string): Promise<GitStatus> {
    return this.request('GET', `/api/projects/${encodeURIComponent(projectSlug)}/git/status`);
  }

  /** Methodology dashboard data (GET /api/projects/:slug/methodology-status). */
  async methodologyStatus(projectSlug: string): Promise<MethodologyStatus> {
    return this.request('GET', `/api/projects/${encodeURIComponent(projectSlug)}/methodology-status`);
  }

  async boardItems(projectSlug: string): Promise<Array<{ status: string }>> {
    return (await this.request<{ items: Array<{ status: string }> }>(
      'GET',
      `/api/projects/${encodeURIComponent(projectSlug)}/board`,
    )).items;
  }

  /**
   * Answers a card (decisions:respond). The server acks { open, taken }: taken=false means it
   * was already answered elsewhere or went away with its turn.
   */
  respondDecision(req: {
    sessionId: string;
    requestId: string;
    interactionType: 'permission' | 'question' | 'confirmation';
    approved: boolean;
    response?: unknown;
  }): Promise<{ open: boolean; taken?: boolean }> {
    return new Promise((resolve, reject) => {
      if (!this.socket?.connected) {
        reject(new Error('Hammoc에 연결되어 있지 않습니다'));
        return;
      }
      const timer = setTimeout(() => reject(new Error('Hammoc이 응답하지 않습니다')), 10_000);
      this.socket.emit('decisions:respond', req, (ack: { open: boolean; taken?: boolean }) => {
        clearTimeout(timer);
        resolve(ack ?? { open: false });
      });
    });
  }

  /** Steers into the running turn. */
  steer(sessionId: string, content: string): void {
    this.socket?.emit('chat:steer', { sessionId, content });
  }

  async projectSettings(projectSlug: string): Promise<ProjectSettings> {
    return this.request('GET', `/api/projects/${encodeURIComponent(projectSlug)}/settings`);
  }

  async runnerInstances(projectSlug: string): Promise<RunnerInstanceRow[]> {
    return (await this.request<{ instances: RunnerInstanceRow[] }>(
      'GET',
      `/api/projects/${encodeURIComponent(projectSlug)}/runner/instances`,
    )).instances;
  }

  /** Spawns a runner instance. 409 RUNNER_RUN_LEVEL_REQUIRED when a run level is needed. */
  async startRunner(
    projectSlug: string,
    body: { source: string; label: string; runLevel?: 'auto' | 'bypassPermissions' },
  ): Promise<{ instanceId: string }> {
    return (await this.request<{ instance: { instanceId: string } }>(
      'POST',
      `/api/projects/${encodeURIComponent(projectSlug)}/runner/instances`,
      body,
    )).instance;
  }

  /** Story status change. 409 STORY_STATUS_CONFLICT when it is no longer expectedStatus. */
  async updateStoryStatus(projectSlug: string, storyId: string, status: string, expectedStatus: string): Promise<void> {
    await this.request('PATCH', `/api/projects/${encodeURIComponent(projectSlug)}/board/stories/${encodeURIComponent(storyId)}`, {
      status,
      expectedStatus,
    });
  }

  /** Expands a %snippet into its prompts. */
  async resolveSnippet(projectSlug: string, text: string): Promise<string[]> {
    return (await this.request<{ prompts: string[] }>('POST', '/api/snippets/resolve', { projectSlug, text })).prompts;
  }

  /** Marks a conversation as dashboard-started (the web dashboard recognizes started work by it). */
  async recordOrigin(projectSlug: string, sessionId: string, origin: string): Promise<void> {
    await this.request('PUT', `/api/projects/${encodeURIComponent(projectSlug)}/sessions/${encodeURIComponent(sessionId)}/origin`, {
      origin,
    });
  }

  private async request<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, body?: unknown): Promise<T> {
    let res = await this.send(method, path, body);
    if (res.status === 401) {
      // The cookie went stale (a password change). Mint once more.
      await this.login();
      res = await this.send(method, path, body);
    }
    if (res.status < 200 || res.status >= 300) {
      const { code, message } = readErrorBody(res);
      throw new HammocError(`${method} ${path} 실패 (${res.status}): ${message}`, res.status, code);
    }
    return (res.body ? JSON.parse(res.body) : {}) as T;
  }

  /**
   * One loopback HTTP(S) request. node:http rather than fetch: the server may listen with a
   * self-signed local certificate, which a loopback call to itself has no reason to verify.
   */
  private send(method: string, path: string, body?: unknown): Promise<{ status: number; statusText: string; body: string }> {
    const url = new URL(path, this.options.origin());
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const lib = url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = lib.request(
        url,
        {
          method,
          headers: {
            Cookie: this.cookie,
            ...(payload !== undefined
              ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
              : {}),
          },
          ...(url.protocol === 'https:' ? { rejectUnauthorized: false } : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, statusText: res.statusMessage ?? '', body: Buffer.concat(chunks).toString('utf8') }),
          );
          res.on('error', reject);
        },
      );
      req.setTimeout(30_000, () => req.destroy(new Error(`${method} ${path} timed out`)));
      req.on('error', reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  private connectSocket(): void {
    const origin = this.options.origin();
    const socket = io(origin, {
      transports: ['websocket'],
      extraHeaders: { Cookie: this.cookie },
      reconnectionDelayMax: 10_000,
      ...(origin.startsWith('https:') ? { rejectUnauthorized: false } : {}),
    });
    this.socket = socket;

    socket.on('connect', () => {
      // The 'dashboard' room carries the representative:summary pushes.
      socket.emit('dashboard:subscribe');
      // Cards waiting for a person, across every project; resent on every change.
      socket.emit('decisions:subscribe');
      this.setState('connected');
      // Fill in what changed while disconnected.
      this.fetchSummary()
        .then((s) => this.updateSummary(s))
        .catch(() => {});
    });
    socket.on('representative:summary', (s: HamiSummary) => this.updateSummary(s));
    socket.on('rateLimit:update', (data: any) => {
      this.rateLimit = data;
      this.emit('rateLimit', data);
    });
    socket.on('decisions:list', (data: { items?: any[] }) => {
      this.decisions = data?.items ?? [];
      this.emit('decisions', this.decisions);
    });
    for (const event of SESSION_EVENTS) {
      socket.on(event as string, (data: SessionEventData) => this.emit('session', event, data));
    }
    socket.on('connect_error', async (err) => {
      if (this.stopped) return;
      this.setState('error', `소켓 연결 실패: ${err.message}`);
      if (err.message === 'Unauthorized') {
        // The cookie is no longer valid: reconnect with a freshly minted one.
        try {
          await this.login();
          socket.io.opts.extraHeaders = { Cookie: this.cookie };
        } catch (e) {
          this.setState('error', errorMessage(e));
        }
      }
    });
    socket.on('disconnect', (reason) => {
      if (!this.stopped) this.setState('connecting', `연결 끊김: ${reason}`);
    });
  }

  private updateSummary(s: HamiSummary): void {
    this.summary = s;
    this.emit('summary', s);
  }

  private setState(state: HammocState, message = ''): void {
    this.state = state;
    this.lastError = state === 'error' ? message : '';
    this.emit('state', state, message);
  }
}

/** A Hammoc REST error. code is the server's error.code (e.g. STORY_STATUS_CONFLICT). */
export class HammocError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

function readErrorBody(res: { statusText: string; body: string }): { code?: string; message: string } {
  try {
    const body = JSON.parse(res.body) as { error?: { code?: string; message?: string } };
    return { code: body.error?.code, message: body.error?.message ?? body.error?.code ?? res.statusText };
  } catch {
    return { message: res.statusText };
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
