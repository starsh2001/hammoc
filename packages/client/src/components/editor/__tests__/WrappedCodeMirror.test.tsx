/**
 * WrappedCodeMirror with the real CodeMirror (RU-12.2 v2 verify7 #26): re-renders
 * that hand in a fresh `basicSetup` object and `onChange` function — what both text
 * editors do on every keystroke — must not wipe the open find / replace panel.
 */

import { createRef, useState } from 'react';
import { render, act, waitFor } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import type { ReactCodeMirrorRef } from '@uiw/react-codemirror';
import { getSearchQuery, openSearchPanel, replaceNext, searchPanelOpen, setSearchQuery, SearchQuery } from '@codemirror/search';
import WrappedCodeMirror from '../WrappedCodeMirror';

// jsdom has no layout: CodeMirror's cursor drawing asks a Range for its rectangles.
const emptyRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects ??= emptyRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

function Harness({ editorRef, theme }: { editorRef: React.Ref<ReactCodeMirrorRef>; theme: 'light' | 'dark' }) {
  const [value, setValue] = useState('foo one foo two foo');
  return (
    <WrappedCodeMirror
      ref={editorRef}
      value={value}
      theme={theme}
      onChange={(next: string) => setValue(next)}
      basicSetup={{ lineNumbers: true, highlightActiveLine: true, tabSize: 2, foldGutter: false }}
    />
  );
}

async function mountWithPanel(theme: 'light' | 'dark' = 'dark') {
  const editorRef = createRef<ReactCodeMirrorRef>();
  const utils = render(<Harness editorRef={editorRef} theme={theme} />);
  await waitFor(() => expect(editorRef.current?.view).toBeTruthy());
  const view = editorRef.current!.view!;
  act(() => {
    openSearchPanel(view);
    view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: 'foo', replace: 'bar' })) });
  });
  expect(searchPanelOpen(view.state)).toBe(true);
  return { ...utils, view, editorRef };
}

describe('WrappedCodeMirror keeps the find panel (RU-12.2 v2 #26)', () => {
  it('keeps the panel and its query when typing re-renders the editor', async () => {
    const { view, container } = await mountWithPanel();

    act(() => {
      view.dispatch({ changes: { from: view.state.doc.length, insert: ' x' }, userEvent: 'input.type' });
    });

    expect(view.state.doc.toString()).toBe('foo one foo two foo x');
    expect(searchPanelOpen(view.state)).toBe(true);
    expect(container.querySelector('.cm-search')).not.toBeNull();
    expect(getSearchQuery(view.state).search).toBe('foo');
  });

  it('replaces one match after another without reopening the panel', async () => {
    const { view } = await mountWithPanel();

    // Press "replace" like a user does until nothing is left to replace.
    for (let press = 0; press < 6 && view.state.doc.toString().includes('foo'); press++) {
      act(() => {
        replaceNext(view);
      });
      expect(searchPanelOpen(view.state)).toBe(true);
    }

    expect(view.state.doc.toString()).toBe('bar one bar two bar');
    expect(searchPanelOpen(view.state)).toBe(true);
    expect(getSearchQuery(view.state).replace).toBe('bar');
  });

  it('keeps the panel through a real reconfigure (theme switch)', async () => {
    const { view, rerender, editorRef } = await mountWithPanel('dark');

    rerender(<Harness editorRef={editorRef} theme="light" />);

    expect(searchPanelOpen(view.state)).toBe(true);
    expect(getSearchQuery(view.state).search).toBe('foo');
  });

  it('lets Escape in the panel close only the panel (the key is handled there)', async () => {
    const { view, container } = await mountWithPanel();
    const field = container.querySelector('.cm-search input[name="search"]') as HTMLInputElement;
    expect(field).not.toBeNull();

    const event = new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true, cancelable: true });
    act(() => {
      field.dispatchEvent(event);
    });

    expect(searchPanelOpen(view.state)).toBe(false);
    expect(event.defaultPrevented).toBe(true); // the shared overlay Escape handler skips handled keys
  });
});
