/**
 * Async CodeMirror grammar loading (Story BS-28).
 *
 * Each extension maps to a dynamic import of exactly one `@codemirror/lang-*` package, so
 * opening a .py file fetches the Python grammar and nothing else. Editors open as plain text
 * and get the grammar reconfigured in once it arrives (see useLanguageExtension).
 */

import { useEffect, useState } from 'react';
import type { LanguageSupport } from '@codemirror/language';
import { loadChunk } from './chunkReload';

/**
 * Markdown that may open with a YAML frontmatter block — every Markdown editor's language
 * (file editor, Diff viewer, expanded editor, the harness Raw/body editors). Plain
 * `markdown()` does not know frontmatter: it reads the opening `---` as a horizontal rule
 * and the `key: value` lines plus the closing `---` as a setext heading, painting them in
 * heading style. `yamlFrontmatter` parses a leading `---` block as YAML and the rest as
 * Markdown; a document that does not open with `---` parses as plain Markdown
 * (RU-11.1.1 v2 verify26 new-A, RU-12.2 v2 #46).
 */
export const loadMarkdownLanguage = (): Promise<LanguageSupport> =>
  Promise.all([import('@codemirror/lang-markdown'), import('@codemirror/lang-yaml')]).then(
    ([md, yaml]) => yaml.yamlFrontmatter({ content: md.markdown() }),
  );

const EXTENSION_TO_LOADER: Record<string, () => Promise<LanguageSupport>> = {
  '.ts': () => import('@codemirror/lang-javascript').then((m) => m.javascript({ typescript: true })),
  '.tsx': () => import('@codemirror/lang-javascript').then((m) => m.javascript({ typescript: true, jsx: true })),
  '.js': () => import('@codemirror/lang-javascript').then((m) => m.javascript()),
  '.jsx': () => import('@codemirror/lang-javascript').then((m) => m.javascript({ jsx: true })),
  '.json': () => import('@codemirror/lang-json').then((m) => m.json()),
  '.md': loadMarkdownLanguage,
  '.html': () => import('@codemirror/lang-html').then((m) => m.html()),
  '.css': () => import('@codemirror/lang-css').then((m) => m.css()),
  '.py': () => import('@codemirror/lang-python').then((m) => m.python()),
  '.go': () => import('@codemirror/lang-go').then((m) => m.go()),
  '.rs': () => import('@codemirror/lang-rust').then((m) => m.rust()),
  '.java': () => import('@codemirror/lang-java').then((m) => m.java()),
  '.c': () => import('@codemirror/lang-cpp').then((m) => m.cpp()),
  '.cpp': () => import('@codemirror/lang-cpp').then((m) => m.cpp()),
  '.h': () => import('@codemirror/lang-cpp').then((m) => m.cpp()),
  '.yaml': () => import('@codemirror/lang-yaml').then((m) => m.yaml()),
  '.yml': () => import('@codemirror/lang-yaml').then((m) => m.yaml()),
};

function extensionOf(filePath: string): string | null {
  const lastDotIndex = filePath.lastIndexOf('.');
  return lastDotIndex === -1 ? null : filePath.slice(lastDotIndex).toLowerCase();
}

/**
 * Load the CodeMirror LanguageSupport for a file path.
 * Resolves null for unknown extensions (plaintext).
 */
export function loadLanguageExtension(filePath: string): Promise<LanguageSupport | null> {
  const ext = extensionOf(filePath);
  const loader = ext ? EXTENSION_TO_LOADER[ext] : undefined;
  if (!ext || !loader) return Promise.resolve(null);
  return loadChunk(`grammar:${ext}`, loader);
}

/**
 * The grammar for `filePath`, or null until it arrives (and for plaintext). A grammar chunk
 * that still fails after the one automatic reload is thrown during render, so the root
 * ErrorBoundary shows its reload screen instead of silently staying plain forever.
 */
export function useLanguageExtension(filePath: string | null): LanguageSupport | null {
  const [loaded, setLoaded] = useState<{ path: string; lang: LanguageSupport | null } | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (!filePath) return;
    let alive = true;
    loadLanguageExtension(filePath).then(
      (lang) => {
        if (alive) setLoaded({ path: filePath, lang });
      },
      (err: unknown) => {
        if (alive) setError(err);
      },
    );
    return () => {
      alive = false;
    };
  }, [filePath]);

  if (error) throw error;
  return loaded && loaded.path === filePath ? loaded.lang : null;
}
