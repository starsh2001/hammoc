/**
 * RU-03.2.2 v2 verify28 — the Hami job input.
 *
 * #28 (신규-A): Escape remembered the dismissal under the token's `start:query` key, so
 * one more filter letter after the dismissed `@` made another key — the list opened
 * again, and with a project whose path holds the letters, Enter picked it (the text
 * became `see @web `) instead of sending. The dismissal now names the `@` alone.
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

// `repo` matches this project by its path only — the filter reads the whole path.
const web = { projectSlug: 'slug-web', originalPath: 'D:/repo/web', sessionCount: 0, lastModified: '', isBmadProject: false } as ProjectInfo;

const type = (el: HTMLTextAreaElement, value: string) => fireEvent.change(el, { target: { value } });
const listOpen = () => screen.queryByTestId('project-mention-palette') !== null;

beforeEach(() => {
  startConversation.mockReset();
  startConversation.mockResolvedValue({ sessionId: 's-1' });
  useHamiTabStore.setState({ draft: '', draftMentions: [], draftSending: false });
  usePreferencesStore.setState({ preferences: {}, loaded: true });
  useProjectStore.setState({ projects: [web], showHidden: false, isLoading: false });
});
afterEach(() => {
  document.body.innerHTML = '';
});

describe('HamiJobInput `@` list after Escape, letters typed on (RU-03.2.2 v2 #28)', () => {
  it('stays shut as filter letters follow the dismissed `@`, and Enter sends the text', async () => {
    render(<HamiJobInput testIdPrefix="hami-tab" onSent={vi.fn()} />);
    const el = screen.getByTestId('hami-tab-input') as HTMLTextAreaElement;
    type(el, 'see @');
    expect(listOpen()).toBe(true);
    fireEvent.keyDown(el, { key: 'Escape' });
    expect(listOpen()).toBe(false);
    type(el, 'see @r');
    expect(listOpen()).toBe(false);
    type(el, 'see @repo');
    expect(listOpen()).toBe(false);
    await act(async () => {
      fireEvent.keyDown(el, { key: 'Enter' });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(startConversation).toHaveBeenCalledTimes(1);
    expect(startConversation.mock.calls[0][0]).toBe('see @repo');
    expect(el.value).not.toBe('see @web ');
  });

  it('stays shut as the filter letters are erased back to the `@`', () => {
    render(<HamiJobInput testIdPrefix="hami-tab" onSent={vi.fn()} />);
    const el = screen.getByTestId('hami-tab-input') as HTMLTextAreaElement;
    type(el, 'see @we');
    fireEvent.keyDown(el, { key: 'Escape' });
    type(el, 'see @w');
    type(el, 'see @');
    expect(listOpen()).toBe(false);
  });

  it('a word ended with a space forgets it — a later `@` opens', () => {
    render(<HamiJobInput testIdPrefix="hami-tab" onSent={vi.fn()} />);
    const el = screen.getByTestId('hami-tab-input') as HTMLTextAreaElement;
    type(el, 'see @');
    fireEvent.keyDown(el, { key: 'Escape' });
    type(el, 'see @x');
    type(el, 'see @x ');
    type(el, 'see @x @');
    expect(listOpen()).toBe(true);
  });
});
