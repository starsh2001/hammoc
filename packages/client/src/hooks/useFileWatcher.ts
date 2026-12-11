/**
 * useFileWatcher - Ask the server to watch the file open in the editor and
 * forward its file:external-change events to fileStore.
 *
 * The server watches a file only while an editor has it open: `file:watch` on
 * open, `file:unwatch` on close or switch, and `file:watch` again after a
 * reconnect, because a new socket starts with no rooms.
 */

import { useEffect } from 'react';
import { getSocket } from '../services/socket';
import { useFileStore } from '../stores/fileStore';

export function useFileWatcher(): void {
  const projectSlug = useFileStore((s) => s.openFile?.projectSlug);
  const path = useFileStore((s) => s.openFile?.path);

  useEffect(() => {
    const socket = getSocket();

    const handler = (data: {
      projectSlug: string;
      path: string;
      type: 'modified' | 'deleted';
      mtime?: string;
    }) => {
      useFileStore.getState().notifyExternalChange(
        data.projectSlug,
        data.path,
        data.type,
        data.mtime,
      );
    };

    socket.on('file:external-change', handler);
    return () => {
      socket.off('file:external-change', handler);
    };
  }, []);

  useEffect(() => {
    if (!projectSlug || !path) return;
    const socket = getSocket();
    const watch = () => {
      socket.emit('file:watch', { projectSlug, path });
    };
    watch();
    socket.on('connect', watch);
    return () => {
      socket.off('connect', watch);
      socket.emit('file:unwatch', { projectSlug, path });
    };
  }, [projectSlug, path]);
}
