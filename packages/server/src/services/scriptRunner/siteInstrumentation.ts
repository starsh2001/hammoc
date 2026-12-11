/**
 * Execution-site instrumentation (2026-10 hub progress view) — rewrites a
 * script's source so the isolate knows WHERE the script is: which statement
 * last ran on each logical path, and which loops surround it on which
 * iteration. Runs in the container, before the async-family lowering.
 *
 * Text insertions only, never a re-print: the script's own text, layout and
 * line numbers stay as written (no insertion contains a newline), so the
 * lines the isolate reports are the lines of the source the user sees.
 *
 *  · every statement of a statement list (bodies, blocks, switch cases) is
 *    preceded by `T.at(startLine, endLine)` — a compound statement reports its
 *    head line only (its inner statements report themselves);
 *  · every loop (labels included) is wrapped in
 *    `{const F=T.enter(line,kind);try{ LOOP }finally{T.exit(F)}}` — the frame
 *    leaves on break, return and throw alike — and its body starts with
 *    `T.tick(F)`;
 *  · a for-of's iterable passes through `T.of(F, …)` (an array's length is
 *    the loop's total), and a counted for (`i < n` / `i <= n` with `i++` /
 *    `i += 1`) passes its bound through `T.bound(F, i, n)` — the test's own
 *    right operand, read once as written (RU-14.2 v2 #5: a getter or Proxy
 *    bound is a side effect, so the bound is never read a second time).
 *
 * A source the parser does not accept is returned unchanged — the run then
 * simply reports no position (V8 stays the judge of syntax).
 */
import { parse } from 'acorn';

/** Parameter name the tracker reaches the script body under. */
export const SITE_TRACKER_PARAM = '__hammocSite';

type AstNode = {
  type: string;
  start: number;
  end: number;
  loc: { start: { line: number }; end: { line: number } };
  [key: string]: unknown;
};

interface Insertion {
  pos: number;
  /** Order among insertions at the same position: closes (negative) before
   * opens, inner closes first, outer opens first. */
  rank: number;
  text: string;
}

const CLOSE_BASE = -1e9;
const LOOP_TYPES = new Set(['ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement']);
/** Statements reported by their head line only. */
const COMPOUND_TYPES = new Set([
  ...LOOP_TYPES,
  'IfStatement',
  'TryStatement',
  'SwitchStatement',
  'BlockStatement',
  'LabeledStatement',
  'WithStatement',
]);

function isNode(value: unknown): value is AstNode {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}

function children(node: AstNode): AstNode[] {
  const out: AstNode[] = [];
  for (const key of Object.keys(node)) {
    if (key === 'loc') continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) out.push(item);
    } else if (isNode(value)) {
      out.push(value);
    }
  }
  return out;
}

function statementList(node: AstNode): AstNode[] | null {
  if (node.type === 'Program' || node.type === 'BlockStatement' || node.type === 'StaticBlock') return node.body as AstNode[];
  if (node.type === 'SwitchCase') return node.consequent as AstNode[];
  return null;
}

/** `i < n` / `i <= n` over `i++` / `++i` / `i += 1` with a simple bound (a
 * number, a name, or a plain property chain like `items.length`) on one line.
 * The bound is wrapped in place, never re-read: a property chain can still
 * run a getter (RU-14.2 v2 #5). */
function countedLoop(source: string, loop: AstNode): { counter: string; bound: AstNode; kind: 1 | 2 } | null {
  const test = loop.test as AstNode | null;
  const update = loop.update as AstNode | null;
  if (!test || !update || test.type !== 'BinaryExpression') return null;
  const op = test.operator as string;
  if (op !== '<' && op !== '<=') return null;
  const left = test.left as AstNode;
  if (left.type !== 'Identifier') return null;
  const counter = left.name as string;
  const steps =
    (update.type === 'UpdateExpression' &&
      update.operator === '++' &&
      (update.argument as AstNode).type === 'Identifier' &&
      (update.argument as AstNode).name === counter) ||
    (update.type === 'AssignmentExpression' &&
      update.operator === '+=' &&
      (update.left as AstNode).type === 'Identifier' &&
      (update.left as AstNode).name === counter &&
      (update.right as AstNode).type === 'Literal' &&
      (update.right as AstNode).value === 1);
  if (!steps) return null;
  const right = test.right as AstNode;
  const plain = (n: AstNode): boolean =>
    n.type === 'Identifier' ||
    n.type === 'ThisExpression' ||
    (n.type === 'MemberExpression' && !n.computed && !n.optional && plain(n.object as AstNode));
  if (!((right.type === 'Literal' && typeof right.value === 'number') || plain(right))) return null;
  const text = source.slice(right.start, right.end);
  if (text.includes('\n') || text.includes('\r')) return null;
  return { counter, bound: right, kind: op === '<' ? 1 : 2 };
}

