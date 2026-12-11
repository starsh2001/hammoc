/**
 * HammocScript whitelist lint (Story 54.5, AC2 — SM Decision 3).
 *
 * A pure pass over the Lezer JavaScript syntax tree that WARNS (never blocks —
 * the runner's isolate is the runtime authority) about:
 *  ⑴ a global reference outside the isolate globals, `api`, `arguments` and the names
 *    declared anywhere in the document (a document-wide declaration set, not
 *    scope analysis — a same name declared elsewhere hides a miss, never
 *    raises a false alarm);
 *  ⑵ a name that exists but throws a defined error when used (eval, Function);
 *  ⑶ an `api.<member>` access the definition does not list (typos).
 * Syntax errors are left to the editor's parser; object keys and member names
 * (PropertyName / PropertyDefinition) are never references.
 *
 * The CodeMirror adapter lives in extensions.ts so this module
 * stays testable without a view.
 */

import type { SyntaxNode } from '@lezer/common';
import { javascriptLanguage } from '@codemirror/lang-javascript';
import { HAMMOC_SCRIPT_API_MEMBERS, HAMMOC_SCRIPT_GLOBALS, HAMMOC_SCRIPT_VERSION_GLOBALS } from '@hammoc/shared';

export type HammocLintKind = 'unknownGlobal' | 'unavailable' | 'unknownApiMember';

export interface HammocLintIssue {
  from: number;
  to: number;
  kind: HammocLintKind;
  name: string;
  /** The defined error code of an `unavailable` name. */
  reason?: string;
}

const GLOBALS = new Map(HAMMOC_SCRIPT_GLOBALS.map((g) => [g.name, g]));
/** Newer-Node isolate globals (RU-14 13th pass #7): known — no unknownGlobal
 * warning — but never suggested by completion (a floor-version server lacks
 * them). */
const VERSION_GLOBALS = new Set(HAMMOC_SCRIPT_VERSION_GLOBALS);
const API_MEMBERS = new Set(HAMMOC_SCRIPT_API_MEMBERS.map((m) => m.name));
/** Bindings the language itself provides inside a script body. */
const LANGUAGE_BINDINGS = new Set(['api', 'arguments']);

/** Names the document declares: variables, functions, classes, parameters,
 * catch parameters and shorthand destructuring — with or without a default
 * (`const { a } = …`, `const { a = 1 } = …`). */
function declaredNames(source: string, top: SyntaxNode): Set<string> {
  const names = new Set<string>();
  const cursor = top.cursor();
  do {
    if (cursor.name === 'VariableDefinition') {
      names.add(source.slice(cursor.from, cursor.to));
    } else if (cursor.name === 'PatternProperty') {
      // `{ a }` and `{ a = 1 }` bind the property name itself (RU-15 #11 —
      // the default value adds `Equals <expr>` siblings, never a rename);
      // `{ a: b }` has a ':' child and binds a VariableDefinition, which the
      // branch above already collects.
      const node = cursor.node;
      let renamed = false;
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.name === ':') {
          renamed = true;
          break;
        }
      }
      const first = node.firstChild;
      if (!renamed && first && first.name === 'PropertyName') {
        names.add(source.slice(first.from, first.to));
      }
    }
  } while (cursor.next());
  return names;
}

export function lintHammocScript(source: string): HammocLintIssue[] {
  const tree = javascriptLanguage.parser.parse(source);
  const top = tree.topNode;
  const declared = declaredNames(source, top);
  const issues: HammocLintIssue[] = [];
  const cursor = top.cursor();
  do {
    if (cursor.name === 'VariableName') {
      const name = source.slice(cursor.from, cursor.to);
      const global = GLOBALS.get(name);
      if (global?.unavailable !== undefined && !declared.has(name)) {
        issues.push({ from: cursor.from, to: cursor.to, kind: 'unavailable', name, reason: global.unavailable });
      } else if (!global && !VERSION_GLOBALS.has(name) && !LANGUAGE_BINDINGS.has(name) && !declared.has(name)) {
        issues.push({ from: cursor.from, to: cursor.to, kind: 'unknownGlobal', name });
      }
      if (name === 'api' && !declared.has('api')) {
        const member = memberAfter(cursor.node);
        if (member) {
          const memberName = source.slice(member.from, member.to);
          if (!API_MEMBERS.has(memberName)) {
            issues.push({ from: member.from, to: member.to, kind: 'unknownApiMember', name: memberName });
          }
        }
      }
    }
  } while (cursor.next());
  return issues;
}

/** `api.x` / `api?.x` → the PropertyName node of `x` (this node is the object). */
function memberAfter(node: SyntaxNode): SyntaxNode | null {
  const parent = node.parent;
  if (!parent || parent.name !== 'MemberExpression' || parent.firstChild?.from !== node.from) return null;
  let next = node.nextSibling;
  while (next && next.name !== 'PropertyName') {
    if (next.name === '[') return null; // computed access — not checked
    next = next.nextSibling;
  }
  return next;
}
