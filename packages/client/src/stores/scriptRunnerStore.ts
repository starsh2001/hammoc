/**
 * Script-runner hub store (Story 54.3) — the project's instance list (with
 * restore failures and the isolation readout), the open instance detail and
 * the saved-script library. Each fetch carries a sequence id so a superseded
 * response (project switch, a newer refetch) never lands (boardStore idiom).
 */

import { create } from 'zustand';
import type { SetStateAction } from 'react';
import type { RunnerInstanceDetail, RunnerInstanceListResponse, RunnerScriptEntry } from '@hammoc/shared';
import { ApiError } from '../services/api/client';
import { scriptRunnerApi } from '../services/api/scriptRunner';
import i18n from '../i18n';

export interface RunnerLoadError {
  status?: number;
  message: string;
}

/** The launch panel's ad-hoc draft, kept in the STORE (RU-15 2nd pass #1):
 * page-local state died with the hub page — most visibly on the run-success
 * navigation to the instance detail, wiping the source the user was
 * iterating on. Cleared with the rest of the state on a project switch. */
export interface RunnerAdHocDraft {
  source: string;
  argsText: string;
  saveName: string;
}

const emptyAdHocDraft: RunnerAdHocDraft = { source: '', argsText: '', saveName: '' };

function toLoadError(err: unknown): RunnerLoadError {
  if (err instanceof ApiError) return { status: err.status, message: err.message };
  return { message: i18n.t('common:runnerHub.loadError') };
}

interface ScriptRunnerState {
  projectSlug: string | null;
  list: RunnerInstanceListResponse | null;
  listError: RunnerLoadError | null;
  detailId: string | null;
  detail: RunnerInstanceDetail | null;
  detailError: RunnerLoadError | null;
  /** A refetch failed but the last good detail is being kept (RU-15 #2) —
   * the page shows this as a stale-data banner; cleared on the next success. */
  detailRefreshError: RunnerLoadError | null;
  scripts: RunnerScriptEntry[] | null;
  scriptsError: RunnerLoadError | null;
  adHocDraft: RunnerAdHocDraft;

  fetchList: (projectSlug: string) => Promise<void>;
  /** Refresh only the rows' latest log line (on a progress event). */
  fetchLastLogs: (projectSlug: string) => Promise<void>;
  fetchDetail: (projectSlug: string, instanceId: string) => Promise<void>;
  fetchScripts: (projectSlug: string) => Promise<void>;
  setAdHocDraft: (action: SetStateAction<RunnerAdHocDraft>) => void;
  /** Forget the open detail (leaving the detail page). */
  clearDetail: () => void;
  reset: () => void;
}

let listSeq = 0;
/** Bumped when a list answer LANDS — a poll that started while the list
 * fetch was in flight is older than that answer. */
let listLanded = 0;
/** A log read in flight — a request made while one is pending is not
 * stacked: it is remembered and asked once more after the pending one
 * answers, so a progress event that arrives mid-read is never lost. */
let lastLogsInFlight: { projectSlug: string; token: number; again: boolean } | null = null;
let lastLogsToken = 0;
/** Counts log reads ASKED for (coalesced ones too) — a list fetch compares it
 * across its round trip to tell whether a log read raced it (RU-15.2 v2 #9). */
let lastLogsAsked = 0;
/** A poll that has not answered by then is abandoned, so a hung request can
 * never hold the per-project lock for good. */
export const LAST_LOGS_TIMEOUT_MS = 15_000;
let detailSeq = 0;
/** The detail read in flight — a refetch of the SAME detail asked while it is
 * pending is not stacked but asked once more after it answers (the
 * fetchLastLogs idiom, RU-15.2 v2 #1): progress events arrive per instance
 * AND per ancestor, and stacking them with "only the newest answer lands"
 * dropped every answer while events came faster than responses. */
let detailInFlight: { key: string; seq: number; again: boolean } | null = null;
/** A detail read that has not answered by then is abandoned, so a hung
 * request can never hold the coalescing lock for good. */
export const DETAIL_TIMEOUT_MS = 15_000;
let scriptsSeq = 0;

const initial = {
  projectSlug: null,
  list: null,
  listError: null,
  detailId: null,
  detail: null,
  detailError: null,
  detailRefreshError: null,
  scripts: null,
  scriptsError: null,
  adHocDraft: emptyAdHocDraft,
};

