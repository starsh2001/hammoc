/**
 * Stale-chunk recovery (Story BS-28, AC 12–14): one automatic reload per failing chunk, the
 * error state on the second failure, and the guard released only when that chunk loads.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Suspense } from 'react';
import {
  __resetChunkReloadForTests,
  chunkIdOfError,
  clearChunkReloadGuard,
  isChunkLoadError,
  lazyChunk,
  loadChunk,
  reloadOnceForChunk,
} from '../chunkReload';
import { ErrorBoundary } from '../../components/ErrorBoundary';

const GUARD_KEY = 'chunk-reload-attempted';
const chunkError = () => new TypeError('Failed to fetch dynamically imported module: http://h/assets/Page-abc.js');

const originalLocation = window.location;
let reloadMock: ReturnType<typeof vi.fn>;

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  sessionStorage.clear();
  __resetChunkReloadForTests();
  reloadMock = vi.fn();
  Object.defineProperty(window, 'location', {
    value: { ...originalLocation, reload: reloadMock },
    writable: true,
  });
});

afterEach(() => {
  Object.defineProperty(window, 'location', { value: originalLocation, writable: true });
});

describe('isChunkLoadError', () => {
  it('recognises the Chromium, Firefox, Safari and Vite CSS preload messages', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: x'))).toBe(true);
    expect(isChunkLoadError(new TypeError('error loading dynamically imported module: x'))).toBe(true);
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError(new Error('Unable to preload CSS for /assets/a.css'))).toBe(true);
    expect(isChunkLoadError(new Error('boom'))).toBe(false);
    expect(isChunkLoadError(undefined)).toBe(false);
  });
});

describe('loadChunk', () => {
  it('reloads exactly once on the first failure and never settles while the page goes away', async () => {
    let settled = false;
    void loadChunk('page:x', () => Promise.reject(chunkError())).then(
      () => (settled = true),
      () => (settled = true),
    );
    await flush();
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sessionStorage.getItem(GUARD_KEY)!)).toEqual(['page:x']);
    expect(settled).toBe(false);
  });

  it('rethrows on the failure after the reload — no second reload (no loop)', async () => {
    sessionStorage.setItem(GUARD_KEY, JSON.stringify(['page:x']));
    await expect(loadChunk('page:x', () => Promise.reject(chunkError()))).rejects.toThrow(/dynamically imported/);
    expect(reloadMock).not.toHaveBeenCalled();
  });

  it('keeps the guard across boots and clears it only when that chunk loads', async () => {
    sessionStorage.setItem(GUARD_KEY, JSON.stringify(['page:x', 'locale:ko/chat']));
    // Another chunk loading fine must NOT release page:x (a boot-time locale load used to)
    await loadChunk('locale:ko/chat', () => Promise.resolve({ default: {} }));
    expect(JSON.parse(sessionStorage.getItem(GUARD_KEY)!)).toEqual(['page:x']);
    await loadChunk('page:x', () => Promise.resolve({ ok: true }));
    expect(sessionStorage.getItem(GUARD_KEY)).toBeNull();
  });

  it('gives each chunk its own single reload, so two broken chunks cannot alternate forever', async () => {
    void loadChunk('page:a', () => Promise.reject(chunkError()));
    await flush();
    __resetChunkReloadForTests(); // the reload happened — next page life
    void loadChunk('page:b', () => Promise.reject(chunkError()));
    await flush();
    __resetChunkReloadForTests();
    expect(reloadMock).toHaveBeenCalledTimes(2);
    await expect(loadChunk('page:a', () => Promise.reject(chunkError()))).rejects.toThrow();
    await expect(loadChunk('page:b', () => Promise.reject(chunkError()))).rejects.toThrow();
    expect(reloadMock).toHaveBeenCalledTimes(2);
  });

  it('passes non-chunk errors through without reloading', async () => {
    await expect(loadChunk('page:x', () => Promise.reject(new Error('module threw')))).rejects.toThrow('module threw');
    expect(reloadMock).not.toHaveBeenCalled();
  });
});

describe('reloadOnceForChunk / clearChunkReloadGuard', () => {
  it('records every chunk failing in the same page life but reloads once', () => {
    expect(reloadOnceForChunk('locale:ko/chat')).toBe(true);
    expect(reloadOnceForChunk('locale:ko/common')).toBe(true);
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sessionStorage.getItem(GUARD_KEY)!)).toEqual(['locale:ko/chat', 'locale:ko/common']);
  });

  it('tolerates the legacy "1" guard value', () => {
    sessionStorage.setItem(GUARD_KEY, '1');
    expect(reloadOnceForChunk('page:x')).toBe(true);
    expect(JSON.parse(sessionStorage.getItem(GUARD_KEY)!)).toEqual(['page:x']);
    clearChunkReloadGuard('page:x');
    expect(sessionStorage.getItem(GUARD_KEY)).toBeNull();
  });
});

// RU-13.6 v2 #6: Safari's message names no chunk, so the unowned guard id was one fixed string
// that nothing ever clears — the tab recovered from the first deploy only.
describe('unowned failure without a chunk URL (Safari)', () => {
  const safariError = () => new TypeError('Importing a module script failed.');
  let entry: HTMLScriptElement;

  beforeEach(() => {
    entry = document.createElement('script');
    entry.type = 'module';
    entry.src = 'http://h/assets/index-build1.js';
    document.head.appendChild(entry);
  });

  afterEach(() => {
    entry.remove();
  });

  it('gets one reload per deploy, but still only one per build (no loop)', () => {
    expect(reloadOnceForChunk(chunkIdOfError(safariError()))).toBe(true);
    // Same build after the reload: the chunk is still missing — no second reload.
    expect(reloadOnceForChunk(chunkIdOfError(safariError()))).toBe(false);

    // The reload brought the tab onto build 2; the next deploy breaks another unowned chunk.
    __resetChunkReloadForTests();
    entry.src = 'http://h/assets/index-build2.js';
    expect(reloadOnceForChunk(chunkIdOfError(safariError()))).toBe(true);
    expect(reloadMock).toHaveBeenCalledTimes(2);
  });
});

describe('ErrorBoundary + lazy chunk failure (React lazy path)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('second failure of an owned lazy page shows the error screen with a reload button, without reloading', async () => {
    sessionStorage.setItem(GUARD_KEY, JSON.stringify(['page:broken']));
    const Broken = lazyChunk('page:broken', () => Promise.reject(chunkError()));
    render(
      <ErrorBoundary>
        <Suspense fallback={<div>loading</div>}>
          <Broken />
        </Suspense>
      </ErrorBoundary>,
    );
    expect(await screen.findByRole('button', { name: '페이지 새로고침' })).toBeInTheDocument();
    expect(reloadMock).not.toHaveBeenCalled();
  });

  it('first failure of an owned lazy page reloads once and keeps the fallback (no error flash)', async () => {
    const Broken = lazyChunk('page:fresh', () => Promise.reject(chunkError()));
    render(
      <ErrorBoundary>
        <Suspense fallback={<div>loading</div>}>
          <Broken />
        </Suspense>
      </ErrorBoundary>,
    );
    await flush();
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText('loading')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '페이지 새로고침' })).not.toBeInTheDocument();
  });

  it('an unowned chunk error reaching the boundary gets one reload keyed by its message, then the error screen', () => {
    const error = chunkError();
    const Throws = () => {
      throw error;
    };
    const { unmount } = render(
      <ErrorBoundary>
        <Throws />
      </ErrorBoundary>,
    );
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sessionStorage.getItem(GUARD_KEY)!)).toEqual([chunkIdOfError(error)]);
    unmount();

    render(
      <ErrorBoundary>
        <Throws />
      </ErrorBoundary>,
    );
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '페이지 새로고침' })).toBeInTheDocument();
  });
});
