/**
 * RU-03.2.2 v2 verify19 — the Hami job input.
 *
 * #22 (신규-A): Escape shut the `@` list for the token's `start:query` key and the key
 * was remembered until a send, so an `@` erased and typed again at the same offset —
 * the same key — never opened the list again.
 *
 * #23 (신규-B): sending disables the box and its button and the browser drops their
 * focus to the body; nothing gave it back, so a failed send could not go out again
 * with Enter. jsdom has no focus fix-up for a disabled element, so the fake request
 * drops the focus to the body the way a browser does once the disabled box renders.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import type { ProjectInfo } from '@hammoc/shared';

const { startConversation } = vi.hoisted(() => ({ startConversation: vi.fn() }));
vi.mock('../../../services/api/representative', () => ({ representativeApi: { startConversation } }));

import { HamiJobInput } from '../HamiJobInput';
import { useHamiTabStore } from '../../../stores/hamiTabStore';
import { usePreferencesStore } from '../../../stores/preferencesStore';
import { useProjectStore } from '../../../stores/projectStore';

const web = { projectSlug: 'slug-web', originalPath: 'D:/work/web', sessionCount: 0, lastModified: '', isBmadProject: false } as ProjectInfo;

/** Type the whole value, the caret at its end (jsdom puts it there on a value set). */
const type = (el: HTMLTextAreaElement, value: string) => fireEvent.change(el, { target: { value } });
/**
 * Let a request that settles a tick later (as a real one does) finish — in its own act,
 * after the act that started the send rendered the disabled box (one act would batch
 * the send's start and end into one render).
 */
const settle = () => new Promise((r) => setTimeout(r, 10));
/**
 * The browser's focus fix-up for a disabled element: the focus goes to the body. jsdom
 * has none and ignores blur() on a disabled element, so a throwaway element takes the
 * focus and leaves the document, which does send it to the body.
 */
function dropFocusToBody() {
  const sink = document.createElement('input');
  document.body.appendChild(sink);
  sink.focus();
  sink.remove();
}
const listOpen = () => screen.queryByTestId('project-mention-palette') !== null;

beforeEach(() => {
  startConversation.mockReset();
  useHamiTabStore.setState({ draft: '', draftMentions: [], draftSending: false });
  usePreferencesStore.setState({ preferences: {}, loaded: true });
  useProjectStore.setState({ projects: [web], showHidden: false, isLoading: false });
});
afterEach(() => {
  document.body.innerHTML = '';
});

describe('HamiJobInput `@` list after Escape (RU-03.2.2 v2 #22)', () => {
  it('an `@` erased and typed again at the start opens the list again', () => {
    render(<HamiJobInput testIdPrefix="hami-tab" onSent={vi.fn()} />);
    const el = screen.getByTestId('hami-tab-input') as HTMLTextAreaElement;
    type(el, '@');
    expect(listOpen()).toBe(true);
    fireEvent.keyDown(el, { key: 'Escape' });
    expect(listOpen()).toBe(false);
    type(el, '');
    type(el, '@');
    expect(listOpen()).toBe(true);
  });

  it('the same in the middle of a sentence, and with a query typed again', () => {
    render(<HamiJobInput testIdPrefix="hami-tab" onSent={vi.fn()} />);
    const el = screen.getByTestId('hami-tab-input') as HTMLTextAreaElement;
    type(el, 'see @we');
    expect(listOpen()).toBe(true);
    fireEvent.keyDown(el, { key: 'Escape' });
    type(el, 'see ');
    type(el, 'see @we');
    expect(listOpen()).toBe(true);
  });

  it('after Escape, the list stays shut while nothing changes', () => {
    render(<HamiJobInput testIdPrefix="hami-tab" onSent={vi.fn()} />);
    const el = screen.getByTestId('hami-tab-input') as HTMLTextAreaElement;
    type(el, 'see @');
    fireEvent.keyDown(el, { key: 'Escape' });
    expect(listOpen()).toBe(false);
    fireEvent.select(el);
    expect(listOpen()).toBe(false);
  });
});

describe('HamiJobInput focus after a send (RU-03.2.2 v2 #23)', () => {
  /** A request that fails, the focus dropped to the body as the browser does on disable. */
  const failingSend = () =>
    startConversation.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 0));
      dropFocusToBody();
      throw new Error('offline');
    });

  it('a failed send gives the focus back to the box, and Enter sends again', async () => {
    failingSend();
    render(<HamiJobInput testIdPrefix="hami-tab" onSent={vi.fn()} />);
    const el = screen.getByTestId('hami-tab-input') as HTMLTextAreaElement;
    type(el, 'tidy the board');
    el.focus();
    act(() => { fireEvent.keyDown(el, { key: 'Enter' }); });
    await act(settle);
    expect(screen.getByTestId('hami-tab-send-error')).toBeTruthy();
    expect(document.activeElement).toBe(el);

    act(() => { fireEvent.keyDown(document.activeElement as Element, { key: 'Enter' }); });
    await act(settle);
    expect(startConversation).toHaveBeenCalledTimes(2);
  });

  it('a send from the button gives the focus to the box too', async () => {
    failingSend();
    render(<HamiJobInput testIdPrefix="hami-tab" onSent={vi.fn()} />);
    const el = screen.getByTestId('hami-tab-input') as HTMLTextAreaElement;
    type(el, 'tidy the board');
    const button = screen.getByTestId('hami-tab-send');
    button.focus();
    act(() => { fireEvent.click(button); });
    await act(settle);
    expect(document.activeElement).toBe(el);
  });

  it('a focus put elsewhere meanwhile is left there', async () => {
    const other = document.createElement('button');
    document.body.appendChild(other);
    startConversation.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 0));
      other.focus();
      throw new Error('offline');
    });
    render(<HamiJobInput testIdPrefix="hami-tab" onSent={vi.fn()} />);
    const el = screen.getByTestId('hami-tab-input') as HTMLTextAreaElement;
    type(el, 'tidy the board');
    el.focus();
    act(() => { fireEvent.keyDown(el, { key: 'Enter' }); });
    await act(settle);
    expect(document.activeElement).toBe(other);
  });

  it('a send started with the focus outside the box does not pull it in', async () => {
    failingSend();
    render(<HamiJobInput testIdPrefix="hami-tab" onSent={vi.fn()} />);
    const el = screen.getByTestId('hami-tab-input') as HTMLTextAreaElement;
    type(el, 'tidy the board');
    el.blur();
    act(() => { fireEvent.click(screen.getByTestId('hami-tab-send')); });
    await act(settle);
    expect(document.activeElement).toBe(document.body);
  });
});
