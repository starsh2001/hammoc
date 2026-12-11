/**
 * HammocScript completion source (Story 54.5, AC3 — SM Decision 4).
 *
 *  ⑴ after `api.` — the definition's api members (detail = signature,
 *    info = the localized description);
 *  ⑵ after `<handle>.` where the document initializes `<handle>` with
 *    `= await api.session(` — the session-handle members (a static
 *    heuristic, not type inference: a destructured or passed-around handle
 *    gets no proposals);
 *  ⑶ while typing an identifier — `api` and the isolate globals of the
 *    definition (names marked unavailable are left out). Declared names and
 *    keywords come from lang-javascript's own sources, which do not propose
 *    built-in globals.
 */

import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import {
  HAMMOC_SCRIPT_API_MEMBERS,
  HAMMOC_SCRIPT_GLOBALS,
  HAMMOC_SCRIPT_HANDLE_MEMBERS,
  type HammocScriptApiMember,
} from '@hammoc/shared';

/** Localized description of a member (`handle` = a session-handle member). */
export type DescribeMember = (name: string, handle: boolean) => string | undefined;

const NO_COMPLETE_IN = new Set(['String', 'TemplateString', 'LineComment', 'BlockComment', 'RegExp']);

const IDENTIFIER_OPTIONS: Completion[] = [
  { label: 'api', type: 'variable' },
  ...HAMMOC_SCRIPT_GLOBALS.filter((g) => g.unavailable === undefined).map((g) => ({ label: g.name, type: 'variable' })),
];

const HANDLE_INIT = /([A-Za-z_$][\w$]*)\s*=\s*await\s+api\s*\.\s*session\s*\(/g;

/** Identifiers the document initializes with `= await api.session(`. */
export function sessionHandleNames(doc: string): Set<string> {
  const names = new Set<string>();
  for (const match of doc.matchAll(HANDLE_INIT)) names.add(match[1]);
  return names;
}

function toOptions(members: readonly HammocScriptApiMember[], handle: boolean, describe?: DescribeMember): Completion[] {
  return members.map((member) => {
    const info = describe?.(member.name, handle);
    return {
      label: member.name,
      type: member.kind === 'function' ? 'method' : 'property',
      detail: member.signature,
      ...(info ? { info } : {}),
    };
  });
}

export function completeHammocScript(context: CompletionContext, describe?: DescribeMember): CompletionResult | null {
  const inner = syntaxTree(context.state).resolveInner(context.pos, -1);
  for (let node: typeof inner | null = inner; node; node = node.parent) {
    // `${…}` inside a template is code again (RU-15.2 v2 #7) — the template
    // string around it does not make the cursor "inside a string".
    if (node.name === 'Interpolation') break;
    if (NO_COMPLETE_IN.has(node.name)) return null;
  }

  const member = context.matchBefore(/([A-Za-z_$][\w$]*)\s*\??\.\s*[\w$]*$/);
  if (member) {
    // `x.api.` is a property named api, not the api object.
    if (member.from > 0 && context.state.sliceDoc(member.from - 1, member.from) === '.') return null;
    const object = /^([A-Za-z_$][\w$]*)/.exec(member.text)![1];
    const from = member.to - /[\w$]*$/.exec(member.text)![0].length;
    if (object === 'api') {
      return { from, options: toOptions(HAMMOC_SCRIPT_API_MEMBERS, false, describe), validFor: /^[\w$]*$/ };
    }
    if (sessionHandleNames(context.state.doc.toString()).has(object)) {
      return { from, options: toOptions(HAMMOC_SCRIPT_HANDLE_MEMBERS, true, describe), validFor: /^[\w$]*$/ };
    }
    return null;
  }

  const word = context.matchBefore(/[A-Za-z_$][\w$]*$/);
  if (!word && !context.explicit) return null;
  return {
    from: word ? word.from : context.pos,
    options: IDENTIFIER_OPTIONS,
    validFor: /^[\w$]*$/,
  };
}
