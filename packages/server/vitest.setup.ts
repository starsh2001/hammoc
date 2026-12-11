/**
 * Global home-directory sandbox for the server test suite.
 *
 * Real-home contamination has actually happened: writes leaked out of backup suites and
 * landed in the real `~/.hammoc/backup.json` (a tmp-dir destination, a synthetic capacity
 * history) and `backup-credentials.json` (a test-minted repository password). Per-suite
 * `HAMMOC_HOME_OVERRIDE` hygiene is necessary but NOT sufficient: an afterEach that deletes
 * the env var reopens the real home to any async write that outlives its test, and services
 * that fall back to `os.homedir()` reach it directly.
 *
 * So the fallback itself is redirected: `os.homedir()` answers a per-worker temp directory
 * for the entire test process. Suites keep setting their own override (the env var is
 * checked first everywhere it exists); code that reaches homedir because the env var is
 * unset — or was deleted — can no longer reach the real one. This is a safety net, not a
 * replacement for per-suite isolation.
 */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hammoc-test-home-'));
os.homedir = () => sandboxHome;
// The assignment only patches the CommonJS exports object. Namespace and named imports
// (`import * as os from 'node:os'`, `import { homedir } from 'os'`) read the ES module
// bindings, which keep the real function until synced — that is how a suite rotated the
// session secret in the real `~/.hammoc/config.json` and signed out the running server.
syncBuiltinESMExports();
// Claude's config folder follows CLAUDE_CONFIG_DIR before the home (RU-09.1.2 v2 #55) — one
// inherited from the shell would lead around the sandbox to a real config folder.
delete process.env.CLAUDE_CONFIG_DIR;
