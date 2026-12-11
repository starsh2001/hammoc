/**
 * RU-03.2.1 v2 verify19 신규-보류중음성 — the `@` hook locked under a held message.
 *
 * The input's text gate alone cannot keep a held message as sent: a pick at a name
 * already typed in full changes no text, only the picks (the reference line), and
 * the picks are this hook's own state. Locked, the list stays shut and no pick,
 * chip × or added pick changes them.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { ProjectInfo } from '@hammoc/shared';
import { useProjectMentions } from '../useProjectMentions';
import { useProjectStore } from '../../stores/projectStore';

const web = { projectSlug: 'slug-web', originalPath: 'D:/work/web', sessionCount: 0, lastModified: '', isBmadProject: false } as ProjectInfo;

function setup(text: string, locked: boolean) {
  const el = document.createElement('textarea');
  el.value = text;
  document.body.appendChild(el);
  el.setSelectionRange(text.length, text.length);
  const setText = vi.fn();
  const hook = renderHook(
    ({ locked: l }) => useProjectMentions({ enabled: true, text, setText, textareaRef: { current: el }, locked: l }),
    { initialProps: { locked: false } },
  );
  act(() => { hook.result.current.syncCaret(); });
  if (locked) hook.rerender({ locked: true });
  return { ...hook, setText };
}

describe('useProjectMentions — locked (RU-03.2.1 v2 verify19)', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    useProjectStore.setState({ projects: [web], showHidden: false, isLoading: false });
  });

  it('unlocked (the premise): the list is open at the token and a pick adds the reference', () => {
    const { result, setText } = setup('look at @web', false);
    expect(result.current.open).toBe(true);
    act(() => { result.current.pick(web); });
    expect(setText).toHaveBeenCalled();
    expect(result.current.withReferences('look at @web')).toContain('slug-web');
  });

  it('locked: the list is shut, and pick / addMentions / remove change neither the text nor the picks', () => {
    const { result, setText } = setup('look at @web', true);
    expect(result.current.open).toBe(false);
    act(() => { result.current.pick(web); });
    act(() => { result.current.addMentions([{ slug: 'slug-web', name: 'web' }]); });
    act(() => { result.current.remove('slug-web'); });
    expect(setText).not.toHaveBeenCalled();
    expect(result.current.withReferences('look at @web')).toBe('look at @web');
    expect(result.current.chips).toEqual([]);
  });
});