export const useScriptRunnerStore = create<ScriptRunnerState>((set, get) => ({
  ...initial,

  fetchList: async (projectSlug) => {
    const seq = ++listSeq;
    if (get().projectSlug !== projectSlug) {
      set({ ...initial, projectSlug });
      // A poll of the previous project still hanging must not block this
      // project's polls; its answer is dropped by the sequence checks.
      lastLogsInFlight = null;
      // Nor may the previous project's detail or script reads land here.
      detailSeq++;
      scriptsSeq++;
    }
    const logsAsked = lastLogsAsked;
    try {
      const list = await scriptRunnerApi.listInstances(projectSlug);
      if (seq !== listSeq) return;
      listLanded++;
      set({ list, listError: null });
      // A log read asked during this round trip was either overwritten by
      // this answer or will be dropped as older than it — neither request
      // order tells which side saw the newer line (RU-15.2 v2 #9). A read
      // asked from now on is newer than both, so ask one.
      if (logsAsked !== lastLogsAsked) void get().fetchLastLogs(projectSlug);
    } catch (err) {
      if (seq !== listSeq) return;
      const listError = toLoadError(err);
      // A 404 means the project itself cannot be resolved (RU-15.2 v2 #31) —
      // the kept rows belong to a project that is gone, not to a list a retry
      // will heal, so drop them like a gone detail. Any other failure keeps
      // the last good list (v2 #10) and is retried by the hub hook.
      set(listError.status === 404 ? { list: null, listError } : { listError });
    }
  },

  fetchLastLogs: async (projectSlug) => {
    // Per project: a request of the previous project still hanging must not
    // block the new project's polls.
    lastLogsAsked++;
    if (lastLogsInFlight?.projectSlug === projectSlug) {
      lastLogsInFlight.again = true;
      return;
    }
    const token = ++lastLogsToken;
    lastLogsInFlight = { projectSlug, token, again: false };
    const seq = listSeq;
    const landed = listLanded;
    const abort = new AbortController();
    const deadline = setTimeout(() => abort.abort(), LAST_LOGS_TIMEOUT_MS);
    try {
      const { lastLogs } = await scriptRunnerApi.lastLogs(projectSlug, { signal: abort.signal });
      // Only the LATEST request's answer lands: a list fetch that started
      // meanwhile carries fresher rows, and a request superseded by a project
      // round trip (A → B → A) is older than the one now in flight.
      const list = get().list;
      if (seq !== listSeq || landed !== listLanded || lastLogsInFlight?.token !== token || get().projectSlug !== projectSlug || !list) return;
      let changed = false;
      const instances = list.instances.map((row) => {
        const lastLog = lastLogs[row.instanceId];
        if (lastLog === row.lastLog) return row;
        changed = true;
        // Absent on the server (a resume dropped the lines) = absent here too.
        if (lastLog === undefined) {
          const { lastLog: _dropped, ...rest } = row;
          return rest;
        }
        return { ...row, lastLog };
      });
      if (changed) set({ list: { ...list, instances } });
    } catch {
      // A missed read is harmless — the next progress event, or the next list fetch, catches up.
    } finally {
      clearTimeout(deadline);
      if (lastLogsInFlight?.token === token) {
        const again = lastLogsInFlight.again;
        lastLogsInFlight = null;
        if (again && get().projectSlug === projectSlug) void get().fetchLastLogs(projectSlug);
      }
    }
  },

  fetchDetail: async (projectSlug, instanceId) => {
    const key = `${projectSlug}\n${instanceId}`;
    if (detailInFlight?.key === key && detailInFlight.seq === detailSeq) {
      detailInFlight.again = true;
      return;
    }
    const seq = ++detailSeq;
    if (get().detailId !== instanceId) set({ detailId: instanceId, detail: null, detailError: null, detailRefreshError: null });
    const flight = { key, seq, again: false };
    detailInFlight = flight;
    const abort = new AbortController();
    const deadline = setTimeout(() => abort.abort(), DETAIL_TIMEOUT_MS);
    try {
      const detail = await scriptRunnerApi.getInstance(projectSlug, instanceId, { signal: abort.signal });
      if (seq !== detailSeq) return;
      set({ detail, detailError: null, detailRefreshError: null });
    } catch (err) {
      if (seq !== detailSeq) return;
      const detailError = toLoadError(err);
      // A transient REFETCH failure must not tear down a detail the user is
      // looking at — or editing under (RU-15 #2): clearing it unmounted the
      // page body (edit buffers with it) and stopped the live poll, which
      // only the next state broadcast would restart. Keep the last good
      // detail unless the instance is actually gone (404) or nothing was
      // loaded yet; the poll / next broadcast retries. The kept detail is
      // flagged stale so a PERSISTENT failure is never silently presented
      // as live data (2nd pass #4).
      if (detailError.status !== 404 && get().detail !== null && get().detailId === instanceId) {
        set({ detailRefreshError: detailError });
        return;
      }
      set({ detail: null, detailError, detailRefreshError: null });
    } finally {
      clearTimeout(deadline);
      if (detailInFlight === flight) {
        detailInFlight = null;
        if (flight.again && seq === detailSeq) void get().fetchDetail(projectSlug, instanceId);
      }
    }
  },

  fetchScripts: async (projectSlug) => {
    // The library belongs to the project the store holds (RU-15.2 v2 #2): a
    // late caller of another project neither lands nor supersedes its read.
    // (The hub's mount effect switches the project before asking for it.)
    if (get().projectSlug !== projectSlug) return;
    const seq = ++scriptsSeq;
    try {
      const { scripts } = await scriptRunnerApi.listScripts(projectSlug);
      if (seq !== scriptsSeq || get().projectSlug !== projectSlug) return;
      set({ scripts, scriptsError: null });
    } catch (err) {
      if (seq !== scriptsSeq || get().projectSlug !== projectSlug) return;
      set({ scriptsError: toLoadError(err) });
    }
  },

  setAdHocDraft: (action) => {
    set((state) => ({ adHocDraft: typeof action === 'function' ? action(state.adHocDraft) : action }));
  },

  clearDetail: () => {
    detailSeq++;
    set({ detailId: null, detail: null, detailError: null, detailRefreshError: null });
  },

  reset: () => {
    listSeq++;
    lastLogsInFlight = null;
    detailSeq++;
    scriptsSeq++;
    set({ ...initial });
  },
}));
