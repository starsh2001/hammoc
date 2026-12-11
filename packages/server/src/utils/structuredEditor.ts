/**
 * Story 28.0.5: YAML / JSONC round-trip editor.
 *
 * The goal is to mutate a single key inside a structured config file while
 * preserving the author's comments, blank lines, key order, and quoting style.
 *
 * - YAML  → `yaml` (eemeli) `parseDocument` + `doc.setIn/deleteIn`; only the
 *           pair an op changes is re-rendered and spliced into the source text,
 *           so every other pair keeps its exact bytes (`doc.toString()` would
 *           re-fold long strings and re-pad flow collections — RU-10.1.1 verify6 #17).
 *   NOTE: `js-yaml@4` remains a coexisting dependency for session-meta parsing
 *   elsewhere in the codebase, but has no comment-preservation path and must
 *   not be used for harness edits.
 *
 * - JSONC → `jsonc-parser` `modify` + `applyEdits`. This is the same path VS
 *           Code uses when it edits user `settings.json` — comments and
 *           formatting are preserved.
 *
 * Both entry points throw `HARNESS_PARSE_ERROR` on unparseable input — and on
 * a path that runs through an existing value which cannot hold its next key
 * (RU-10.1.1 verify14 #24) — so the harness controller can surface the
 * envelope and the client can fall back to raw editing.
 *
 * New text is indented by the file's own step (RU-10.1.1 verify14 #23).
 */

import { isDeepStrictEqual } from 'node:util';
import {
  Document,
  Pair,
  YAMLMap,
  isCollection,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parseDocument,
  visit,
  type Node,
} from 'yaml';
import {
  modify,
  applyEdits,
  parse,
  parseTree,
  findNodeAtLocation,
  format,
  printParseErrorCode,
  type FormattingOptions,
  type Node as JsonNode,
  type ParseError,
} from 'jsonc-parser';
import { HARNESS_ERRORS, type HarnessStructuredPatchOp } from '@hammoc/shared';

const BOM = '\uFEFF';

function parseError(format: 'yaml' | 'jsonc', cause: unknown): NodeJS.ErrnoException {
  const err = new Error(`failed to parse ${format}: ${(cause as Error)?.message ?? String(cause)}`) as NodeJS.ErrnoException;
  err.code = HARNESS_ERRORS.HARNESS_PARSE_ERROR.code;
  return err;
}

type PatchPath = HarnessStructuredPatchOp['path'];

/**
 * A path that meets an existing value which cannot hold its next segment — a
 * string, a number, a list under a key — is the file's shape, not the
 * server's failure: 422 like an unparseable file (RU-10.1.1 verify14 #24).
 */
function shapeError(format: 'yaml' | 'jsonc', at: PatchPath, segment: string | number): NodeJS.ErrnoException {
  const where = at.length === 0 ? 'the top level' : at.map(String).join('.');
  const err = new Error(
    `cannot edit ${format}: the value at ${where} cannot hold ${JSON.stringify(segment)}`,
  ) as NodeJS.ErrnoException;
  err.code = HARNESS_ERRORS.HARNESS_PARSE_ERROR.code;
  return err;
}

/** The smallest positive step in `steps`, `fallback` when there is none. */
function smallestStep(steps: number[], fallback: number): number {
  const positive = steps.filter((n) => n > 0);
  return positive.length > 0 ? Math.min(...positive) : fallback;
}

function parseYaml(source: string): Document.Parsed {
  try {
    const doc = parseDocument(source, { keepSourceTokens: true });
    if (doc.errors.length > 0) {
      throw doc.errors[0];
    }
    return doc;
  } catch (cause) {
    throw parseError('yaml', cause);
  }
}

/** The JS value at `path` (scalars unwrapped, collections converted), `undefined` when absent. */
function yamlValueAt(doc: Document.Parsed, path: HarnessStructuredPatchOp['path']): unknown {
  if (!doc.hasIn(path)) return undefined;
  const node = doc.getIn(path, true);
  return isNode(node) ? node.toJS(doc) : node;
}

function lineStartOf(text: string, offset: number): number {
  return text.lastIndexOf('\n', offset - 1) + 1;
}

/**
 * The YAML file's indentation step (RU-10.1.1 verify14 #23): the smallest
 * column step from a block-map key to what the `indent` option places under
 * it — the keys of a block map, or the `-` of a block list (verify15 #23: a
 * file whose only nesting is lists has its step there). A list written flush
 * with its key (`key:\n- a`, step 0) is not a step. Measured on keys and `-`
 * marks, so a block scalar's text does not count; 2 (the library default)
 * when no nesting exists.
 */
