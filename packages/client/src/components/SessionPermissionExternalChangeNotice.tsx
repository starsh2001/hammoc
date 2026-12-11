/**
 * SessionPermissionExternalChangeNotice — Story 62.2: the conversation's remembered
 * permission mode was edited outside Hammoc (`.hammoc/session-permissions.json`).
 *
 * With "remember each session's permission mode" on, re-entering a conversation restores its
 * remembered mode. A hand edit of that memory is not restored until a person accepts it here,
 * next to the conversation's permission picker; until then the accepted mode is the one that
 * comes back. Shown when the conversation opens (later-open) and when the file changes while
 * it is open (project harness feed). Accept also switches the open conversation to the mode.
 * The answer carries the mode shown; when the file changed again since, the server refuses
 * (409) and the notice is re-read. A response for a conversation no longer open is dropped.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  resolveSessionPermissionMemory,
  type ExternalSettingChange,
  type HarnessExternalChangeEvent,
  type PermissionMode,
} from '@hammoc/shared';
import { ApiError } from '../services/api/client';
import { projectsApi } from '../services/api/projects';
import { getSocket } from '../services/socket';
import { usePreferencesStore } from '../stores/preferencesStore';
import { EXTERNAL_CHANGE_STALE } from '../hooks/useProjectSettingsExternalChange';
import { ExternalChangeNotice, GuardedRecordUnreadableNotice, formatExternalValue } from './settings/ExternalChangeNotice';

/** The discriminated watcher path the server emits for the permission memory file. */
export const SESSION_PERMISSIONS_EXTERNAL_PATH = '../.hammoc/session-permissions.json';

interface SessionPermissionExternalChangeNoticeProps {
  projectSlug?: string;
  sessionId?: string;
  /** The accepted mode now applies to the open conversation. */
  onAccepted: (mode: PermissionMode) => void;
}

export function SessionPermissionExternalChangeNotice({ projectSlug, sessionId, onAccepted }: SessionPermissionExternalChangeNoticeProps) {
  const { t } = useTranslation('settings');
  const memoryOn = usePreferencesStore((s) => resolveSessionPermissionMemory(s.preferences));
  const [pending, setPending] = useState<ExternalSettingChange<PermissionMode> | null>(null);
  // RU-09.1.1 v2 #7: the record of the accepted modes cannot be read — the mode is narrowed.
  const [recordUnreadable, setRecordUnreadable] = useState(false);
  const [recordHeldByMove, setRecordHeldByMove] = useState(false);
  const [busy, setBusy] = useState(false);
  const active = Boolean(projectSlug && sessionId && memoryOn);
  // The conversation this notice shows now — a response for another one is dropped.
  const shownKey = `${projectSlug ?? ''}/${sessionId ?? ''}`;
  const shownKeyRef = useRef(shownKey);
  shownKeyRef.current = shownKey;

  // A conversation switch clears the previous conversation's notice right away.
  useEffect(() => {
    setPending(null);
    setRecordUnreadable(false);
  }, [shownKey]);

  const refresh = useCallback(() => {
    if (!active || !projectSlug || !sessionId) {
      setPending(null);
      setRecordUnreadable(false);
      return;
    }
    const requestKey = shownKey;
    projectsApi.getSessionPermissionExternalChange(projectSlug, sessionId)
      .then((res) => {
        if (shownKeyRef.current !== requestKey) return;
        setPending(res.pending);
        setRecordUnreadable(res.recordUnreadable === true);
        setRecordHeldByMove(res.recordHeldByMove === true);
      })
      .catch(() => { /* the next open shows it */ });
  }, [active, projectSlug, sessionId, shownKey]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    if (!active || !projectSlug) return;
    const socket = getSocket();
    const subscribe = () => socket.emit('harness:subscribe', { scope: 'project', projectSlug });
    // While disconnected an emit is buffered and flushed right before `connect` fires,
    // so joining here too would count two subscribers against one unsubscribe.
    if (socket.connected) subscribe();
    // A new socket starts with no harness watch on the server — join again, and
    // re-read in case the file changed while the connection was down.
    const onReconnect = () => {
      subscribe();
      refresh();
    };
    const handler = (payload: HarnessExternalChangeEvent) => {
      if (payload.projectSlug === projectSlug && payload.path === SESSION_PERMISSIONS_EXTERNAL_PATH) refresh();
    };
    socket.on('harness:external-change', handler);
    socket.on('connect', onReconnect);
    return () => {
      socket.off('harness:external-change', handler);
      socket.off('connect', onReconnect);
      socket.emit('harness:unsubscribe', { scope: 'project', projectSlug });
    };
  }, [active, projectSlug, refresh]);

  const resolve = useCallback(async (action: 'accept' | 'discard') => {
    if (!projectSlug || !sessionId || !pending) return;
    const requestKey = shownKey;
    setBusy(true);
    try {
      const res = await projectsApi.resolveSessionPermissionExternalChange(projectSlug, sessionId, action, pending.value);
      // Answered for a conversation that is no longer open: its mode is not this one's.
      if (shownKeyRef.current !== requestKey) return;
      setPending(res.pending);
      if (action === 'accept' && res.mode) onAccepted(res.mode);
      toast.success(t(action === 'accept' ? 'externalChange.accepted' : 'externalChange.discarded'));
    } catch (err) {
      if (err instanceof ApiError && err.code === EXTERNAL_CHANGE_STALE) {
        toast.error(t('externalChange.stale'));
        refresh();
      } else {
        toast.error(t('externalChange.failed'));
      }
    } finally {
      setBusy(false);
    }
  }, [projectSlug, sessionId, pending, shownKey, onAccepted, refresh, t]);

  if (!active || (!pending && !recordUnreadable)) return null;

  return (
    <div className="px-3 sm:px-4 pb-2">
      <div className="max-w-4xl mx-auto">
        {recordUnreadable && <GuardedRecordUnreadableNotice testId="session-permission-guarded-unreadable" heldByMove={recordHeldByMove} />}
        {pending && (
          <ExternalChangeNotice
            lines={[{ label: t('externalChange.field.sessionPermission'), value: formatExternalValue(pending.value, t, 'permissionMode') }]}
            busy={busy}
            onAccept={() => void resolve('accept')}
            onDiscard={() => void resolve('discard')}
            testId="session-permission-external-change"
          />
        )}
      </div>
    </div>
  );
}
