/**
 * Story 30.3 (Task 2.2): apply the three `secretsPolicy` modes to a payload
 * before it is written into the bundle.
 *
 * Two operating shapes, mirroring `detectSecretsInValue` / `detectSecretsInText`:
 *
 *   1. `applyPolicyToValue` walks a JSON-like value (mcp config, settings.json
 *      hooks block). For `excluded` the matched leaf is deleted from its
 *      parent; for `placeholder` the secret part of the leaf is rewritten as
 *      `${ENV_REF_NAME}` using `secretPlaceholderNamer`; for
 *      `included-explicit` the value is left untouched.
 *
 *   2. `applyPolicyToText` walks line-oriented text (CLAUDE.md, agent body,
 *      command body). For `excluded` the offending line is replaced with the
 *      sentinel `<< SECRET REMOVED >>` so line numbers stay stable; for
 *      `placeholder` every secret substring on that line is rewritten as
 *      `${ENV_REF_NAME}`; for `included-explicit` the text is unchanged.
 *
 *   3. `applyPolicyToYamlText` / `applyPolicyToMarkdown` / `applyPolicyToYaml`
 *      do the same to YAML — a markdown file's frontmatter block, a `.yaml`
 *      file — as YAML: only the secret value (or comment) changes, and the
 *      result must read as the same document. A line-wise sentinel there
 *      broke the file for its reader (RU-10.2.1 v2 verify9 new-A).
 *
 * Both return per-call counters that the caller aggregates into the
 * `ImportApplySummary` (well, the export equivalent — same idea: surface to
 * the user how many secrets were affected).
 */

import { isDeepStrictEqual } from 'node:util';
import { isMap, isSeq, parseDocument, Scalar, visit } from 'yaml';
import {
  ENV_REF_RE,
  SECRET_PATTERNS,
  shannonEntropy,
  type SecretPattern,
} from './secretHeuristic.js';
import { namePlaceholder, type NamePlaceholderInput } from './secretPlaceholderNamer.js';
import type { BundleItemDomain, SecretsPolicy } from '@hammoc/shared';
import { findFrontmatter } from './frontmatterSlice.js';

export const SECRET_REMOVED_TEXT_PLACEHOLDER = '<< SECRET REMOVED >>';

export interface ApplyPolicyValueInput {
  policy: SecretsPolicy;
  domain: BundleItemDomain;
  cardName: string;
  hookEvent?: string;
  /** Root-relative path prefix for matched dot-paths (e.g. `mcpServers.context7`). */
  pathPrefix?: string[];
  value: unknown;
  /** Bundle-wide placeholder names; a fresh registry per call when omitted. */
  names?: PlaceholderNameRegistry;
}

export interface ApplyPolicyValueResult {
  value: unknown;
  removedCount: number;
  replacedCount: number;
}

export interface ApplyPolicyTextInput {
  policy: SecretsPolicy;
  domain: BundleItemDomain;
  cardName: string;
  hookEvent?: string;
  text: string;
  /** Bundle-wide placeholder names; a fresh registry per call when omitted. */
  names?: PlaceholderNameRegistry;
}

export interface ApplyPolicyTextResult {
  text: string;
  removedCount: number;
  replacedCount: number;
}

const BASE64_NON_ALPHA_RE = /[0-9+/=]/;

function matchPasses(s: string, pat: SecretPattern): boolean {
  if (pat.minEntropy === undefined) return true;
  return shannonEntropy(s) >= pat.minEntropy && BASE64_NON_ALPHA_RE.test(s);
}

/** Iterate every secret substring inside `text`. */
function* iterateSecretMatches(text: string): Generator<{ start: number; end: number; raw: string; pat: SecretPattern }> {
  for (const pat of SECRET_PATTERNS) {
    const re = pat.re.global ? pat.re : new RegExp(pat.re.source, pat.re.flags + 'g');
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const raw = m[0];
      if (matchPasses(raw, pat)) {
        yield { start: m.index, end: m.index + raw.length, raw, pat };
      }
      if (m.index === re.lastIndex) re.lastIndex += 1;
    }
  }
}

function stripEnvRefs(text: string): string {
  return text.replace(ENV_REF_RE, '');
}

function containsSecret(text: string): boolean {
  const stripped = stripEnvRefs(text);
  for (const _ of iterateSecretMatches(stripped)) {
    return true;
  }
  return false;
}

