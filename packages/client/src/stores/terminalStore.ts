/**
 * Terminal Store - Zustand store for PTY terminal session state
 * Story 17.2: Terminal Emulator Component
 */

import { create } from 'zustand';
import { toast } from 'sonner';
import type { Socket } from 'socket.io-client';
import type {
  ClientToServerEvents,
  ServerToClientEvents,
  TerminalCreatedResponse,
  TerminalListResponse,
  TerminalOutputEvent,
  TerminalExitEvent,
  TerminalErrorEvent,
  TerminalAccessInfo,
} from '@hammoc/shared';
import { getSocket } from '../services/socket';
import i18n from '../i18n';

type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

export interface TerminalSession {
  terminalId: string;
  shell: string;
  status: 'connecting' | 'connected' | 'disconnected' | 'exited';
  exitCode?: number;
}

/**
 * A renderer receives each output chunk with `written`, which it calls once the
 * chunk is drawn (xterm's write callback) — or when it goes away with the chunk
 * still queued. That is what the flow-control acknowledgement counts.
 */
type DataCallback = (data: string, replay: boolean | undefined, written: () => void) => void;

const DEFAULT_FONT_SIZE = 14;
const MIN_FONT_SIZE = 8;
const MAX_FONT_SIZE = 24;

interface TerminalStore {
  // State
  terminals: Map<string, TerminalSession>;
  activeTerminalId: string | null;
  currentProjectSlug: string | null;
  terminalAccess: TerminalAccessInfo | null;
  pendingCreate: boolean;
  fontSize: number;

  // Actions
  setTerminalAccess: (access: TerminalAccessInfo) => void;
  /** `size`: the screen the new shell will be shown in (RU-12.2 v2 verify20 #39). */
  createTerminal: (projectSlug: string, size?: { cols: number; rows: number }) => void;
  reattachTerminal: (projectSlug: string, terminalId: string) => void;
  listTerminals: (projectSlug: string) => void;
  closeTerminal: (terminalId: string) => void;
  sendInput: (terminalId: string, data: string) => void;
  resize: (terminalId: string, cols: number, rows: number) => void;
  setActiveTerminalId: (terminalId: string) => void;
  clearTerminalsForProjectChange: (newProjectSlug: string) => void;
  increaseFontSize: () => void;
  decreaseFontSize: () => void;
  resetFontSize: () => void;

  // Socket listener lifecycle
  setupTerminalListeners: (socket: TypedSocket) => void;
  cleanupTerminalListeners: (socket: TypedSocket) => void;
  /**
   * Terminal availability (`terminal:access`) is a server capability, not state of a
   * terminal screen: the project tab row and the quick panel hide their terminal tab
   * from it. Mounted ONCE in App while signed in; returns the unsubscribe.
   */
  subscribeTerminalAccess: () => () => void;

  // Data callback routing
  registerDataCallback: (terminalId: string, cb: DataCallback) => () => void;
}

// Internal callback registry (outside store to avoid serialization issues)
const dataCallbacks = new Map<string, Set<DataCallback>>();

// Renderers waiting for the screen snapshot they requested at mount. A replay is
// delivered to these when any are present, and broadcast to every callback of
// the terminal otherwise (the rebind after a reconnect, where everyone is
// stale). This is what keeps one renderer's snapshot request from resetting a
// screen that stayed live — a reset costs it scrollback beyond the server
// buffer, and its selection.
const awaitingSnapshot = new Map<string, Set<DataCallback>>();

// Both terminal surfaces (terminal tab page / quick terminal) run the hook that
// installs the listeners below, but the handlers are module singletons. Detach
// only when the last surface goes away, so one surface unmounting can never
// deafen another that is still alive.
let listenerRefCount = 0;

// ── Output flow control (RU-12.2 v2 #24) ─────────────────────────────────────
// The server pauses a terminal's shell while this socket has too much output
// sent but not yet drawn, so the screen never falls seconds behind the shell
// (Ctrl+C takes effect on screen at once, a flood cannot stall the tab). We
// report what has been drawn: in batches while a backlog is draining, and
// whatever is left as soon as nothing is queued — the server resumes only below
// a low mark, so the remainder must always reach it. Output nobody renders
// counts as drawn the moment it arrives. Every chunk is counted, replays too.
const ACK_BATCH = 32 * 1024;
const flowAcks = new Map<string, { inFlight: number; drawn: number }>();
// Bumped on disconnect: the next socket starts a fresh count on the server, so
// writes still finishing from before must not be reported against it.
let flowGeneration = 0;

