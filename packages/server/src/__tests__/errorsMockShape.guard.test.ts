/**
 * Guard — every `vi.mock` of `utils/errors.js` must be a partial mock that
 * spreads the real module (`importOriginal`).
 *
 * Why (RU-08 v2 verify56 #53): `codexErrors.ts` declares
 * `class CodexInvalidRequestError extends SDKError`, so `SDKError` is read the
 * moment the module loads. Hand-written whole-module mocks of `errors.js` that
 * left `SDKError` out made 22 websocket test files die at import (0 tests run)
 * and nobody noticed for a day. A partial mock keeps every real export, so any
 * module that reads an `errors.js` export at load time keeps working.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ERRORS_MODULE = path.join(SRC_ROOT, 'utils', 'errors.ts');

const MOCK_CALL = /vi\.mock\(\s*(['"])([^'"]+)\1\s*(,|\))/g;

/**
 * Returns the 1-based line numbers of `vi.mock` factories in `source` that
 * target the real `utils/errors.ts` (resolved from `fileDir`) without spreading
 * the original module.
 */
function findWholeErrorsMocks(source: string, fileDir: string, errorsModule: string): number[] {
  const offenders: number[] = [];
  for (const m of source.matchAll(MOCK_CALL)) {
    const spec = m[2];
    if (!spec.startsWith('.')) continue;
    const resolved = path.resolve(fileDir, spec.replace(/\.js$/, '.ts'));
    if (path.normalize(resolved).toLowerCase() !== path.normalize(errorsModule).toLowerCase()) continue;
    if (m[3] === ')') continue; // automock keeps every export
    const start = (m.index ?? 0) + m[0].length;
    const next = source.indexOf('vi.mock(', start);
    const factory = source.slice(start, next === -1 ? undefined : next);
    const arrow = factory.indexOf('=>');
    const params = arrow === -1 ? '' : factory.slice(0, arrow);
    const named = /\bimportOriginal\b/.test(params);
    const spreadsInline = /\.\.\.\s*\(\s*await\s+importOriginal\b/.test(factory);
    const bound = /const\s+(\w+)\s*=\s*await\s+importOriginal\b/.exec(factory);
    const spreadsBound = bound !== null && new RegExp(`\\.\\.\\.\\s*${bound[1]}\\b`).test(factory);
    if (!named || !(spreadsInline || spreadsBound)) {
      offenders.push(source.slice(0, m.index ?? 0).split('\n').length);
    }
  }
  return offenders;
}

function listTestFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listTestFiles(full, out);
    else if (/\.test\.ts$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe('errors.js mock shape guard (RU-08 v2 verify56 #53)', () => {
  const fakeDir = path.join(SRC_ROOT, 'handlers', '__tests__');

  it('flags a whole-module mock and accepts the partial forms', () => {
    const whole = `vi.mock('../../utils/errors.js', () => ({\n  parseSDKError: vi.fn(),\n}));`;
    const inline = `vi.mock('../../utils/errors.js', async (importOriginal) => ({\n  ...(await importOriginal<typeof import('../../utils/errors.js')>()),\n  parseSDKError: vi.fn(),\n}));`;
    const bound = `vi.mock('../../utils/errors.js', async (importOriginal) => {\n  const actual = await importOriginal<typeof import('../../utils/errors.js')>();\n  return { ...actual, parseSDKError: vi.fn() };\n});`;
    const other = `vi.mock('../../utils/logger.js', () => ({ createLogger: vi.fn() }));`;
    expect(findWholeErrorsMocks(whole, fakeDir, ERRORS_MODULE)).toEqual([1]);
    expect(findWholeErrorsMocks(inline, fakeDir, ERRORS_MODULE)).toEqual([]);
    expect(findWholeErrorsMocks(bound, fakeDir, ERRORS_MODULE)).toEqual([]);
    expect(findWholeErrorsMocks(other, fakeDir, ERRORS_MODULE)).toEqual([]);
  });

  it('every server test that mocks utils/errors.js spreads the real module', () => {
    const offenders: string[] = [];
    for (const file of listTestFiles(SRC_ROOT)) {
      const lines = findWholeErrorsMocks(fs.readFileSync(file, 'utf8'), path.dirname(file), ERRORS_MODULE);
      for (const line of lines) offenders.push(`${path.relative(SRC_ROOT, file).replace(/\\/g, '/')}:${line}`);
    }
    expect(offenders).toEqual([]);
  });
});
