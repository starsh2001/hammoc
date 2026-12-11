/**
 * Joins the harness external-change rooms (user + the project's) while the caller is
 * mounted, and joins again on every reconnect: the server keeps the rooms per socket,
 * so a new socket starts with none and `harness:external-change` would stop arriving
 * (RU-11.1.1 v2 #14). `onResync` runs after a reconnect — a change made while the
 * connection was down sent no event, so the caller re-reads what it shows.
 */

import { useEffect, useRef } from 'react';
import type { HarnessExternalChangeEvent } from '@hammoc/shared';
import { getSocket } from '../services/socket';

export function useHarnessSubscription(
  projectSlug: string,
  onEvent: (payload: HarnessExternalChangeEvent) => void,
  onResync: () => void,
): void {
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const onResyncRef = useRef(onResync);
  onResyncRef.current = onResync;

  useEffect(() => {
    const socket = getSocket();
    const subscribe = () => {
      socket.emit('harness:subscribe', { scope: 'user' });
      socket.emit('harness:subscribe', { scope: 'project', projectSlug });
    };
    // While disconnected an emit is buffered and flushed right before `connect` fires,
    // so joining here too would count two subscribers against one unsubscribe.
    if (socket.connected) subscribe();
    const onReconnect = () => {
      subscribe();
      onResyncRef.current();
    };
    const handler = (payload: HarnessExternalChangeEvent) => onEventRef.current(payload);
    socket.on('harness:external-change', handler);
    socket.on('connect', onReconnect);
    return () => {
      socket.off('harness:external-change', handler);
      socket.off('connect', onReconnect);
      socket.emit('harness:unsubscribe', { scope: 'user' });
      socket.emit('harness:unsubscribe', { scope: 'project', projectSlug });
    };
  }, [projectSlug]);
}
