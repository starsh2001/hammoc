import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const { ensureSharedLink } = createRequire(import.meta.url)('../postinstall.cjs');
const linkType = process.platform === 'win32' ? 'junction' : 'dir';

function makeInstall() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'postinstall-'));
  const shared = path.join(root, 'packages', 'shared');
  mkdirSync(shared, { recursive: true });
  writeFileSync(path.join(shared, 'package.json'), '{"name":"@hammoc/shared"}');
  mkdirSync(path.join(root, 'node_modules', '@hammoc'), { recursive: true });
  return { root, shared, link: path.join(root, 'node_modules', '@hammoc', 'shared') };
}

const leadsTo = (link, target) => realpathSync(link) === realpathSync(target);

test('creates the link when nothing is there', () => {
  const { root, shared, link } = makeInstall();
  try {
    ensureSharedLink(root);
    assert.ok(leadsTo(link, shared));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a link whose target is gone is replaced instead of failing with EEXIST', () => {
  const { root, shared, link } = makeInstall();
  try {
    const gone = path.join(root, 'old-location', 'shared');
    mkdirSync(gone, { recursive: true });
    symlinkSync(gone, link, linkType);
    rmSync(path.join(root, 'old-location'), { recursive: true, force: true });
    ensureSharedLink(root);
    assert.ok(leadsTo(link, shared));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a link into another (stale) install is pointed back at this install', () => {
  const { root, shared, link } = makeInstall();
  const other = mkdtempSync(path.join(os.tmpdir(), 'postinstall-old-'));
  try {
    symlinkSync(other, link, linkType);
    ensureSharedLink(root);
    assert.ok(leadsTo(link, shared));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

// The link is made at install time with one spelling of the install path, and bin/hammoc.js runs
// the same step at start-up with whatever spelling the shell's PATH entry gave (drive-letter case,
// 8.3 short names). On a case-insensitive file system both spellings are the same install, so the
// healthy link must be kept — recreating it fails with EPERM where the link folder is not writable.
const caseInsensitiveFs = (() => {
  const probe = mkdtempSync(path.join(os.tmpdir(), 'postinstall-case-'));
  try {
    const flipped = probe.replace(/postinstall-case-/, 'POSTINSTALL-CASE-');
    try { lstatSync(flipped); return true; } catch { return false; }
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

test('a healthy link is kept when the install path is spelled differently', { skip: !caseInsensitiveFs && 'case-sensitive file system' }, () => {
  const { root, shared, link } = makeInstall();
  try {
    ensureSharedLink(root);
    const before = lstatSync(link, { bigint: true });
    const respelled = path.join(path.dirname(root), path.basename(root).toUpperCase());
    assert.notEqual(respelled, root);
    ensureSharedLink(respelled);
    const after = lstatSync(link, { bigint: true });
    assert.equal(after.ino, before.ino, 'the link was deleted and recreated');
    assert.equal(after.birthtimeNs, before.birthtimeNs, 'the link was deleted and recreated');
    assert.ok(leadsTo(link, shared));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a real installed directory is left alone', () => {
  const { root, link } = makeInstall();
  try {
    mkdirSync(link);
    writeFileSync(path.join(link, 'marker'), 'x');
    ensureSharedLink(root);
    assert.equal(lstatSync(link).isSymbolicLink(), false);
    assert.ok(lstatSync(path.join(link, 'marker')).isFile());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
