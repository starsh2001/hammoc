/**
 * RU-03.2.2 v2 verify28 — the Hami bubble's project name.
 *
 * #29 (신규-B): a runner item of a project the project list leaves out (its folder gone,
 * its runs kept — B-03-04 E27 ①) showed the slug where the project's name goes. The
 * bubble now names it by the item's folder name; the list's own name still wins, and
 * the slug stays only as the last resort.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { ProjectInfo } from '@hammoc/shared';
import { useHamiAlertText } from '../HamiBubble';
import { useProjectStore } from '../../../stores/projectStore';
import { usePreferencesStore } from '../../../stores/preferencesStore';

beforeEach(() => {
  usePreferencesStore.setState({ preferences: {} });
  useProjectStore.setState({ projects: [{ projectSlug: 'p1', originalPath: '/work/billing-app' } as ProjectInfo] });
});

describe('useHamiAlertText — the project of a runner alert (RU-03.2.2 v2 #29)', () => {
  it("names a project the list does not have by the alert's name, not by its slug", () => {
    const { result } = renderHook(() => useHamiAlertText());
    const text = result.current([{ kind: 'runEnded', projectSlug: '-root-b13-p-Moved-App', projectName: 'App', title: 'nightly #1' }]);
    expect(text.line).toBe('App · nightly #1');
  });

  it("the list's own name wins; with no name at all, the slug", () => {
    const { result } = renderHook(() => useHamiAlertText());
    expect(result.current([{ kind: 'runEnded', projectSlug: 'p1', projectName: 'other', title: 't' }]).line).toBe('billing-app · t');
    expect(result.current([{ kind: 'runEnded', projectSlug: '-root-nameless', title: 't' }]).line).toBe('-root-nameless · t');
  });
});
