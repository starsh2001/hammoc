/**
 * RU-03.2.2 v2 verify21 — the Hami job input (verdict #25).
 *
 * 신규-A: the focus given back after a send (#23) assumed the browser drops a disabled
 * element's focus to the body, and only gave it back from the body. Chrome keeps it on
 * a button that is disabled and enabled again, so a send from the button left the focus
 * on the button. jsdom keeps it there too (it has no focus fix-up for a disabled
 * element), so these tests run the browser's order as it is, without dropping the
 * focus to the body.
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
const started = { projectSlug: 'slug-web', sessionId: 'sess-1', created: false };

const type = (el: HTMLTextAreaElement, value: string) => fireEvent.change(el, { target: { value } });
/** Let a request that settles a tick later finish, in its own act (see verify19's test). */
const settle = () => new Promise((r) => setTimeout(r, 10));

beforeEach(() => {
  startConversation.mockReset();
  useHamiTabStore.setState({ draft: '', draftMentions: [], draftSending: false });
  usePreferencesStore.setState({ preferences: {}, loaded: true });
  useProjectStore.setState({ projects: [web], showHidden: false, isLoading: false });
});
afterEach(() => {
  document.body.innerHTML = '';
});

describe('HamiJobInput focus after a send from the button (RU-03.2.2 v2 #25)', () => {
  it('a failed send from the button gives the focus to the box', async () => {
    startConversation.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 0));
      throw new Error('offline');
    });
    render(<HamiJobInput testIdPrefix="hami-tab" onSent={vi.fn()} />);
    const el = screen.getByTestId('hami-tab-input') as HTMLTextAreaElement;
    type(el, 'tidy the board');
    const button = screen.getByTestId('hami-tab-send');
    button.focus();
    act(() => { fireEvent.click(button); });
    await act(settle);
    expect(screen.getByTestId('hami-tab-send-error')).toBeTruthy();
    expect(document.activeElement).toBe(el);
  });

  it('a successful send from the button gives the focus to the box (the tab stays in place)', async () => {
    startConversation.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 0));
      return started;
    });
    const onSent = vi.fn();
    render(<HamiJobInput testIdPrefix="hami-tab" onSent={onSent} />);
    const el = screen.getByTestId('hami-tab-input') as HTMLTextAreaElement;
    type(el, 'tidy the board');
    const button = screen.getByTestId('hami-tab-send');
    button.focus();
    act(() => { fireEvent.click(button); });
    await act(settle);
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(el.value).toBe('');
    expect(document.activeElement).toBe(el);
  });

  it('a focus moved outside the box meanwhile is left there', async () => {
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
    const button = screen.getByTestId('hami-tab-send');
    button.focus();
    act(() => { fireEvent.click(button); });
    await act(settle);
    expect(document.activeElement).toBe(other);
  });

  it("a focus moved to a chip's × in the box meanwhile is left there", async () => {
    useHamiTabStore.setState({ draft: '@web tidy the board', draftMentions: [{ slug: 'slug-web', name: 'web' }] });
    startConversation.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 0));
      (screen.getByTestId('project-mention-chip').querySelector('button') as HTMLButtonElement).focus();
      throw new Error('offline');
    });
    render(<HamiJobInput testIdPrefix="hami-tab" onSent={vi.fn()} />);
    const button = screen.getByTestId('hami-tab-send');
    button.focus();
    act(() => { fireEvent.click(button); });
    await act(settle);
    const remove = screen.getByTestId('project-mention-chip').querySelector('button');
    expect(document.activeElement).toBe(remove);
  });
});
