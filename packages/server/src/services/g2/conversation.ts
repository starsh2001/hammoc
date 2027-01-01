/**
 * Manages the single conversation continued from the glasses. It may be a Hami conversation or a
 * development session picked from a list.
 *
 * - send with no ongoing conversation: opens a new conversation with Hami (POST /api/representative/conversations).
 * - open(): joins the stream of the conversation picked from a list and shows its last reply.
 * - prepareNew(): prepares a new conversation in a project. The next send opens a new session via chat:send,
 *   and the new id arrives via session:created. For the Hami residence, it opens a new Hami conversation.
 * - send with an ongoing conversation: continues it via chat:send. If a turn is running, steers in via chat:steer.
 * - end(): leaves the conversation. The next send starts a new Hami conversation.
 *
 * There is a single user, so there is one conversation state for the whole G2 module. It survives the plugin reconnecting.
 */
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { GlassesSettings, HamiView } from './protocol.js';
import { HammocClient, errorMessage, type ReplayedSessionEvent, type RunOverrides, type SessionEventData, type SessionEventName } from './hammocClient.js';
import { formatReply, truncate } from './format.js';

/** How long to keep waiting for message:complete after the turn-ended signal. Events may arrive out of order. */
const COMPLETE_GRACE_MS = 1500;
/**
 * How much of the conversation the conversation screen (in progress and finished) shows at first. Beyond it the
 * start is cut and the end kept (prefixed with '…'). Paging up past page 1 on the glasses adds TRANSCRIPT_STEP (showMore).
 */
const TRANSCRIPT_CHARS = 6000;
const TRANSCRIPT_STEP = 6000;
/** Minimum interval for resending in-progress reply text to the glasses. Sending on every chunk is too frequent. */
const LIVE_THROTTLE_MS = 300;

/** A new conversation prepared by prepareNew that has not been spoken to yet. */
export interface NewConversation {
  projectSlug: string;
  projectPath: string;
  name: string;
  isHami: boolean;
  /** Chosen engine. Falls back to the project's default engine when absent */
  engine?: 'claude' | 'codex';
  /** The project's default engine */
  defaultEngine?: 'claude' | 'codex';
}

export interface ConversationTarget {
  sessionId: string;
  projectSlug: string;
  /** workingDirectory for chat:send. For a new Hami conversation, filled by opening the residence on the first follow-up send. */
  projectPath?: string;
  title: string;
  /** Engine. Left empty when unknown (model settings are then not sent). */
  provider?: string;
}

interface HistoryMessage {
  type: string;
  content: string;
  timestamp: string;
}

export class ConversationThread extends EventEmitter<{ view: [view: HamiView] }> {
  private view: HamiView = { phase: 'idle', thread: false };
  private session: ConversationTarget | null = null;
  private pendingNew: NewConversation | null = null;
  /** Sent a request to open a new session and waiting for session:created. */
  private awaitingCreated: Omit<ConversationTarget, 'sessionId'> | null = null;
  private turnStartedAt = 0;
  private gotComplete = false;
  private chunks = new Map<string, string>();
  /** Order of this turn's text blocks (text between tool calls arrives separately) */
  private chunkOrder: string[] = [];
  private liveTimer: NodeJS.Timeout | null = null;
  private history: HistoryMessage[] = [];
  private finishTimer: NodeJS.Timeout | null = null;
  /** How much of the conversation the conversation screen shows. Back to the initial value when the conversation changes. */
  private transcriptChars = TRANSCRIPT_CHARS;
  /** Message count of the last built transcript (view.messages) */
  private messageCount = 0;

  constructor(
    private readonly hammoc: HammocClient,
    /** Note appended after voice requests. Not appended when empty. */
    private readonly suffix: string,
    /** Global glasses settings. Read on every send. */
    private readonly settings: () => GlassesSettings,
  ) {
    super();
    hammoc.on('session', (event, data) => this.onSessionEvent(event, data));
    // Room membership is lost when the socket reconnects, so rejoin.
    hammoc.on('state', (state) => {
      if (state === 'connected' && this.session) this.hammoc.joinSession(this.session.sessionId, this.session.projectSlug);
    });
  }