function resetFlowAcks(): void {
  flowGeneration++;
  flowAcks.clear();
}

function noteDrawn(terminalId: string, length: number, generation: number): void {
  if (generation !== flowGeneration) return;
  const flow = flowAcks.get(terminalId);
  if (!flow) return;
  flow.inFlight--;
  flow.drawn += length;
  if (flow.drawn >= ACK_BATCH || flow.inFlight === 0) {
    if (flow.drawn > 0) getSocket().emit('terminal:ack', { terminalId, bytes: flow.drawn });
    flow.drawn = 0;
  }
  if (flow.inFlight === 0) flowAcks.delete(terminalId);
}

// Output routing. Unlike the handlers below it stays attached when the last
// terminal surface unmounts: the server keeps sending to this socket, and output
// left unacknowledged would hold the shell paused until a surface came back.
function onTerminalData(data: TerminalOutputEvent): void {
  const generation = flowGeneration;
  const length = data.data.length;
  const flow = flowAcks.get(data.terminalId) ?? { inFlight: 0, drawn: 0 };
  flow.inFlight++;
  flowAcks.set(data.terminalId, flow);

  const callbacks = dataCallbacks.get(data.terminalId);
  let targets: DataCallback[];
  if (!callbacks || callbacks.size === 0) {
    // Nothing renders this terminal. Dropping is safe — the server keeps
    // the recent output, and a renderer requests a fresh snapshot the
    // moment it mounts, so nothing shown to the user is built from this.
    targets = [];
  } else if (data.replay) {
    // A snapshot answers either one renderer's request or a rebind
    // broadcast. Deliver to the requesters when there are any; a renderer
    // that stayed live must not be reset by someone else's request.
    const awaiting = awaitingSnapshot.get(data.terminalId);
    targets = awaiting?.size ? [...awaiting] : [...callbacks];
    awaitingSnapshot.delete(data.terminalId);
  } else {
    targets = [...callbacks];
  }

  if (targets.length === 0) {
    noteDrawn(data.terminalId, length, generation);
    return;
  }
  let remaining = targets.length;
  for (const cb of targets) {
    let done = false;
    cb(data.data, data.replay, () => {
      if (done) return;
      done = true;
      if (--remaining === 0) noteDrawn(data.terminalId, length, generation);
    });
  }
}

// Named handler refs for cleanup
let _onCreated: ((data: TerminalCreatedResponse) => void) | null = null;
let _onExit: ((data: TerminalExitEvent) => void) | null = null;
let _onError: ((data: TerminalErrorEvent) => void) | null = null;
let _onList: ((data: TerminalListResponse) => void) | null = null;
let _onConnect: (() => void) | null = null;
let _onDisconnect: (() => void) | null = null;

// Safety net: if server never responds to terminal:create (dropped event,
// disconnect between emit and ack, missing handler), reset pendingCreate so
// the user isn't permanently locked out of the "new terminal" button.
const PENDING_CREATE_TIMEOUT_MS = 10_000;
let _pendingCreateTimer: ReturnType<typeof setTimeout> | null = null;

function clearPendingCreateTimer() {
  if (_pendingCreateTimer) {
    clearTimeout(_pendingCreateTimer);
    _pendingCreateTimer = null;
  }
}

