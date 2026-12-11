/**
 * Language-change toast speaks the NEW language (RU-13.2 v2 verify29 #35).
 *
 * Only English is bundled; every other language is a lazy chunk, and i18next switches the
 * current language only after that chunk has arrived. The toast used to be built right after
 * the switch was *started*, so a language picked for the first time in the tab toasted in the
 * previous language. The shared app instance has every language preloaded by the test setup,
 * so this suite drives a fresh instance whose chunks arrive only when released.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { I18nextProvider } from 'react-i18next';
import i18next, { type i18n as I18n, type ResourceKey } from 'i18next';
import { toast } from 'sonner';
import appI18n, { createLazyLocaleBackend, i18nInitOptions } from '../../../i18n';
import { GlobalSettingsSection } from '../GlobalSettingsSection';
import { usePreferencesStore } from '../../../stores/preferencesStore';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('../../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => ({ codexStatus: null, isLoading: false, error: null, isReady: false, refetch: vi.fn() }),
}));

type Loaders = Record<string, () => Promise<{ default: ResourceKey }>>;
const realLoaders = import.meta.glob<{ default: ResourceKey }>(['../../../locales/*/*.json', '!../../../locales/en/*.json']);

// Every chunk waits until its language is released — a slow network, made controllable.
let gates: Map<string, { promise: Promise<void>; release: () => void }>;
function gate(lng: string) {
  let entry = gates.get(lng);
  if (!entry) {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => { release = resolve; });
    entry = { promise, release };
    gates.set(lng, entry);
  }
  return entry;
}
function gatedLoaders(): Loaders {
  const loaders: Loaders = {};
  for (const [key, load] of Object.entries(realLoaders)) {
    const [, lng, ns] = key.match(/locales\/([^/]+)\/([^/]+)\.json$/)!;
    loaders[`./locales/${lng}/${ns}.json`] = () => (lng === 'ko' ? load() : gate(lng).promise.then(load));
  }
  return loaders;
}

let instance: I18n;
beforeEach(async () => {
  vi.clearAllMocks();
  gates = new Map();
  instance = i18next.createInstance();
  await instance.use(createLazyLocaleBackend(gatedLoaders())).init({
    ...i18nInitOptions,
    resources: { en: { ...i18nInitOptions.resources!.en } },
    lng: 'ko',
    detection: undefined,
  });
  // The store switches the app's i18next; route that to the instance the screen reads.
  vi.spyOn(appI18n, 'changeLanguage').mockImplementation(((lng?: string) => instance.changeLanguage(lng)) as typeof appI18n.changeLanguage);
  usePreferencesStore.setState({
    preferences: { theme: 'dark', defaultModel: '', permissionMode: 'default', chatTimeoutMs: 300000, language: 'ko' },
    overrides: [],
    loaded: true,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

function renderSection() {
  return render(
    <I18nextProvider i18n={instance}>
      <MemoryRouter><GlobalSettingsSection /></MemoryRouter>
    </I18nextProvider>,
  );
}

describe('language change toast (RU-13.2 v2 verify29 #35)', () => {
  it('a language picked for the first time toasts in that language, only once it has loaded', async () => {
    renderSection();
    fireEvent.change(screen.getByLabelText('언어'), { target: { value: 'ja' } });

    // The Japanese chunk is still on its way: no toast yet, and above all no Korean one.
    await act(async () => { await Promise.resolve(); });
    expect(instance.language).toBe('ko');
    expect(toast.success).not.toHaveBeenCalled();

    await act(async () => {
      gate('ja').release();
      await vi.waitFor(() => expect(toast.success).toHaveBeenCalled());
    });
    expect(instance.language).toBe('ja');
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith('言語が変更されました');
  });

  it('switching to the bundled language toasts in that language too', async () => {
    renderSection();
    fireEvent.change(screen.getByLabelText('언어'), { target: { value: 'en' } });
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(toast.success).toHaveBeenCalledWith('Language changed');
  });
});