  current(): HamiView {
    return this.view;
  }

  /** Open a conversation picked from a list. Shows the last reply once stream:history arrives. */
  open(target: ConversationTarget): void {
    if (this.session?.sessionId === target.sessionId) {
      this.setView({ ...this.view, phase: this.view.phase === 'idle' ? 'reply' : this.view.phase });
      return;
    }
    this.leave();
    this.session = target;
    this.history = [];
    this.gotComplete = false;
    this.chunks.clear();
    this.setView({ phase: 'opening', thread: true, title: target.title, projectSlug: target.projectSlug });
    this.hammoc.joinSession(target.sessionId, target.projectSlug);
  }

  /**
   * Open a new conversation with predefined messages (like a dashboard next step) and make it current.
   * If the first message is a %snippet the server expands it; the remaining messages are sent via chain.
   */
  startWith(target: { projectSlug: string; projectPath: string; title: string }, messages: string[]): string {
    this.leave();
    const sessionId = randomUUID();
    this.session = { sessionId, projectSlug: target.projectSlug, projectPath: target.projectPath, title: target.title };
    this.beginTurn();
    this.update({ prompt: messages[0] });
    this.appendHistory('user', messages[0]);
    this.hammoc.joinProject(target.projectSlug);
    this.hammoc.startSessionWithId(sessionId, target.projectPath, messages[0], this.runOverrides(undefined));
    for (const follow of messages.slice(1)) this.hammoc.chainAdd(sessionId, target.projectPath, follow);
    this.update({ phase: 'working', thread: true });
    return sessionId;
  }

  /** Prepare a new conversation in a project. It opens once the user speaks. */
  prepareNew(target: NewConversation): void {
    this.leave();
    this.pendingNew = target;
    const engine = target.engine ? ` (${target.engine === 'codex' ? 'Codex' : 'Claude'})` : '';
    this.setView({ phase: 'idle', thread: true, title: `${target.name} · 새 대화${engine}`, projectSlug: target.projectSlug });
  }

  async send(text: string): Promise<void> {
    // The user's words go first so they show in the first-prompt column of the conversation list.
    const content = this.suffix && this.settings().voiceNote ? `${text}\n\n${this.suffix}` : text;

    if (this.session && (this.view.phase === 'working' || this.view.phase === 'sending')) {
      this.hammoc.steer(this.session.sessionId, content);
      this.update({ preview: `(끼어들기 전달) ${text}` });
      return;
    }

    this.beginTurn();
    this.update({ prompt: text });
    this.appendHistory('user', text);
    try {
      const pending = this.pendingNew;
      this.pendingNew = null;
      // If a non-default engine is chosen even for Hami, open a new session directly in the residence folder (the Hami conversation API cannot pick an engine).
      const otherEngine = pending?.engine !== undefined && pending.engine !== pending.defaultEngine;
      if (!this.session && pending && (!pending.isHami || otherEngine)) {
        const title = truncate(`${pending.name} · ${text}`, 40);
        this.awaitingCreated = { projectSlug: pending.projectSlug, projectPath: pending.projectPath, title };
        this.update({ title, thread: true, projectSlug: pending.projectSlug });
        // Join the project room to receive the turn-ended session:stream-change.
        this.hammoc.joinProject(pending.projectSlug);
        const engine = pending.engine ?? pending.defaultEngine;
        this.hammoc.startSession(pending.projectPath, content, {
          ...this.runOverrides(engine),
          ...(pending.engine ? { provider: pending.engine } : {}),
        });
        this.update({ phase: 'working' });
      } else if (!this.session) {
        const title = truncate(`Hami · ${text}`, 40);
        this.update({ title });
        const started = await this.hammoc.startHamiConversation(content);
        this.session = { sessionId: started.sessionId, projectSlug: started.projectSlug, title };
        this.hammoc.joinSession(started.sessionId, started.projectSlug);
        this.update({ phase: 'working', thread: true, projectSlug: started.projectSlug });
      } else {
        this.session.projectPath ??= (await this.hammoc.openResidence()).projectPath;
        this.hammoc.sendChat(this.session.sessionId, this.session.projectPath, content, this.runOverrides(this.session.provider));
        this.update({ phase: 'working' });
      }
    } catch (error) {
      this.update({ phase: 'error', error: errorMessage(error) });
    }
  }

