/**
 * Story 62.2: the "changed outside Hammoc" notice for a project's protected settings fields.
 *
 * - Later-open: the settings response carries `externalChanges` (the fields the file holds
 *   differently from the accepted values); the caller's `settings` drives the notice.
 * - While open: the project harness feed reports `'../.hammoc/settings.json'` when the file
 *   changes; the settings are re-read so the notice appears without reopening.
 * - accept / discard go to the one route that answers for a person, for the fields THIS
 *   screen shows (`keys`), with the values it showed: when the file changed again since, the
 *   server refuses (409 EXTERNAL_CHANGE_STALE) and the notice is re-read to show the new
 *   value. The answer's settings view is handed back to the caller.
 * - A response that arrives after the screen moved to another project is dropped.
 * - One instance per screen watches (`watch`): a screen with two notices over the same
 *   settings (Hami settings — fallback & permission / tool bundles, Story 61.2 AC 14) has
 *   the other only answer, so a file change or a reconnect reads the settings once and
 *   both notices follow it (Story 66.1).
 */

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import type {
  HarnessExternalChangeEvent,
  ProjectSettingsApiResponse,
  ProtectedProjectSettingsKey,
} from '@hammoc/shared';
import { ApiError } from '../services/api/client';
import { projectsApi } from '../services/api/projects';
import { getSocket } from '../services/socket';

/** The discriminated watcher path the server emits for the project settings file. */
export const PROJECT_SETTINGS_EXTERNAL_PATH = '../.hammoc/settings.json';

/** The server refused an answer because the waiting value is no longer the one shown. */
export const EXTERNAL_CHANGE_STALE = 'EXTERNAL_CHANGE_STALE';

export interface ProjectSettingsExternalChangeState {
  /** The fields of `keys` that wait for a person, in `keys` order. */
  pendingKeys: ProtectedProjectSettingsKey[];
  busy: boolean;
  accept: () => Promise<void>;
  discard: () => Promise<void>;
}

export function useProjectSettingsExternalChange(
  projectSlug: string | undefined,
  settings: ProjectSettingsApiResponse | null,
  /** `refresh` = re-read after a file change (accepted values unchanged); `answer` = after accept / discard. */
  onSettings: (next: ProjectSettingsApiResponse, reason: 'refresh' | 'answer') => void,
  keys: readonly ProtectedProjectSettingsKey[],
  /** Join the harness feed and re-read on a file change or reconnect (false: answer only). */
  watch = true,
): ProjectSettingsExternalChangeState {
  const { t } = useTranslation('settings');
  const [busy, setBusy] = useState(false);
  const onSettingsRef = useRef(onSettings);
  onSettingsRef.current = onSettings;
  const projectSlugRef = useRef(projectSlug);
  projectSlugRef.current = projectSlug;

  /** Hand `next` to the caller only while the screen still shows the project it was asked for. */
  const deliver = (requestSlug: string, next: ProjectSettingsApiResponse, reason: 'refresh' | 'answer') => {
    if (projectSlugRef.current === requestSlug) onSettingsRef.current(next, reason);
  };

  const refresh = (requestSlug: string) => {
    projectsApi.getSettings(requestSlug)
      .then((next) => deliver(requestSlug, next, 'refresh'))
      .catch(() => { /* the next open shows it */ });
  };

  useEffect(() => {
    if (!projectSlug || !watch) return;
    const socket = getSocket();
    const subscribe = () => socket.emit('harness:subscribe', { scope: 'project', projectSlug });
    // While disconnected an emit is buffered and flushed right before `connect` fires,
    // so joining here too would count two subscribers against one unsubscribe.
    if (socket.connected) subscribe();
    // A new socket starts with no harness watch on the server — join again, and
    // re-read in case the file changed while the connection was down.
    const onReconnect = () => {
      subscribe();
      refresh(projectSlug);
    };
    const handler = (payload: HarnessExternalChangeEvent) => {
      if (payload.projectSlug !== projectSlug || payload.path !== PROJECT_SETTINGS_EXTERNAL_PATH) return;
      refresh(projectSlug);
    };
    socket.on('harness:external-change', handler);
    socket.on('connect', onReconnect);
    return () => {
      socket.off('harness:external-change', handler);
      socket.off('connect', onReconnect);
      socket.emit('harness:unsubscribe', { scope: 'project', projectSlug });
    };
    // `refresh` reads only refs and its argument, so it is not a dependency.
  }, [projectSlug, watch]);

  const pendingKeys = keys.filter((k) => settings?.externalChanges?.[k] !== undefined);

  const resolve = async (action: 'accept' | 'discard') => {
    if (!projectSlug || pendingKeys.length === 0) return;
    const requestSlug = projectSlug;
    const expected: Partial<Record<ProtectedProjectSettingsKey, unknown>> = {};
    for (const k of pendingKeys) expected[k] = settings?.externalChanges?.[k]?.value ?? null;
    setBusy(true);
    try {
      const next = await projectsApi.resolveSettingsExternalChange(requestSlug, { action, keys: pendingKeys, expected });
      deliver(requestSlug, next, 'answer');
      toast.success(t(action === 'accept' ? 'externalChange.accepted' : 'externalChange.discarded'));
    } catch (err) {
      // Nothing was applied, so there is nothing to roll back — the notice stays.
      if (err instanceof ApiError && err.code === EXTERNAL_CHANGE_STALE) {
        toast.error(t('externalChange.stale'));
        refresh(requestSlug);
      } else {
        toast.error(t('externalChange.failed'));
      }
    } finally {
      setBusy(false);
    }
  };

  return {
    pendingKeys,
    busy,
    accept: () => resolve('accept'),
    discard: () => resolve('discard'),
  };
}
