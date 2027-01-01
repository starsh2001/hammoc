/**
 * RU-10.1.2 v2 #18: the JSON files the engine reads — `<projectRoot>/.mcp.json`,
 * a plugin's MCP files and the settings files (`~/.claude/settings.json`,
 * `.claude/settings.json`, `.claude/settings.local.json`) — are read by the
 * engine as strict JSON: a file with a comment or a trailing comma is skipped
 * whole (measured: none of its MCP servers connect, its `outputStyle` does not
 * apply; the bundled CLI's own words — "The loader skips this file", "Claude Code
 * ignores it"). Hammoc reads those files here the engine's way, so a panel never
 * shows a skipped file's values as in effect, and offers to rewrite such a file
 * in the engine's form ({@link toEngineJson}) instead of editing it in place.
 *
 * A leading UTF-8 BOM and a blank file read as before (`parseJsoncDocument`).
 */

import { isDeepStrictEqual } from 'node:util';
import { createScanner, SyntaxKind } from 'jsonc-parser';
import {
  HARNESS_ERRORS,
  type HarnessEngineJsonTarget,
  type HarnessEngineSkippedFile,
  type HarnessPathRef,
} from '@hammoc/shared';
import { parseJsoncDocument } from './structuredEditor.js';
import { resolveHarnessPath } from './harnessPaths.js';

const BOM = '﻿';

export type EngineJsonParse =
  | { ok: true; value: unknown }
  /** `engineSkipped`: the text is JSONC (comments / trailing commas) the engine skips; false = not JSONC either. */
  | { ok: false; engineSkipped: boolean };

/** Parse a file the engine reads, the way it reads it. Blank text is "no document" (`value: undefined`). */
export function parseEngineJson(source: string): EngineJsonParse {
  const body = source.startsWith(BOM) ? source.slice(BOM.length) : source;
  if (body.trim().length === 0) return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(body) as unknown };
  } catch {
    return { ok: false, engineSkipped: parseJsoncDocument(source).ok };
  }
}

/** True when the text is JSONC the engine skips (comments / trailing commas). */
export function isEngineSkipped(source: string): boolean {
  const doc = parseEngineJson(source);
  return !doc.ok && doc.engineSkipped;
}

const DROPPED = '\u0000';

/**
 * The same document in the engine's form: comments and trailing commas taken
 * out, every other byte kept (a line left blank by a removed comment goes too).
 * Throws HARNESS_PARSE_ERROR for a text that is not JSONC.
 */
export function toEngineJson(source: string): string {
  const jsonc = parseJsoncDocument(source);
  if (!jsonc.ok) {
    const err = new Error('the file is not valid JSON') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PARSE_ERROR.code;
    throw err;
  }
  const bom = source.startsWith(BOM) ? BOM : '';
  const body = source.slice(bom.length);
  const scanner = createScanner(body, false);
  let out = '';
  // A comma waits for the next token: dropped when it closes an object or array.
  let heldComma: number | null = null;
  for (let kind = scanner.scan(); kind !== SyntaxKind.EOF; kind = scanner.scan()) {
    const text = body.slice(scanner.getTokenOffset(), scanner.getTokenOffset() + scanner.getTokenLength());
    if (kind === SyntaxKind.LineCommentTrivia || kind === SyntaxKind.BlockCommentTrivia) {
      out += DROPPED;
      continue;
    }
    if (kind === SyntaxKind.Trivia || kind === SyntaxKind.LineBreakTrivia) {
      out += text;
      continue;
    }
    if (heldComma !== null) {
      if (kind === SyntaxKind.CloseBraceToken || kind === SyntaxKind.CloseBracketToken) {
        out = out.slice(0, heldComma) + DROPPED + out.slice(heldComma + 1);
      }
      heldComma = null;
    }
    if (kind === SyntaxKind.CommaToken) heldComma = out.length;
    out += text;
  }
  // A line that held only what was dropped goes; elsewhere the spaces before a dropped piece go with it.
  const lines = out.split(/(?<=\n)/);
  const kept = lines
    .filter((line) => !(line.includes(DROPPED) && line.replaceAll(DROPPED, '').trim() === ''))
    // eslint-disable-next-line no-control-regex -- NUL is the in-band DROPPED marker this pass removes
    .map((line) => line.replace(/[ \t]*\u0000+/g, ''));
  const result = bom + kept.join('');
  const strict = parseEngineJson(result);
  // The rewrite must be the same document — never a changed value.
  if (!strict.ok || !isDeepStrictEqual(strict.value, jsonc.value)) {
    const err = new Error('could not rewrite the file without changing it') as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PARSE_ERROR.code;
    throw err;
  }
  return result;
}

/** The engine settings file a harness ref names, or null for any other file. */
export function engineSettingsTargetOf(ref: HarnessPathRef): HarnessEngineJsonTarget | null {
  if (ref.scope === 'user') return ref.relativePath === 'settings.json' ? 'user-settings' : null;
  if (ref.relativePath === 'settings.json') return 'project-settings';
  if (ref.relativePath === 'settings.local.json') return 'local-settings';
  return null;
}

/** The record of a settings file the engine skips, as a panel lists it. */
export async function skippedSettingsFile(
  ref: HarnessPathRef,
  read: { mtime: string; version: string },
): Promise<HarnessEngineSkippedFile> {
  const target = engineSettingsTargetOf(ref);
  if (!target) throw new Error(`not an engine settings file: ${ref.relativePath ?? ''}`);
  const { absolutePath } = await resolveHarnessPath(ref);
  return {
    target,
    ...(ref.scope === 'project' && ref.projectSlug ? { projectSlug: ref.projectSlug } : {}),
    absoluteFile: absolutePath,
    mtime: read.mtime,
    version: read.version,
  };
}

/**
 * HARNESS_ENGINE_UNREADABLE: Hammoc does not write a file the engine skips — an
 * edit kept there would not take effect either. `skipped` (when known) lets a
 * lister report the file instead of failing.
 */
export function throwEngineSkipped(fileLabel: string, skipped?: HarnessEngineSkippedFile): never {
  const err = new Error(`the engine skips ${fileLabel}: comments or trailing commas are not JSON`) as NodeJS.ErrnoException & {
    engineSkipped?: HarnessEngineSkippedFile;
  };
  err.code = HARNESS_ERRORS.HARNESS_ENGINE_UNREADABLE.code;
  if (skipped) err.engineSkipped = skipped;
  throw err;
}

/**
 * A harness read refused because the path is not a file — a folder where a settings file
 * goes (RU-10.1.2 v2 verify25 #33). The engine passes over such a settings layer as one
 * that says nothing and merges the others (measured with the bundled CLI's
 * `plugin list --json`: exit 0, the other layers decide). A panel listing what the
 * settings files say reads it the same way — nothing from it, the list still renders, the
 * file named so the person can fix it — and a write to it stays refused.
 */
export function isNotAFile(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === HARNESS_ERRORS.HARNESS_NOT_A_FILE.code;
}

/** The skipped file a HARNESS_ENGINE_UNREADABLE error carries, or null for any other error. */
export function engineSkippedOf(err: unknown): HarnessEngineSkippedFile | null {
  const e = err as { code?: string; engineSkipped?: HarnessEngineSkippedFile } | null;
  return e?.code === HARNESS_ERRORS.HARNESS_ENGINE_UNREADABLE.code && e.engineSkipped ? e.engineSkipped : null;
}
