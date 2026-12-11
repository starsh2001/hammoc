/**
 * RU-03.2.2 v2 verify30 #30 — the Hami job input before the project list is read.
 *
 * The `@` list read "not known yet" as "no project matches": with the store still
 * empty (right after a reload) the list said "맞는 프로젝트 없음" and Enter fell through
 * to the send — a new Hami conversation started at once, without the reference line.
 * Now the list says it is loading and Enter / Tab neither send nor pick until the
 * list is known. Escape still lets Enter send, and a failed read counts as known.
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

const app2 = { projectSlug: 'slug-app2', originalPath: 'D:/repo/app2', sessionCount: 0, lastModified: '', isBmadProject: false } as ProjectInfo;

const type = (el: HTMLTextAreaElement, value: string) => fireEvent.change(el, { target: { value } });
const palette = () => screen.queryByTestId('project-mention-palette');
const press = async (el: HTMLTextAreaElement, key: string) => {
  await act(async () => {
    fireEvent.keyDown(el, { key });
    await new Promise((r) => setTimeout(r, 10));
  });
};

let fetchProjects: ReturnType<typeof vi.fn>;

beforeEach(() => {
  startConversation.mockReset();
  startConversation.mockResolvedValue({ sessionId: 's-1' });
  useHamiTabStore.setState({ draft: '', draftMentions: [], draftSending: false });
  usePreferencesStore.setState({ preferences: {}, loaded: true });
  // Right after a reload: nothing read yet. The read is in flight (a stand-in that never answers).
  fetchProjects = vi.fn(() => {
    useProjectStore.setState({ isLoading: true, error: null });
    return new Promise<void>(() => {});
  });
  useProjectStore.setState({ projects: [], hasListed: false, error: null, showHidden: false, isLoading: false, fetchProjects } as never);
});
afterEach(() => {
  document.body.innerHTML = '';
});

describe('HamiJobInput `@` before the project list is known (RU-03.2.2 v2 verify30 #30)', () => {
  it('says it is loading, and Enter / Tab neither send nor pick; once listed, Enter picks', async () => {
    render(<HamiJobInput testIdPrefix="hami-tab" onSent={vi.fn()} />);
    const el = screen.getByTestId('hami-tab-input') as HTMLTextAreaElement;
    type(el, 'look at @app2');

    expect(fetchProjects).toHaveBeenCalledTimes(1);
    expect(palette()).toHaveTextContent('프로젝트 목록을 불러오는 중…');
    expect(palette()).not.toHaveTextContent('맞는 프로젝트 없음');

    await press(el, 'Enter');
    await press(el, 'Tab');
    expect(startConversation).not.toHaveBeenCalled();
    expect(el.value).toBe('look at @app2');

    act(() => { useProjectStore.setState({ projects: [app2], hasListed: true, isLoading: false }); });
    expect(screen.getAllByRole('option')).toHaveLength(1);
    await press(el, 'Enter');
    expect(startConversation).not.toHaveBeenCalled();
    expect(el.value).toBe('look at @app2 ');
    expect(screen.getByTestId('project-mention-chip')).toHaveAttribute('title', 'D:/repo/app2');
  });

  it('Escape while loading lets Enter send', async () => {
    render(<HamiJobInput testIdPrefix="hami-tab" onSent={vi.fn()} />);
    const el = screen.getByTestId('hami-tab-input') as HTMLTextAreaElement;
    type(el, 'look at @app2');
    await press(el, 'Escape');
    expect(palette()).toBeNull();
    await press(el, 'Enter');
    expect(startConversation).toHaveBeenCalledTimes(1);
    expect(startConversation.mock.calls[0][0]).toBe('look at @app2');
  });

  it('a failed read counts as known — "no match", and Enter sends', async () => {
    render(<HamiJobInput testIdPrefix="hami-tab" onSent={vi.fn()} />);
    const el = screen.getByTestId('hami-tab-input') as HTMLTextAreaElement;
    type(el, 'look at @app2');
    act(() => { useProjectStore.setState({ error: 'load failed', isLoading: false }); });
    expect(palette()).toHaveTextContent('맞는 프로젝트 없음');
    await press(el, 'Enter');
    expect(startConversation).toHaveBeenCalledTimes(1);
    expect(startConversation.mock.calls[0][0]).toBe('look at @app2');
  });

  it('a list read with no match still sends on Enter (unchanged)', async () => {
    useProjectStore.setState({ projects: [app2], hasListed: true } as never);
    render(<HamiJobInput testIdPrefix="hami-tab" onSent={vi.fn()} />);
    const el = screen.getByTestId('hami-tab-input') as HTMLTextAreaElement;
    type(el, 'look at @nosuch');
    expect(palette()).toHaveTextContent('맞는 프로젝트 없음');
    await press(el, 'Enter');
    expect(startConversation).toHaveBeenCalledTimes(1);
    expect(startConversation.mock.calls[0][0]).toBe('look at @nosuch');
  });
});
