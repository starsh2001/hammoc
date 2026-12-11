// @vitest-environment jsdom
/**
 * Story 31.1 (Task F.2): 18-key widget matrix — each key renders the right
 * widget and a value change flows to the store's optimistic update; plus the
 * glob preview debounce + shard-folder listing.
 */

import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: unknown) => (typeof opts === 'string' ? opts : key) }),
}));
vi.mock('../../../../../services/api/bmadCoreConfigApi', () => ({
  readBmadConfig: vi.fn().mockResolvedValue({ content: '', mtime: 'M', knownKeys: {}, unknownKeys: {} }),
  patchBmadConfig: vi.fn().mockResolvedValue({ mtime: 'M2' }),
  writeRawBmadConfig: vi.fn().mockResolvedValue({ mtime: 'M2' }),
}));
const searchFiles = vi.fn().mockResolvedValue({ query: '', results: [] });
const listDirectory = vi.fn().mockResolvedValue({ path: '.', entries: [] });
vi.mock('../../../../../services/api/fileSystem', () => ({
  fileSystemApi: {
    searchFiles: (...a: unknown[]) => searchFiles(...a),
    listDirectory: (...a: unknown[]) => listDirectory(...a),
  },
}));

import {
  useBmadCoreConfigStore,
  BMAD_KNOWN_KEYS_MATRIX,
  getAtPath,
  type BmadKeyDef,
} from '../../../../../stores/bmadCoreConfigStore';
import { BmadToggleWidget } from '../BmadToggleWidget';
import { BmadStringWidget } from '../BmadStringWidget';
import { BmadPathWidget } from '../BmadPathWidget';
import { BmadGlobWidget } from '../BmadGlobWidget';
import { BmadArrayWidget } from '../BmadArrayWidget';

function renderWidget(keyDef: BmadKeyDef) {
  switch (keyDef.widget) {
    case 'boolean': return render(<BmadToggleWidget keyDef={keyDef} />);
    case 'string': return render(<BmadStringWidget keyDef={keyDef} />);
    case 'path': return render(<BmadPathWidget keyDef={keyDef} projectSlug="slug" />);
    case 'glob': return render(<BmadGlobWidget keyDef={keyDef} projectSlug="slug" />);
    case 'array': return render(<BmadArrayWidget keyDef={keyDef} />);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  useBmadCoreConfigStore.getState().reset();
  useBmadCoreConfigStore.setState({ projectSlug: 'slug', mtime: 'M', knownKeys: {} });
});

afterEach(() => {
  cleanup();
  useBmadCoreConfigStore.getState().reset();
});

describe('18-key widget matrix renders', () => {
  it.each(BMAD_KNOWN_KEYS_MATRIX.map((k) => [k.id, k] as const))('renders widget for %s', (_id, keyDef) => {
    renderWidget(keyDef);
    expect(screen.getByTestId(`bmad-key-${keyDef.id}`)).toBeInTheDocument();
  });
});

describe('value change → optimistic store update', () => {
  it('toggle widget writes a boolean', () => {
    const keyDef = BMAD_KNOWN_KEYS_MATRIX.find((k) => k.id === 'markdownExploder')!;
    renderWidget(keyDef);
    fireEvent.click(screen.getByTestId('bmad-toggle-markdownExploder'));
    expect(getAtPath(useBmadCoreConfigStore.getState().knownKeys, keyDef.path)).toBe(true);
  });

  it('string widget writes text', () => {
    const keyDef = BMAD_KNOWN_KEYS_MATRIX.find((k) => k.id === 'slashPrefix')!;
    renderWidget(keyDef);
    fireEvent.change(screen.getByTestId('bmad-input-slashPrefix'), { target: { value: 'XCmd' } });
    expect(getAtPath(useBmadCoreConfigStore.getState().knownKeys, keyDef.path)).toBe('XCmd');
  });

  it('path widget writes a path', () => {
    const keyDef = BMAD_KNOWN_KEYS_MATRIX.find((k) => k.id === 'devStoryLocation')!;
    renderWidget(keyDef);
    fireEvent.change(screen.getByTestId('bmad-input-devStoryLocation'), { target: { value: 'docs/v2-stories' } });
    expect(getAtPath(useBmadCoreConfigStore.getState().knownKeys, keyDef.path)).toBe('docs/v2-stories');
  });

  it('array widget add appends an item', () => {
    const keyDef = BMAD_KNOWN_KEYS_MATRIX.find((k) => k.id === 'devLoadAlwaysFiles')!;
    renderWidget(keyDef);
    fireEvent.click(screen.getByTestId('bmad-array-add-devLoadAlwaysFiles'));
    const val = getAtPath(useBmadCoreConfigStore.getState().knownKeys, keyDef.path);
    expect(Array.isArray(val)).toBe(true);
    expect((val as string[]).length).toBe(1);
  });
});

const EPIC_PATTERN_KEY = BMAD_KNOWN_KEYS_MATRIX.find((k) => k.id === 'prd.epicFilePattern')!;

function setShardConfig(prd: Record<string, unknown>) {
  useBmadCoreConfigStore.setState({ knownKeys: { prd } });
}

async function typePattern(value: string) {
  fireEvent.change(screen.getByTestId('bmad-input-prd.epicFilePattern'), { target: { value } });
  await vi.advanceTimersByTimeAsync(500);
}

describe('glob widget preview', () => {
  it('debounces and lists the PRD shard folder after 500ms', async () => {
    vi.useFakeTimers();
    setShardConfig({ prdSharded: true, prdShardedLocation: 'docs/prd' });
    renderWidget(EPIC_PATTERN_KEY);
    fireEvent.change(screen.getByTestId('bmad-input-prd.epicFilePattern'), { target: { value: 'epic-{n}*.md' } });
    expect(listDirectory).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(listDirectory).toHaveBeenCalledWith('slug', 'docs/prd');
    vi.useRealTimers();
  });
});