/**
 * Hands out placeholder ENV names for one export (RU-10.2.1 #13). The
 * numeric suffix that keeps two different secrets apart has to span every
 * card in the bundle — two cards whose names normalize alike (`github-x`,
 * `github_x`) otherwise both get `${GITHUB_X_API_KEY}` and the importer can
 * no longer supply them separately. The same secret value under the same
 * base name keeps one name, so one credential maps to one variable.
 */
export class PlaceholderNameRegistry {
  private readonly byBase = new Map<string, Map<string, string>>();
  private readonly used = new Set<string>();

  /** Keep `name` (a reference the text already holds) from being handed to a different secret. */
  reserve(name: string): void {
    this.used.add(name);
  }

  assign(baseName: string, raw: string): string {
    let assigned = this.byBase.get(baseName);
    if (!assigned) {
      assigned = new Map();
      this.byBase.set(baseName, assigned);
    }
    const existing = assigned.get(raw);
    if (existing) return existing;
    let name = baseName;
    for (let n = 2; this.used.has(name); n += 1) name = `${baseName}_${n}`;
    this.used.add(name);
    assigned.set(raw, name);
    return name;
  }
}

/**
 * Replace every secret substring inside `text` with the ENV-ref produced by
 * `makeName`. Existing `${FOO}` references are masked first (same length, so
 * offsets stay put) — detection ignores them, and a long reference name must
 * not be read as a secret and rewritten into `${${…}}` (RU-10.2.1 #8).
 * Overlapping matches from different patterns are merged into one span so no
 * tail of a secret survives next to its placeholder.
 */
function replaceSecretsInText(text: string, makeName: (raw: string) => string): { text: string; replacedCount: number } {
  const masked = text.replace(ENV_REF_RE, (ref) => '\0'.repeat(ref.length));
  const spans: Array<{ start: number; end: number }> = [];
  for (const m of iterateSecretMatches(masked)) spans.push({ start: m.start, end: m.end });
  if (spans.length === 0) return { text, replacedCount: 0 };

  spans.sort((a, b) => a.start - b.start);
  const merged: typeof spans = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s.start < last.end) last.end = Math.max(last.end, s.end);
    else merged.push({ ...s });
  }

  let out = '';
  let cursor = 0;
  for (const s of merged) {
    out += text.slice(cursor, s.start);
    out += '${' + makeName(text.slice(s.start, s.end)) + '}';
    cursor = s.end;
  }
  out += text.slice(cursor);
  return { text: out, replacedCount: merged.length };
}

export function applyPolicyToText(input: ApplyPolicyTextInput): ApplyPolicyTextResult {
  const { policy, domain, cardName, hookEvent, text } = input;
  if (policy === 'included-explicit') {
    return { text, removedCount: 0, replacedCount: 0 };
  }
  if (!text) {
    return { text, removedCount: 0, replacedCount: 0 };
  }

  if (policy === 'excluded') {
    // Replace each offending line with the sentinel so line numbers stay
    // stable for downstream tools that index by line. The split keeps each
    // line ending (even indices are lines, odd ones their `\n` / `\r\n`), so
    // everything but a secret line comes back byte-for-byte — a CRLF file
    // re-joined with `\n` alone read as changed in the import preview
    // (RU-11.3 v2 verify11 #38).
    const parts = text.split(/(\r?\n)/);
    let removed = 0;
    for (let i = 0; i < parts.length; i += 2) {
      if (containsSecret(parts[i])) {
        parts[i] = SECRET_REMOVED_TEXT_PLACEHOLDER;
        removed += 1;
      }
    }
    return { text: parts.join(''), removedCount: removed, replacedCount: 0 };
  }

  // placeholder
  const names = input.names ?? new PlaceholderNameRegistry();
  let idx = 0;
  const result = replaceSecretsInText(text, (raw) => {
    const base: NamePlaceholderInput = {
      domain,
      fieldPath: `body:${idx}`,
      cardName,
      hookEvent,
    };
    idx += 1;
    return names.assign(namePlaceholder(base), raw);
  });
  return { text: result.text, removedCount: 0, replacedCount: result.replacedCount };
}

/** `value` with every `${NAME}` in `rawByName` turned back into the secret it stands for. */
function restoreSecrets(value: unknown, rawByName: Map<string, string>): unknown {
  const restore = (s: string) =>
    s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (ref, name: string) => rawByName.get(name) ?? ref);
  if (typeof value === 'string') return restore(value);
  if (Array.isArray(value)) return value.map((item) => restoreSecrets(item, rawByName));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [restore(k), restoreSecrets(v, rawByName)]),
    );
  }
  return value;
}

interface YamlScalarSpan {
  node: Scalar;
  start: number;
  end: number;
  /** Inside a flow list / map, where `[ ] { } ,` are structure. */
  flow: boolean;
}

