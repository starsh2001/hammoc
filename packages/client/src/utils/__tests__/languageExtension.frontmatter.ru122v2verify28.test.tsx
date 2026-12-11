/**
 * RU-12.2 v2 verify28 regression test (verdict #46) — the file editor / Diff viewer
 * language for `.md` and the expanded editor's Markdown language read a leading `---`
 * block as YAML frontmatter, not as a Markdown horizontal rule + setext heading (which
 * painted every frontmatter line in heading style). Real grammars, real syntax trees.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';
import { EditorState, type Extension } from '@codemirror/state';
import { ensureSyntaxTree, language } from '@codemirror/language';

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en', changeLanguage: () => Promise.resolve() } }),
  };
});

/** Every CodeMirror render: its text and the extensions it was given. */
const renders: Array<{ value: string; extensions: Extension[] }> = [];

vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value, extensions }: { value: string; extensions?: Extension[] }) => {
    renders.push({ value, extensions: extensions ?? [] });
    return <textarea data-testid="cm-mock" value={value} readOnly />;
  },
}));

import { loadLanguageExtension } from '../languageExtension';
import { ExpandedTextEditor } from '../../components/editor/ExpandedTextEditor';
import { useTextExpansionStore } from '../../stores/textExpansionStore';

const WITH_FRONTMATTER = '---\ndescription: x\nmodel: y\n---\n# Title\n\nBody text.\n';
const WITHOUT_FRONTMATTER = '# Title\n---\n';

function nodeNames(doc: string, extensions: Extension[]): Set<string> {
  const state = EditorState.create({ doc, extensions });
  expect(state.facet(language)).not.toBeNull();
  const tree = ensureSyntaxTree(state, state.doc.length, 5000);
  expect(tree).not.toBeNull();
  const names = new Set<string>();
  tree!.iterate({ enter: (n) => { names.add(n.name); } });
  return names;
}

function expectFrontmatterParse(names: Set<string>) {
  expect(names.has('Frontmatter')).toBe(true);
  expect(names.has('Key')).toBe(true);
  expect(names.has('ATXHeading1')).toBe(true);
  expect([...names].filter((n) => /SetextHeading|HorizontalRule/.test(n))).toEqual([]);
}

describe('Markdown language reads frontmatter (RU-12.2 v2 #46)', () => {
  afterEach(() => {
    cleanup();
    useTextExpansionStore.getState().close();
    renders.length = 0;
  });

  it('the `.md` file language parses a leading `---` block as YAML', async () => {
    const lang = await loadLanguageExtension('.claude/commands/review.md');
    expect(lang).not.toBeNull();
    expectFrontmatterParse(nodeNames(WITH_FRONTMATTER, [lang!]));
  });

  it('Markdown without frontmatter parses as before', async () => {
    const lang = await loadLanguageExtension('README.md');
    const names = nodeNames(WITHOUT_FRONTMATTER, [lang!]);
    expect(names.has('Frontmatter')).toBe(false);
    expect(names.has('ATXHeading1')).toBe(true);
    expect(names.has('HorizontalRule')).toBe(true);
  });

  it('the expanded editor parses a leading `---` block as YAML', async () => {
    render(<ExpandedTextEditor />);
    useTextExpansionStore.getState().open({
      label: 'Raw',
      content: WITH_FRONTMATTER,
      onChange: () => {},
      isMarkdown: true,
    });
    let extensions: Extension[] = [];
    await waitFor(
      () => {
        const hit = [...renders].reverse().find((r) => r.value === WITH_FRONTMATTER);
        expect(hit).toBeDefined();
        expect(EditorState.create({ extensions: hit!.extensions }).facet(language)).not.toBeNull();
        extensions = hit!.extensions;
      },
      { timeout: 10_000 },
    );
    expectFrontmatterParse(nodeNames(WITH_FRONTMATTER, extensions));
  }, 20_000);
});
