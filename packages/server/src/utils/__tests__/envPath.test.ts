/**
 * envPath normalization tests
 * Story BS-12: boot-time PATH normalization (ISSUE-109)
 *
 * Covers the pure function only — applyEnvPathNormalization's win32 guard
 * and logging are covered by the Task 4 live-environment verification.
 */

import { describe, it, expect } from 'vitest';
import { normalizeWindowsPath } from '../envPath.js';

const NODE_DIR = 'C:\\Program Files\\nodejs';
const NPM_DIR = 'C:\\Users\\test\\AppData\\Roaming\\npm';

describe('normalizeWindowsPath', () => {
  // Case ①: POSIX drive-form entry is converted to Windows form
  it('converts /c/Program Files/nodejs to C:\\Program Files\\nodejs', () => {
    const result = normalizeWindowsPath('/c/Program Files/nodejs;C:\\Windows', {
      nodeDir: NODE_DIR,
    });
    expect(result.path).toBe('C:\\Program Files\\nodejs;C:\\Windows');
    expect(result.converted).toBe(1);
    expect(result.changed).toBe(true);
  });

  it('converts multiple POSIX entries and uppercases the drive letter', () => {
    const result = normalizeWindowsPath(
      '/d/repo/hammoc/packages/server/node_modules/.bin;/c/Program Files/nodejs',
      { nodeDir: NODE_DIR },
    );
    expect(result.path.split(';')[0]).toBe('D:\\repo\\hammoc\\packages\\server\\node_modules\\.bin');
    expect(result.converted).toBe(2);
  });

  // Case ②: MSYS-internal paths without a drive letter are preserved
  it('preserves /usr/bin and /mingw64/bin verbatim and in order', () => {
    const raw = `${NODE_DIR};/usr/bin;/mingw64/bin;C:\\Windows`;
    const result = normalizeWindowsPath(raw, { nodeDir: NODE_DIR });
    expect(result.path).toBe(raw);
    expect(result.converted).toBe(0);
    expect(result.changed).toBe(false);
  });

  // Case ③: nodeDir prepend when absent / no prepend when present (any case)
  it('prepends nodeDir to the very front when absent', () => {
    const result = normalizeWindowsPath('C:\\Windows;C:\\Windows\\System32', {
      nodeDir: NODE_DIR,
    });
    expect(result.path.split(';')[0]).toBe(NODE_DIR);
    expect(result.prepended).toEqual([NODE_DIR]);
    expect(result.changed).toBe(true);
  });

  it('does not prepend nodeDir when already present with different casing', () => {
    const raw = 'c:\\program files\\NODEJS;C:\\Windows';
    const result = normalizeWindowsPath(raw, { nodeDir: NODE_DIR });
    expect(result.path).toBe(raw);
    expect(result.prepended).toEqual([]);
    expect(result.changed).toBe(false);
  });

  // Case ④: appDataNpmDir prepend / skip when option absent / combined order
  it('prepends appDataNpmDir when absent', () => {
    const raw = `${NODE_DIR};C:\\Windows`;
    const result = normalizeWindowsPath(raw, { nodeDir: NODE_DIR, appDataNpmDir: NPM_DIR });
    expect(result.path).toBe(`${NPM_DIR};${raw}`);
    expect(result.prepended).toEqual([NPM_DIR]);
  });

  it('skips the npm shim step when appDataNpmDir is not provided', () => {
    const raw = `${NODE_DIR};C:\\Windows`;
    const result = normalizeWindowsPath(raw, { nodeDir: NODE_DIR });
    expect(result.path).toBe(raw);
    expect(result.changed).toBe(false);
  });

  it('prepends both in leading order nodeDir → appDataNpmDir when both absent', () => {
    const result = normalizeWindowsPath('C:\\Windows', {
      nodeDir: NODE_DIR,
      appDataNpmDir: NPM_DIR,
    });
    expect(result.path).toBe(`${NODE_DIR};${NPM_DIR};C:\\Windows`);
    expect(result.prepended).toEqual([NODE_DIR, NPM_DIR]);
  });

  // Case ⑤: conversion result colliding with an existing Windows entry is deduped
  it('removes a converted entry that duplicates an existing Windows-form entry', () => {
    const result = normalizeWindowsPath(`${NODE_DIR};/c/Program Files/nodejs;C:\\Windows`, {
      nodeDir: NODE_DIR,
    });
    expect(result.path).toBe(`${NODE_DIR};C:\\Windows`);
    expect(result.converted).toBe(1);
    expect(result.deduped).toBe(1);
    expect(result.changed).toBe(true);
  });

  it('keeps the first-seen original form when duplicates differ in casing', () => {
    const result = normalizeWindowsPath('c:\\windows;C:\\WINDOWS;C:\\Temp', {
      nodeDir: 'c:\\windows',
    });
    expect(result.path).toBe('c:\\windows;C:\\Temp');
    expect(result.deduped).toBe(1);
  });

  // Case ⑥: healthy PATH is a complete no-op
  it('returns changed=false and preserves order for an already-healthy PATH', () => {
    const raw = `${NODE_DIR};${NPM_DIR};C:\\Windows;C:\\Windows\\System32`;
    const result = normalizeWindowsPath(raw, { nodeDir: NODE_DIR, appDataNpmDir: NPM_DIR });
    expect(result.path).toBe(raw);
    expect(result.converted).toBe(0);
    expect(result.deduped).toBe(0);
    expect(result.prepended).toEqual([]);
    expect(result.changed).toBe(false);
  });

  it('preserves a trailing empty entry on an otherwise healthy PATH', () => {
    const raw = `${NODE_DIR};C:\\Windows;`;
    const result = normalizeWindowsPath(raw, { nodeDir: NODE_DIR });
    expect(result.path).toBe(raw);
    expect(result.changed).toBe(false);
  });

  // Case ⑦: empty / undefined PATH is handled safely
  it('builds a PATH from prepends alone when input is an empty string', () => {
    const result = normalizeWindowsPath('', { nodeDir: NODE_DIR, appDataNpmDir: NPM_DIR });
    expect(result.path).toBe(`${NODE_DIR};${NPM_DIR}`);
    expect(result.changed).toBe(true);
  });

  it('handles undefined input the same as an empty string', () => {
    const result = normalizeWindowsPath(undefined, { nodeDir: NODE_DIR });
    expect(result.path).toBe(NODE_DIR);
    expect(result.prepended).toEqual([NODE_DIR]);
    expect(result.changed).toBe(true);
  });

  // Case ⑧: trailing-backslash variant counts as present — no prepend
  it('skips prepend when nodeDir exists with a trailing backslash', () => {
    const raw = 'C:\\Program Files\\nodejs\\;C:\\Windows';
    const result = normalizeWindowsPath(raw, { nodeDir: NODE_DIR });
    expect(result.path).toBe(raw);
    expect(result.prepended).toEqual([]);
    expect(result.changed).toBe(false);
  });

  it('treats trailing-backslash variants as duplicates of each other', () => {
    const result = normalizeWindowsPath(`${NODE_DIR};${NODE_DIR}\\`, { nodeDir: NODE_DIR });
    expect(result.path).toBe(NODE_DIR);
    expect(result.deduped).toBe(1);
  });

  // Case ⑨: bare drive-root entry — the `$` branch of the match pattern
  it('converts a bare drive root /c to C:', () => {
    const result = normalizeWindowsPath(`/c;${NODE_DIR}`, { nodeDir: NODE_DIR });
    expect(result.path).toBe(`C:;${NODE_DIR}`);
    expect(result.converted).toBe(1);
  });

  it('converts a drive root with trailing slash /c/ to C:\\', () => {
    const result = normalizeWindowsPath(`/c/;${NODE_DIR}`, { nodeDir: NODE_DIR });
    expect(result.path).toBe(`C:\\;${NODE_DIR}`);
    expect(result.converted).toBe(1);
  });
});
