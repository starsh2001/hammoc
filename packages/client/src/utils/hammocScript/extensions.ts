/**
 * CodeMirror wiring of the HammocScript editor (Story 54.5): JavaScript
 * language + the whitelist linter + the api completion source, with lines
 * wrapped like the other app editors. Loaded lazily by HammocScriptEditor,
 * like the editor itself.
 */

import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { javascript, javascriptLanguage } from '@codemirror/lang-javascript';
import { linter } from '@codemirror/lint';
import { completeHammocScript, type DescribeMember } from './completion';
import { lintHammocScript, type HammocLintIssue } from './lint';

export { lintHammocScript };

export function hammocScriptExtensions(message: (issue: HammocLintIssue) => string, describe: DescribeMember): Extension[] {
  return [
    EditorView.lineWrapping,
    javascript(),
    javascriptLanguage.data.of({ autocomplete: (context: Parameters<typeof completeHammocScript>[0]) => completeHammocScript(context, describe) }),
    linter((view) =>
      lintHammocScript(view.state.doc.toString()).map((issue) => ({
        from: issue.from,
        to: issue.to,
        severity: 'warning' as const,
        message: message(issue),
      })),
    ),
  ];
}