  /**
   * Convert the glasses settings into this turn's run settings. Permission mode is always sent since Codex ignores it.
   * Model and effort are Claude terms, so they are sent only when the session is known to be Claude.
   */
  private runOverrides(provider: string | undefined): RunOverrides {
    const s = this.settings();
    const run: RunOverrides = {};
    if (s.permissionMode) run.permissionMode = s.permissionMode;
    if (provider === 'claude') {
      if (s.model) run.model = s.model;
      if (s.effort) run.effort = s.effort;
    }
    return run;
  }

  end(): void {
    this.leave();
    this.setView({ phase: 'idle', thread: false });
  }

  private leave(): void {
    if (this.session) this.hammoc.leaveSession(this.session.sessionId, this.session.projectSlug);
    this.session = null;
    this.pendingNew = null;
    this.awaitingCreated = null;
    this.history = [];
    this.transcriptChars = TRANSCRIPT_CHARS;
    this.messageCount = 0;
    this.clearFinishTimer();
  }

  private beginTurn(): void {
    this.turnStartedAt = Date.now();
    this.gotComplete = false;
    this.resetLive();
    this.clearFinishTimer();
    this.setView({
      phase: 'sending',
      thread: this.session !== null,
      title: this.session?.title ?? this.view.title,
      projectSlug: this.session?.projectSlug ?? this.view.projectSlug,
      startedAt: this.turnStartedAt,
    });
  }