function yamlIndentStep(source: string, doc: Document.Parsed): number {
  const column = (node: Node): number => node.range![0] - lineStartOf(source, node.range![0]);
  const steps: number[] = [];
  const visit = (node: unknown): void => {
    if (isMap(node) && !node.flow) {
      for (const pair of node.items) {
        const value = pair.value;
        // A block list's range starts at its first `-`.
        const inner = isMap(value) && !value.flow ? value.items[0]?.key : isSeq(value) && !value.flow ? value : undefined;
        if (isNode(pair.key) && pair.key.range && isNode(inner) && inner.range) {
          steps.push(column(inner) - column(pair.key));
        }
        visit(value);
      }
    } else if (isSeq(node) && !node.flow) {
      node.items.forEach(visit);
    }
  };
  visit(doc.contents);
  return smallestStep(steps, 2);
}

/**
 * Where a YAML set op runs through existing values (RU-10.1.1 verify14 #24):
 * `null` when every existing value on the path can hold its next segment; the
 * path of an empty value (`key:`, `key: ~`) the op fills as a new collection
 * — it holds nothing to lose. Any other value throws HARNESS_PARSE_ERROR.
 */
function yamlFillPath(doc: Document.Parsed, path: PatchPath): PatchPath | null {
  let node: unknown = doc.contents;
  for (let depth = 0; depth < path.length; depth++) {
    const segment = path[depth];
    if (node == null && depth === 0) return null;
    // The index a list takes (`yaml` reads a digit string as one too).
    const index = typeof segment === 'number' ? segment : /^\d+$/.test(segment) ? Number(segment) : NaN;
    if (isSeq(node) ? !Number.isInteger(index) : !isMap(node)) {
      if (depth > 0 && isScalar(node) && node.value == null) return path.slice(0, depth);
      throw shapeError('yaml', path.slice(0, depth), segment);
    }
    if (!doc.hasIn(path.slice(0, depth + 1))) return null;
    node = doc.getIn(path.slice(0, depth + 1), true);
  }
  return null;
}

/**
 * `doc.setIn` that keeps the anchor of the value it replaces (RU-10.1.1
 * verify16 new-alias): `setIn` swaps a collection (or a scalar for a
 * collection) for a new node without the old one's `&name`, so an alias
 * elsewhere lost its anchor. The new value takes the name — as if the anchored
 * value had been rewritten by hand, aliases read the new value.
 */
function setInKeepingAnchor(doc: Document.Parsed, path: PatchPath, value: unknown): void {
  const old = doc.hasIn(path) ? doc.getIn(path, true) : undefined;
  const anchor = isScalar(old) || isCollection(old) ? old.anchor : undefined;
  doc.setIn(path, value);
  if (!anchor) return;
  let node = doc.getIn(path, true);
  if (node === old) return;
  if (!isScalar(node) && !isCollection(node)) {
    node = doc.createNode(node);
    doc.setIn(path, node);
  }
  (node as { anchor?: string }).anchor = anchor;
}

/**
 * Refuse an op that leaves an alias without its anchor (RU-10.1.1 verify16
 * new-alias) — deleting an anchored value, or replacing a value an anchor sits
 * inside: the text would not read back as YAML. HARNESS_PARSE_ERROR, so
 * nothing is written and the client can fall back to raw editing.
 */
function assertAliasesResolve(doc: Document.Parsed, path: PatchPath): void {
  const anchors = new Set<string>();
  let dangling = null as string | null;
  visit(doc, {
    Alias(_key, alias) {
      if (anchors.has(alias.source)) return undefined;
      dangling = alias.source;
      return visit.BREAK;
    },
    Node(_key, node) {
      if ((isScalar(node) || isCollection(node)) && node.anchor) anchors.add(node.anchor);
    },
  });
  if (dangling === null) return;
  const err = new Error(
    `cannot edit yaml: the edit at ${path.map(String).join('.')} removes the anchor &${dangling} that the alias *${dangling} refers to`,
  ) as NodeJS.ErrnoException;
  err.code = HARNESS_ERRORS.HARNESS_PARSE_ERROR.code;
  throw err;
}