export const useTerminalStore = create<TerminalStore>((set, get) => ({
  // State
  terminals: new Map(),
  activeTerminalId: null,
  currentProjectSlug: null,
  terminalAccess: null,
  pendingCreate: false,
  fontSize: DEFAULT_FONT_SIZE,

  // Actions
  setTerminalAccess: (access: TerminalAccessInfo) => {
    set({ terminalAccess: access });
  },

  increaseFontSize: () => {
    const { fontSize } = get();
    if (fontSize < MAX_FONT_SIZE) set({ fontSize: fontSize + 1 });
  },

  decreaseFontSize: () => {
    const { fontSize } = get();
    if (fontSize > MIN_FONT_SIZE) set({ fontSize: fontSize - 1 });
  },

  resetFontSize: () => {
    set({ fontSize: DEFAULT_FONT_SIZE });
  },

  createTerminal: (projectSlug: string, size?: { cols: number; rows: number }) => {
    if (get().pendingCreate) return;
    const socket = getSocket();
    if (!socket.connected) {
      toast.error(
        i18n.t('common:terminal.createNotConnected', {
          defaultValue: 'Cannot create terminal: socket not connected',
        }),
      );
      return;
    }
    set({ pendingCreate: true });
    clearPendingCreateTimer();
    _pendingCreateTimer = setTimeout(() => {
      _pendingCreateTimer = null;
      if (get().pendingCreate) {
        set({ pendingCreate: false });
        toast.error(
          i18n.t('common:terminal.createTimeout', {
            defaultValue: 'Terminal create timed out — please try again',
          }),
        );
      }
    }, PENDING_CREATE_TIMEOUT_MS);
    // The shell starts at the size of the screen that will show it, so its first
    // prompt is laid out for that width (RU-12.2 v2 verify20 #39).
    socket.emit('terminal:create', size ? { projectSlug, cols: size.cols, rows: size.rows } : { projectSlug });
  },

  reattachTerminal: (projectSlug: string, terminalId: string) => {
    const socket = getSocket();
    socket.emit('terminal:create', { projectSlug, terminalId });
  },

  listTerminals: (projectSlug: string) => {
    // Remember which project we asked about: the list response is guarded on it,
    // and a reconnect has to re-issue this request with no component telling it
    // where to look (the quick terminal never announces the project otherwise).
    // Asking about another project also drops the previous project's terminals
    // now — until the answer lands, nothing may still type into them.
    get().clearTerminalsForProjectChange(projectSlug);
    const socket = getSocket();
    socket.emit('terminal:list', { projectSlug });
  },

  closeTerminal: (terminalId: string) => {
    const socket = getSocket();
    socket.emit('terminal:close', { terminalId });
    const terminals = new Map(get().terminals);
    terminals.delete(terminalId);
    // Clean up data callbacks
    dataCallbacks.delete(terminalId);
    awaitingSnapshot.delete(terminalId);
    let activeTerminalId = get().activeTerminalId;
    if (activeTerminalId === terminalId) {
      // Auto-select first remaining terminal (Map insertion order)
      const firstRemaining = terminals.keys().next().value;
      activeTerminalId = firstRemaining ?? null;
    }
    set({ terminals, activeTerminalId });
  },

  sendInput: (terminalId: string, data: string) => {
    const socket = getSocket();
    socket.emit('terminal:input', { terminalId, data });
  },

  resize: (terminalId: string, cols: number, rows: number) => {
    const socket = getSocket();
    socket.emit('terminal:resize', { terminalId, cols, rows });
  },

  setActiveTerminalId: (terminalId: string) => {
    const { terminals } = get();
    if (terminals.has(terminalId)) {
      set({ activeTerminalId: terminalId });
    }
  },

  clearTerminalsForProjectChange: (newProjectSlug: string) => {
    const { currentProjectSlug, terminals } = get();
    if (currentProjectSlug && currentProjectSlug !== newProjectSlug) {
      // Clear client state only — server terminals persist per project. A create
      // still in flight belongs to the old project too: its ack is dropped on
      // arrival, so the guard goes now (even with no terminals to clear).
      for (const terminalId of terminals.keys()) {
        dataCallbacks.delete(terminalId);
        awaitingSnapshot.delete(terminalId);
      }
      clearPendingCreateTimer();
      set({ terminals: new Map(), activeTerminalId: null, currentProjectSlug: newProjectSlug, pendingCreate: false });
    } else {
      set({ currentProjectSlug: newProjectSlug });
    }
  },

  // Socket listener lifecycle
  setupTerminalListeners: (socket: TypedSocket) => {
    listenerRefCount++;
    // Re-register unconditionally (fresh closures), detaching the previous set
    // first so handlers are never doubled. Only the ref-counted cleanup below
    // may detach for good.
    detachTerminalListeners(socket);

    _onCreated = (data: TerminalCreatedResponse) => {
      if (data.reattached) {
        // Reattach acks arrive from any renderer mount, unrelated to what the
        // user is doing — they must not release the pending-create guard or
        // move the selection like a fresh create does. Just confirm the session
        // is live; ignore acks for sessions we no longer track (stale, e.g.
        // the project changed while the request was in flight).
        const terminals = new Map(get().terminals);
        const existing = terminals.get(data.terminalId);
        if (!existing) return;
        terminals.set(data.terminalId, { ...existing, status: 'connected' });
        set({ terminals });
        return;
      }
      // A create answered after the user moved to another project: the shell runs
      // in the old project's folder and shows up in that project's list.
      if (data.projectSlug !== get().currentProjectSlug) return;
      clearPendingCreateTimer();
      const terminals = new Map(get().terminals);
      terminals.set(data.terminalId, {
        terminalId: data.terminalId,
        shell: data.shell,
        status: 'connected',
      });
      set({ terminals, activeTerminalId: data.terminalId, pendingCreate: false });
    };

    _onExit = (data: TerminalExitEvent) => {
      const terminals = new Map(get().terminals);
      terminals.delete(data.terminalId);
      dataCallbacks.delete(data.terminalId);
      awaitingSnapshot.delete(data.terminalId);
      let activeTerminalId = get().activeTerminalId;
      if (activeTerminalId === data.terminalId) {
        const firstRemaining = terminals.keys().next().value;
        activeTerminalId = firstRemaining ?? null;
      }
      set({ terminals, activeTerminalId });
    };

    _onError = (data: TerminalErrorEvent) => {
      toast.error(data.message);
      if (data.terminalId) {
        // Errors about an existing session — a failed reattach (renderer mounts
        // fire those routinely), input, resize, close. A pending create has no
        // terminalId yet, so none of these can be its answer: releasing the
        // guard here would reopen the double-create window under an in-flight
        // create. Only report the session as no longer reachable.
        const terminals = new Map(get().terminals);
        const session = terminals.get(data.terminalId);
        if (session) {
          terminals.set(data.terminalId, {
            ...session,
            status: 'disconnected',
          });
          set({ terminals });
        }
        return;
      }
      // No terminalId — the create never got far enough to have one, so this is
      // the pending create failing (access denied, project missing, spawn error,
      // max sessions). Release the guard so the button works again.
      clearPendingCreateTimer();
      set({ pendingCreate: false });
    };

    _onList = (data: TerminalListResponse) => {
      // Ignore responses for a different project (race condition guard)
      if (data.projectSlug !== get().currentProjectSlug) return;

      // Treat server response as authoritative — rebuild terminal map.
      // Answering this list means the server just bound each session's output to
      // our socket, so whatever the status was before (disconnected after a
      // resume) these are live again.
      const terminals = new Map<string, TerminalSession>();
      for (const t of data.terminals) {
        const existing = get().terminals.get(t.terminalId);
        terminals.set(t.terminalId, existing
          ? { ...existing, status: 'connected' }
          : { terminalId: t.terminalId, shell: t.shell, status: 'connected' });
      }
      let activeTerminalId = get().activeTerminalId;
      if (activeTerminalId && !terminals.has(activeTerminalId)) {
        activeTerminalId = terminals.keys().next().value ?? null;
      } else if (!activeTerminalId && terminals.size > 0) {
        activeTerminalId = terminals.keys().next().value ?? null;
      }
      set({ terminals, activeTerminalId });
    };

    // A reconnect hands the server a brand-new socket, but each PTY's output slot
    // still points at the dead one — output keeps flowing into the void and the
    // screen freezes with no sign that anything is wrong. terminal:list is what
    // re-binds it (and brings back what was produced meanwhile), so re-request on
    // every connect rather than only when a terminal view happens to mount.
    _onConnect = () => {
      const projectSlug = get().currentProjectSlug;
      if (projectSlug) get().listTerminals(projectSlug);
    };

    // Until that rebind lands the screen is frozen — don't keep claiming
    // "connected" while nothing can reach it. This also blocks input, so no
    // command can be executed unseen during the blind window.
    _onDisconnect = () => {
      resetFlowAcks();
      const terminals = new Map(get().terminals);
      let changed = false;
      for (const [terminalId, session] of terminals) {
        if (session.status === 'connected') {
          terminals.set(terminalId, { ...session, status: 'disconnected' });
          changed = true;
        }
      }
      if (changed) set({ terminals });
    };

    socket.on('terminal:list', _onList);
    socket.on('terminal:created', _onCreated);
    // Attached once per socket, never by the ref-counted cleanup (see onTerminalData).
    socket.off('terminal:data', onTerminalData);
    socket.on('terminal:data', onTerminalData);
    socket.on('terminal:exit', _onExit);
    socket.on('terminal:error', _onError);
    socket.on('connect', _onConnect);
    socket.on('disconnect', _onDisconnect);

    if (!socket.connected) {
      // The socket dropped while no terminal surface was listening, so the
      // disconnect above never ran: sessions still claim "connected" and would
      // take input that the socket buffers and replays on reconnect.
      _onDisconnect();
    }
  },

  cleanupTerminalListeners: (socket: TypedSocket) => {
    listenerRefCount = Math.max(0, listenerRefCount - 1);
    if (listenerRefCount === 0) {
      detachTerminalListeners(socket);
    }
  },

  subscribeTerminalAccess: () => {
    const socket = getSocket();
    const onAccess = (data: TerminalAccessInfo) => get().setTerminalAccess(data);
    socket.on('terminal:access', onAccess);
    // The server announces access on every connect; one that already happened was
    // announced before this handler existed, so ask again.
    if (socket.connected) socket.emit('terminal:access:request');
    return () => {
      socket.off('terminal:access', onAccess);
    };
  },

  // Data callback routing
  registerDataCallback: (terminalId: string, cb: DataCallback) => {
    if (!dataCallbacks.has(terminalId)) {
      dataCallbacks.set(terminalId, new Set());
    }
    dataCallbacks.get(terminalId)!.add(cb);

    // A renderer mounts blank, and everything it should be showing — the
    // scrollback, plus whatever was produced while no renderer or no socket was
    // around — lives in the server-side buffer. Ask for a snapshot through the
    // reattach path (re-binding the same socket there is a no-op) and mark this
    // callback as its recipient. When the project isn't known yet (first-ever
    // mount, before the surface's own list call), the list response's bind
    // replay answers instead — the mark is what routes it here.
    if (!awaitingSnapshot.has(terminalId)) {
      awaitingSnapshot.set(terminalId, new Set());
    }
    awaitingSnapshot.get(terminalId)!.add(cb);
    const { currentProjectSlug, terminals } = get();
    if (currentProjectSlug && terminals.has(terminalId)) {
      get().reattachTerminal(currentProjectSlug, terminalId);
    }

    // Return cleanup function
    return () => {
      const callbacks = dataCallbacks.get(terminalId);
      if (callbacks) {
        callbacks.delete(cb);
        if (callbacks.size === 0) {
          dataCallbacks.delete(terminalId);
        }
      }
      const awaiting = awaitingSnapshot.get(terminalId);
      if (awaiting) {
        awaiting.delete(cb);
        if (awaiting.size === 0) {
          awaitingSnapshot.delete(terminalId);
        }
      }
    };
  },
}));

// The actual detach work, shared by the ref-counted cleanup (last surface gone)
// and by setup (replace the previous handler set before installing a new one).
function detachTerminalListeners(socket: TypedSocket): void {
  if (_onList) {
    socket.off('terminal:list', _onList);
    _onList = null;
  }
  if (_onCreated) {
    socket.off('terminal:created', _onCreated);
    _onCreated = null;
  }
  if (_onExit) {
    socket.off('terminal:exit', _onExit);
    _onExit = null;
  }
  if (_onError) {
    socket.off('terminal:error', _onError);
    _onError = null;
  }
  if (_onConnect) {
    socket.off('connect', _onConnect);
    _onConnect = null;
  }
  if (_onDisconnect) {
    socket.off('disconnect', _onDisconnect);
    _onDisconnect = null;
  }
}
