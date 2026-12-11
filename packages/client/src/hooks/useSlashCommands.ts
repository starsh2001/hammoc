/**
 * useSlashCommands - Fetches and caches slash commands for a project
 * [Source: Story 5.1 - Task 2]
 *
 * Uses a module-level cache so HMR remounts don't flash loading states.
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import type { SlashCommand, StarCommand } from '@hammoc/shared';
import { toast } from 'sonner';
import { commandsApi } from '../services/api/commands';
import { debugLogger } from '../utils/debugLogger';
import i18n from '../i18n';

interface UseSlashCommandsResult {
  commands: SlashCommand[];
  starCommands: Record<string, StarCommand[]>;
  isLoading: boolean;
  /** The list on hand is this project's answer (a response, or a cached one) — until then an empty or partial list means "not known yet", not "none". */
  isLoaded: boolean;
  /** The last fetch for this project failed with no cached list to fall back to. */
  loadFailed: boolean;
  refresh: () => void;
}

// Module-level cache survives HMR remounts.
const cache = new Map<string, { commands: SlashCommand[]; starCommands: Record<string, StarCommand[]> }>();
// Track which projects have already shown warnings (prevent duplicate toasts)
const warnedProjects = new Set<string>();

/**
 * Story 28.5: Externally invalidate the slash-command response cache.
 *
 * The harness command workbench mutates `.claude/commands/**\/*.md` files via
 * REST. Without explicit invalidation those mutations would not show up in the
 * chat slash palette until the next visibility-change trigger (1.5s) or page
 * reload. Pair this call with the global `hammoc:slashCommandsChanged` event
 * (dispatched by `harnessCommandStore` and the workbench components) so any
 * mounted `useSlashCommands` hook re-fetches fresh data on the next palette
 * open.
 *
 * @param slug Project slug to invalidate. Pass `undefined` to clear everything.
 */
export function invalidateSlashCommandsCache(slug?: string): void {
  if (slug === undefined) {
    cache.clear();
    return;
  }
  cache.delete(slug);
}

export const SLASH_COMMANDS_CHANGED_EVENT = 'hammoc:slashCommandsChanged';

interface SlashCommandsChangedDetail {
  projectSlug?: string;
}

/**
 * Fetch slash commands for a project
 * Falls back to empty array on error (graceful degradation)
 *
 * @param projectSlug Project slug to fetch commands for
 */
export function useSlashCommands(projectSlug?: string): UseSlashCommandsResult {
  const cached = projectSlug ? cache.get(projectSlug) : undefined;
  const [commands, setCommands] = useState<SlashCommand[]>(cached?.commands ?? []);
  const [starCommands, setStarCommands] = useState<Record<string, StarCommand[]>>(cached?.starCommands ?? {});
  const [isLoading, setIsLoading] = useState(false);
  // Which project the list was settled for, and how. Keyed by slug so the render
  // right after a project switch (before the effect runs) does not report the
  // previous project's state (RU-11.2 v2 #28).
  const [settled, setSettled] = useState<{ slug: string; failed: boolean } | null>(
    cached && projectSlug ? { slug: projectSlug, failed: false } : null,
  );

  // Track the latest request so stale responses are discarded (#1, #2)
  const requestIdRef = useRef(0);
  const slugRef = useRef(projectSlug);
  slugRef.current = projectSlug;

  const fetchCommands = useCallback(async (slug: string) => {
    const id = ++requestIdRef.current;

    // Only show loading when there's no cached data.
    if (!cache.has(slug)) {
      setIsLoading(true);
    }
    try {
      const response = await commandsApi.list(slug);
      if (requestIdRef.current !== id) return; // stale — discard
      cache.set(slug, { commands: response.commands, starCommands: response.starCommands ?? {} });
      setCommands(response.commands);
      setStarCommands(response.starCommands ?? {});
      setSettled({ slug, failed: false });

      // Show warning toast for missing .claude/commands/ (once per project)
      if (response.warnings?.includes('MISSING_CLAUDE_COMMANDS') && !warnedProjects.has(slug)) {
        warnedProjects.add(slug);
        toast.warning(i18n.t('common:project.missingClaudeCommands'));
      }
    } catch (error) {
      if (requestIdRef.current !== id) return; // stale — discard
      debugLogger.error('Failed to fetch slash commands', { error: error instanceof Error ? error.message : String(error) });
      // Only clear state when there's no cached data to fall back to.
      // Preserves existing commands on transient network failures (e.g. mobile resume).
      const fallback = cache.get(slug);
      if (fallback) {
        setCommands(fallback.commands);
        setStarCommands(fallback.starCommands);
        setSettled({ slug, failed: false });
      } else {
        setCommands([]);
        setStarCommands({});
        setSettled({ slug, failed: true });
      }
    } finally {
      if (requestIdRef.current === id) {
        setIsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    // The chat screen stays mounted across a project switch, so the list on
    // screen is the previous project's until this fetch answers — show this
    // project's cached list (or nothing) instead (RU-03.3 v2 #10).
    const cachedForSlug = projectSlug ? cache.get(projectSlug) : undefined;
    setCommands(cachedForSlug?.commands ?? []);
    setStarCommands(cachedForSlug?.starCommands ?? {});
    setSettled(cachedForSlug && projectSlug ? { slug: projectSlug, failed: false } : null);
    if (projectSlug) fetchCommands(projectSlug);
  }, [projectSlug, fetchCommands]);

  // Re-fetch commands when page resumes from background (mobile).
  // Delayed to allow useAppResumeRecovery to reconnect socket and refresh auth first.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if (!slugRef.current) return;
      // Clear any existing timer to prevent duplicate fetches (#3)
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        // The project at FIRE time: one captured when the timer was set would,
        // after a switch, take the newest request id and put the previous
        // project's list on this one (RU-03.3 v2 #10).
        const slug = slugRef.current;
        if (slug) fetchCommands(slug);
      }, 1500);
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (timer) clearTimeout(timer);
    };
  }, [fetchCommands]);

  const refresh = useCallback(() => {
    const slug = slugRef.current;
    if (slug) fetchCommands(slug);
  }, [fetchCommands]);

  // Story 28.5: react to harness workbench mutations dispatched by the
  // harnessCommandStore (load / copy / external file change) — `cache` is
  // cleared by the dispatcher via `invalidateSlashCommandsCache`, so this
  // handler just kicks a fresh fetch when the slug matches.
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<SlashCommandsChangedDetail>).detail ?? {};
      const slug = slugRef.current;
      if (!slug) return;
      if (detail.projectSlug !== undefined && detail.projectSlug !== slug) return;
      fetchCommands(slug);
    };
    window.addEventListener(SLASH_COMMANDS_CHANGED_EVENT, handler as EventListener);
    return () => {
      window.removeEventListener(SLASH_COMMANDS_CHANGED_EVENT, handler as EventListener);
    };
  }, [fetchCommands]);

  const settledHere = settled !== null && settled.slug === projectSlug;
  return {
    commands,
    starCommands,
    isLoading,
    isLoaded: settledHere && !settled.failed,
    loadFailed: settledHere && settled.failed,
    refresh,
  };
}