/** Offset just past the line that `offset` sits on (past its EOL, or the end of text). */
function lineEndAfter(text: string, offset: number): number {
  if (offset > 0 && text[offset - 1] === '\n') return offset;
  const nl = text.indexOf('\n', offset);
  return nl === -1 ? text.length : nl + 1;
}

/** Where a block-map pair's text ends: past the line holding its value (and any inline comment). */
function pairEnd(text: string, pair: Pair): number {
  const key = pair.key as Node;
  const value = pair.value as Node | null;
  const end = Math.max(key.range?.[2] ?? 0, value?.range?.[2] ?? 0, value?.range?.[1] ?? 0);
  return lineEndAfter(text, end);
}

/**
 * Render one `key: value` pair on its own — no line folding, flow collections
 * keep the padding style of the text they replace — indented to `indent`.
 * An alias in it refers to an anchor elsewhere in the file (checked by
 * `assertAliasesResolve`), so the lone pair does not check alias order
 * (RU-10.1.1 verify16 new-alias).
 */
function renderPair(key: unknown, value: unknown, indent: string, flowPadding: boolean, step: number): string {
  const mini = new Document(null);
  const map = new YAMLMap();
  map.items.push(new Pair(isNode(key) ? key : mini.createNode(key), isNode(value) ? value : mini.createNode(value)));
  mini.contents = map as unknown as typeof mini.contents;
  const text = mini
    .toString({ lineWidth: 0, flowCollectionPadding: flowPadding, indent: step, verifyAliasOrder: false })
    .replace(/\n$/, '');
  return text
    .split('\n')
    .map((line, i) => (i === 0 || line.length === 0 ? line : indent + line))
    .join('\n');
}

/**
 * Whether a `renderPair` text ends on a value that keeps its trailing line
 * breaks (`|+`) — its last line break is the text's own, so the line after it
 * must be the next content: every blank line that follows joins the value.
 */
function keepsTrailingBreaks(rendered: string): boolean {
  return rendered.endsWith('\n');
}

/** Length of the run of whitespace-only lines starting at `at` (the rest of `at`'s line included). */
function blankLinesAt(text: string, at: number): number {
  return /^(?:[ \t]*\r?\n)*/.exec(text.slice(at))![0].length;
}

/** A detached copy of `node` without the comments that stay in the source text around it. */
function detached<T extends Node>(node: T): T {
  const copy = node.clone() as T;
  copy.commentBefore = undefined;
  copy.comment = undefined;
  copy.spaceBefore = undefined;
  return copy;
}

function hasFlowPadding(text: string, node: Node): boolean {
  return /\s/.test(text[(node.range?.[0] ?? 0) + 1] ?? '');
}

/**
 * Apply one op by editing only the text of the pair it changes (RU-10.1.1
 * verify6 #17·new-17b) — `Document.toString()` re-emits every node with its
 * own defaults (80-column folding, padded flow collections), so untouched
 * neighbours changed shape. The op runs on the parsed document (same set/delete
 * semantics as before); only the changed pair is re-rendered and spliced in.
 */
