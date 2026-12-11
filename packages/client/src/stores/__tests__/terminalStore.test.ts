/**
 * Terminal Store Tests
 * Story 17.2: Terminal Emulator Component - Task 7.2
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useTerminalStore } from '../terminalStore';

const mockSocket = {
  emit: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
  connected: true,
};

vi.mock('../../services/socket', () => ({
  getSocket: () => mockSocket,
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
  forceReconnect: vi.fn(),
  disconnectSocket: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
  },
}));

import { toast } from 'sonner';

describe('terminalStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset store state
    useTerminalStore.setState({
      terminals: new Map(),
      activeTerminalId: null,
      currentProjectSlug: null,
    });
  });

  afterEach(() => {
    // Drain the listener ref-count so tests stay independent (floors at zero,
    // so an extra cleanup is harmless for tests that never called setup).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().cleanupTerminalListeners(mockSocket as any);
  });

  // TC-TERM-S1: createTerminal emits socket event
  it('createTerminal emits terminal:create socket event', () => {
    useTerminalStore.getState().createTerminal('my-project');
    expect(mockSocket.emit).toHaveBeenCalledWith('terminal:create', {
      projectSlug: 'my-project',
    });
  });

  // RU-12.2 v2 verify20 #39: the shell starts at the size of the screen that shows it
  it('createTerminal sends the screen size with the create request', () => {
    useTerminalStore.setState({ pendingCreate: false });
    useTerminalStore.getState().createTerminal('my-project', { cols: 37, rows: 19 });
    expect(mockSocket.emit).toHaveBeenCalledWith('terminal:create', {
      projectSlug: 'my-project',
      cols: 37,
      rows: 19,
    });
  });

  // TC-TERM-S2: reattachTerminal emits socket event with terminalId
  it('reattachTerminal emits terminal:create with terminalId', () => {
    useTerminalStore.getState().reattachTerminal('my-project', 'term-123');
    expect(mockSocket.emit).toHaveBeenCalledWith('terminal:create', {
      projectSlug: 'my-project',
      terminalId: 'term-123',
    });
  });

  // TC-TERM-S3: terminal:created updates state
  it('terminal:created handler adds session to terminals map', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);

    // Find the terminal:created handler
    const onCreatedCall = mockSocket.on.mock.calls.find(
      (call) => call[0] === 'terminal:created'
    );
    expect(onCreatedCall).toBeDefined();
    const onCreated = onCreatedCall![1];

    // Simulate terminal:created event (for the project being shown)
    useTerminalStore.setState({ currentProjectSlug: 'my-project' });
    onCreated({ terminalId: 'term-1', shell: '/bin/bash', projectSlug: 'my-project' });

    const state = useTerminalStore.getState();
    expect(state.terminals.get('term-1')).toEqual({
      terminalId: 'term-1',
      shell: '/bin/bash',
      status: 'connected',
    });
    expect(state.activeTerminalId).toBe('term-1');
  });

  // TC-TERM-S4: terminal:exit removes session from map
  it('terminal:exit handler removes session and clears activeTerminalId', () => {
    // Pre-populate a session
    useTerminalStore.setState({
      terminals: new Map([
        ['term-1', { terminalId: 'term-1', shell: '/bin/bash', status: 'connected' }],
      ]),
      activeTerminalId: 'term-1',
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);

    const onExitCall = mockSocket.on.mock.calls.find(
      (call) => call[0] === 'terminal:exit'
    );
    const onExit = onExitCall![1];

    onExit({ terminalId: 'term-1', exitCode: 0 });

    expect(useTerminalStore.getState().terminals.size).toBe(0);
    expect(useTerminalStore.getState().activeTerminalId).toBeNull();
  });

  // TC-TERM-S5: terminal:error shows toast and updates status
  it('terminal:error handler calls toast.error and sets status to disconnected', () => {
    useTerminalStore.setState({
      terminals: new Map([
        ['term-1', { terminalId: 'term-1', shell: '/bin/bash', status: 'connected' }],
      ]),
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);

    const onErrorCall = mockSocket.on.mock.calls.find(
      (call) => call[0] === 'terminal:error'
    );
    const onError = onErrorCall![1];

    onError({ terminalId: 'term-1', code: 'PTY_SPAWN_ERROR', message: 'Failed to spawn' });

    expect(toast.error).toHaveBeenCalledWith('Failed to spawn');
    const session = useTerminalStore.getState().terminals.get('term-1');
    expect(session?.status).toBe('disconnected');
  });

  // TC-TERM-S6: terminal:error without terminalId only shows toast
  it('terminal:error without terminalId only shows toast', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);

    const onErrorCall = mockSocket.on.mock.calls.find(
      (call) => call[0] === 'terminal:error'
    );
    const onError = onErrorCall![1];

    onError({ code: 'MAX_SESSIONS_REACHED', message: 'Too many sessions' });

    expect(toast.error).toHaveBeenCalledWith('Too many sessions');
  });

  // TC-TERM-S7: closeTerminal removes from map and emits event
  it('closeTerminal removes session from map and emits terminal:close', () => {
    useTerminalStore.setState({
      terminals: new Map([
        ['term-1', { terminalId: 'term-1', shell: '/bin/bash', status: 'connected' }],
      ]),
      activeTerminalId: 'term-1',
    });

    useTerminalStore.getState().closeTerminal('term-1');

    expect(mockSocket.emit).toHaveBeenCalledWith('terminal:close', { terminalId: 'term-1' });
    expect(useTerminalStore.getState().terminals.has('term-1')).toBe(false);
    expect(useTerminalStore.getState().activeTerminalId).toBeNull();
  });

  // TC-TERM-S8: sendInput emits terminal:input
  it('sendInput emits terminal:input socket event', () => {
    useTerminalStore.getState().sendInput('term-1', 'ls\n');
    expect(mockSocket.emit).toHaveBeenCalledWith('terminal:input', {
      terminalId: 'term-1',
      data: 'ls\n',
    });
  });

  // TC-TERM-S9: resize emits terminal:resize
  it('resize emits terminal:resize socket event', () => {
    useTerminalStore.getState().resize('term-1', 120, 40);
    expect(mockSocket.emit).toHaveBeenCalledWith('terminal:resize', {
      terminalId: 'term-1',
      cols: 120,
      rows: 40,
    });
  });

  // TC-TERM-S10: registerDataCallback and terminal:data routing
  it('registerDataCallback routes terminal:data to registered callbacks', () => {
    const cb = vi.fn();
    const unregister = useTerminalStore.getState().registerDataCallback('term-1', cb);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);

    const onDataCall = mockSocket.on.mock.calls.find(
      (call) => call[0] === 'terminal:data'
    );
    const onData = onDataCall![1];

    onData({ terminalId: 'term-1', data: 'hello world' });
    expect(cb).toHaveBeenCalledWith('hello world', undefined, expect.any(Function));

    // Unregister and verify no more calls
    unregister();
    onData({ terminalId: 'term-1', data: 'bye' });
    expect(cb).toHaveBeenCalledTimes(1);
  });

  // TC-TERM-S12: setActiveTerminalId sets valid terminal ID
  it('setActiveTerminalId sets activeTerminalId when terminal exists', () => {
    useTerminalStore.setState({
      terminals: new Map([
        ['term-1', { terminalId: 'term-1', shell: '/bin/bash', status: 'connected' }],
        ['term-2', { terminalId: 'term-2', shell: '/bin/zsh', status: 'connected' }],
      ]),
      activeTerminalId: 'term-1',
    });

    useTerminalStore.getState().setActiveTerminalId('term-2');
    expect(useTerminalStore.getState().activeTerminalId).toBe('term-2');
  });

  // TC-TERM-S13: setActiveTerminalId ignores non-existent ID
  it('setActiveTerminalId ignores non-existent terminal ID', () => {
    useTerminalStore.setState({
      terminals: new Map([
        ['term-1', { terminalId: 'term-1', shell: '/bin/bash', status: 'connected' }],
      ]),
      activeTerminalId: 'term-1',
    });

    useTerminalStore.getState().setActiveTerminalId('term-999');
    expect(useTerminalStore.getState().activeTerminalId).toBe('term-1');
  });

  // TC-TERM-S14: closeTerminal auto-selects next terminal
  it('closeTerminal auto-selects first remaining terminal when active is closed', () => {
    useTerminalStore.setState({
      terminals: new Map([
        ['term-1', { terminalId: 'term-1', shell: '/bin/bash', status: 'connected' }],
        ['term-2', { terminalId: 'term-2', shell: '/bin/zsh', status: 'connected' }],
        ['term-3', { terminalId: 'term-3', shell: '/bin/bash', status: 'connected' }],
      ]),
      activeTerminalId: 'term-1',
    });

    useTerminalStore.getState().closeTerminal('term-1');
    expect(useTerminalStore.getState().activeTerminalId).toBe('term-2');
    expect(useTerminalStore.getState().terminals.has('term-1')).toBe(false);
  });

  // TC-TERM-S15: closeTerminal keeps activeTerminalId if non-active is closed
  it('closeTerminal keeps activeTerminalId when non-active terminal is closed', () => {
    useTerminalStore.setState({
      terminals: new Map([
        ['term-1', { terminalId: 'term-1', shell: '/bin/bash', status: 'connected' }],
        ['term-2', { terminalId: 'term-2', shell: '/bin/zsh', status: 'connected' }],
      ]),
      activeTerminalId: 'term-1',
    });

    useTerminalStore.getState().closeTerminal('term-2');
    expect(useTerminalStore.getState().activeTerminalId).toBe('term-1');
  });

  // TC-TERM-S16: clearTerminalsForProjectChange closes all on project switch
  it('clearTerminalsForProjectChange closes all terminals when project changes', () => {
    useTerminalStore.setState({
      terminals: new Map([
        ['term-1', { terminalId: 'term-1', shell: '/bin/bash', status: 'connected' }],
        ['term-2', { terminalId: 'term-2', shell: '/bin/zsh', status: 'connected' }],
      ]),
      activeTerminalId: 'term-1',
      currentProjectSlug: 'old-project',
    });

    useTerminalStore.getState().clearTerminalsForProjectChange('new-project');

    // Client state cleared only — server terminals persist per project
    expect(mockSocket.emit).not.toHaveBeenCalled();
    expect(useTerminalStore.getState().terminals.size).toBe(0);
    expect(useTerminalStore.getState().activeTerminalId).toBeNull();
    expect(useTerminalStore.getState().currentProjectSlug).toBe('new-project');
  });

  // TC-TERM-S17: clearTerminalsForProjectChange keeps terminals for same project
  it('clearTerminalsForProjectChange keeps terminals when same project', () => {
    useTerminalStore.setState({
      terminals: new Map([
        ['term-1', { terminalId: 'term-1', shell: '/bin/bash', status: 'connected' }],
      ]),
      activeTerminalId: 'term-1',
      currentProjectSlug: 'my-project',
    });

    useTerminalStore.getState().clearTerminalsForProjectChange('my-project');

    expect(mockSocket.emit).not.toHaveBeenCalled();
    expect(useTerminalStore.getState().terminals.size).toBe(1);
    expect(useTerminalStore.getState().currentProjectSlug).toBe('my-project');
  });

  // TC-TERM-S18: clearTerminalsForProjectChange sets slug on first call
  it('clearTerminalsForProjectChange sets slug when no previous project', () => {
    useTerminalStore.getState().clearTerminalsForProjectChange('first-project');
    expect(useTerminalStore.getState().currentProjectSlug).toBe('first-project');
  });

  // TC-TERM-S11: cleanupTerminalListeners removes socket handlers — all but the
  // output routing, which must keep acknowledging output (RU-12.2 v2 #24)
  it('cleanupTerminalListeners removes the surface socket event handlers', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);
    expect(mockSocket.on).toHaveBeenCalledTimes(7);

    // Clear mock counts from setup (which internally calls cleanup first)
    mockSocket.off.mockClear();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().cleanupTerminalListeners(mockSocket as any);
    expect(mockSocket.off).toHaveBeenCalledTimes(6);
    expect(mockSocket.off).toHaveBeenCalledWith('terminal:list', expect.any(Function));
    // Availability is the app-wide subscription's (RU-12.2 v2 verify16 #33)
    expect(mockSocket.off).not.toHaveBeenCalledWith('terminal:access', expect.any(Function));
    expect(mockSocket.off).toHaveBeenCalledWith('terminal:created', expect.any(Function));
    expect(mockSocket.off).not.toHaveBeenCalledWith('terminal:data', expect.any(Function));
    expect(mockSocket.off).toHaveBeenCalledWith('terminal:exit', expect.any(Function));
    expect(mockSocket.off).toHaveBeenCalledWith('terminal:error', expect.any(Function));
    expect(mockSocket.off).toHaveBeenCalledWith('connect', expect.any(Function));
    expect(mockSocket.off).toHaveBeenCalledWith('disconnect', expect.any(Function));
  });

  // RU-12.2 v2 verify16 #33: availability must reach the tab row and quick panel
  // without any terminal screen — the server announces it once per connect.
  it('terminal access is heard with no terminal screen mounted, and survives the last one leaving', () => {
    const unsubscribe = useTerminalStore.getState().subscribeTerminalAccess();
    expect(mockSocket.emit).toHaveBeenCalledWith('terminal:access:request');
    const onAccess = mockSocket.on.mock.calls.find((call) => call[0] === 'terminal:access')![1];

    onAccess({ enabled: false, allowed: false });
    expect(useTerminalStore.getState().terminalAccess).toEqual({ enabled: false, allowed: false });

    // A terminal screen comes and goes — the availability handler stays.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().cleanupTerminalListeners(mockSocket as any);
    expect(mockSocket.off).not.toHaveBeenCalledWith('terminal:access', onAccess);

    unsubscribe();
    expect(mockSocket.off).toHaveBeenCalledWith('terminal:access', onAccess);
    useTerminalStore.setState({ terminalAccess: null });
  });

  // --- ISSUE-121: terminal freeze after a mobile resume (socket reconnect) ---

  // TC-TERM-S19: listTerminals records the project so a reconnect knows where to look
  it('listTerminals records the project slug it asked about', () => {
    useTerminalStore.getState().listTerminals('my-project');

    expect(mockSocket.emit).toHaveBeenCalledWith('terminal:list', { projectSlug: 'my-project' });
    expect(useTerminalStore.getState().currentProjectSlug).toBe('my-project');
  });

  // TC-TERM-S20: reconnect re-lists — the server rebinds PTY output to the new socket
  it('re-emits terminal:list on socket connect (rebinds PTY output)', () => {
    useTerminalStore.setState({ currentProjectSlug: 'my-project' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);
    mockSocket.emit.mockClear();

    const onConnect = mockSocket.on.mock.calls.find((call) => call[0] === 'connect')![1];
    onConnect();

    expect(mockSocket.emit).toHaveBeenCalledWith('terminal:list', { projectSlug: 'my-project' });
  });

  // TC-TERM-S21: no project known yet → nothing to rebind, stay quiet
  it('does not re-list on connect when no project is known', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);
    mockSocket.emit.mockClear();

    const onConnect = mockSocket.on.mock.calls.find((call) => call[0] === 'connect')![1];
    onConnect();

    expect(mockSocket.emit).not.toHaveBeenCalled();
  });

  // TC-TERM-S22: the badge stops claiming "connected" while the screen is frozen
  it('marks sessions disconnected when the socket drops', () => {
    useTerminalStore.setState({
      terminals: new Map([
        ['term-1', { terminalId: 'term-1', shell: '/bin/bash', status: 'connected' }],
        ['term-2', { terminalId: 'term-2', shell: '/bin/zsh', status: 'exited', exitCode: 0 }],
      ]),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);

    const onDisconnect = mockSocket.on.mock.calls.find((call) => call[0] === 'disconnect')![1];
    onDisconnect();

    const terminals = useTerminalStore.getState().terminals;
    expect(terminals.get('term-1')?.status).toBe('disconnected');
    // Already-dead sessions keep their own story
    expect(terminals.get('term-2')?.status).toBe('exited');
  });

  // TC-TERM-S23: the list response is the rebind confirmation → live again
  it('terminal:list restores connected status after a reconnect', () => {
    useTerminalStore.setState({
      terminals: new Map([
        ['term-1', { terminalId: 'term-1', shell: '/bin/bash', status: 'disconnected' }],
      ]),
      currentProjectSlug: 'my-project',
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);

    const onList = mockSocket.on.mock.calls.find((call) => call[0] === 'terminal:list')![1];
    onList({ projectSlug: 'my-project', terminals: [{ terminalId: 'term-1', shell: '/bin/bash' }] });

    expect(useTerminalStore.getState().terminals.get('term-1')?.status).toBe('connected');
  });

  // TC-TERM-S24: a renderer mount pulls a fresh snapshot through the reattach path
  it('registerDataCallback requests a snapshot (reattach) when the session is known', () => {
    useTerminalStore.setState({
      terminals: new Map([
        ['term-1', { terminalId: 'term-1', shell: '/bin/bash', status: 'connected' }],
      ]),
      currentProjectSlug: 'my-project',
    });

    const cb = vi.fn();
    const unregister = useTerminalStore.getState().registerDataCallback('term-1', cb);

    expect(mockSocket.emit).toHaveBeenCalledWith('terminal:create', {
      projectSlug: 'my-project',
      terminalId: 'term-1',
    });
    unregister();
  });

  // TC-TERM-S25: the requested snapshot goes only to the requester — a renderer
  // that stayed live is not reset (losing scrollback/selection) by someone else's mount
  it('delivers a replay only to the callback awaiting it, not to live ones', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);
    const onData = mockSocket.on.mock.calls.find((call) => call[0] === 'terminal:data')![1];

    const liveCb = vi.fn();
    const un1 = useTerminalStore.getState().registerDataCallback('term-t', liveCb);
    // Consume liveCb's own snapshot request — it is a live renderer from here on
    onData({ terminalId: 'term-t', data: 'initial screen', replay: true });
    expect(liveCb).toHaveBeenCalledWith('initial screen', true, expect.any(Function));

    const mountingCb = vi.fn();
    const un2 = useTerminalStore.getState().registerDataCallback('term-t', mountingCb);
    onData({ terminalId: 'term-t', data: 'fresh snapshot', replay: true });

    expect(mountingCb).toHaveBeenCalledWith('fresh snapshot', true, expect.any(Function));
    expect(liveCb).not.toHaveBeenCalledWith('fresh snapshot', true, expect.any(Function));
    un1();
    un2();
  });

  // TC-TERM-S26: a rebind broadcast (nobody asked — reconnect) redraws every renderer
  it('broadcasts a replay to all callbacks when none is awaiting', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);
    const onData = mockSocket.on.mock.calls.find((call) => call[0] === 'terminal:data')![1];

    const cb1 = vi.fn();
    const cb2 = vi.fn();
    const un1 = useTerminalStore.getState().registerDataCallback('term-b', cb1);
    const un2 = useTerminalStore.getState().registerDataCallback('term-b', cb2);
    // First replay answers both mount requests and clears the awaiting marks
    onData({ terminalId: 'term-b', data: 'first', replay: true });

    // Reconnect-style broadcast: everyone is stale, everyone redraws
    onData({ terminalId: 'term-b', data: 'after reconnect', replay: true });
    expect(cb1).toHaveBeenCalledWith('after reconnect', true, expect.any(Function));
    expect(cb2).toHaveBeenCalledWith('after reconnect', true, expect.any(Function));
    un1();
    un2();
  });

  // TC-TERM-S27: replay for an unrendered terminal is dropped — the server buffer
  // stays the source of truth and the next mount requests a fresh one instead of
  // being handed a stale snapshot
  it('drops a replay when nothing renders the terminal', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);
    const onData = mockSocket.on.mock.calls.find((call) => call[0] === 'terminal:data')![1];

    onData({ terminalId: 'term-x', data: 'stale snapshot', replay: true });

    const cb = vi.fn();
    const unregister = useTerminalStore.getState().registerDataCallback('term-x', cb);
    expect(cb).not.toHaveBeenCalled();
    unregister();
  });

  // TC-TERM-S29: a reattach ack must not release the create guard or move selection
  it('reattach ack keeps pendingCreate and activeTerminalId untouched', () => {
    useTerminalStore.setState({
      terminals: new Map([
        ['term-active', { terminalId: 'term-active', shell: '/bin/bash', status: 'disconnected' }],
      ]),
      activeTerminalId: 'term-active',
      pendingCreate: true, // a real create is in flight
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);
    const onCreated = mockSocket.on.mock.calls.find((call) => call[0] === 'terminal:created')![1];

    onCreated({ terminalId: 'term-active', shell: '/bin/bash', reattached: true });

    const state = useTerminalStore.getState();
    expect(state.pendingCreate).toBe(true); // guard stays armed for the real create
    expect(state.activeTerminalId).toBe('term-active');
    expect(state.terminals.get('term-active')?.status).toBe('connected');
  });

  // TC-TERM-S31: a FAILED reattach must not release the create guard either
  // (mount-time reattach can fail with TERMINAL_NOT_FOUND on a stale session)
  it('reattach error keeps pendingCreate armed while a real create is in flight', () => {
    useTerminalStore.setState({
      terminals: new Map([
        ['term-stale', { terminalId: 'term-stale', shell: '/bin/bash', status: 'connected' }],
      ]),
      pendingCreate: true, // a real create is in flight
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);
    const onError = mockSocket.on.mock.calls.find((call) => call[0] === 'terminal:error')![1];

    onError({
      terminalId: 'term-stale',
      code: 'TERMINAL_NOT_FOUND',
      message: 'Terminal session not found',
    });

    const state = useTerminalStore.getState();
    expect(state.pendingCreate).toBe(true);
    expect(state.terminals.get('term-stale')?.status).toBe('disconnected');
  });

  // TC-TERM-S32: a real create failure (no terminalId — it never got one) still frees the button
  it('create error without terminalId releases pendingCreate', () => {
    useTerminalStore.setState({ pendingCreate: true });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);
    const onError = mockSocket.on.mock.calls.find((call) => call[0] === 'terminal:error')![1];

    onError({ code: 'MAX_SESSIONS_REACHED', message: 'Too many sessions' });

    expect(useTerminalStore.getState().pendingCreate).toBe(false);
  });

  // TC-TERM-S30: a stale reattach ack (session no longer tracked) is ignored
  it('reattach ack for an unknown terminal does not resurrect it', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);
    const onCreated = mockSocket.on.mock.calls.find((call) => call[0] === 'terminal:created')![1];

    onCreated({ terminalId: 'term-gone', shell: '/bin/bash', reattached: true });

    expect(useTerminalStore.getState().terminals.has('term-gone')).toBe(false);
  });

  // TC-TERM-S28: one surface unmounting must not deafen another that still lives
  // (handlers are module singletons shared by the terminal tab and the quick terminal)
  it('keeps listeners attached while another surface still uses them', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any); // surface A
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any); // surface B
    mockSocket.off.mockClear();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().cleanupTerminalListeners(mockSocket as any); // A unmounts
    expect(mockSocket.off).not.toHaveBeenCalled();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().cleanupTerminalListeners(mockSocket as any); // last surface
    expect(mockSocket.off).toHaveBeenCalledWith('terminal:exit', expect.any(Function));
    expect(mockSocket.off).toHaveBeenCalledWith('connect', expect.any(Function));
    expect(mockSocket.off).toHaveBeenCalledWith('disconnect', expect.any(Function));
  });

  // --- RU-12.2 v2 ---

  // #3: a create answered after the user moved to another project stays out of it
  it('drops a fresh-create ack that belongs to the previous project', () => {
    useTerminalStore.setState({
      terminals: new Map([
        ['term-b', { terminalId: 'term-b', shell: '/bin/bash', status: 'connected' }],
      ]),
      activeTerminalId: 'term-b',
      currentProjectSlug: 'project-b',
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);
    const onCreated = mockSocket.on.mock.calls.find((call) => call[0] === 'terminal:created')![1];

    onCreated({ terminalId: 'term-a', shell: '/bin/bash', projectSlug: 'project-a' });

    const state = useTerminalStore.getState();
    expect(state.terminals.has('term-a')).toBe(false);
    expect(state.activeTerminalId).toBe('term-b');
  });

  it('releases the create guard on a project change even with no terminals to clear', () => {
    useTerminalStore.setState({ currentProjectSlug: 'project-a', pendingCreate: true });

    useTerminalStore.getState().clearTerminalsForProjectChange('project-b');

    expect(useTerminalStore.getState().pendingCreate).toBe(false);
  });

  // #4: the quick terminal only lists — listing another project must drop the old terminals
  it('listTerminals for another project clears the previous project terminals right away', () => {
    useTerminalStore.setState({
      terminals: new Map([
        ['term-a', { terminalId: 'term-a', shell: '/bin/bash', status: 'connected' }],
      ]),
      activeTerminalId: 'term-a',
      currentProjectSlug: 'project-a',
    });

    useTerminalStore.getState().listTerminals('project-b');

    const state = useTerminalStore.getState();
    expect(state.terminals.size).toBe(0);
    expect(state.activeTerminalId).toBeNull();
    expect(state.currentProjectSlug).toBe('project-b');
  });

  // #17: listeners installed while the socket is down must show the sessions as disconnected
  it('marks sessions disconnected when listeners are installed on a dead socket', () => {
    useTerminalStore.setState({
      terminals: new Map([
        ['term-1', { terminalId: 'term-1', shell: '/bin/bash', status: 'connected' }],
      ]),
    });
    mockSocket.connected = false;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      useTerminalStore.getState().setupTerminalListeners(mockSocket as any);
    } finally {
      mockSocket.connected = true;
    }

    expect(useTerminalStore.getState().terminals.get('term-1')?.status).toBe('disconnected');
  });
});