  private onSessionEvent(event: SessionEventName, data: SessionEventData): void {
    if (event === 'session:created' && this.awaitingCreated && typeof data?.sessionId === 'string') {
      this.session = { ...this.awaitingCreated, sessionId: data.sessionId, provider: data.provider ?? 'claude' };
      this.awaitingCreated = null;
      return;
    }
    if (!this.session) {
      // Events arriving before the new session's id belong to that session (they go only to the sending socket).
      if (!this.awaitingCreated) return;
    } else if (data && typeof data.sessionId === 'string' && data.sessionId !== this.session.sessionId) {
      // Drop events carrying a sessionId that belongs to another conversation.
      return;
    }
    const title = this.session?.title ?? this.awaitingCreated?.title;

    switch (event) {
      case 'stream:buffer-replay': {
        // Joining a conversation replays the last turn's events. Whether a turn is actually running now
        // is known only from turnOpen (stream:status active arrives as true even for finished turns).
        const events = data?.events ?? [];
        for (const e of events) this.onSessionEvent(e.event as SessionEventName, e.data);
        if (data?.turnOpen === true) {
          this.markWorking({});
          // Elapsed time counts from when this turn's prompt was sent (not from when we joined).
          const started = this.turnStartFrom(events);
          if (started) {
            this.turnStartedAt = started;
            this.update({ startedAt: started });
          }
          // This turn's prompt: the replayed user:message, otherwise the last user message in history
          const userEvent = [...events].reverse().find((e) => e.event === 'user:message' && e.data?.content);
          const lastUser = [...this.history].reverse().find((m) => m.type === 'user');
          const prompt = this.stripSuffix(String(userEvent?.data.content ?? lastUser?.content ?? ''));
          if (prompt) this.update({ prompt });
        } else if (this.view.phase === 'opening' || this.view.phase === 'working') {
          // A finished turn was replayed. If there was no message:complete, show the turn from history.
          this.setView({ phase: 'reply', thread: true, title, prompt: this.lastPrompt(), reply: this.transcript() || '(아직 답이 없는 대화입니다)' });
        }
        return;
      }
      case 'stream:history':
        this.history = (data?.messages ?? []) as HistoryMessage[];
        if (this.view.phase === 'opening') {
          this.update({ phase: 'reply', prompt: this.lastPrompt(), reply: this.transcript() || '(아직 답이 없는 대화입니다)' });
        }
        return;
      case 'message:chunk': {
        // On a new turn, clear the previous turn's text first (markWorking).
        if (this.view.phase !== 'working' && this.view.phase !== 'sending') this.markWorking({});
        const id = String(data.messageId ?? '');
        if (!this.chunks.has(id)) this.chunkOrder.push(id);
        this.chunks.set(id, (this.chunks.get(id) ?? '') + String(data.content ?? ''));
        this.scheduleLive();
        return;
      }
      case 'tool:call':
        // mcp__hammoc__hammoc_overview → hammoc_overview
        this.markWorking({ tool: String(data?.name ?? '').replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '') });
        return;
      case 'permission:request':
        this.update({ needsApproval: true });
        return;
      case 'permission:resolved':
        this.update({ needsApproval: false });
        return;
      case 'user:message': {
        const prompt = this.stripSuffix(String(data?.content ?? ''));
        if (!prompt) return;
        const last = this.history[this.history.length - 1];
        // Words sent from the glasses were already added to history when sent.
        if (!(last?.type === 'user' && this.stripSuffix(last.content) === prompt)) this.appendHistory('user', prompt);
        if (this.view.phase !== 'working' && this.view.phase !== 'sending') this.markWorking({});
        const at = data?.timestamp ? Date.parse(data.timestamp) : NaN;
        this.update({ prompt, ...(Number.isNaN(at) ? {} : { startedAt: at }) });
        if (!Number.isNaN(at)) this.turnStartedAt = at;
        return;
      }
      case 'message:complete':
        if (data?.role !== 'assistant') return;
        this.appendHistory('assistant', String(data.content ?? ''));
        this.gotComplete = true;
        this.clearFinishTimer();
        // Same text as the in-progress screen: this turn's prompt and every reply (not just the last message).
        this.setView({
          phase: 'reply',
          thread: true,
          title,
          prompt: this.view.prompt ?? this.lastPrompt(),
          reply: this.transcript() || '(빈 답)',
        });
        return;
      case 'result:error':
        this.setView({
          phase: 'error',
          thread: true,
          title,
          error: String(data?.result || data?.subtype || '턴이 실패했습니다'),
        });
        return;
      case 'error':
        if (this.view.phase === 'sending' || this.view.phase === 'working') {
          this.setView({
            phase: 'error',
            thread: true,
            title,
            error: String(data?.message ?? data?.code ?? '오류'),
          });
        }
        return;
      case 'stream:status':
        if (this.session && typeof data?.provider === 'string') this.session.provider = data.provider;
        // active: true arrives even for finished turns. Working state is judged from buffer-replay's turnOpen and actual events.
        if (data?.active === false) this.onTurnEnded();
        return;
      case 'session:stream-change':
        if (data?.active === false) this.onTurnEnded();
        return;
    }
  }

  /**
   * When this turn started: the replayed user:message, otherwise the last user message in history,
   * otherwise the earliest tool call time.
   */
  private turnStartFrom(events: ReplayedSessionEvent[]): number | undefined {
    const userEvent = [...events].reverse().find((e) => e.event === 'user:message' && e.data?.timestamp);
    const fromUser = userEvent?.data.timestamp ? Date.parse(userEvent.data.timestamp) : NaN;
    if (!Number.isNaN(fromUser)) return fromUser;
    const lastUser = [...this.history].reverse().find((m) => m.type === 'user');
    const fromHistory = lastUser ? Date.parse(lastUser.timestamp) : NaN;
    if (!Number.isNaN(fromHistory)) return fromHistory;
    const toolStarts = events
      .filter((e) => e.event === 'tool:call' && typeof e.data?.startedAt === 'number')
      .map((e) => e.data.startedAt as number);
    return toolStarts.length ? Math.min(...toolStarts) : undefined;
  }

  /** Send the text written so far this turn to the glasses. Frequent chunk events are batched. */
  private scheduleLive(): void {
    if (this.liveTimer) return;
    this.liveTimer = setTimeout(() => {
      this.liveTimer = null;
      if (this.view.phase !== 'working' && this.view.phase !== 'sending') return;
      this.update({ liveText: this.transcript() });
    }, LIVE_THROTTLE_MS);
  }

  private resetLive(): void {
    this.chunks.clear();
    this.chunkOrder = [];
    if (this.liveTimer) clearTimeout(this.liveTimer);
    this.liveTimer = null;
  }

  /**
   * History for browsing the conversation: prompts (user) and replies (assistant) only, newest first. Consecutive
   * messages from the same side are merged (one turn's reply is stored as several messages between tool calls).
   * Text is tidied for the glasses.
   */
  getHistory(limit: number): { items: Array<{ role: 'user' | 'assistant'; text: string }>; total: number; ai: string; live: boolean } {
    const merged = this.conversationBlocks();
    return {
      total: merged.length,
      ai: this.aiName(),
      live: this.isLive(),
      items: merged
        .slice(-limit)
        .reverse()
        .map((m) => ({
          role: m.role as 'user' | 'assistant',
          text: m.role === 'user' ? this.stripSuffix(m.text) : formatReply(m.text, Infinity),
        })),
    };
  }

  /** Name of the side that replies */
  private aiName(): string {
    return this.session?.provider === 'codex' ? 'Codex' : 'Claude';
  }

  private appendHistory(type: 'user' | 'assistant', content: string): void {
    if (!content.trim()) return;
    this.history.push({ type, content, timestamp: new Date().toISOString() });
    // A sent prompt shows on the conversation screen as `User: …` right away, before the reply (sent only while sending/working).
    if (type === 'user') this.scheduleLive();
  }

  /** Strip the note appended after words sent from the glasses. */
  private stripSuffix(content: string): string {
    return (this.suffix ? content.replace(this.suffix, '') : content).trim();
  }

  /** The glasses paged up past page 1 of the conversation screen: show more of the earlier conversation. */
  showMore(): void {
    this.transcriptChars += TRANSCRIPT_STEP;
    if (this.view.phase === 'working' || this.view.phase === 'sending') this.update({ liveText: this.transcript() });
    else if (this.view.phase === 'reply') this.update({ reply: this.transcript() });
  }

  /**
   * The message list the conversation screen and the conversation history share (consecutive messages from
   * the same side merged). This turn's received chunks, if any, are the last reply, so a reply in progress shows in history too.
   */
  private conversationBlocks(): Array<{ role: string; text: string }> {
    const msgs = this.history.filter((m) => (m.type === 'user' || m.type === 'assistant') && m.content.trim());
    const fromChunks = this.chunkOrder.map((id) => this.chunks.get(id) ?? '').join('\n\n').trim();
    if (!fromChunks) return mergeRoles(msgs.map((m) => ({ role: m.type, text: m.content })));
    // History only up to this turn's prompt; the reply comes from the chunks (so it does not repeat the reply
    // message:complete added to history).
    const lastUser = msgs.map((m) => m.type).lastIndexOf('user');
    const before = msgs.slice(0, lastUser + 1 || msgs.length).map((m) => ({ role: m.type, text: m.content }));
    return mergeRoles([...before, { role: 'assistant', text: fromChunks }]);
  }

  /** A reply is being written now (the history's last message is in progress) */
  private isLive(): boolean {
    return this.view.phase === 'working' || this.view.phase === 'sending';
  }

  /**
   * The conversation screen's text: the conversation as `User: …` / `Claude: …`, tidied for the glasses. Built in
   * one place so the in-progress and finished screens show the same text. This turn uses the received chunks when
   * there are any (history may keep only the turn's last message). If long, only the last transcriptChars are kept,
   * prefixed with '…'.
   */
  private transcript(): string {
    const ai = this.aiName();
    const merged = this.conversationBlocks();
    this.messageCount = merged.length;
    const all = merged
      .map((b) => (b.role === 'user' ? `User: ${this.stripSuffix(b.text)}` : `${ai}: ${formatReply(b.text, Infinity)}`))
      .join('\n\n');
    return all.length > this.transcriptChars ? `…${all.slice(-this.transcriptChars)}` : all;
  }

  /** The last prompt in history (with the note appended to words sent from the glasses stripped). */
  private lastPrompt(): string | undefined {
    const lastUser = [...this.history].reverse().find((m) => m.type === 'user' && m.content.trim());
    return lastUser ? this.stripSuffix(lastUser.content) : undefined;
  }

  private lastAssistant(): HistoryMessage | undefined {
    return [...this.history].reverse().find((m) => m.type === 'assistant' && m.content.trim());
  }

  private markWorking(patch: Partial<HamiView>): void {
    if (this.view.phase !== 'working' && this.view.phase !== 'sending') {
      // The opened conversation was already working, or the turn was sent to it from another screen (Hammoc web UI, etc.).
      this.turnStartedAt = Date.now();
      this.resetLive();
      this.gotComplete = false;
      this.setView({ phase: 'working', thread: true, title: this.session?.title ?? this.awaitingCreated?.title, startedAt: this.turnStartedAt, ...patch });
      return;
    }
    this.update({ phase: 'working', ...patch });
  }

  /** Turn-ended signal. If message:complete was not received, wait briefly and then look up the reply in history. */
  private onTurnEnded(): void {
    if (this.gotComplete || (this.view.phase !== 'working' && this.view.phase !== 'sending')) return;
    this.clearFinishTimer();
    this.finishTimer = setTimeout(() => {
      this.finishTimer = null;
      if (this.gotComplete) return;
      const last = this.lastAssistant();
      const fresh = last && Date.parse(last.timestamp) >= this.turnStartedAt - 5_000;
      this.setView({
        phase: 'reply',
        thread: true,
        title: this.session?.title ?? this.awaitingCreated?.title,
        prompt: this.view.prompt ?? this.lastPrompt(),
        reply: fresh ? this.transcript() : '(답을 받지 못하고 턴이 끝났습니다. Hammoc에서 확인하세요)',
      });
    }, COMPLETE_GRACE_MS);
  }

  private clearFinishTimer(): void {
    if (this.finishTimer) clearTimeout(this.finishTimer);
    this.finishTimer = null;
  }

  private update(patch: Partial<HamiView>): void {
    this.setView({ ...this.view, ...patch });
  }

  private setView(view: HamiView): void {
    // The conversation's project carries over across state changes (the "current conversation" line on the glasses dashboard).
    const projectSlug = view.thread
      ? (view.projectSlug ?? this.session?.projectSlug ?? this.awaitingCreated?.projectSlug ?? this.pendingNew?.projectSlug)
      : undefined;
    // Used by the glasses to recognize this conversation's cards (decision inbox).
    const sessionId = view.thread ? this.session?.sessionId : undefined;
    // With conversation text, also send the conversation's message count (the glasses' "message 12/20").
    const messages = view.thread && (view.liveText || view.reply) && this.messageCount ? this.messageCount : undefined;
    this.view = { ...view, projectSlug, ...(sessionId ? { sessionId } : {}), ...(messages ? { messages } : {}) };
    this.emit('view', this.view);
  }
}

/** Merge consecutive messages from the same side (one turn's reply comes as several messages between tool calls). */
function mergeRoles(blocks: Array<{ role: string; text: string }>): Array<{ role: string; text: string }> {
  const merged: Array<{ role: string; text: string }> = [];
  for (const b of blocks) {
    const prev = merged[merged.length - 1];
    if (prev?.role === b.role) prev.text += `\n\n${b.text}`;
    else merged.push({ ...b });
  }
  return merged;
}