function applyYamlOp(source: string, op: HarnessStructuredPatchOp): string {
  const { path, value } = op;
  const before = parseYaml(source);
  if (value === undefined) {
    // Idempotent delete: an absent target (or intermediate) is already deleted.
    if (!before.hasIn(path)) return source;
  } else if (before.hasIn(path) && isDeepStrictEqual(yamlValueAt(before, path), value)) {
    // Same value — leave its text (quotes, flow style) as written.
    return source;
  }

  const fill = value === undefined ? null : yamlFillPath(before, path);
  const step = yamlIndentStep(source, before);
  const after = parseYaml(source);
  if (after.contents == null) {
    after.contents = after.createNode({}) as unknown as typeof after.contents;
  }
  if (fill) setInKeepingAnchor(after, fill, after.createNode(typeof path[fill.length] === 'number' ? [] : {}));
  if (value === undefined) after.deleteIn(path);
  else setInKeepingAnchor(after, path, value);
  assertAliasesResolve(after, path);

  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const withEol = (text: string): string => (eol === '\n' ? text : text.replace(/\n/g, eol));
  const wholeDocument = (): string =>
    after.toString({ lineWidth: 0, flowCollectionPadding: /[[{] /.test(source), indent: step });

  // Walk the chain of block maps the path runs through.
  const root = before.contents;
  if (root != null && !(isMap(root) && !root.flow)) return wholeDocument();
  let map = root as YAMLMap | null;
  let anchor: { pair: Pair; depth: number } | null = null;
  for (let depth = 0; depth < path.length; depth++) {
    const seg = path[depth];
    const pair = map?.items.find((p) => (isScalar(p.key) ? p.key.value : p.key) === seg) as Pair | undefined;
    if (!pair) {
      // A key the walk cannot see but the document can (e.g. `1:` vs '1') — re-render the parent.
      if (before.hasIn(path.slice(0, depth + 1))) break;
      // Missing key: insert a new pair at the end of this block map.
      const newValue = after.getIn(path.slice(0, depth + 1), true);
      if (map == null || map.items.length === 0) {
        const lead = source.length === 0 || source.endsWith('\n') ? '' : eol;
        return `${source}${lead}${withEol(renderPair(seg, newValue, '', false, step))}${eol}`;
      }
      const first = map.items[0].key as Node;
      const indent = source.slice(lineStartOf(source, first.range![0]), first.range![0]);
      if (indent.trim() !== '') return wholeDocument();
      const at = pairEnd(source, map.items[map.items.length - 1] as Pair);
      const rendered = renderPair(seg, newValue, indent, false, step);
      const text = indent + withEol(rendered);
      // A value that keeps its trailing line breaks reads blank lines after it as its own (verify8 new-17d).
      const keeps = keepsTrailingBreaks(rendered);
      return source[at - 1] === '\n'
        ? `${source.slice(0, at)}${text}${eol}${source.slice(keeps ? at + blankLinesAt(source, at) : at)}`
        : `${source.slice(0, at)}${eol}${text}${keeps ? eol : ''}`;
    }
    anchor = { pair, depth };
    const next = pair.value;
    if (depth < path.length - 1 && !(isMap(next) && !next.flow)) break;
    map = next as YAMLMap;
  }
  if (!anchor) return wholeDocument();

  const { pair, depth } = anchor;
  const key = pair.key as Node;
  const keyStart = key.range![0];
  const lineStart = lineStartOf(source, keyStart);
  const indent = source.slice(lineStart, keyStart);
  if (indent.trim() !== '') return wholeDocument();

  if (value === undefined && depth === path.length - 1) {
    // Delete the pair's lines (comment lines above it stay).
    const end = pairEnd(source, pair);
    if (end === source.length && !source.endsWith('\n') && lineStart > 0) {
      return source.slice(0, lineStart).replace(/\r?\n$/, '');
    }
    return source.slice(0, lineStart) + source.slice(end);
  }

  // Replace the pair `key: value` text (an inline comment after a one-line value stays as written).
  const oldValue = pair.value as Node | null;
  const rendered = after.getIn(path.slice(0, depth + 1), true);
  // `setIn` keeps a plain JS value as given; make it a node so it can take the old flow style.
  const newValue = isNode(rendered) ? detached(rendered) : after.createNode(rendered);
  let padding = false;
  if (isCollection(oldValue) && oldValue.flow) {
    padding = hasFlowPadding(source, oldValue);
    if (isCollection(newValue)) newValue.flow = true;
  }
  let end = oldValue?.range ? oldValue.range[1] : key.range![1];
  while (end > keyStart && (source[end - 1] === '\n' || source[end - 1] === '\r')) end--;
  if (!oldValue?.range || oldValue.range[0] === oldValue.range[1]) {
    // `key:` with no value — the colon is part of what gets replaced.
    const colon = source.indexOf(':', key.range![1]);
    if (colon !== -1) end = Math.max(end, colon + 1);
  }
  let text = renderPair(detached(key), newValue, indent, padding, step);
  // The old value's comment where the rendered text cannot keep it as text
  // (RU-10.1.1 verify7 new-17c): a block scalar's header comment lies inside
  // the replaced text, and a line-end comment left after a value that now ends
  // on a block scalar line would become part of that scalar. Both go on the
  // new value, where the renderer writes a comment that stays one.
  const comments: string[] = [];
  if (isScalar(oldValue) && (oldValue.type === 'BLOCK_LITERAL' || oldValue.type === 'BLOCK_FOLDED') && oldValue.comment) {
    comments.push(oldValue.comment);
  }
  // (`key: # note` with no value: the space before `#` is in the replaced text.)
  const lineEndComment = /^[ \t]*#([^\r\n]*)/.exec(source.slice(end));
  const isComment = lineEndComment !== null && (lineEndComment[0][0] !== '#' || /\s/.test(source[end - 1]));
  if (lineEndComment && isComment && text.includes('\n')) {
    end += lineEndComment[0].length;
    comments.push(lineEndComment[1]);
  }
  if (comments.length > 0) {
    newValue.comment = comments.join('\n');
    text = renderPair(detached(key), newValue, indent, padding, step);
  }
  // Blank lines after the value (RU-10.1.1 verify8 new-17d): those inside the
  // old value's range are its own (`|+` keeps them) and go with it, and a new
  // value that keeps its trailing line breaks would read every one as its own.
  const gap = source.slice(end, end + blankLinesAt(source, end));
  const firstBreak = /^[ \t]*\r?\n/.exec(gap)?.[0] ?? '';
  if (keepsTrailingBreaks(text)) {
    const lineBreak = firstBreak.replace(/^[ \t]+/, '') || eol;
    return source.slice(0, keyStart) + withEol(text) + lineBreak + source.slice(end + gap.length);
  }
  const cut = Math.min(end + gap.length, Math.max(end + firstBreak.length, oldValue?.range?.[1] ?? end));
  return source.slice(0, keyStart) + withEol(text) + firstBreak + source.slice(cut);
}

/**
 * Apply structured patches to a YAML source string while preserving comments,
 * blank lines, key order — and the exact text of every pair an op does not change.
 */
export function applyYamlPatch(source: string, ops: HarnessStructuredPatchOp[]): string {
  parseYaml(source);
  let current = source;
  for (const op of ops) {
    if (!op.path || op.path.length === 0) {
      throw parseError('yaml', new Error('patch op requires a non-empty path'));
    }
    current = applyYamlOp(current, op);
  }
  return current;
}

const JSONC_PARSE_OPTIONS = { allowTrailingComma: true, disallowComments: false };

/**
 * The JSONC file's indentation (RU-10.1.1 verify14 #23): tabs when a member
 * line is tab-indented, else the smallest step from a container's line to
 * its member lines. Measured on members, so comment lines do not count; two
 * spaces when no member starts its own line (one-line or empty files).
 */
function jsoncIndent(text: string): Pick<FormattingOptions, 'insertSpaces' | 'tabSize'> {
  const leadOf = (offset: number): string => /^[ \t]*/.exec(text.slice(lineStartOf(text, offset)))![0];
  const steps: number[] = [];
  let tabs = false;
  const visit = (container: JsonNode | undefined): void => {
    if (!container || (container.type !== 'object' && container.type !== 'array')) return;
    const outer = leadOf(container.offset);
    for (const member of container.children ?? []) {
      const lead = text.slice(lineStartOf(text, member.offset), member.offset);
      if (/^[ \t]+$/.test(lead)) {
        if (lead.includes('\t')) tabs = true;
        else if (!outer.includes('\t')) steps.push(lead.length - outer.length);
      }
      visit(member.type === 'property' ? member.children?.[1] : member);
    }
  };
  visit(parseTree(text, [], JSONC_PARSE_OPTIONS));
  return tabs ? { insertSpaces: false, tabSize: 1 } : { insertSpaces: true, tabSize: smallestStep(steps, 2) };
}

/**
 * Check a JSONC set op against the values its path runs through (RU-10.1.1
 * verify14 #24), by `modify`'s own rule for the parent it edits: the deepest
 * existing value on the path must be an object for a key or an array for an
 * index. An empty value there (`null`) holds nothing to lose and is replaced
 * by what the rest of the path builds — the objects / arrays `modify` makes
 * for missing keys. Any other value throws HARNESS_PARSE_ERROR.
 */
function fitJsoncOp(text: string, op: HarnessStructuredPatchOp): HarnessStructuredPatchOp {
  const tree = parseTree(text, [], JSONC_PARSE_OPTIONS);
  if (!tree || op.value === undefined) return op;
  for (let depth = op.path.length - 1; depth >= 0; depth--) {
    const parent = findNodeAtLocation(tree, op.path.slice(0, depth));
    if (!parent) continue;
    const segment = op.path[depth];
    if ((parent.type === 'object' && typeof segment === 'string') || (parent.type === 'array' && typeof segment === 'number')) {
      return op;
    }
    if (parent.type === 'null' && depth > 0) {
      const value = op.path
        .slice(depth)
        .reduceRight<unknown>((inner, seg) => (typeof seg === 'string' ? { [seg]: inner } : [inner]), op.value);
      return { path: op.path.slice(0, depth), value };
    }
    throw shapeError('jsonc', op.path.slice(0, depth), segment);
  }
  return op;
}

/**
 * Apply structured patches to a JSONC source string while preserving comments
 * and formatting. Inserts missing intermediate objects as needed (matches
 * `jsonc-parser` `modify` default behavior).
 */
export function applyJsoncPatch(source: string, ops: HarnessStructuredPatchOp[]): string {
  // A leading UTF-8 BOM is not JSONC to `jsonc-parser`; edit the text after it
  // and put it back, so a BOM file reads and writes like any other (RU-10.1.2 #11).
  const bom = source.startsWith(BOM) ? BOM : '';
  const body = source.slice(bom.length);
  // Validate the source up front — `modify` silently starts from `{}` on
  // garbage input, which would quietly erase the user's file. Feed the
  // official errors array to catch unterminated strings, missing values, etc.
  if (body.trim().length > 0) {
    const errors: ParseError[] = [];
    parse(body, errors, JSONC_PARSE_OPTIONS);
    if (errors.length > 0) {
      const first = errors[0];
      throw parseError('jsonc', new Error(`${printParseErrorCode(first.error)} at offset ${first.offset}`));
    }
  }

  const formattingOptions: FormattingOptions = {
    ...jsoncIndent(body),
    eol: body.includes('\r\n') ? '\r\n' : '\n',
  };

  let current = body;
  for (const requested of ops) {
    if (!requested.path || requested.path.length === 0) {
      throw parseError('jsonc', new Error('patch op requires a non-empty path'));
    }
    const op = fitJsoncOp(current, requested);
    // Idempotent delete: `modify(undefined)` throws "Can not delete…" when the
    // target (or any intermediate) does not exist; treat that as a no-op so
    // callers can apply delete patches without first probing state.
    if (op.value === undefined) {
      const tree = parseTree(current, [], JSONC_PARSE_OPTIONS);
      const target = tree && findNodeAtLocation(tree, op.path);
      if (!target) continue;
      // `modify` removes an array's last element up to two characters before
      // the parent's end — it assumes a line break before `]`, so on `[a, b]`
      // it cuts the separator and leaves b's last character. Cut from the end
      // of the element before it to the end of this one instead.
      const siblings = target.parent?.type === 'array' ? target.parent.children ?? [] : [];
      if (siblings.length > 1 && siblings[siblings.length - 1] === target) {
        const previous = siblings[siblings.length - 2];
        current = current.slice(0, previous.offset + previous.length) + current.slice(target.offset + target.length);
        continue;
      }
    }
    // `modify` takes `undefined` to mean "remove", matching HarnessStructuredPatchOp.value semantics.
    // It runs without formatting options: with them, `jsonc-parser` re-formats
    // every line the edit touches, so a one-line neighbour object or hook group
    // on that line was spread over many (RU-10.1.1 verify6 #20). Only the text
    // the edit inserts is formatted — an empty container it fills included.
    const edits = modify(current, op.path, op.value, {});
    current = applyEdits(current, edits);
    const [edit] = edits;
    if (edits.length !== 1 || edit.content.length === 0) continue;
    let begin = edit.offset;
    let end = edit.offset + edit.content.length;
    const before = current.slice(0, begin).match(/[{[]\s*$/);
    const after = current.slice(end).match(/^\s*[}\]]/);
    if (before && after) {
      begin -= before[0].length;
      end += after[0].length;
    }
    const formatEdits = format(current, { offset: begin, length: end - begin }, { ...formattingOptions, keepLines: false });
    current = applyEdits(current, formatEdits);
  }

  return bom + current;
}

/**
 * Parse a JSONC settings document the one way every harness reader does
 * (RU-10.1.2 #11) — the same rules `applyJsoncPatch` accepts on write: comments
 * and trailing commas allowed, a leading UTF-8 BOM ignored, blank text read as
 * "no document" (`value: undefined`). `ok: false` when the text is not JSONC.
 */
export function parseJsoncDocument(source: string): { ok: true; value: unknown } | { ok: false } {
  const body = source.startsWith(BOM) ? source.slice(BOM.length) : source;
  if (body.trim().length === 0) return { ok: true, value: undefined };
  const errors: ParseError[] = [];
  const value = parse(body, errors, { allowTrailingComma: true, disallowComments: false }) as unknown;
  return errors.length > 0 ? { ok: false } : { ok: true, value };
}
