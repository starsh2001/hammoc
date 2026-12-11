/**
 * Story BS-35 (AC15): when a project is relocated its slug — and so every address under
 * `/project/<slug>` — changes. A screen showing the old address follows the project to
 * the same sub-path under the new slug and says why with a toast. So do the registered
 * projects that moved along inside it (SR-C v2 #7), and the app-level file editor keeps
 * its open file on the project's new slug (SR-C v2 #5).
 */
import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { useProjectStore } from '../stores/projectStore';
import { useFileStore } from '../stores/fileStore';
import type { ProjectInfo } from '@hammoc/shared';

/**
 * The address under the new slug, or null when `pathname` is not under the old one.
 * With `foldCase` (a Windows server) slugs compare case-insensitively: there the same
 * project can be addressed with a different drive-letter case, and two projects never
 * differ by case alone. Elsewhere they can, so the comparison is exact.
 */
export function relocatedAddress(pathname: string, fromSlug: string, toSlug: string, foldCase: boolean): string | null {
  const prefix = '/project/';
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  const slash = rest.indexOf('/');
  const slug = decodeURIComponent(slash < 0 ? rest : rest.slice(0, slash));
  if (slug !== fromSlug && !(foldCase && slug.toLowerCase() === fromSlug.toLowerCase())) return null;
  return `${prefix}${encodeURIComponent(toSlug)}${slash < 0 ? '' : rest.slice(slash)}`;
}

/**
 * RU-09.1.1 v2 #90: the address under a project's current name when `pathname` is under a
 * name no listed project goes by but exactly one has among its old names (`legacySlugs` — the
 * name its records had before Hammoc named folders like the engine: a 1.9.0 bookmark, a tab
 * reloaded after the upgrade); null otherwise. The same project at the same path, so no toast.
 */
export function legacyAddress(pathname: string, projects: readonly ProjectInfo[]): string | null {
  const prefix = '/project/';
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  const slash = rest.indexOf('/');
  let slug: string;
  try {
    slug = decodeURIComponent(slash < 0 ? rest : rest.slice(0, slash));
  } catch {
    return null;
  }
  // A drive-letter path means the server runs on Windows, where it folds slug case.
  const foldCase = projects.some((p) => /^[A-Za-z]:/.test(p.originalPath));
  const same = (a: string, b: string) => a === b || (foldCase && a.toLowerCase() === b.toLowerCase());
  if (!slug || projects.some((p) => same(p.projectSlug, slug))) return null;
  const owners = projects.filter((p) => p.legacySlugs?.some((name) => same(name, slug)));
  return owners.length === 1 ? relocatedAddress(pathname, slug, owners[0].projectSlug, foldCase) : null;
}

export function useProjectRelocationRedirect(): void {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const location = useLocation();
  const relocatedLog = useProjectStore((s) => s.relocatedLog);
  const projects = useProjectStore((s) => s.projects);
  const hasListed = useProjectStore((s) => s.hasListed);
  const handled = useRef(new Set<string>());

  // An address under a project's old name (#90) — every screen under /project/<slug> at once.
  useEffect(() => {
    if (!hasListed) return;
    const next = legacyAddress(location.pathname, projects);
    if (next) navigate(`${next}${location.search}${location.hash}`, { replace: true });
  }, [hasListed, projects, location.pathname, location.search, location.hash, navigate]);

  useEffect(() => {
    // Every move not followed yet, oldest first — a reconnect catch-up can bring several, and a
    // chain (A → B, then B → C) must end on C (SR-D v2 #15).
    const pending = relocatedLog.filter((e) => !handled.current.has(e.relocationId));
    if (pending.length === 0) return;
    let pathname = location.pathname;
    let followedTo: string | null = null;
    for (const relocated of pending) {
      handled.current.add(relocated.relocationId);
      // A drive-letter path means the server runs on Windows, where it folds slug case.
      const windowsServer = /^[A-Za-z]:/.test(relocated.fromPath);
      const moved = [relocated, ...(relocated.nested ?? [])].filter((m) => m.fromSlug !== m.toSlug);
      for (const m of moved) useFileStore.getState().followRelocatedProject(m.fromSlug, m.toSlug, windowsServer);
      for (const m of moved) {
        const next = relocatedAddress(pathname, m.fromSlug, m.toSlug, windowsServer);
        if (!next) continue;
        pathname = next;
        followedTo = m.toPath;
        break;
      }
    }
    if (followedTo === null) return;
    navigate(`${pathname}${location.search}${location.hash}`, { replace: true });
    toast.info(t('relocation.toast.redirected', { path: followedTo }));
  }, [relocatedLog, location.pathname, location.search, location.hash, navigate, t]);
}
