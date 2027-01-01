/**
 * Dashboard Store - Zustand store for cross-project dashboard status
 * [Source: Story 20.3 - Task 2]
 *
 * BS-47: the `dashboard` room is shared by several screens at once (the project
 * list, the Hami screens, the floating Hami button), and the server's join/leave
 * is not counted — so the room is joined on the first subscriber, left after the
 * last, and re-joined on every reconnect while anyone is subscribed.
 */

import { create } from 'zustand';
import type { DashboardProjectStatus, DashboardStatusChangeEvent, ProjectListChangeEvent, ProjectRelocatedEvent } from '@hammoc/shared';
import { getSocket } from '../services/socket';
import { dashboardApi } from '../services/api/dashboard';
import { useProjectStore } from './projectStore';
import type { ReadSource } from '../services/api/client';

/**
 * Story 66.4 (AC 3, SM decision 3): where the full status read stands — what a card not confirmed
 * says. `due`: its rows were marked unconfirmed and a read is coming (the list screen reads on
 * opening and on every reconnect) · `reading`: one is out · `done`: the last one answered ·
 * `failed`: the last one failed, or answered with a stored copy — no read comes by itself.
 */
export type DashboardReadState = 'due' | 'reading' | 'done' | 'failed';

interface DashboardState {
  projectStatuses: Map<string, DashboardProjectStatus>;
  /**
   * Rows known to be current: read by a full status response or a live change since the
   * project list last started listening. A row outside it was kept from an earlier visit
   * (live changes only reach a mounted list) or from before a reconnect, and may be stale.
   */
  confirmedSlugs: ReadonlySet<string>;
  isLoading: boolean;
  readState: DashboardReadState;
}

interface DashboardActions {
  fetchStatus: () => Promise<void>;
  /** Every row may be stale from here until a full response or its own live change confirms it. */
  markUnconfirmed: () => void;
  updateProjectStatus: (event: DashboardStatusChangeEvent) => void;
  removeProject: (projectSlug: string) => void;
  subscribe: () => void;
  unsubscribe: () => void;
  getProjectStatus: (projectSlug: string) => DashboardProjectStatus | undefined;
  getTotals: () => { totalSessions: number; activeSessions: number; terminals: number };
}

type DashboardStore = DashboardState & DashboardActions;

let roomSubscribers = 0;
const joinRoom = () => getSocket().emit('dashboard:subscribe');

// A full status response is a snapshot taken when the server read it. Live changes
// are numbered so a response keeps the rows changed after its request went out, and
// only the newest request's response is applied (RU-09.2.1 v2 #8, #9).
let liveChangeSeq = 0;
const rowChangedAt = new Map<string, number>();
let newestFetch = 0;

// SR-D v2 #23: a relocation changes the project set — the old slug's row (and each moved
// nested project's) leaves the totals now, and the set is re-read for the new slugs. A
// status change only ever adds or updates a row, so nothing else would drop them.
const onRelocated = (event: ProjectRelocatedEvent) => {
  const gone = [event.fromSlug, ...(event.nested ?? []).map((n) => n.fromSlug)];
  useDashboardStore.setState((state) => {
    const next = new Map(state.projectStatuses);
    for (const slug of gone) {
      next.delete(slug);
      rowChangedAt.delete(slug);
    }
    return { projectStatuses: next };
  });
  void useDashboardStore.getState().fetchStatus();
};

// RU-09.1.1 v2 #29: a project created or deleted on another screen (or by a tool) — a deleted
// one leaves the totals through removeProject (its mark keeps a late status change from
// bringing the row back), a created one is read with the whole set.
const onListChange = (event: ProjectListChangeEvent) => {
  const store = useDashboardStore.getState();
  if (event.change === 'deleted') store.removeProject(event.projectSlug);
  else void store.fetchStatus();
};

// RU-09.2.1 v2 #16: a project deleted here leaves the totals at once — no full status
// response follows a delete. Its slug stays marked so a status change the server read
// before the delete, arriving after it, does not bring the row back; the mark clears
// when the project set has the slug again (a full response, or the list after re-adding).
const removedSlugs = new Set<string>();

