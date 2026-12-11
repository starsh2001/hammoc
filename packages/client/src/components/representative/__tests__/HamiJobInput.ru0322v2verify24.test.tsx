/**
 * RU-03.2.2 v2 verify24 신규-A — a hand-off fill replaces the text, so the picks of the
 * old text leave with it. Kept, a pick of the same folder name took the seed's `@app`
 * token (the earlier pick keeps a shared token, #26) and the project handed off left
 * the chip row and the reference line.
 */

import { createRef } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import type { ProjectInfo } from '@hammoc/shared';

const { startConversation } = vi.hoisted(() => ({ startConversation: vi.fn() }));
vi.mock('../../../services/api/representative', () => ({ representativeApi: { startConversation } }));

import { HamiJobInput, type HamiJobInputHandle } from '../HamiJobInput';
import { useHamiTabStore } from '../../../stores/hamiTabStore';
import { usePreferencesStore } from '../../../stores/preferencesStore';
import { useProjectStore } from '../../../stores/projectStore';

const project = (slug: string, originalPath: string) =>
  ({ projectSlug: slug, originalPath, sessionCount: 0, lastModified: '', isBmadProject: false }) as ProjectInfo;
const appD1 = project('slug-app-d1', 'D:/d1/app');
const appD2 = project('slug-app-d2', 'D:/d2/app');
const web = project('slug-web', 'D:/work/web');

beforeEach(() => {
  startConversation.mockReset().mockImplementation(() => new Promise(() => {}));
  useHamiTabStore.setState({ draft: '', draftMentions: [], draftSending: false });
  usePreferencesStore.setState({ preferences: {}, loaded: true });
  useProjectStore.setState({ projects: [appD1, appD2, web], showHidden: false, isLoading: false });
});
afterEach(() => {
  document.body.innerHTML = '';
});

describe('HamiJobInput hand-off fill over a draft with a chip (RU-03.2.2 v2 verify24 신규-A)', () => {
  it('a same-name chip of the old draft does not push the handed-off project out', () => {
    useHamiTabStore.setState({ draft: '@app check this ', draftMentions: [{ slug: 'slug-app-d1', name: 'app' }] });
    const ref = createRef<HamiJobInputHandle>();
    render(<HamiJobInput ref={ref} testIdPrefix="hami-tab" onSent={vi.fn()} />);
    expect(screen.getByTestId('project-mention-chip')).toHaveAttribute('title', 'D:/d1/app');

    act(() => { ref.current!.fill({ text: '@app Conversation x (s-2) ', mentions: [{ slug: 'slug-app-d2', name: 'app' }] }); });
    const chips = screen.getAllByTestId('project-mention-chip');
    expect(chips).toHaveLength(1);
    expect(chips[0]).toHaveAttribute('title', 'D:/d2/app');

    fireEvent.click(screen.getByTestId('hami-tab-send'));
    const sent = startConversation.mock.calls[0][0] as string;
    expect(sent).toMatch(/Projects: @app = slug-app-d2$/);
    expect(sent).not.toContain('slug-app-d1');
  });

  it('a chip of another name leaves with its text too', () => {
    useHamiTabStore.setState({ draft: '@web ship it ', draftMentions: [{ slug: 'slug-web', name: 'web' }] });
    const ref = createRef<HamiJobInputHandle>();
    render(<HamiJobInput ref={ref} testIdPrefix="hami-tab" onSent={vi.fn()} />);
    act(() => { ref.current!.fill({ text: '@app Conversation x (s-2) ', mentions: [{ slug: 'slug-app-d2', name: 'app' }] }); });
    const chips = screen.getAllByTestId('project-mention-chip');
    expect(chips.map((c) => c.getAttribute('title'))).toEqual(['D:/d2/app']);
    expect(useHamiTabStore.getState().draftMentions).toEqual([{ slug: 'slug-app-d2', name: 'app' }]);
  });
});
