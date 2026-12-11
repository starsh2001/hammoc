/**
 * RU-03.2.2 v2 #26 (verify23 신규-A, owner Q66 ⓐ) — two picked projects sharing a
 * folder name stand on the same `@app` text. Erasing one of the two tokens by hand
 * drops the later pick's chip and its slug from the reference line, and typing
 * `@app` again does not bring that pick back (SM 결정 2).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useProjectMentions } from '../useProjectMentions';
import { useProjectStore } from '../../stores/projectStore';

const appA = { slug: 'slug-app-a', name: 'app' };
const appB = { slug: 'slug-app-b', name: 'app' };
const web = { slug: 'slug-web', name: 'web' };

function setup(initialText: string) {
  const el = document.createElement('textarea');
  document.body.appendChild(el);
  return renderHook(
    ({ text }) => useProjectMentions({ enabled: true, text, setText: () => {}, textareaRef: { current: el } }),
    { initialProps: { text: initialText } },
  );
}

describe('useProjectMentions — a shared name keeps one chip per token (RU-03.2.2 v2 #26)', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    useProjectStore.setState({ projects: [], showHidden: false, isLoading: false });
  });

  it('erasing one `@app` drops the later pick for good; the earlier one and the other name stay', () => {
    const hook = setup('@app @app @web do it');
    act(() => { hook.result.current.addMentions([appA, appB, web]); });
    expect(hook.result.current.chips).toEqual([appA, appB, web]);

    hook.rerender({ text: '@app @web do it' });
    expect(hook.result.current.chips).toEqual([appA, web]);
    expect(hook.result.current.withReferences('@app @web do it')).toBe('@app @web do it\n\nProjects: @app = slug-app-a, @web = slug-web');

    // Retyping the name by hand does not bring the dropped pick back.
    hook.rerender({ text: '@app @app @web do it' });
    expect(hook.result.current.chips).toEqual([appA, web]);
    expect(hook.result.current.withReferences('@app @app @web do it')).not.toContain('slug-app-b');
  });
});