export const useDashboardStore = create<DashboardStore>((set, get) => ({
  projectStatuses: new Map(),
  confirmedSlugs: new Set(),
  isLoading: false,
  readState: 'due',

  fetchStatus: async () => {
    const fetchId = ++newestFetch;
    const since = liveChangeSeq;
    set({ isLoading: true, readState: 'reading' });
    // A failed read with no connection is still due: the reconnect reads again.
    const failed = () => set({ isLoading: false, readState: getSocket().connected ? 'failed' : 'due' });
    const heard: { source?: ReadSource } = {};
    try {
      const response = await dashboardApi.getStatus({ onSource: (source) => { heard.source = source; } });
      if (fetchId !== newestFetch) return;
      // Story 66.4: the service worker's stored copy confirms no card — the server was out of reach.
      if (heard.source?.origin === 'copy') {
        failed();
        return;
      }
      // The response is the project set: a row it lacks (a deleted project, a moved
      // project's old slug) goes — unless a live change touched it since the request.
      set((state) => {
        const next = new Map<string, DashboardProjectStatus>();
        for (const project of response.projects) {
          next.set(project.projectSlug, project);
          removedSlugs.delete(project.projectSlug);
        }
        for (const [slug, status] of state.projectStatuses) {
          if ((rowChangedAt.get(slug) ?? 0) > since) next.set(slug, status);
        }
        return { projectStatuses: next, confirmedSlugs: new Set(next.keys()), isLoading: false, readState: 'done' };
      });
    } catch {
      if (fetchId === newestFetch) failed();
    }
  },

  // A read out keeps going (its answer confirms the rows); otherwise one is due.
  markUnconfirmed: () => set((state) => ({ confirmedSlugs: new Set(), readState: state.readState === 'reading' ? 'reading' : 'due' })),

  updateProjectStatus: (event: DashboardStatusChangeEvent) => {
    if (removedSlugs.has(event.projectSlug)) {
      const listed = useProjectStore.getState().projects.some((p) => p.projectSlug === event.projectSlug);
      if (!listed) return;
      removedSlugs.delete(event.projectSlug);
    }
    const prevCount = get().projectStatuses.get(event.projectSlug)?.activeSessionCount ?? 0;
    rowChangedAt.set(event.projectSlug, ++liveChangeSeq);
    set((state) => {
      const updated = new Map(state.projectStatuses);
      updated.set(event.projectSlug, event.status);
      const confirmed = new Set(state.confirmedSlugs);
      confirmed.add(event.projectSlug);
      return { projectStatuses: updated, confirmedSlugs: confirmed };
    });
    // A change in the running-stream count is a conversation-turn boundary for the
    // project — refresh its card timestamp; a newly started stream also moves it to
    // the top of the project list. Other status changes (terminals) are not
    // conversation activity and don't touch the card.
    const nextCount = event.status.activeSessionCount;
    if (nextCount !== prevCount) {
      useProjectStore.getState().noteProjectActivity(event.projectSlug, nextCount > prevCount);
    }
  },

  removeProject: (projectSlug: string) => {
    removedSlugs.add(projectSlug);
    rowChangedAt.delete(projectSlug);
    set((state) => {
      const next = new Map(state.projectStatuses);
      next.delete(projectSlug);
      return { projectStatuses: next };
    });
    // A full status request already out may have read the project before the delete;
    // a newer one makes its answer the stale one, dropped on arrival.
    void get().fetchStatus();
  },

  subscribe: () => {
    roomSubscribers++;
    if (roomSubscribers > 1) return;
    const socket = getSocket();
    socket.on('connect', joinRoom);
    socket.on('project:relocated', onRelocated);
    socket.on('project:list-change', onListChange);
    if (socket.connected) joinRoom();
  },

  unsubscribe: () => {
    if (roomSubscribers === 0) return;
    roomSubscribers--;
    if (roomSubscribers > 0) return;
    const socket = getSocket();
    socket.off('connect', joinRoom);
    socket.off('project:relocated', onRelocated);
    socket.off('project:list-change', onListChange);
    socket.emit('dashboard:unsubscribe');
  },

  getProjectStatus: (projectSlug: string) => {
    return get().projectStatuses.get(projectSlug);
  },

  getTotals: () => {
    const { projectStatuses } = get();
    let totalSessions = 0;
    let activeSessions = 0;
    let terminals = 0;

    for (const status of projectStatuses.values()) {
      totalSessions += status.totalSessionCount;
      activeSessions += status.activeSessionCount;
      terminals += status.terminalCount;
    }

    return { totalSessions, activeSessions, terminals };
  },
}));
