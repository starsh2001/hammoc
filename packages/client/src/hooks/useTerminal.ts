/**
 * useTerminal Hook - Page-level PTY session lifecycle management
 * Story 17.2: Terminal Emulator Component
 *
 * Manages create/close lifecycle for PTY sessions.
 * Data binding (sendInput, resize, registerDataCallback) is handled
 * directly by TerminalEmulator via terminalStore.
 */

import { useEffect, useCallback } from 'react';
import { useTerminalStore } from '../stores/terminalStore';
import type { TerminalSession } from '../stores/terminalStore';
import type { TerminalAccessInfo } from '@hammoc/shared';
import { getSocket } from '../services/socket';

export interface UseTerminalReturn {
  terminalId: string | null;
  isConnected: boolean;
  shell: string | null;
  status: 'connecting' | 'connected' | 'disconnected' | 'exited' | null;
  terminals: Map<string, TerminalSession>;
  terminalAccess: TerminalAccessInfo | null;
  /** `size`: the screen the new shell will be shown in (see measureTerminalSize). */
  create: (size?: { cols: number; rows: number }) => void;
  close: () => void;
  closeById: (terminalId: string) => void;
  switchTerminal: (terminalId: string) => void;
  listTerminals: () => void;
}

const NO_TERMINALS: Map<string, TerminalSession> = new Map();

export function useTerminal(projectSlug: string): UseTerminalReturn {
  // The store is app-wide and moves to another project only when a terminal screen's
  // effect asks for that project's list — after the screen's first render. Until then
  // it still holds the previous project's terminals; a screen showing them would build
  // and at once dispose an emulator, and send a reattach to the previous project's
  // shell (RU-12.2 v2 verify16 #34). A screen shows the store's terminals only when
  // they are its own project's.
  const ownsStore = useTerminalStore((s) => s.currentProjectSlug === projectSlug);
  const storeActiveTerminalId = useTerminalStore((s) => s.activeTerminalId);
  const storeTerminals = useTerminalStore((s) => s.terminals);
  const activeTerminalId = ownsStore ? storeActiveTerminalId : null;
  const terminals = ownsStore ? storeTerminals : NO_TERMINALS;
  const terminalAccess = useTerminalStore((s) => s.terminalAccess);
  const setupTerminalListeners = useTerminalStore((s) => s.setupTerminalListeners);
  const cleanupTerminalListeners = useTerminalStore((s) => s.cleanupTerminalListeners);
  const createTerminal = useTerminalStore((s) => s.createTerminal);
  const closeTerminal = useTerminalStore((s) => s.closeTerminal);
  const setActiveTerminalId = useTerminalStore((s) => s.setActiveTerminalId);
  const listTerminalsAction = useTerminalStore((s) => s.listTerminals);

  const session = activeTerminalId ? terminals.get(activeTerminalId) ?? null : null;

  // Setup/cleanup socket listeners
  useEffect(() => {
    const socket = getSocket();
    setupTerminalListeners(socket);
    return () => {
      cleanupTerminalListeners(socket);
    };
  }, [setupTerminalListeners, cleanupTerminalListeners]);

  const create = useCallback((size?: { cols: number; rows: number }) => {
    createTerminal(projectSlug, size);
  }, [createTerminal, projectSlug]);

  const close = useCallback(() => {
    if (activeTerminalId) {
      closeTerminal(activeTerminalId);
    }
  }, [closeTerminal, activeTerminalId]);

  const closeById = useCallback(
    (terminalId: string) => {
      closeTerminal(terminalId);
    },
    [closeTerminal]
  );

  const switchTerminal = useCallback(
    (terminalId: string) => {
      setActiveTerminalId(terminalId);
    },
    [setActiveTerminalId]
  );

  const listTerminals = useCallback(() => {
    listTerminalsAction(projectSlug);
  }, [listTerminalsAction, projectSlug]);

  return {
    terminalId: activeTerminalId,
    isConnected: session?.status === 'connected',
    shell: session?.shell ?? null,
    status: session?.status ?? null,
    terminals,
    terminalAccess,
    create,
    close,
    closeById,
    switchTerminal,
    listTerminals,
  };
}
