/**
 * RU-13.6 v2 #5 — a new service worker must not reload a tab over an unsaved edit. With no unsaved
 * edit the tab reloads as before; with one, the reload waits and a banner offers it instead.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { Suspense, useState } from 'react';
import mainSource from '../../main.tsx?raw';
import viteConfigSource from '../../../vite.config.ts?raw';

type Listener = (event: { isUpdate?: boolean; isExternal?: boolean }) => void;
const workbox = vi.hoisted(() => ({
  listeners: new Map<string, Listener>(),
  constructed: [] as Array<{ url: string; scope?: string }>,
}));
vi.mock('workbox-window', () => ({
  Workbox: class {
    constructor(url: string, options?: { scope?: string }) {
      workbox.constructed.push({ url, scope: options?.scope });
    }
    addEventListener(type: string, listener: Listener) {
      workbox.listeners.set(type, listener);
    }
    register() {
      return Promise.resolve(undefined);
    }
  },
}));

import { registerServiceWorker, useServiceWorkerUpdateStore } from '../serviceWorkerUpdate';
import { hasUnsavedEdits, useUnsavedEdit } from '../unsavedEdits';
import { useFileStore } from '../../stores/fileStore';
import { useBmadCoreConfigStore } from '../../stores/bmadCoreConfigStore';
import { AppUpdateBanner } from '../../components/AppUpdateBanner';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { __resetChunkReloadForTests, lazyChunk, loadChunk } from '../chunkReload';

const staleChunkError = () =>
  new TypeError('Failed to fetch dynamically imported module: http://h/assets/QuickTerminal-old.js');

// An owned lazy piece whose old hashed file is gone after the deploy.
const QuickTerminal = lazyChunk('overlay:quick-terminal', () => Promise.reject(staleChunkError()));
let setShowTerminal: (show: boolean) => void = () => {};
function StaleTerminal() {
  const [show, setShow] = useState(false);
  setShowTerminal = setShow;
  return show ? <QuickTerminal /> : null;
}

const originalLocation = window.location;
let reloadMock: ReturnType<typeof vi.fn>;

async function activate(event: { isUpdate?: boolean; isExternal?: boolean }) {
  await registerServiceWorker();
  const listener = workbox.listeners.get('activated');
  expect(listener).toBeDefined();
  act(() => listener!(event));
}

beforeEach(() => {
  workbox.listeners.clear();
  workbox.constructed.length = 0;
  vi.stubEnv('DEV', false);
  Object.defineProperty(navigator, 'serviceWorker', { value: {}, configurable: true });
  reloadMock = vi.fn();
  Object.defineProperty(window, 'location', { value: { ...originalLocation, reload: reloadMock }, writable: true });
  useServiceWorkerUpdateStore.setState({ reloadDeferred: false });
  sessionStorage.clear();
  __resetChunkReloadForTests();
  useFileStore.setState({ isDirty: false });
  useBmadCoreConfigStore.setState({ dirtyRawDraft: undefined, isSaving: false });
});

afterEach(() => {
  vi.unstubAllEnvs();
  Object.defineProperty(window, 'location', { value: originalLocation, writable: true });
  delete (navigator as { serviceWorker?: unknown }).serviceWorker;
});

describe('service worker update reload (RU-13.6 v2 #5)', () => {
  it('registers sw.js at the app base itself', async () => {
    await registerServiceWorker();
    expect(workbox.constructed).toEqual([{ url: '/sw.js', scope: '/' }]);
  });

  it('reloads at once when nothing is unsaved', async () => {
    await activate({ isUpdate: true });
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(useServiceWorkerUpdateStore.getState().reloadDeferred).toBe(false);
  });

  it('does not reload on the very first install', async () => {
    await activate({ isUpdate: false, isExternal: false });
    expect(reloadMock).not.toHaveBeenCalled();
  });

  it('defers the reload over a dirty file editor and the banner reloads on request', async () => {
    useFileStore.setState({ isDirty: true });
    render(<AppUpdateBanner />);
    expect(screen.queryByTestId('app-update-banner')).toBeNull();

    // Another tab installed the new build — the case that used to wipe this tab's edit.
    await activate({ isExternal: true });

    expect(reloadMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('app-update-banner').textContent).toContain(
      '새 버전이 있습니다 — 저장한 뒤 새로고침하세요.',
    );
    fireEvent.click(screen.getByTestId('app-update-reload'));
    expect(reloadMock).toHaveBeenCalledTimes(1);
  });

  it('counts a BMad Raw draft and queued form edits as unsaved', () => {
    expect(hasUnsavedEdits()).toBe(false);
    useBmadCoreConfigStore.setState({ dirtyRawDraft: 'x: 1' });
    expect(hasUnsavedEdits()).toBe(true);
    useBmadCoreConfigStore.setState({ dirtyRawDraft: undefined, isSaving: true });
    expect(hasUnsavedEdits()).toBe(true);
  });

  it('counts a component buffer (runner script editor) only while dirty and mounted', () => {
    const { rerender, unmount } = renderHook(({ dirty }) => useUnsavedEdit(dirty), { initialProps: { dirty: true } });
    expect(hasUnsavedEdits()).toBe(true);
    rerender({ dirty: false });
    expect(hasUnsavedEdits()).toBe(false);
    rerender({ dirty: true });
    unmount();
    expect(hasUnsavedEdits()).toBe(false);
  });

  // RU-13.6 v2 verify3 #5 residual: a deferred tab stays on the old bundle, so every chunk it has
  // not loaded yet is gone from the server — that stale-chunk reload must wait on the edit too.
  it('a stale chunk failing while the reload is deferred does not reload over the unsaved edit', async () => {
    useFileStore.setState({ isDirty: true });
    render(
      <ErrorBoundary>
        <div data-testid="editor">editing</div>
        <Suspense fallback={<div data-testid="terminal-waiting" />}>
          <StaleTerminal />
        </Suspense>
        <AppUpdateBanner />
      </ErrorBoundary>,
    );
    await activate({ isExternal: true });
    expect(reloadMock).not.toHaveBeenCalled();

    // The user opens a piece of the screen (quick-panel terminal) the old bundle never loaded.
    act(() => setShowTerminal(true));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(reloadMock).not.toHaveBeenCalled();
    expect(useFileStore.getState().isDirty).toBe(true);
    // Only that piece waits; the editor and the banner stay on screen (no root error screen).
    expect(screen.getByTestId('editor')).toBeTruthy();
    expect(screen.getByTestId('terminal-waiting')).toBeTruthy();
    expect(screen.getByTestId('app-update-banner')).toBeTruthy();
    // The chunk keeps its one automatic reload for when nothing is unsaved.
    expect(sessionStorage.getItem('chunk-reload-attempted')).toBeNull();
  });

  it('a stale chunk failing with nothing unsaved still reloads once', async () => {
    void loadChunk('overlay:quick-terminal', () => Promise.reject(staleChunkError()));
    await new Promise((r) => setTimeout(r, 0));
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(useServiceWorkerUpdateStore.getState().reloadDeferred).toBe(false);
  });

  it('the app entry uses this registration, not the plugin auto-update register that reloads unconditionally', () => {
    expect(mainSource).toContain('registerServiceWorker()');
    expect(mainSource).not.toContain('virtual:pwa-register');
    expect(viteConfigSource).toContain('injectRegister: false');
    expect(viteConfigSource).not.toContain("registerType: 'autoUpdate'");
  });
});