describe('RU-11.2 v2 regressions', () => {
  it.each(['slashPrefix', 'devStoryLocation', 'prd.epicFilePattern'])(
    '#9 %s holding a YAML number renders as text instead of throwing',
    (id) => {
      const keyDef = BMAD_KNOWN_KEYS_MATRIX.find((k) => k.id === id)!;
      const knownKeys: Record<string, unknown> = {};
      let node = knownKeys;
      keyDef.path.slice(0, -1).forEach((seg) => { node = (node[seg] = {}) as Record<string, unknown>; });
      node[keyDef.path[keyDef.path.length - 1]] = 4;
      useBmadCoreConfigStore.setState({ knownKeys });
      renderWidget(keyDef);
      expect((screen.getByTestId(`bmad-input-${id}`) as HTMLInputElement).value).toBe('4');
    },
  );

  // #24 + verify27 new-B (#46): the preview counts what the dashboard, the story catalog and
  // bmad-auto take — files directly in the PRD shard folder, by the shared epic-file rule.
  it('#24/#46 a glob starting with a wildcard is matched against the shard folder listing', async () => {
    vi.useFakeTimers();
    setShardConfig({ prdSharded: true, prdShardedLocation: 'docs/prd' });
    listDirectory.mockResolvedValueOnce({
      path: 'docs/prd',
      entries: [
        { name: '1-epic-1.md', type: 'file', size: 1, modifiedAt: '' },
        { name: 'notes.md', type: 'file', size: 1, modifiedAt: '' },
      ],
    });
    renderWidget(EPIC_PATTERN_KEY);
    await typePattern('*{n}.md');
    expect(searchFiles).not.toHaveBeenCalled();
    expect(screen.getByTestId('bmad-glob-preview').textContent).toContain('harness.bmad.widgets.glob.matchPreview');
    expect(screen.getByTestId('bmad-glob-preview').textContent).toContain('docs/prd/1-epic-1.md');
    expect(screen.getByTestId('bmad-glob-preview').textContent).not.toContain('notes.md');
    vi.useRealTimers();
  });

  it('#46 counts the shard folder files the readers take — numeric prefix in, folders out, no project search', async () => {
    vi.useFakeTimers();
    setShardConfig({ prdSharded: true, prdShardedLocation: 'docs/prd/' });
    listDirectory.mockResolvedValueOnce({
      path: 'docs/prd',
      entries: [
        { name: 'epic-1.md', type: 'file', size: 1, modifiedAt: '' },
        { name: '6-epic-2-x.md', type: 'file', size: 1, modifiedAt: '' },
        { name: 'notes.md', type: 'file', size: 1, modifiedAt: '' },
        { name: 'epic-3-dir.md', type: 'directory', size: 0, modifiedAt: '' },
      ],
    });
    renderWidget(EPIC_PATTERN_KEY);
    await typePattern('epic-{n}*.md');
    const text = screen.getByTestId('bmad-glob-preview').textContent ?? '';
    expect(listDirectory).toHaveBeenCalledWith('slug', 'docs/prd/');
    expect(searchFiles).not.toHaveBeenCalled();
    expect(text).toContain('docs/prd/epic-1.md');
    expect(text).toContain('docs/prd/6-epic-2-x.md');
    expect(text).not.toContain('notes.md');
    expect(text).not.toContain('epic-3-dir.md');
    vi.useRealTimers();
  });

  it('#46 a pattern without {n} shows the no-number line instead of a count', async () => {
    vi.useFakeTimers();
    setShardConfig({ prdSharded: true, prdShardedLocation: 'docs/prd' });
    renderWidget(EPIC_PATTERN_KEY);
    await typePattern('epic-*.md');
    const text = screen.getByTestId('bmad-glob-preview').textContent ?? '';
    expect(text).toContain('harness.bmad.widgets.glob.noNumber');
    expect(text).not.toContain('harness.bmad.widgets.glob.matchPreview');
    expect(listDirectory).not.toHaveBeenCalled();
    expect(searchFiles).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('#46 sharding off or no shard folder shows the no-preview line', async () => {
    vi.useFakeTimers();
    setShardConfig({ prdSharded: false, prdShardedLocation: 'docs/prd' });
    const { unmount } = renderWidget(EPIC_PATTERN_KEY);
    await typePattern('epic-{n}*.md');
    expect(screen.getByTestId('bmad-glob-preview').textContent).toContain('harness.bmad.widgets.glob.noShardFolder');
    unmount();

    setShardConfig({ prdSharded: true, prdShardedLocation: 'docs/missing' });
    listDirectory.mockRejectedValueOnce(new Error('Directory not found'));
    renderWidget(EPIC_PATTERN_KEY);
    await typePattern('epic-{n}*.md');
    expect(screen.getByTestId('bmad-glob-preview').textContent).toContain('harness.bmad.widgets.glob.noShardFolder');
    expect(searchFiles).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('#46 a glob with no literal (only {n} and *) still previews', async () => {
    vi.useFakeTimers();
    setShardConfig({ prdSharded: true, prdShardedLocation: 'docs/prd' });
    listDirectory.mockResolvedValueOnce({
      path: 'docs/prd',
      entries: [{ name: '3-intro.md', type: 'file', size: 1, modifiedAt: '' }],
    });
    renderWidget(EPIC_PATTERN_KEY);
    await typePattern('{n}*');
    expect(screen.getByTestId('bmad-glob-preview').textContent).toContain('docs/prd/3-intro.md');
    vi.useRealTimers();
  });
});