export function instrumentScript(source: string): string {
  let program: AstNode;
  try {
    program = parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      // The source is the body of an async function (54.2 contract ⑷).
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
      locations: true,
    }) as unknown as AstNode;
  } catch {
    return source;
  }

  const T = SITE_TRACKER_PARAM;
  const insertions: Insertion[] = [];
  let loopId = 0;
  const open = (pos: number, depth: number, offset: number, text: string) =>
    insertions.push({ pos, rank: depth * 10 + offset, text });
  const close = (pos: number, depth: number, offset: number, text: string) =>
    insertions.push({ pos, rank: CLOSE_BASE - (depth * 10 + offset), text });

  const wrapLoop = (target: AstNode, loop: AstNode, depth: number, loopDepth: number) => {
    const frame = `__hmL${loopId++}`;
    const counted = loop.type === 'ForStatement' ? countedLoop(source, loop) : null;
    open(target.start, depth, 1, `{const ${frame}=${T}.enter(${loop.loc.start.line},${counted ? counted.kind : 0});try{`);
    close(target.end, depth, 1, `}finally{${T}.exit(${frame})}}`);
    const body = loop.body as AstNode;
    const bodyDepth = loopDepth + 1;
    if (body.type === 'BlockStatement') {
      open(body.start + 1, bodyDepth, 5, `${T}.tick(${frame});`);
    } else {
      open(body.start, bodyDepth, -5, `{${T}.tick(${frame});`);
      close(body.end, bodyDepth, -5, '}');
    }
    if (loop.type === 'ForOfStatement') {
      // Own parentheses around the iterable: a parenthesized comma
      // expression's range sits INSIDE its parens, and bare it would become
      // extra call arguments.
      const right = loop.right as AstNode;
      open(right.start, loopDepth + 1, 0, `${T}.of(${frame},(`);
      close(right.end, loopDepth + 1, 0, '))');
    }
    if (counted) {
      // `i < n` → `i < T.bound(F, i, (n))`: the tracker hands the bound back,
      // so the comparison still reads it exactly once.
      open(counted.bound.start, loopDepth + 1, 0, `${T}.bound(${frame},${counted.counter},(`);
      close(counted.bound.end, loopDepth + 1, 0, '))');
    }
  };

  const visit = (node: AstNode, depth: number, parentType: string | null) => {
    const list = statementList(node);
    if (list) {
      for (const stmt of list) {
        if (stmt.type === 'FunctionDeclaration' || stmt.type === 'EmptyStatement' || stmt.directive !== undefined) continue;
        const end = COMPOUND_TYPES.has(stmt.type) ? stmt.loc.start.line : stmt.loc.end.line;
        open(stmt.start, depth + 1, 0, `${T}.at(${stmt.loc.start.line},${end});`);
      }
    }
    if (node.type === 'LabeledStatement' && parentType !== 'LabeledStatement') {
      // The wrap goes OUTSIDE the label chain: `continue label` keeps
      // naming the loop itself.
      let inner = node.body as AstNode;
      let innerDepth = depth + 1;
      while (inner.type === 'LabeledStatement') {
        inner = inner.body as AstNode;
        innerDepth++;
      }
      if (LOOP_TYPES.has(inner.type)) wrapLoop(node, inner, depth, innerDepth);
    } else if (LOOP_TYPES.has(node.type) && parentType !== 'LabeledStatement') {
      wrapLoop(node, node, depth, depth);
    }
    for (const child of children(node)) visit(child, depth + 1, node.type);
  };
  visit(program, 0, null);

  insertions.sort((a, b) => a.pos - b.pos || a.rank - b.rank);
  let out = '';
  let at = 0;
  for (const ins of insertions) {
    out += source.slice(at, ins.pos) + ins.text;
    at = ins.pos;
  }
  return out + source.slice(at);
}
