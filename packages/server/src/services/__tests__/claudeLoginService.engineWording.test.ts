/**
 * RU-06.1 v2 #16 — engine-wording guard. The in-app login decides "this attempt finished" from the
 * engine's own outcome lines on the `/login` screen (LOGIN_SUCCESS_RE / LOGIN_FAILURE_RE in
 * claudeLoginService). Those lines live in the bundled engine binary, which an SDK update replaces —
 * if it rewords them, a same-account re-login would end in the timeout instead of completing. This
 * reads the bundled binary (the one the login PTY runs) and fails first when a line is gone.
 *
 * Skipped where this platform's engine package is not installed.
 */

import fs from 'node:fs';
import { describe, it, expect } from 'vitest';
import { resolveBundledBinaryPath } from '../../utils/bundledBinaryModelSupport.js';

/** The literal source texts behind the screen patterns (the `/login` component; re-read on claude
 *  v2.1.357, where the success text is its own string "Login successful." — LOGIN_SUCCESS_RE only
 *  needs those two words). */
const ENGINE_LINES = [
  'Login successful.', // success state — "Login successful." (+ "Press Enter to continue…" in 2.1.310)
  'OAuth error: ', // error state — e.g. a wrong code: "OAuth error: Request failed with status code 400"
  'credentials could not be saved to ', // storage-failure state
];

/** Stream the (large) binary once and report which of `needles` it contains. */
function scan(binPath: string, needles: string[]): Promise<Set<string>> {
  return new Promise((resolve, reject) => {
    const found = new Set<string>();
    const overlap = Math.max(...needles.map((n) => n.length));
    let tail = '';
    const stream = fs.createReadStream(binPath, { encoding: 'latin1', highWaterMark: 1 << 22 });
    stream.on('data', (chunk) => {
      const text = tail + (chunk as string);
      for (const n of needles) if (!found.has(n) && text.includes(n)) found.add(n);
      tail = text.slice(-overlap);
    });
    stream.on('end', () => resolve(found));
    stream.on('error', reject);
  });
}

const binary = resolveBundledBinaryPath();
const present = binary !== null && fs.existsSync(binary);

describe('bundled engine still paints the login outcome lines the session reads (RU-06.1 v2 #16)', () => {
  it.skipIf(!present)('every outcome line is in the bundled binary', async () => {
    const found = await scan(binary!, ENGINE_LINES);
    expect(ENGINE_LINES.filter((line) => !found.has(line))).toEqual([]);
  }, 60_000);
});

/**
 * RU-06.1 v2 verify17 new-A — the in-app login marks the engine's first-run onboarding done
 * (`hasCompletedOnboarding: true` in `~/.claude.json`) so the login PTY opens on the input box, not
 * on the theme picker it cannot drive. That only works while the engine skips its onboarding on
 * that field; if an engine update renames it, the mark silently stops helping (the login's stage
 * deadline then names the screen). Up to 2.1.310 the minified gate was readable as source
 * (`if(<cfg>.hasCompletedOnboarding&&<env>.CLAUDE_CODE_POWERUP_ONBOARDING!=="banner"&&…)return null`);
 * 2.1.357 no longer carries it as matchable source, only the field's name. The behaviour itself was
 * measured on 2.1.357 (2026-12-25): a PTY in an isolated CLAUDE_CONFIG_DIR whose .claude.json held
 * only `hasCompletedOnboarding: true` opened on the trust prompt, then the input box — no theme
 * picker. This guard can now only say the field still exists; re-measure on the next engine update.
 */
const ONBOARDING_GATE_RE = /hasCompletedOnboarding/;

function scanFor(binPath: string, re: RegExp, overlap = 256): Promise<boolean> {
  return new Promise((resolve, reject) => {
    let tail = '';
    let hit = false;
    const stream = fs.createReadStream(binPath, { encoding: 'latin1', highWaterMark: 1 << 22 });
    stream.on('data', (chunk) => {
      if (hit) return;
      const text = tail + (chunk as string);
      if (re.test(text)) {
        hit = true;
        stream.destroy();
        resolve(true);
        return;
      }
      tail = text.slice(-overlap);
    });
    stream.on('close', () => { if (!hit) resolve(false); });
    stream.on('error', reject);
  });
}

describe('bundled engine still skips its first-run onboarding on hasCompletedOnboarding (RU-06.1 v2 verify17 new-A)', () => {
  it.skipIf(!present)('the onboarding gate reads the field the login writes', async () => {
    expect(await scanFor(binary!, ONBOARDING_GATE_RE)).toBe(true);
  }, 60_000);
});
