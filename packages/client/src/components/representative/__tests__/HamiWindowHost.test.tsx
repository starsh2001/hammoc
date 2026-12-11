/**
 * Story 63.5 — the Hami window: the quick panel's frame as a panel of its own on screens
 * without a quick panel; on a computer it covers the side (no page push), closes on its
 * button and an Escape pressed inside it (RU-12.2 v2 #23); on a phone the backdrop closes it
 * too; a move from inside closes it; never on the chat page, Hami's screens or the project
 * list (moving there closes it).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import type { ProjectInfo } from '@hammoc/shared';

const { mobile } = vi.hoisted(() => ({ mobile: { value: false } }));
vi.mock('../../../hooks/useIsMobile', () => ({ useIsMobile: () => mobile.value }));
vi.mock('../HamiTabContent', () => ({
  HamiTabContent: ({ overlay, onNavigate }: { overlay: boolean; onNavigate?: () => void }) => (
    <button type="button" data-testid="tab-content" data-overlay={String(overlay)} onClick={onNavigate}>content</button>
  ),
}));

import { HamiWindowHost } from '../HamiWindowHost';
import { usePanelStore } from '../../../stores/panelStore';
import { useHamiTabStore } from '../../../stores/hamiTabStore';
import { useProjectStore } from '../../../stores/projectStore';
import { usePreferencesStore } from '../../../stores/preferencesStore';

let goTo: (path: string) => void = () => {};
function Nav() {
  const navigate = useNavigate();
  goTo = (path) => navigate(path);
  return null;
}
const renderHost = (path: string) =>
  render(<MemoryRouter initialEntries={[path]}><Nav /><HamiWindowHost /></MemoryRouter>);

describe('HamiWindowHost', () => {
  beforeEach(() => {
    mobile.value = false;
    usePreferencesStore.setState({ preferences: {}, loaded: true });
    useProjectStore.setState({
      projects: [
        { projectSlug: 'p1', originalPath: 'C:/work/p1' } as ProjectInfo,
        { projectSlug: 'res', originalPath: 'C:/h/.hammoc/representative', isRepresentativeResidence: true } as ProjectInfo,
      ],
    });
    usePanelStore.setState({ hamiWindowOpen: true, activePanel: null, panelSide: 'right', panelWidth: 360 });
    useHamiTabStore.setState({ raised: false });
  });

  it("a project screen shows the window as the panel's own frame, covering the side", () => {
    renderHost('/project/p1/board');
    const panel = screen.getByTestId('quick-panel');
    expect(panel).toHaveAttribute('data-variant', 'custom');
    expect(panel).toHaveAttribute('aria-label', 'Hami 창');
    expect(panel).toHaveStyle({ width: '360px' });
    expect(screen.getByTestId('hami-window-title')).toHaveTextContent('Hami');
    expect(screen.getByTestId('tab-content')).toHaveAttribute('data-overlay', 'false');
    expect(screen.queryByTestId('quick-panel-backdrop')).not.toBeInTheDocument();
  });

  // RU-03.2.2 v2 #17: the page's dialogs and drawers are `fixed … z-50` drawn before the
  // window — on the same layer the window won and covered their right side (save, ×).
  it('on a computer it sits under the page dialogs (z-50) and above the page; a phone sheet and the editor lift keep theirs', () => {
    const layer = () => screen.getByTestId('quick-panel').className.match(/\bz-(\S+)/)?.[0];
    const { unmount } = renderHost('/project/p1/settings');
    expect(layer()).toBe('z-[45]');
    unmount();
    mobile.value = true;
    const phone = renderHost('/project/p1/settings');
    expect(layer()).toBe('z-50');
    expect(screen.getByTestId('quick-panel-backdrop').className).toContain('z-40');
    phone.unmount();
    mobile.value = false;
    useHamiTabStore.setState({ raised: true });
    renderHost('/project/p1/settings');
    expect(layer()).toBe('z-[70]');
  });

  it('Escape and the close button close it', () => {
    renderHost('/project/p1');
    fireEvent.keyDown(screen.getByLabelText('패널 닫기'), { key: 'Escape' });
    expect(usePanelStore.getState().hamiWindowOpen).toBe(false);
    act(() => usePanelStore.getState().openHamiWindow());
    fireEvent.click(screen.getByLabelText('패널 닫기'));
    expect(usePanelStore.getState().hamiWindowOpen).toBe(false);
  });

  it('a move from inside closes it', () => {
    renderHost('/settings');
    fireEvent.click(screen.getByTestId('tab-content'));
    expect(usePanelStore.getState().hamiWindowOpen).toBe(false);
  });

  it('a phone gets the covering sheet; the backdrop closes it', () => {
    mobile.value = true;
    renderHost('/project/p1/board');
    expect(screen.getByTestId('tab-content')).toHaveAttribute('data-overlay', 'true');
    fireEvent.click(screen.getByTestId('quick-panel-backdrop'));
    expect(usePanelStore.getState().hamiWindowOpen).toBe(false);
  });

  it.each(['/project/p1/session/s1', '/project/res/sessions', '/'])('%s has no window, and arriving there closes it', (path) => {
    renderHost('/project/p1/board');
    expect(screen.getByTestId('quick-panel')).toBeInTheDocument();
    act(() => goTo(path));
    expect(screen.queryByTestId('quick-panel')).not.toBeInTheDocument();
    expect(usePanelStore.getState().hamiWindowOpen).toBe(false);
  });

  it('the quick panel tab state is left alone', () => {
    usePanelStore.setState({ activePanel: 'files' });
    renderHost('/project/p1');
    fireEvent.keyDown(screen.getByLabelText('패널 닫기'), { key: 'Escape' });
    expect(usePanelStore.getState().activePanel).toBe('files');
  });

  it("leaves the chat page's lift above the editor alone (it is the panel tab's there)", () => {
    usePanelStore.setState({ hamiWindowOpen: false, activePanel: 'hami' });
    useHamiTabStore.setState({ raised: true });
    renderHost('/project/p1/session/s1');
    expect(useHamiTabStore.getState().raised).toBe(true);
  });

  it('drops the lift once the window is closed on its own screens', () => {
    usePanelStore.setState({ hamiWindowOpen: true });
    useHamiTabStore.setState({ raised: true });
    renderHost('/project/p1/board');
    expect(screen.getByTestId('quick-panel').className).toContain('z-[70]');
    fireEvent.keyDown(screen.getByLabelText('패널 닫기'), { key: 'Escape' });
    expect(useHamiTabStore.getState().raised).toBe(false);
  });
});
