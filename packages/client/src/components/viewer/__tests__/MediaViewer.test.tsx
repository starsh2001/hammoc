/**
 * MediaViewer — Story BS-48: the browser's player over the raw file endpoint.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup, fireEvent } from '@testing-library/react';
import { useMediaViewerStore } from '../../../stores/mediaViewerStore';
import i18n from '../../../i18n';

vi.mock('../../../hooks/useIsMobile', () => ({ useIsMobile: () => false }));

import { MediaViewer } from '../MediaViewer';

describe('MediaViewer (BS-48)', () => {
  beforeEach(() => {
    act(() => useMediaViewerStore.getState().closeViewer());
  });

  afterEach(() => {
    cleanup();
    act(() => useMediaViewerStore.getState().closeViewer());
  });

  it('renders nothing while closed', () => {
    render(<MediaViewer />);
    expect(screen.queryByTestId('media-viewer')).toBeNull();
  });

  it('plays a video from the raw endpoint with the browser controls', () => {
    act(() => useMediaViewerStore.getState().openMediaViewer('proj', 'out/demo clip.mp4'));
    render(<MediaViewer />);
    const video = screen.getByTestId('media-viewer-video') as HTMLVideoElement;
    expect(video.getAttribute('src')).toBe('/api/projects/proj/fs/raw?path=out%2Fdemo%20clip.mp4');
    expect(video.controls).toBe(true);
    expect(video.autoplay).toBe(true);
    expect(screen.queryByTestId('media-viewer-audio')).toBeNull();
  });

  it('plays audio with its file name', () => {
    act(() => useMediaViewerStore.getState().openMediaViewer('proj', 'music/song.mp3'));
    render(<MediaViewer />);
    expect(screen.getByTestId('media-viewer-audio').getAttribute('src')).toBe('/api/projects/proj/fs/raw?path=music%2Fsong.mp3');
    expect(screen.getByText('song.mp3')).toBeTruthy();
  });

  it('shows a notice with a download when the browser cannot play the file', () => {
    act(() => useMediaViewerStore.getState().openMediaViewer('proj', 'odd.mov'));
    render(<MediaViewer />);
    fireEvent.error(screen.getByTestId('media-viewer-video'));
    expect(screen.queryByTestId('media-viewer-video')).toBeNull();
    expect(screen.getByText(i18n.t('common:mediaViewer.loadFailed'))).toBeTruthy();
    expect(screen.getAllByRole('link').some((a) => a.getAttribute('href')?.includes('download=true'))).toBe(true);
  });

  it('opens the next file on its own player, not on the previous failure', () => {
    act(() => useMediaViewerStore.getState().openMediaViewer('proj', 'odd.mov'));
    render(<MediaViewer />);
    fireEvent.error(screen.getByTestId('media-viewer-video'));
    act(() => useMediaViewerStore.getState().openMediaViewer('proj', 'good.mp3'));
    expect(screen.getByTestId('media-viewer-audio')).toBeTruthy();
    expect(screen.queryByText(i18n.t('common:mediaViewer.loadFailed'))).toBeNull();
  });

  it('the same file opened again after a failure starts clean (QA M2)', () => {
    act(() => useMediaViewerStore.getState().openMediaViewer('proj', 'growing.mp4'));
    render(<MediaViewer />);
    fireEvent.error(screen.getByTestId('media-viewer-video'));
    expect(screen.queryByTestId('media-viewer-video')).toBeNull();
    act(() => useMediaViewerStore.getState().closeViewer());
    act(() => useMediaViewerStore.getState().openMediaViewer('proj', 'growing.mp4'));
    expect(screen.getByTestId('media-viewer-video')).toBeTruthy();
  });

  it('closes on Escape (AC 4)', () => {
    act(() => useMediaViewerStore.getState().openMediaViewer('proj', 'a.webm'));
    render(<MediaViewer />);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(useMediaViewerStore.getState().openMedia).toBeNull();
  });

  it('closes (stopping playback) from the close button', () => {
    act(() => useMediaViewerStore.getState().openMediaViewer('proj', 'a.webm'));
    render(<MediaViewer />);
    fireEvent.click(screen.getByLabelText(i18n.t('common:mediaViewer.close')));
    expect(useMediaViewerStore.getState().openMedia).toBeNull();
    expect(screen.queryByTestId('media-viewer')).toBeNull();
  });
});
