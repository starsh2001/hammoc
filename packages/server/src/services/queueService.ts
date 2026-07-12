/**
 * Queue Service — Sequential execution engine for queue commands
 * Story 15.2: Queue Runner Engine
 */

import crypto from 'node:crypto';
import { Server as SocketIOServer } from 'socket.io';
import type { CanUseTool, PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import type {
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData,
  QueueItem,
  ChatOptions,
  PermissionMode,
  PermissionRequest,
  UserPreferences,
} from '@hammoc/shared';
import { ERROR_CODES, SUPPORTED_LANGUAGES } from '@hammoc/shared';
import type { ChatEngine } from './chatEngine.js';
import { createChatEngine } from './chatEngineFactory.js';
import { parseSDKError } from '../utils/errors.js';
import { createLogger } from '../utils/logger.js';
import { denyBackgroundBash } from '../utils/backgroundToolGuard.js';
import { BackgroundTaskTracker } from '../utils/backgroundTaskTracker.js';
import { clampEffortForModel, supportsAdaptiveThinking } from '../utils/effortUtils.js';
import i18next from '../i18n.js';
import { isSnippetRef, resolveSnippet, SnippetError } from '../utils/snippetResolver.js';

const log = createLogger('queueService');
import { projectService as _ps } from './projectService.js';
import { notificationService as _ns, formatAskQuestionPrompt } from './notificationService.js';
import { preferencesService as _prs } from './preferencesService.js';
import {
  createHeadlessStream,
  isSessionStreaming,
  rekeyStream,
  finalizeStream,
  broadcastStreamChange,
  evictResidentEngine,
} from '../handlers/websocket.js';
import { buildStreamCallbacks } from '../handlers/streamCallbacks.js';
import { waitForBackgroundTasksAndFollowUp } from '../utils/backgroundTaskPoller.js';
import { createMcpCallRecorder } from './observabilityService.js';

type ProjectService = typeof _ps;
type NotificationService = typeof _ns;
type PreferencesService = typeof _prs;

type SocketIOServer4 = SocketIOServer<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;

interface ExecuteItemResult {
  shouldAdvance: boolean;
  /** When set, the executor jumps currentIndex to this value instead of advancing by 1. */
  jumpTo?: number;
}

export class QueueService {
  private items: QueueItem[] = [];
  private currentIndex: number = 0;
  private _isRunning: boolean = false;
  private isPaused: boolean = false;
  private isExecuting: boolean = false; // guards against concurrent executeLoop
  private currentSessionId: string | null = null;
  private currentModel: string | undefined = undefined;
  private projectSlug: string = '';
  private workingDirectory: string = '';
  private chatService: ChatEngine | null = null;
  private engineMode: 'sdk' | 'cli' = 'sdk';
  private abortController: AbortController | null = null;
  private pauseReason: string | undefined = undefined;
  private resumeSessionId: string | null = null;
  private lastError: { itemIndex: number; error: string } | null = null;
  private completedSessionIds: Map<number, string> = new Map();
  /** Terminal states that persist until manually dismissed */
  private _isCompleted: boolean = false;
  private _isErrored: boolean = false;
  /** Snapshot of totalItems for completed/errored display */
  private _finalTotalItems: number = 0;
  /** Socket ID that owns the edit lock (null = no one editing) */
  private _editingSocketId: string | null = null;
  private _isPauseRequested: boolean = false;
  /** True when waiting for user input (permission/question) — distinct from isPaused */
  private _isWaitingForInput: boolean = false;
  private snippetExpandedItems = new WeakSet<QueueItem>();
  /** @pauseword: keyword that triggers pause when detected in response */
  private pauseword: string | undefined = undefined;
  /** @loop runtime state — null when not inside a loop */
  private loopState: {
    iteration: number;
    innerIndex: number;
    items: QueueItem[];
    max: number;
    until?: string;
    onExceed: 'pause' | 'continue';
  } | null = null;
  /** Last prompt response text (for @loop until check) */
  private lastPromptResponse: string = '';
  /** Whether the last executeItem call produced a prompt (for @loop until check) */
  private lastItemWasPrompt: boolean = false;
  private isBmadProject: boolean = false;
  private lang: string = 'en';
  constructor(
    private projectService: ProjectService,
    private notificationService: NotificationService,
    private preferencesService: PreferencesService,
    private io: SocketIOServer4
  ) {}

  get isRunning(): boolean {
    return this._isRunning;
  }

  get lockedSessionId(): string | null {
    return this._isRunning ? this.currentSessionId : null;
  }

  async start(items: QueueItem[], projectSlug: string, sessionId?: string, permissionMode?: PermissionMode): Promise<void> {
    // Reset language to default before reading preferences (prevent stale value from prior run)
    this.lang = 'en';
    // Hoisted to method scope (Story 33.3) so cliBinaryPath is reachable at the engine
    // factory below — it was previously trapped inside the language-detection try.
    let prefs: UserPreferences | undefined;
    try {
      prefs = await this.preferencesService.readPreferences();
      if (prefs.language && SUPPORTED_LANGUAGES.includes(prefs.language as typeof SUPPORTED_LANGUAGES[number])) {
        this.lang = prefs.language;
      }
    } catch { /* keep default 'en' */ }

    this.workingDirectory = await this.projectService.resolveOriginalPath(projectSlug);
    this.isBmadProject = await this.projectService.checkBmadProject(this.workingDirectory);
    // Story 33.3: instantiate the effective engine (override > global > 'sdk' default).
    // cliBinaryPath comes from the same global prefs (undefined on read failure
    // = auto-detect, graceful).
    this.engineMode = await this.projectService.getEffectiveEngineMode(this.workingDirectory);
    this.chatService = createChatEngine(
      this.engineMode,
      { workingDirectory: this.workingDirectory, permissionMode, cliBinaryPath: prefs?.cliBinaryPath, cliShowThinkingSummaries: prefs?.cliShowThinkingSummaries, cliResumeChoice: prefs?.cliResumeChoice, autoCompactEnabled: prefs?.autoCompactEnabled ?? true },
    );
    this.abortController = new AbortController();
    this.items = items;
    this.currentIndex = 0;
    this.snippetExpandedItems = new WeakSet();
    this.pauseword = undefined;
    this.loopState = null;
    this.lastPromptResponse = '';
    this.lastItemWasPrompt = false;
    this._isRunning = true;
    this.isPaused = false;
    this.isExecuting = false;
    this.projectSlug = projectSlug;
    this.currentSessionId = sessionId ?? null;
    this.currentModel = undefined;
    this.resumeSessionId = null;
    this.pauseReason = undefined;
    this._isPauseRequested = false;
    this._isWaitingForInput = false;
    this.lastError = null;
    this._isCompleted = false;
    this._isErrored = false;
    this._editingSocketId = null;
    this._finalTotalItems = 0;
    this.completedSessionIds = new Map();
    log.info(`START: project="${projectSlug}", items=${items.length}, sessionId=${sessionId ?? '(new)'}, cwd="${this.workingDirectory}"`);
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      log.verbose(`item[${i}]: prompt=${JSON.stringify((it.prompt || '').slice(0, 80))}${it.isNewSession ? ' [NEW_SESSION]' : ''}${it.isBreakpoint ? ' [BREAKPOINT]' : ''}${it.modelName ? ` model=${it.modelName}` : ''}${it.saveSessionName ? ` save="${it.saveSessionName}"` : ''}${it.loadSessionName ? ` load="${it.loadSessionName}"` : ''}${it.delayMs ? ` delay=${it.delayMs}ms` : ''}${it.pauseword !== undefined ? ` pauseword="${it.pauseword}"` : ''}`);
    }
    this.emitProgress('running');
    await this.notificationService.notifyQueueStart(items.length, this.buildSessionUrl());
    await this.executeLoop();
  }

  async pause(): Promise<void> {
    log.info(`PAUSE: index=${this.currentIndex}/${this.items.length}, isExecuting=${this.isExecuting}`);
    if (this.isExecuting) {
      // Item in progress — schedule pause after completion
      this._isPauseRequested = true;
      this.emitProgress('running'); // re-emit so clients pick up isPauseRequested
    } else {
      // No item running (e.g. between items) — pause immediately
      this.isPaused = true;
      const t = i18next.getFixedT(this.lang);
      this.pauseReason = t('queue.pause.userPaused');
      this.emitProgress('paused');
    }
  }

  cancelPause(): void {
    if (!this._isPauseRequested) return;
    log.info(`CANCEL_PAUSE: index=${this.currentIndex}/${this.items.length}`);
    this._isPauseRequested = false;
    // Emit actual state — may already be paused by permission/error/breakpoint
    this.emitProgress(this.isPaused ? 'paused' : 'running');
  }

  async resume(): Promise<void> {
    if (!this.isPaused || this.isExecuting) {
      log.debug(`RESUME skipped: isPaused=${this.isPaused}, isExecuting=${this.isExecuting}`);
      return;
    }
    log.info(`RESUME: index=${this.currentIndex}/${this.items.length}, sessionId=${this.currentSessionId}`);
    this.abortController = new AbortController();
    this.isPaused = false;
    this._isPauseRequested = false;
    this.pauseReason = undefined;
    this.lastError = null;
    // Release edit lock when resuming (editor must re-acquire after next pause)
    if (this._editingSocketId) {
      this._editingSocketId = null;
      this.emitEditState();
    }
    this.emitProgress('running');
    await this.executeLoop();
  }

  async abort(): Promise<void> {
    log.info(`ABORT: index=${this.currentIndex}/${this.items.length}, sessionId=${this.currentSessionId}`);
    this._finalTotalItems = this.items.length;
    this._isRunning = false;
    this.isExecuting = false;
    this.isPaused = false;
    this._isPauseRequested = false;
    this._isWaitingForInput = false;
    this.pauseReason = undefined;
    this.lastError = null;
    this._isCompleted = false;
    this._isErrored = false;
    this._editingSocketId = null;
    this.loopState = null;
    this.abortController?.abort();
    this.emitProgress('aborted');
    // Clean up after emitting so future getState() returns idle
    this._finalTotalItems = 0;
    this.currentIndex = 0;
    this.items = [];
    this.snippetExpandedItems = new WeakSet();
    this.pauseword = undefined;
    this.completedSessionIds = new Map();
    this.chatService = null;
    this.currentSessionId = null;
    this.currentModel = undefined;
  }

  /** Dismiss the completed/errored terminal state banner and release held data */
  dismiss(): void {
    // Guard: never dismiss while execution is active
    if (this._isRunning || this.isPaused || this._isWaitingForInput) return;

    log.info(`DISMISS: wasCompleted=${this._isCompleted}, wasErrored=${this._isErrored}`);
    this._isCompleted = false;
    this._isErrored = false;
    this.lastError = null;
    this._finalTotalItems = 0;
    this.currentIndex = 0;
    this._isPauseRequested = false;
    this.pauseReason = undefined;
    this.currentSessionId = null;
    this.currentModel = undefined;
    // Release memory held by completed run data
    this.items = [];
    this.snippetExpandedItems = new WeakSet();
    this.pauseword = undefined;
    this.loopState = null;
    this.completedSessionIds = new Map();
    this.chatService = null;
  }

  getState() {
    // Include items when queue has meaningful state to display
    const hasActiveState = this._isRunning || this.isPaused || this._isWaitingForInput || this._isCompleted || this._isErrored;
    // After abort: _finalTotalItems is set, items are still in memory
    const hasAbortedState = !hasActiveState && this._finalTotalItems > 0;
    return {
      isRunning: this._isRunning,
      isPaused: this.isPaused,
      isCompleted: this._isCompleted,
      isErrored: this._isErrored,
      currentIndex: this.currentIndex,
      totalItems: this._isRunning || this.isPaused || this._isWaitingForInput ? this.items.length : this._finalTotalItems,
      pauseReason: this.pauseReason,
      lockedSessionId: this.lockedSessionId,
      currentModel: this.currentModel,
      isPauseRequested: this._isPauseRequested,
      isWaitingForInput: this._isWaitingForInput,
      lastError: this.lastError,
      items: hasActiveState || hasAbortedState ? this.items : undefined,
      isEditing: this._editingSocketId !== null,
      completedSessionIds: (() => {
        // Include current running item's sessionId so clients joining mid-run see the link
        const all = new Map(this.completedSessionIds);
        if (this.currentSessionId && (this._isRunning || this.isPaused)) {
          all.set(this.currentIndex, this.currentSessionId);
        }
        return all.size > 0 ? Object.fromEntries(all) : undefined;
      })(),
      loopProgress: this.loopState ? {
        iteration: this.loopState.iteration,
        max: this.loopState.max,
        innerIndex: this.loopState.innerIndex,
        innerTotal: this.loopState.items.length,
      } : undefined,
    };
  }

  /** Remove a pending item (index must be > currentIndex) */
  removeItem(itemIndex: number): boolean {
    if (!this._isRunning && !this.isPaused) return false;
    if (itemIndex <= this.currentIndex || itemIndex >= this.items.length) return false;

    this.items.splice(itemIndex, 1);
    // Remap completedSessionIds for indices shifted down
    const newMap = new Map<number, string>();
    for (const [idx, sid] of this.completedSessionIds) {
      if (idx < itemIndex) newMap.set(idx, sid);
      // indices > itemIndex shift down by 1 (but completed items are always < currentIndex < itemIndex, so no shift needed)
    }
    this.completedSessionIds = newMap;

    this.emitItemsUpdated();
    this.emitProgress(this.isPaused ? 'paused' : 'running');
    log.info(`REMOVE_ITEM: index=${itemIndex}, newTotal=${this.items.length}`);
    return true;
  }

  /** Add a new item at the end of the queue */
  addItem(item: QueueItem): boolean {
    if (!this._isRunning && !this.isPaused) return false;
    if (item.loop) return false; // Block directives cannot be added via addItem
    if (item.label != null || item.jumpIf != null) return false; // Jump-related directives must be added via script edit

    this.items.push(item);
    this.emitItemsUpdated();
    this.emitProgress(this.isPaused ? 'paused' : 'running');
    log.info(`ADD_ITEM: prompt=${JSON.stringify((item.prompt || '').slice(0, 80))}, newTotal=${this.items.length}`);
    return true;
  }

  /** Reorder pending items. newOrder is array of current indices for items after currentIndex */
  reorderItems(newOrder: number[]): boolean {
    if (!this._isRunning && !this.isPaused) return false;

    const pendingStart = this.currentIndex + (this.isPaused ? 0 : 1);
    const pendingCount = this.items.length - pendingStart;

    // Validate: newOrder must be permutation of [pendingStart..items.length-1]
    if (newOrder.length !== pendingCount) return false;
    const expected = new Set(Array.from({ length: pendingCount }, (_, i) => pendingStart + i));
    if (!newOrder.every(i => expected.has(i))) return false;

    // Apply reorder
    const reordered = newOrder.map(i => this.items[i]);
    this.items = [...this.items.slice(0, pendingStart), ...reordered];

    this.emitItemsUpdated();
    log.info(`REORDER_ITEMS: pendingStart=${pendingStart}, newOrder=${JSON.stringify(newOrder)}`);
    return true;
  }

  /** Replace all pending items with new items (script edit mode, paused only) */
  replaceItems(newItems: QueueItem[], socketId?: string): boolean {
    if (!this.isPaused) return false;
    // Require edit lock ownership to replace items
    if (!this._editingSocketId) return false;
    if (socketId && this._editingSocketId !== socketId) return false;

    const pendingStart = this.currentIndex;
    this.items = [...this.items.slice(0, pendingStart), ...newItems];
    this._editingSocketId = null;
    this.loopState = null; // Script edit resets loop state

    this.emitItemsUpdated();
    this.emitProgress('paused');
    this.emitEditState();
    log.info(`REPLACE_ITEMS: pendingStart=${pendingStart}, newCount=${newItems.length}, newTotal=${this.items.length}`);
    return true;
  }

  /** Mark that a client has entered script edit mode. Returns false if not paused or already locked by another. */
  editStart(socketId?: string): boolean {
    if (!this.isPaused) return false;
    const id = socketId ?? 'unknown';
    if (this._editingSocketId && this._editingSocketId !== id) {
      log.info(`EDIT_START rejected: already locked by ${this._editingSocketId}, requested by ${id}`);
      return false;
    }
    this._editingSocketId = id;
    this.emitEditState();
    log.info(`EDIT_START: socketId=${this._editingSocketId}`);
    return true;
  }

  /** Mark that a client has exited script edit mode */
  editEnd(socketId?: string): void {
    if (!this._editingSocketId) return;
    // Only owner or unspecified caller can release the lock
    if (socketId && this._editingSocketId !== socketId) return;
    this._editingSocketId = null;
    this.emitEditState();
    log.info(`EDIT_END: socketId=${socketId ?? 'cleanup'}`);
  }

  private emitEditState(): void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    this.io.to(`project:${this.projectSlug}`).emit('queue:editState' as any, {
      isEditing: this._editingSocketId !== null,
    });
  }

  private emitItemsUpdated(): void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    this.io.to(`project:${this.projectSlug}`).emit('queue:itemsUpdated' as any, {
      items: this.items,
      totalItems: this.items.length,
      currentIndex: this.currentIndex,
    });
  }

  private async executeLoop(): Promise<void> {
    if (this.isExecuting) {
      log.debug(`executeLoop: already executing, skipping`);
      return;
    }
    this.isExecuting = true;
    log.debug(`executeLoop: ENTER, startIndex=${this.currentIndex}/${this.items.length}`);
    try {
      while (this.currentIndex < this.items.length && this._isRunning) {
        if (this.isPaused) {
          log.debug(`executeLoop: paused at index=${this.currentIndex}, reason="${this.pauseReason}"`);
          break;
        }
        const item = this.items[this.currentIndex];
        log.debug(`executeLoop: executing item[${this.currentIndex}], prompt=${JSON.stringify((item.prompt || '').slice(0, 80))}, sessionId=${this.currentSessionId}`);
        const startTime = Date.now();
        const result = item.loop
          ? await this.executeLoopItem(item)
          : await this.executeItem(item);
        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
        log.debug(`executeLoop: item[${this.currentIndex}] done in ${elapsed}s, shouldAdvance=${result.shouldAdvance}, isPaused=${this.isPaused}`);

        // Process advancement FIRST, then check pause.
        // @pause: shouldAdvance=true (advance past breakpoint), isPaused=true (break after)
        // @pauseword/error/@load failure: shouldAdvance=false (stay for retry), isPaused=true (break)
        // @jumpif (matched): jumpTo set, advance currentIndex to the label position instead of incrementing
        if (result.jumpTo !== undefined) {
          this.emitItemComplete(this.currentIndex);
          this.currentIndex = result.jumpTo;
          if (!this.isPaused && this._isRunning && this.currentIndex < this.items.length) {
            this.emitProgress('running');
          }
        } else if (result.shouldAdvance) {
          this.emitItemComplete(this.currentIndex);
          this.currentIndex++;
          // Emit progress after advancing so clients update currentIndex and sessionId in real-time
          if (!this.isPaused && this._isRunning && this.currentIndex < this.items.length) {
            this.emitProgress('running');
          }
        }
        // Apply deferred pause request after item completion
        if (!this.isPaused && this._isPauseRequested) {
          this._isPauseRequested = false;
          this.isPaused = true;
          const t = i18next.getFixedT(this.lang);
          this.pauseReason = t('queue.pause.userPaused');
          this.emitProgress('paused');
        }
        if (this.isPaused) {
          log.debug(`executeLoop: paused after item, index=${this.currentIndex}, reason="${this.pauseReason}"`);
          break;
        }
      }

      if (this.currentIndex >= this.items.length && this._isRunning) {
        log.info(`ALL ITEMS COMPLETED (${this.items.length} items)`);
        this._finalTotalItems = this.items.length;
        this._isRunning = false;
        this._isCompleted = true;
        this.isPaused = false;
        this._isPauseRequested = false;
        this.pauseReason = undefined;
        this.lastError = null; // clear error on successful completion
        this.emitProgress('completed');
        await this.notificationService.notifyQueueComplete(this.buildSessionUrl());
      } else {
        log.debug(`executeLoop: EXIT loop — index=${this.currentIndex}/${this.items.length}, isRunning=${this._isRunning}, isPaused=${this.isPaused}`);
      }
    } catch (error) {
      // Catch any unexpected errors that bubble up from executeItem
      const errMsg = error instanceof Error ? error.message : String(error);
      const errStack = error instanceof Error ? error.stack : undefined;
      log.error(`executeLoop: UNEXPECTED ERROR at index=${this.currentIndex}:`, errMsg);
      if (errStack) log.error(`executeLoop: stack:`, errStack);
      this._finalTotalItems = this.items.length;
      this._isRunning = false;
      this._isErrored = true;
      this.pauseWithError(`Unexpected error: ${errMsg}`);
      await this.notificationService.notifyQueueError(errMsg, this.buildSessionUrl());
    } finally {
      log.debug(`executeLoop: FINALLY — isExecuting=false, isRunning=${this._isRunning}, index=${this.currentIndex}/${this.items.length}`);
      this.isExecuting = false;
    }
  }

  private async executeLoopItem(item: QueueItem): Promise<ExecuteItemResult> {
    const loop = item.loop!;

    // Initialize or resume loop state
    if (!this.loopState) {
      this.loopState = {
        iteration: 0,
        innerIndex: 0,
        items: loop.items,
        max: loop.max,
        until: loop.until,
        onExceed: loop.onExceed,
      };
      log.info(`LOOP_START: max=${loop.max}, until=${loop.until || '(none)'}, onExceed=${loop.onExceed}, innerItems=${loop.items.length}`);
    } else if (this.loopState.iteration >= this.loopState.max) {
      // Loop already exhausted (on_exceed="pause" resume case) — advance past it
      log.info('LOOP_RESUME after on_exceed pause — advancing past loop');
      this.loopState = null;
      return { shouldAdvance: true };
    } else {
      log.info(`LOOP_RESUME: iteration=${this.loopState.iteration}, innerIndex=${this.loopState.innerIndex}`);
      // Skip past breakpoint that caused the previous pause (it already executed)
      const resumeItem = this.loopState.items[this.loopState.innerIndex];
      if (resumeItem?.isBreakpoint) {
        this.loopState.innerIndex++;
      }
    }

    this.emitProgress('running');

    while (this.loopState.iteration < this.loopState.max && this._isRunning && !this.isPaused) {
      // Execute inner items for this iteration
      while (this.loopState.innerIndex < this.loopState.items.length && this._isRunning && !this.isPaused) {
        const innerItem = this.loopState.items[this.loopState.innerIndex];
        this.emitProgress('running');

        const result = await this.executeItem(innerItem);

        if (!result.shouldAdvance) {
          // Error/pauseword — loopState.innerIndex preserved for retry on resume
          return { shouldAdvance: false };
        }

        // Breakpoints set isPaused inside executeItem — keep innerIndex pointing
        // to the breakpoint itself so socket events and REST getState() are consistent.
        if (this.isPaused) {
          return { shouldAdvance: false };
        }

        this.loopState.innerIndex++;
        this.emitProgress('running');

        // Handle deferred manual pause (AC-S:1: resume continues from next inner item)
        if (this._isPauseRequested) {
          this._isPauseRequested = false;
          this.isPaused = true;
          const t = i18next.getFixedT(this.lang);
          this.pauseReason = t('queue.pause.userPaused');
          this.emitProgress('paused');
          return { shouldAdvance: false };
        }
      }

      if (this.isPaused || !this._isRunning) {
        return { shouldAdvance: false };
      }

      // Iteration complete — check until token on last inner item if it was a prompt (AC-E:3, AC-E:7)
      if (this.loopState.until && this.lastItemWasPrompt) {
        if (this.lastPromptResponse.includes(this.loopState.until)) {
          log.info(`LOOP_EXIT: until token "${this.loopState.until}" found at iteration ${this.loopState.iteration}`);
          this.loopState = null;
          return { shouldAdvance: true };
        }
      }

      // Next iteration
      this.loopState.iteration++;
      this.loopState.innerIndex = 0;
      this.emitProgress('running');
    }

    if (this.isPaused || !this._isRunning) {
      return { shouldAdvance: false };
    }

    // Max reached
    if (this.loopState.until) {
      // Had until but token never found
      if (this.loopState.onExceed === 'pause') {
        const t = i18next.getFixedT(this.lang);
        const reason = t('queue.loop.maxExceeded', {
          max: this.loopState.max,
          until: this.loopState.until,
          defaultValue: `Loop max exceeded: ${this.loopState.max} iterations without "${this.loopState.until}" — paused for review`,
        });
        this.pauseWithError(reason);
        await this.notificationService.notifyQueueError(reason, this.buildSessionUrl());
        // Keep loopState with iteration >= max — on resume, the exhausted check advances past the loop
        return { shouldAdvance: false };
      }
      // on_exceed="continue" — exit loop, continue to next item
    }

    log.info(`LOOP_COMPLETE: iterations=${this.loopState?.iteration ?? 0}`);
    this.loopState = null;
    return { shouldAdvance: true };
  }

  private async executeItem(item: QueueItem): Promise<ExecuteItemResult> {
    this.lastItemWasPrompt = false;

    // Step 1: Session management flags (processed sequentially, not exclusively)
    if (item.isNewSession) {
      const newSessionId = crypto.randomUUID();
      log.debug(`executeItem: NEW_SESSION ${newSessionId} (prev=${this.currentSessionId})`);
      this.currentSessionId = newSessionId;
      this.resumeSessionId = null;
    }
    if (item.modelName) {
      log.debug(`executeItem: MODEL change → ${item.modelName}`);
      this.currentModel = item.modelName;
    }
    if (item.saveSessionName) {
      log.debug(`executeItem: SAVE session name="${item.saveSessionName}", sessionId=${this.currentSessionId}`);
      if (!this.currentSessionId) {
        log.warn(`executeItem: SAVE failed — no active session`);
        const t = i18next.getFixedT(this.lang);
        this.pauseWithError(t('queue.error.saveNoSession', { defaultValue: 'Cannot save: no active session' }));
        return { shouldAdvance: false };
      }
      // Use workingDirectory directly to avoid reading sessions-index.json
      // which may be locked by the SDK during active streaming
      try {
        await this.projectService.updateSessionNameByPath(
          this.workingDirectory, this.currentSessionId, item.saveSessionName
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        log.error(`executeItem: SAVE session name failed (${msg})`);
        const t = i18next.getFixedT(this.lang);
        this.pauseWithError(t('queue.error.saveFailed', { defaultValue: `Save failed: ${msg}` }));
        return { shouldAdvance: false };
      }
    }
    if (item.loadSessionName) {
      log.debug(`executeItem: LOAD session name="${item.loadSessionName}"`);
      const loaded = await this.handleLoadSession(item.loadSessionName);
      if (!loaded) {
        log.warn(`executeItem: LOAD FAILED — session "${item.loadSessionName}" not found`);
        return { shouldAdvance: false };
      }
      log.debug(`executeItem: LOAD OK → sessionId=${this.currentSessionId}`);
    }
    if (item.pauseword !== undefined) {
      log.debug(`executeItem: PAUSEWORD set → "${item.pauseword}"`);
      this.pauseword = item.pauseword;
    }
    if (item.delayMs) {
      log.debug(`executeItem: DELAY ${item.delayMs}ms`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, item.delayMs);
        const onAbort = () => { clearTimeout(timer); resolve(); };
        this.abortController?.signal.addEventListener('abort', onAbort, { once: true });
      });
      if (!this._isRunning) {
        log.debug(`executeItem: aborted during delay`);
        return { shouldAdvance: true };
      }
    }

    // Step 2: Breakpoint check
    if (item.isBreakpoint) {
      log.debug(`executeItem: BREAKPOINT — pausing`);
      this.isPaused = true;
      this._isPauseRequested = false; // clear deferred request since we're pausing now
      this.pauseReason = item.prompt || 'Breakpoint';
      this.emitProgress('paused');
      return { shouldAdvance: true };
    }

    // Step 2.1: Label — pure marker, advance past it without affecting state
    if (item.label) {
      log.debug(`executeItem: LABEL "${item.label}"`);
      return { shouldAdvance: true };
    }

    // Step 2.2: Conditional jump — if the previous prompt response contains the token, jump to the target label
    if (item.jumpIf) {
      const { token, target } = item.jumpIf;
      if (this.lastPromptResponse.includes(token)) {
        const targetIdx = this.items.findIndex((it) => it.label === target);
        if (targetIdx === -1) {
          log.warn(`JUMPIF: target label "${target}" not found in current items — skipping jump`);
          return { shouldAdvance: true };
        }
        if (targetIdx <= this.currentIndex) {
          log.warn(`JUMPIF: target "${target}" at index ${targetIdx} is not forward of current ${this.currentIndex} — skipping jump`);
          return { shouldAdvance: true };
        }
        log.info(`JUMPIF: token "${token}" matched, jumping from ${this.currentIndex} to ${targetIdx} (label "${target}")`);
        return { shouldAdvance: false, jumpTo: targetIdx };
      }
      log.debug(`executeItem: JUMPIF token "${token}" not found in last response — falling through`);
      return { shouldAdvance: true };
    }

    // Step 2.5: Snippet resolution (skip already-expanded items to prevent recursion)
    if (item.prompt && isSnippetRef(item.prompt) && !this.snippetExpandedItems.has(item)) {
      try {
        const prompts = await resolveSnippet(item.prompt, this.workingDirectory);
        item.prompt = prompts[0];
        this.snippetExpandedItems.add(item);
        if (prompts.length > 1) {
          const newItems: QueueItem[] = prompts.slice(1).map((p) => {
            const qi: QueueItem = { prompt: p, isNewSession: false };
            this.snippetExpandedItems.add(qi);
            return qi;
          });
          // Splice into the correct items array depending on context:
          // inside a @loop block the inner items live on loopState.items, not this.items.
          // Without this branch, expanded prompts would leak out of the loop and skip
          // execution within the current iteration.
          if (this.loopState) {
            this.loopState.items.splice(this.loopState.innerIndex + 1, 0, ...newItems);
          } else {
            this.items.splice(this.currentIndex + 1, 0, ...newItems);
          }
          this.emitItemsUpdated();
        }
      } catch (error) {
        if (error instanceof SnippetError) {
          const t = i18next.getFixedT(this.lang);
          const errKey = error.code === 'NOT_FOUND' ? 'snippetNotFound'
            : error.code === 'SIZE_EXCEEDED' ? 'snippetSizeExceeded'
            : 'snippetParseError';
          this.pauseWithError(t(`ws.error.${errKey}`, {
            name: error.snippetName || error.message,
            message: error.message,
            defaultValue: error.message,
          }));
          return { shouldAdvance: false };
        }
        throw error;
      }
    }

    // Step 3: Prompt execution (only if prompt is non-empty)
    if (item.prompt) {
      this.lastItemWasPrompt = true;
      return await this.executePrompt(item);
    }

    log.debug(`executeItem: no prompt, skipping`);
    return { shouldAdvance: true };
  }

  /**
   * Execute a single prompt using the exact same ActiveStream pattern as
   * handleChatSend in websocket.ts.  createHeadlessStream registers the
   * stream in activeStreams so session:join / reconnect / buffer replay all
   * work identically to normal chat.
   */
  private async executePrompt(item: QueueItem): Promise<ExecuteItemResult> {
    const chatOptions = await this.buildChatOptions();
    const streamKey = this.currentSessionId || `queue-pending-${Date.now()}`;
    log.debug(`executePrompt: START prompt=${JSON.stringify((item.prompt || '').slice(0, 120))}, streamKey=${streamKey}, model=${chatOptions.model || '(default)'}, resume=${chatOptions.resume || 'none'}, sessionId=${chatOptions.sessionId || 'none'}`);

    // Guard: don't overwrite an active user stream on this session
    if (isSessionStreaming(streamKey)) {
      log.warn(`executePrompt: session ${streamKey} already has an active stream — pausing queue`);
      const t = i18next.getFixedT(this.lang);
      this.pauseForReview(t('queue.error.sessionBusy'));
      return { shouldAdvance: false };
    }

    // The queue's engine is an OUT-OF-BAND writer on a resumed session: a prior
    // chat turn may have left a resident SDK engine parked on it, holding the
    // conversation in process memory. Appending queue turns to the JSONL behind
    // that engine's back would fork its in-memory state from disk (the next chat
    // send would reuse it and answer without the queue turns) — evict it first.
    // No-op when nothing is resident (the common case: queue-created sessions).
    // MUST stay below the streaming guard above: remove() is unconditional, so
    // running it while a user turn is live on this session would close the
    // resident engine mid-turn and kill that turn — the guard pauses us first.
    if (chatOptions.resume) {
      await evictResidentEngine(chatOptions.resume);
    }

    // Identical to handleChatSend: headless stream → createStreamEmit
    const { stream, emit } = createHeadlessStream(streamKey, this.abortController!, this.projectSlug);
    stream.chatService = this.chatService!;
    stream.engineMode = this.engineMode;

    const chunks: string[] = [];

    // canUseTool — permissions stored in stream.pendingPermissions
    // (same map that permission:respond handler in websocket.ts checks)
    const canUseTool: CanUseTool = async (toolName, input, options): Promise<PermissionResult> => {
      // Hammoc forbids tool-level background execution so `end_turn = done` stays true —
      // see backgroundToolGuard. Must run before the bypass auto-approve branch below.
      const bgDeny = denyBackgroundBash(toolName, input);
      if (bgDeny) {
        log.info(`[queue canUseTool] blocking ${toolName} run_in_background — steer to OS-level detach`);
        return bgDeny;
      }

      // Auto-approve CLI safety checks in Bypass mode when user preference is enabled.
      if (toolName !== 'AskUserQuestion' && this.chatService?.getPermissionMode() === 'bypassPermissions') {
        try {
          const prefs = await this.preferencesService.readPreferences();
          if (prefs.autoApproveSafetyChecks ?? true) {
            log.debug(`canUseTool: auto-approving safety check for ${toolName} (autoApproveSafetyChecks enabled)`);
            return { behavior: 'allow', updatedInput: input };
          }
        } catch { /* fall through to normal permission flow */ }
      }

      const isAskUserQuestion = toolName === 'AskUserQuestion';
      const requestId = options.toolUseID || `perm-queue-${Date.now()}`;
      log.debug(`canUseTool: tool=${toolName}, isAskUserQuestion=${isAskUserQuestion}, requestId=${requestId}`);

      // Mark as waiting for input (distinct from user pause)
      const t = i18next.getFixedT(this.lang);
      this._isWaitingForInput = true;
      this.pauseReason = t('queue.pause.waitingForPermission', { value: isAskUserQuestion ? t('queue.pause.userAnswer') : t('queue.pause.permissionApproval'), toolName });
      this.emitProgress('running');
      await this.notificationService.notifyQueueInputRequired(this.buildSessionUrl());

      // Emit via ActiveStream (buffered + forwarded to session:join'd socket)
      emit('permission:request', {
        id: requestId,
        sessionId: this.currentSessionId || '',
        toolCall: { id: requestId, name: toolName, input },
        requiresApproval: true,
      } as PermissionRequest);

      // Notify via Telegram if no socket connected (or alwaysNotify enabled)
      if (this.notificationService.shouldNotify(stream.sockets.size)) {
        const prompt = isAskUserQuestion
          ? formatAskQuestionPrompt(input as Record<string, unknown>)
          : `${toolName}`;
        this.notificationService.notifyInputRequired(stream.sessionId, toolName, prompt);
      }

      // Wait for user response — uses stream.pendingPermissions (websocket.ts resolves this)
      const userResponse = await new Promise<{
        approved: boolean;
        response?: string | string[] | Record<string, string | string[]>;
      }>((resolve) => {
        stream.pendingPermissions.set(requestId, {
          resolve,
          interactionType: isAskUserQuestion ? 'question' : 'permission',
        });
      });

      // Auto-resume from input wait
      this._isWaitingForInput = false;
      this.pauseReason = undefined;
      this.emitProgress('running');

      if (isAskUserQuestion) {
        const questions = (input as Record<string, unknown>).questions as Array<{ question: string }>;
        let answers: Record<string, string | string[]>;
        if (typeof userResponse.response === 'object' && !Array.isArray(userResponse.response) && userResponse.response !== null) {
          answers = userResponse.response as Record<string, string | string[]>;
        } else {
          const answer = typeof userResponse.response === 'string'
            ? userResponse.response
            : Array.isArray(userResponse.response) ? userResponse.response.join(', ') : '';
          answers = { [questions[0].question]: answer };
        }
        return { behavior: 'allow', updatedInput: { questions, answers } };
      }

      return userResponse.approved
        ? { behavior: 'allow', updatedInput: input }
        : { behavior: 'deny', message: 'User denied permission', interrupt: true };
    };

    try {
      // Emit user message to streaming buffer (identical to handleChatSend in websocket.ts)
      emit('user:message', { content: item.prompt, sessionId: streamKey, timestamp: new Date().toISOString() });

      const backgroundTracker = new BackgroundTaskTracker();

      // Build shared callbacks (common logic for browser & queue paths)
      const { callbacks, sessionIdRef } = buildStreamCallbacks(
        {
          emit,
          stream,
          isResuming: !!chatOptions.resume,
          initialSessionId: this.currentSessionId ?? undefined,
          rekeyStream: (sid) => rekeyStream(stream, sid),
          broadcastStreamChange,
          notificationService: this.notificationService,
          getQueueProgress: () => ({
            current: this.currentIndex + 1,
            total: this.items.length,
          }),
          // Story 31.3 — projectSlug is known synchronously on the queue path.
          mcpRecorder: createMcpCallRecorder(() => this.projectSlug || undefined),
          backgroundTracker,
          engineMode: this.engineMode,
        },
        {
          onSessionIdResolved: (sid) => { this.currentSessionId = sid; },
          onTextChunkReceived: (chunk) => { chunks.push(chunk.content); },
        },
      );

      // Queue-specific: onError with logging
      callbacks.onError = (error) => {
        const sdkError = parseSDKError(error);
        log.error(`executePrompt: onError callback: ${sdkError.message} (code=${sdkError.code})`);
        emit('error', { code: ERROR_CODES.CHAT_ERROR, message: sdkError.message });
        if (this.notificationService.shouldNotify(stream.sockets.size)) {
          this.notificationService.notifyError(stream.sessionId, sdkError.message);
        }
      };

      // Queue-specific: wrap callbacks with extra debug logging
      const baseOnComplete = callbacks.onComplete!;
      callbacks.onComplete = (response) => {
        const contentPreview = (response.content || '').slice(0, 120);
        log.debug(`executePrompt: onComplete sid=${sessionIdRef.current || response.sessionId}, isError=${response.isError}, usage=${response.usage ? `in=${response.usage.inputTokens} out=${response.usage.outputTokens} cost=$${response.usage.totalCostUSD?.toFixed(4)}` : 'none'}, content=${JSON.stringify(contentPreview)}`);
        baseOnComplete(response);
      };

      const baseOnResultError = callbacks.onResultError!;
      callbacks.onResultError = (data) => {
        log.error(`executePrompt: onResultError subtype=${data.subtype}, errors=${JSON.stringify(data.errors)}, result=${data.result?.slice(0, 200)}`);
        baseOnResultError(data);
      };

      const baseOnCompact = callbacks.onCompact!;
      callbacks.onCompact = (metadata) => {
        log.debug(`executePrompt: onCompact trigger=${metadata.trigger}, preTokens=${metadata.preTokens}`);
        baseOnCompact(metadata);
      };

      const baseOnToolResult = callbacks.onToolResult!;
      callbacks.onToolResult = (toolCallId, result, provisional) => {
        // Only log extra detail when there's an error (base already logs id + success)
        if (result.error) {
          log.debug(`executePrompt: onToolResult id=${toolCallId}, error=${result.error.slice(0, 200)}`);
        }
        // Forward provisional — the base callback's background bookkeeping must
        // skip screen-scraped (truncated/synthetic-id) results.
        baseOnToolResult(toolCallId, result, provisional);
      };

      // The turn boundary inside the SDK engine is DUAL-GATED (Story 38.2 +
      // 2026-07-12 fix): the engine's Stop-hook background_tasks[] ledger AND
      // backgroundTracker (arg 10) as gate 2 — a result only ends the turn when
      // both are empty. Gate 2 covers the queued-notification window (the LAST
      // task completing while a generation runs leaves the ledger early), which
      // matters here: an early turn end would advance the queue into the
      // engine's imminent auto-resume follow-up and shift every later item's
      // turn attribution. The tracker doubles as the crash-safety-net poller's
      // pending set (waitForBackgroundTasksAndFollowUp below) if the engine dies
      // mid-hold; inert on the normal path (the hold drains it to completion).
      const response = await this.chatService!.sendMessageWithCallbacks(
        item.prompt, callbacks, chatOptions, canUseTool,
        undefined, undefined, undefined, undefined, undefined,
        backgroundTracker,
      );

      // Wait for background tasks (and any auto-resume follow-up generation)
      // before checking the response or advancing the queue.
      if (backgroundTracker.isWaiting) {
        const slug = this.projectSlug;
        const sid = sessionIdRef.current || this.currentSessionId;
        if (slug && sid) {
          const svc = new (await import('./sessionService.js')).SessionService();
          const settled = await waitForBackgroundTasksAndFollowUp({
            filePath: svc.getSessionFilePath(slug, sid),
            tracker: backgroundTracker,
            keepRunning: () => this._isRunning,
            callbacks,
            logPrefix: '[queue]',
          });
          log.info(`[queue] background wait finished: settled=${settled}, pending=${backgroundTracker.pending}`);
        }
      }

      // Guard: SDK process terminated without yielding a result message.
      // The generator ends silently (no throw) so we must check response.done.
      if (!response.done) {
        // Abort is intentional — not an error (mirrors the catch-block guard below)
        if (!this._isRunning) {
          log.debug(`executePrompt: SDK stream ended (done=false) after abort — not an error`);
          return { shouldAdvance: false };
        }
        log.error(`executePrompt: SDK terminated without result message (done=${response.done}, content=${JSON.stringify((response.content || '').slice(0, 120))})`);
        const te = i18next.getFixedT(this.lang);
        this.pauseWithError(te('queue.error.sdkError', { value: 'SDK process terminated unexpectedly without completing the conversation' }));
        await this.notificationService.notifyQueueError('SDK terminated unexpectedly', this.buildSessionUrl());
        return { shouldAdvance: false };
      }

      // Guard: SDK returned a result but with is_error=true (e.g. error_max_budget_usd,
      // error_max_turns). These arrive as done=true so the !done guard above misses them.
      if (response.isError) {
        const te = i18next.getFixedT(this.lang);
        const reason = response.content
          ? te('queue.error.sdkError', { value: response.content })
          : te('queue.error.sdkError', { value: 'SDK returned error result' });
        log.error(`executePrompt: SDK isError response — ${reason}`);
        this.pauseWithError(reason);
        await this.notificationService.notifyQueueError(reason, this.buildSessionUrl());
        return { shouldAdvance: false };
      }
    } catch (error) {
      const sdkError = parseSDKError(error);

      // Abort is intentional (user clicked abort) — not an error
      if (sdkError.code === 'ABORTED' || !this._isRunning) {
        log.debug(`executePrompt: aborted — not an error (code=${sdkError.code}, isRunning=${this._isRunning})`);
        return { shouldAdvance: false };
      }

      const originalStack = (error instanceof Error && error.stack) ? error.stack : undefined;
      log.error(`executePrompt CATCH: code=${sdkError.code}, message=${sdkError.message}`);
      if (originalStack) log.error(`executePrompt CATCH stack:`, originalStack);
      if (sdkError.originalError && sdkError.originalError !== error) {
        log.error(`executePrompt CATCH originalError:`, sdkError.originalError.message);
      }
      const te = i18next.getFixedT(this.lang);
      this.pauseWithError(te('queue.error.sdkError', { value: sdkError.message }));
      await this.notificationService.notifyQueueError(sdkError.message, this.buildSessionUrl());
      return { shouldAdvance: false };
    } finally {
      log.debug(`executePrompt: FINALLY — cleaning up stream for ${stream.sessionId}`);
      // Clean up — identical to handleChatSend finally block.
      // Must await to ensure stream:complete-messages is sent before the next
      // item starts, otherwise the late completion overwrites the new user message.
      stream.status = 'completed';
      await finalizeStream(stream.sessionId);
    }

    // After first successful prompt, subsequent prompts resume the session
    this.resumeSessionId = this.currentSessionId;
    this.lastPromptResponse = chunks.join('');
    log.debug(`executePrompt: SUCCESS — resumeSessionId=${this.resumeSessionId}, chunks=${chunks.length}, totalChars=${this.lastPromptResponse.length}`);

    // Check @pauseword
    if (this.pauseword) {
      if (this.lastPromptResponse.includes(this.pauseword)) {
        log.info(`executePrompt: pauseword "${this.pauseword}" detected in response`);
        const tq = i18next.getFixedT(this.lang);
        const reason = tq('queue.error.pausewordDetected', {
          value: this.pauseword,
          defaultValue: `Pauseword "${this.pauseword}" detected in response`,
        });
        this.pauseWithError(reason);
        await this.notificationService.notifyQueueError(reason, this.buildSessionUrl());
        return { shouldAdvance: false };
      }
    }
    return { shouldAdvance: true };
  }

  private async handleLoadSession(name: string): Promise<boolean> {
    // Use workingDirectory directly to avoid reading sessions-index.json
    // which may be locked by the SDK during active streaming
    let sessionNames: Record<string, string>;
    try {
      sessionNames = await this.projectService.readSessionNames(this.workingDirectory);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      log.error(`handleLoadSession: failed to read session names (${msg})`);
      const t = i18next.getFixedT(this.lang);
      this.pauseWithError(t('queue.error.sessionNotFound', { value: name }));
      return false;
    }
    const entry = Object.entries(sessionNames).find(([, n]) => n === name);
    if (!entry) {
      const t = i18next.getFixedT(this.lang);
      this.pauseWithError(t('queue.error.sessionNotFound', { value: name }));
      return false;
    }
    this.currentSessionId = entry[0];
    this.resumeSessionId = entry[0];
    return true;
  }

  private async buildChatOptions(): Promise<ChatOptions> {
    const opts: ChatOptions = { abortController: this.abortController! };
    if (this.resumeSessionId) {
      opts.resume = this.resumeSessionId;
    } else if (this.currentSessionId) {
      opts.sessionId = this.currentSessionId;
    }
    if (this.currentModel) opts.model = this.currentModel;

    // Propagate advanced preferences the same way the chat path does
    // ([websocket.ts] initiateChat). Without this, queue runs ignored
    // maxBudgetUsd, maxTurns, maxThinkingTokens, customSystemPrompt, and
    // effort — users' advanced settings were silently dropped.
    try {
      const prefs = await this.preferencesService.getEffectivePreferences();
      if (prefs.customSystemPrompt !== undefined) opts.customSystemPrompt = prefs.customSystemPrompt;
      if (prefs.displayName !== undefined) opts.displayName = prefs.displayName;
      opts.isBmadProject = this.isBmadProject;
      const adaptiveCapable = supportsAdaptiveThinking(this.currentModel);
      if (!adaptiveCapable && prefs.maxThinkingTokens !== undefined) {
        opts.maxThinkingTokens = prefs.maxThinkingTokens;
      }
      if (adaptiveCapable) {
        const showThinkingBlocks = prefs.showThinkingBlocks ?? true;
        opts.thinking = { type: 'adaptive', display: showThinkingBlocks ? 'summarized' : 'omitted' };
      }
      if (prefs.maxTurns !== undefined) opts.maxTurns = prefs.maxTurns;
      if (prefs.maxBudgetUsd !== undefined) opts.maxBudgetUsd = prefs.maxBudgetUsd;
      const effort = clampEffortForModel(prefs.defaultEffort, this.currentModel);
      if (effort !== undefined) opts.effort = effort;
      if (prefs.enableQueueCheckpointing) {
        opts.enableFileCheckpointing = true;
      }
    } catch { /* use SDK defaults on read failure */ }
    return opts;
  }

  private pauseWithError(reason: string): void {
    log.error(`pauseWithError: index=${this.currentIndex}, reason="${reason}"`);
    this.isPaused = true;
    this._isPauseRequested = false;
    this.pauseReason = reason;
    this.lastError = { itemIndex: this.currentIndex, error: reason };
    this.emitProgress('paused');
    this.emitQueueError(reason);
  }

  /** Pause for user review — not an error, just needs attention (e.g. script issues, busy session) */
  private pauseForReview(reason: string): void {
    log.info(`pauseForReview: index=${this.currentIndex}, reason="${reason}"`);
    this.isPaused = true;
    this._isPauseRequested = false;
    this.pauseReason = reason;
    this.emitProgress('paused');
  }

  private emitQueueError(error: string): void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    this.io.to(`project:${this.projectSlug}`).emit('queue:error' as any, {
      itemIndex: this.currentIndex,
      error,
      sessionId: this.currentSessionId || '',
    });
  }

  private buildSessionUrl(): string {
    const baseUrl = this.notificationService.getBaseUrl() || `http://localhost:${process.env.PORT || 3000}`;
    return `${baseUrl}/projects/${this.projectSlug}/sessions/${this.currentSessionId || ''}`;
  }

  private emitProgress(status: 'running' | 'paused' | 'completed' | 'error' | 'aborted'): void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    this.io.to(`project:${this.projectSlug}`).emit('queue:progress' as any, {
      currentIndex: this.currentIndex,
      totalItems: this._isRunning || this.isPaused ? this.items.length : this._finalTotalItems,
      status,
      pauseReason: this.pauseReason,
      sessionId: this.currentSessionId || '',
      isPauseRequested: this._isPauseRequested,
      isWaitingForInput: this._isWaitingForInput,
      loopProgress: this.loopState ? {
        iteration: this.loopState.iteration,
        max: this.loopState.max,
        innerIndex: this.loopState.innerIndex,
        innerTotal: this.loopState.items.length,
      } : undefined,
    });
  }

  private emitItemComplete(itemIndex: number): void {
    const sessionId = this.currentSessionId || '';
    this.completedSessionIds.set(itemIndex, sessionId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    this.io.to(`project:${this.projectSlug}`).emit('queue:itemComplete' as any, {
      itemIndex,
      sessionId,
    });
  }
}