/** The sentinel as a YAML value — quoted, so it reads as one string in any context. */
const YAML_REMOVED_VALUE = `'${SECRET_REMOVED_TEXT_PLACEHOLDER}'`;
const YAML_REMOVED_COMMENT = `# ${SECRET_REMOVED_TEXT_PLACEHOLDER}`;

/**
 * `segment` (YAML source outside every scalar — indicators, `key:` colons,
 * comments) with each comment that holds a secret replaced by a sentinel
 * comment. `null` when a secret sits outside a comment (a tag, an anchor):
 * there is no value to swap it for.
 */
function removeSecretComments(segment: string): { text: string; removed: number } | null {
  const parts = segment.split(/(\r?\n)/);
  let removed = 0;
  for (let i = 0; i < parts.length; i += 2) {
    if (!containsSecret(parts[i])) continue;
    const hash = parts[i].indexOf('#');
    if (hash < 0 || containsSecret(parts[i].slice(0, hash))) return null;
    parts[i] = parts[i].slice(0, hash) + YAML_REMOVED_COMMENT;
    removed += 1;
  }
  return { text: parts.join(''), removed };
}

/**
 * `text` (one YAML document — a frontmatter block's inner text, a `.yaml`
 * file) with the policy applied the YAML way. Only what holds a secret
 * changes; every other byte stays:
 *
 *   - `excluded`: a scalar holding a secret becomes the quoted sentinel
 *     `'<< SECRET REMOVED >>'` — its key, indentation and list marker stay —
 *     and a comment holding one becomes `# << SECRET REMOVED >>`. Swapping the
 *     whole line took the `key:` shape, the indentation or the `#` with it and
 *     left a file its reader could not parse (RU-10.2.1 v2 verify9 new-A).
 *   - `placeholder`: the secret characters become `${NAME}`; an unquoted value
 *     inside a flow list or map is single-quoted when it gets one, since
 *     `{`/`}` are structure there (RU-10.1.1 verify24 new-A).
 *
 * The result must read as the same document with only those values changed
 * and hold no secret. `null` when the text does not read as YAML or the
 * rewrite would not — the caller picks the fallback (the bundle swaps lines,
 * the harness editor keeps the block and lets its re-scan block).
 */
export function applyPolicyToYamlText(input: ApplyPolicyTextInput): ApplyPolicyTextResult | null {
  const { policy, domain, cardName, hookEvent, text } = input;
  if (policy === 'included-explicit' || !text || !containsSecret(text)) {
    return { text, removedCount: 0, replacedCount: 0 };
  }
  const doc = parseDocument(text);
  if (doc.errors.length > 0) return null;

  const scalars: YamlScalarSpan[] = [];
  visit(doc, {
    Scalar(_key, node, path) {
      if (!node.range) return;
      const parent = [...path].reverse().find((p) => isMap(p) || isSeq(p)) as { flow?: boolean } | undefined;
      scalars.push({ node, start: node.range[0], end: node.range[1], flow: parent?.flow === true });
    },
  });
  scalars.sort((a, b) => a.start - b.start);

  let out = '';
  let cursor = 0;
  let removedCount = 0;
  let replacedCount = 0;
  const rawByName = new Map<string, string>();
  const removedNodes: Scalar[] = [];

  if (policy === 'excluded') {
    const gap = (segment: string): string | null => {
      const r = removeSecretComments(segment);
      if (!r) return null;
      removedCount += r.removed;
      return r.text;
    };
    for (const s of scalars) {
      const raw = text.slice(s.start, s.end);
      if (s.start < cursor || !containsSecret(raw)) continue;
      const before = gap(text.slice(cursor, s.start));
      if (before === null) return null;
      // A block scalar's range runs past its last line break; that break ends
      // the line and stays.
      out += before + YAML_REMOVED_VALUE + /(?:\r?\n)*$/.exec(raw)![0];
      removedNodes.push(s.node);
      removedCount += 1;
      cursor = s.end;
    }
    const rest = gap(text.slice(cursor));
    if (rest === null) return null;
    out += rest;
  } else {
    const names = input.names ?? new PlaceholderNameRegistry();
    let idx = 0;
    const makeName = (raw: string) => {
      const name = names.assign(namePlaceholder({ domain, fieldPath: `body:${idx}`, cardName, hookEvent }), raw);
      idx += 1;
      rawByName.set(name, raw);
      return name;
    };
    const take = (segment: string) => {
      const r = replaceSecretsInText(segment, makeName);
      replacedCount += r.replacedCount;
      return r;
    };
    for (const s of scalars) {
      if (!s.flow || s.node.type !== Scalar.PLAIN || s.start < cursor) continue;
      out += take(text.slice(cursor, s.start)).text;
      const scalar = text.slice(s.start, s.end);
      const r = take(scalar);
      out += r.replacedCount > 0 ? `'${r.text.replace(/'/g, "''")}'` : scalar;
      cursor = s.end;
    }
    out += take(text.slice(cursor)).text;
  }

  if (containsSecret(out)) return null;
  const next = parseDocument(out);
  if (next.errors.length > 0) return null;
  try {
    if (policy === 'excluded') {
      for (const node of removedNodes) node.value = SECRET_REMOVED_TEXT_PLACEHOLDER;
      if (!isDeepStrictEqual(next.toJS(), doc.toJS())) return null;
    } else if (!isDeepStrictEqual(restoreSecrets(next.toJS(), rawByName), doc.toJS())) {
      return null;
    }
  } catch {
    return null;
  }
  return { text: out, removedCount, replacedCount };
}

