/**
 * Story BS-27: Harness output style store.
 *
 * Holds the output style list (cards + the three settings files' values +
 * the engine-reported style) for the "Harness Workbench → Output styles"
 * panel. Mirrors the plugin store: stale-while-revalidate `load`, optimistic
 * apply with revert, STALE_WRITE → reload + notice, and an external-change
 * filter that refetches when a tracked file changes.
 */

import { create } from 'zustand';
import {
  HARNESS_OUTPUT_STYLE_DEFAULT,
  type HarnessExternalChangeEvent,
  type HarnessOutputStyleListResponse,
  type HarnessOutputStyleTarget,
} from '@hammoc/shared';
import { ApiError } from '../services/api/client';
import { applyOutputStyle, listOutputStyles } from '../services/api/harnessOutputStylesApi';

export type OutputStyleApplyResult =
  | { ok: true }
  | { ok: false; code: string; details?: unknown };

interface HarnessOutputStyleStoreState {
  data: HarnessOutputStyleListResponse | null;
  lastProjectSlug?: string;
  isLoading: boolean;
  error?: { code: string; message: string };
  /** Settings file the panel's Apply / Clear writes to. CLI default = project-local. */
  target: HarnessOutputStyleTarget;
  /** Style name whose write is in flight (disables buttons). */
  pending: string | null;
  /** Shown after a successful apply/clear — when the change takes effect. */
  appliedBannerVisible: boolean;
  /** Apply succeeded but the engine still runs something else (AC 11). */
  notApplied: { requested: string; effective: string } | null;

  load(projectSlug: string): Promise<void>;
  setTarget(target: HarnessOutputStyleTarget): void;
  /** `style` null (or the default name) removes the key from `target`. */
  apply(projectSlug: string, style: string | null, target?: HarnessOutputStyleTarget): Promise<OutputStyleApplyResult>;
  handleExternalChange(payload: HarnessExternalChangeEvent): void;
  dismissAppliedBanner(): void;
  reset(): void;
}

const STYLE_FILE = /^output-styles\/[^/]+\.md$/i;

function pathMatchesTrackedFile(payload: HarnessExternalChangeEvent, projectSlug?: string): boolean {
  const p = payload.path.replace(/\\/g, '/');
  if (payload.scope === 'user') {
    return p === 'settings.json' || p === 'plugins/installed_plugins.json' || STYLE_FILE.test(p);
  }
  if (payload.projectSlug !== projectSlug) return false;
  return p === 'settings.json' || p === 'settings.local.json' || STYLE_FILE.test(p);
}

const INITIAL = {
  data: null,
  lastProjectSlug: undefined,
  isLoading: false,
  error: undefined,
  target: 'local' as HarnessOutputStyleTarget,
  pending: null,
  appliedBannerVisible: false,
  notApplied: null,
};

export const useHarnessOutputStyleStore = create<HarnessOutputStyleStoreState>((set, get) => ({
  ...INITIAL,

  async load(projectSlug: string) {
    const state = get();
    const isWarmCache = state.lastProjectSlug === projectSlug && !!state.data;
    if (isWarmCache) {
      set({ error: undefined });
    } else {
      set({ ...INITIAL, isLoading: true, lastProjectSlug: projectSlug });
    }
    try {
      const data = await listOutputStyles(projectSlug);
      // Drop a response that raced a project switch.
      if (get().lastProjectSlug !== projectSlug) return;
      set({ data, isLoading: false });
    } catch (err) {
      if (get().lastProjectSlug !== projectSlug) return;
      set({ isLoading: false, error: { code: toErrorCode(err), message: toErrorMessage(err) } });
    }
  },

  setTarget(target) {
    set({ target });
  },

  async apply(projectSlug, style, targetOverride) {
    const state = get();
    const prev = state.data;
    const target = targetOverride ?? state.target;
    const clear = style === null || style === HARNESS_OUTPUT_STYLE_DEFAULT;
    const entry = prev?.settings.find((s) => s.target === target);

    // Optimistic: reflect the new value in the target file's row.
    if (prev) {
      set({
        data: {
          ...prev,
          settings: prev.settings.map((s) => {
            if (s.target !== target) return s;
            const { value: _old, ...rest } = s;
            return clear ? rest : { ...rest, value: style! };
          }),
        },
      });
    }
    set({ pending: style ?? HARNESS_OUTPUT_STYLE_DEFAULT, error: undefined, notApplied: null, appliedBannerVisible: false });

    // The panel may have moved to another project while the write ran — that project's
    // state is not this write's to restore or re-read (RU-11.1.2 #19).
    const stillOnProject = () => get().lastProjectSlug === projectSlug;

    try {
      await applyOutputStyle({ target, style: clear ? null : style, expectedMtime: entry?.mtime, expectedVersion: entry?.version }, projectSlug);
    } catch (err) {
      const code = toErrorCode(err);
      if (stillOnProject()) {
        set({ data: prev, pending: null });
        if (code === 'HARNESS_STALE_WRITE') {
          await get().load(projectSlug);
        }
        if (stillOnProject()) set({ error: { code, message: toErrorMessage(err) } });
      }
      return { ok: false, code, details: err instanceof ApiError ? err.details : undefined };
    }

    if (!stillOnProject()) return { ok: true };
    // Re-read so the panel shows what the engine now reports, then judge
    // whether the write actually changed the running style (AC 11).
    await get().load(projectSlug);
    if (!stillOnProject()) return { ok: true };
    const after = get().data;
    set({
      pending: null,
      appliedBannerVisible: true,
      notApplied: !clear && after && after.effective !== style
        ? { requested: style!, effective: after.effective }
        : null,
    });
    return { ok: true };
  },

  handleExternalChange(payload) {
    const slug = get().lastProjectSlug;
    if (!slug || !pathMatchesTrackedFile(payload, slug)) return;
    void get().load(slug);
  },

  dismissAppliedBanner() {
    set({ appliedBannerVisible: false });
  },

  reset() {
    set({ ...INITIAL });
  },
}));

function toErrorCode(err: unknown): string {
  if (err instanceof ApiError) return err.code;
  return 'UNKNOWN_ERROR';
}

function toErrorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}
