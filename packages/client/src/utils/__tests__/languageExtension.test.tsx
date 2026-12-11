/**
 * Async grammar loading (Story BS-28, AC 9–10): one package per extension, plaintext → null,
 * and the hook starts plain and fills in the grammar once it arrives.
 */

import { describe, it, expect, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { loadLanguageExtension, useLanguageExtension } from '../languageExtension';

// Records which grammar packages were actually imported
const { imported } = vi.hoisted(() => ({ imported: [] as string[] }));

vi.mock('@codemirror/lang-javascript', () => {
  imported.push('javascript');
  return { javascript: (opts?: object) => ({ lang: 'javascript', opts }) };
});
vi.mock('@codemirror/lang-python', () => {
  imported.push('python');
  return { python: () => ({ lang: 'python' }) };
});
vi.mock('@codemirror/lang-json', () => {
  imported.push('json');
  return { json: () => ({ lang: 'json' }) };
});
vi.mock('@codemirror/lang-markdown', () => {
  imported.push('markdown');
  return { markdown: () => ({ lang: 'markdown' }) };
});
vi.mock('@codemirror/lang-html', () => {
  imported.push('html');
  return { html: () => ({ lang: 'html' }) };
});
vi.mock('@codemirror/lang-css', () => {
  imported.push('css');
  return { css: () => ({ lang: 'css' }) };
});
vi.mock('@codemirror/lang-go', () => {
  imported.push('go');
  return { go: () => ({ lang: 'go' }) };
});
vi.mock('@codemirror/lang-rust', () => {
  imported.push('rust');
  return { rust: () => ({ lang: 'rust' }) };
});
vi.mock('@codemirror/lang-java', () => {
  imported.push('java');
  return { java: () => ({ lang: 'java' }) };
});
vi.mock('@codemirror/lang-cpp', () => {
  imported.push('cpp');
  return { cpp: () => ({ lang: 'cpp' }) };
});
vi.mock('@codemirror/lang-yaml', () => {
  imported.push('yaml');
  return { yaml: () => ({ lang: 'yaml' }) };
});

describe('loadLanguageExtension', () => {
  it('fetches only the package for the opened file', async () => {
    expect(await loadLanguageExtension('scripts/main.py')).toEqual({ lang: 'python' });
    expect(imported).toEqual(['python']);
  });

  it('maps TS/TSX to the javascript grammar with the right dialect flags', async () => {
    expect(await loadLanguageExtension('src/App.tsx')).toEqual({ lang: 'javascript', opts: { typescript: true, jsx: true } });
    expect(await loadLanguageExtension('src/index.TS')).toEqual({ lang: 'javascript', opts: { typescript: true } });
  });

  it('resolves null for unknown or missing extensions (plaintext)', async () => {
    expect(await loadLanguageExtension('Makefile')).toBeNull();
    expect(await loadLanguageExtension('notes.txt')).toBeNull();
  });
});

describe('useLanguageExtension', () => {
  it('is null (plain text) until the grammar arrives, then the grammar', async () => {
    const { result } = renderHook(() => useLanguageExtension('config/app.yaml'));
    expect(result.current).toBeNull();
    await waitFor(() => expect(result.current).toEqual({ lang: 'yaml' }));
  });

  it('drops the previous grammar as soon as the path changes', async () => {
    const { result, rerender } = renderHook(({ path }) => useLanguageExtension(path), {
      initialProps: { path: 'a.json' },
    });
    await waitFor(() => expect(result.current).toEqual({ lang: 'json' }));
    rerender({ path: 'b.go' });
    expect(result.current).toBeNull();
    await waitFor(() => expect(result.current).toEqual({ lang: 'go' }));
  });

  it('stays null for plaintext and for no file', () => {
    const { result } = renderHook(() => useLanguageExtension(null));
    expect(result.current).toBeNull();
  });
});