/**
 * A YAML file (`.yaml` / `.yml`) under the policy: the YAML rule when the
 * file reads as YAML, else the line rule — a secret never stays behind
 * because the file was already broken.
 */
export function applyPolicyToYaml(input: ApplyPolicyTextInput): ApplyPolicyTextResult {
  return applyPolicyToYamlText(input) ?? applyPolicyToText(input);
}

/**
 * A markdown file under the policy: its frontmatter block as YAML
 * (`applyPolicyToYaml`), the BOM, `---` markers and body as text.
 */
export function applyPolicyToMarkdown(input: ApplyPolicyTextInput): ApplyPolicyTextResult {
  const slice = input.policy === 'included-explicit' || !input.text ? null : findFrontmatter(input.text);
  if (!slice?.fences) return applyPolicyToText(input);
  const names = input.names ?? new PlaceholderNameRegistry();
  const head = applyPolicyToYaml({ ...input, names, text: slice.inner });
  const body = applyPolicyToText({ ...input, names, text: input.text.slice(slice.bodyStart) });
  return {
    text: `${slice.fences.open}${head.text}${slice.fences.close}${body.text}`,
    removedCount: head.removedCount + body.removedCount,
    replacedCount: head.replacedCount + body.replacedCount,
  };
}

export function applyPolicyToValue(input: ApplyPolicyValueInput): ApplyPolicyValueResult {
  const { policy, domain, cardName, hookEvent, value } = input;
  if (policy === 'included-explicit') {
    return { value, removedCount: 0, replacedCount: 0 };
  }
  const pathPrefix = input.pathPrefix ?? [];
  let removedCount = 0;
  let replacedCount = 0;
  const names = input.names ?? new PlaceholderNameRegistry();

  const transform = (v: unknown, p: string[]): unknown => {
    if (typeof v === 'string') {
      const stripped = stripEnvRefs(v);
      if (!stripped || !containsSecret(stripped)) {
        return v;
      }
      if (policy === 'excluded') {
        removedCount += 1;
        // Return a sentinel that the caller (e.g. the mcp/hook config walker)
        // will interpret as "delete this leaf" — strings, by themselves, can't
        // disappear from their parent. We use the literal undefined sentinel
        // and let the array/object handlers filter.
        return SECRET_REMOVED_SENTINEL;
      }
      // placeholder — only the secret part of the leaf becomes the reference,
      // so `Bearer `, `--api-key=` and other non-secret text around it stays
      // in the bundle (RU-10.2.1 #14).
      const baseName = namePlaceholder({
        domain,
        cardName,
        hookEvent,
        fieldPath: p.join('.'),
      });
      const rewritten = replaceSecretsInText(v, (raw) => names.assign(baseName, raw));
      replacedCount += rewritten.replacedCount;
      return rewritten.text;
    }
    if (Array.isArray(v)) {
      return v
        .map((item, i) => transform(item, [...p, String(i)]))
        .filter((item) => item !== SECRET_REMOVED_SENTINEL);
    }
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
        const next = transform(child, [...p, k]);
        if (next !== SECRET_REMOVED_SENTINEL) out[k] = next;
      }
      return out;
    }
    return v;
  };

  const result = transform(value, pathPrefix);
  // Top-level scalar might be the sentinel — flatten to undefined for callers.
  return {
    value: result === SECRET_REMOVED_SENTINEL ? undefined : result,
    removedCount,
    replacedCount,
  };
}

const SECRET_REMOVED_SENTINEL = Symbol('secret-removed');
