#!/usr/bin/env node
'use strict';

// Link @hammoc/shared into node_modules after npm install.
// In workspace (development) mode, npm handles this via symlinks.
// In global/standalone install, we need to create the link manually
// so the server can resolve `import ... from '@hammoc/shared'`.
// bin/hammoc.js runs the same step at start-up (npx may skip postinstall).

const fs = require('fs');
const path = require('path');

// The native realpath asks the OS for the canonical path; the JS one only follows links and keeps
// the caller's spelling, so on Windows the same folder reached through a different drive-letter
// case or an 8.3 short name compares unequal.
function realpathOrNull(p) {
  try { return fs.realpathSync.native(p); } catch { /* fall back below */ }
  try { return fs.realpathSync(p); } catch { return null; }
}

function ensureSharedLink(root) {
  const sharedPkg = path.resolve(root, 'packages', 'shared');
  const nmScope = path.resolve(root, 'node_modules', '@hammoc');
  const nmTarget = path.resolve(nmScope, 'shared');
  if (!fs.existsSync(sharedPkg)) return;

  // lstat, not existsSync: existsSync follows the link, so a link whose target is gone reads as
  // "absent" and symlinkSync then fails with EEXIST on the link itself.
  let entry = null;
  try { entry = fs.lstatSync(nmTarget); } catch { /* nothing there */ }
  if (entry) {
    // A real directory (an installed copy) is left alone; a link is kept only while it still
    // leads to this install's shared package — a moved install leaves it broken or pointing
    // at the old location's (possibly stale) build.
    if (!entry.isSymbolicLink()) return;
    if (realpathOrNull(nmTarget) === realpathOrNull(sharedPkg)) return;
    fs.unlinkSync(nmTarget);
  }
  fs.mkdirSync(nmScope, { recursive: true });
  // Use junction on Windows (no admin privileges needed), symlink on Unix
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(sharedPkg, nmTarget, type);
}

module.exports = { ensureSharedLink };

if (require.main === module) ensureSharedLink(path.resolve(__dirname, '..'));
