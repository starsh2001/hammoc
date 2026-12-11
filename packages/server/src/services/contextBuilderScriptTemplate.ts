/**
 * Story 31.2 / 62.2: the context builder's SessionStart runner
 * `~/.hammoc/bin/context-builder-runner.mjs` — ONE file shared by every project.
 *
 * Until Story 62.2 a script was generated into each project
 * (`<projectRoot>/.hammoc/hooks/context-builder.mjs`) with the project root and the manifest
 * baked in. The code was the same everywhere; only that data differed. A file inside the
 * project, though, is one the project's conversations can edit — and the engine runs it
 * outside any sandbox at every session start. So the code now lives once, outside every
 * project, and reads its data at run time:
 *
 *   node "<~/.hammoc>/bin/context-builder-runner.mjs" ["<projectRoot>"]
 *
 * - the project root comes from the argument (the Codex server run passes it) or, without one,
 *   from `CLAUDE_PROJECT_DIR` — the Hammoc-managed SessionStart entry passes no path; Claude
 *   Code sets that variable for every hook to the checkout the session runs in, so a clone or a
 *   worktree runs for itself (RU-10.2.2 v2 #18);
 * - the manifest is the one a person ACCEPTED — `<~/.hammoc>/guarded/<slug>/context-builder.json`
 *   (`accepted`), never the project's own `.hammoc/context-builder.json`, so a hand edit there
 *   does not run until a person accepts it on the context-builder panel (Epic 62 decision 3).
 *   `<~/.hammoc>` is the runner's own grandparent folder, so the test home override follows.
 * - nothing accepted, disabled, or unreadable → prints nothing and exits 0 (no context).
 *
 * The VALUES (file contents, git output, today's date, active BMad story, command stdout) are
 * still computed fresh at every run (AC2.b/2.c — never snapshotted).
 *
 * Implementation note — the body is a `String.raw` template so the regex backslashes
 * survive into the emitted file verbatim, and it stays free of `${`.
 */

/** File name of the shared runner under `~/.hammoc/bin/`. */
export const CONTEXT_BUILDER_RUNNER_FILE = 'context-builder-runner.mjs';

/** The runner's whole-run budget (`RUN_BUDGET_MS` in the body below — keep the two equal). */
export const CONTEXT_BUILDER_RUNNER_BUDGET_MS = 25_000;

const RUNNER_BODY = String.raw`// Hammoc Context Builder runner (Stories 31.2, 62.2). Written by Hammoc — DO NOT EDIT BY HAND.
// Hammoc rewrites this file whenever its content differs from the running version.
//
// Usage: node context-builder-runner.mjs ["<projectRoot>"]
// Without the argument the project is CLAUDE_PROJECT_DIR, which Claude Code sets for its hooks.
// Reads the manifest a person accepted (~/.hammoc/guarded/<slug>/context-builder.json) and, at
// every Claude Code SessionStart (and before a new Codex thread), prints a JSON envelope:
//   { "hookSpecificOutput": { "hookEventName": "SessionStart", "additionalContext": "<assembled>" } }
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The whole run (git calls + custom commands) finishes inside this budget, below the
// server's 30s limit for a Codex run and Claude's hook timeout, so the blocks gathered so
// far are always printed instead of the run being killed with nothing (RU-10.2.2 v2 #22).
const RUN_BUDGET_MS = 25000;
const DEADLINE = Date.now() + RUN_BUDGET_MS;
function stepTimeout(limit) {
  return Math.min(limit, DEADLINE - Date.now());
}
const BUDGET_SPENT = '(skipped: the context builder time budget is used up)';
const MAX_OUTPUT_BYTES = 1024 * 1024;

// A step past its time limit ends with every process it started. Killing only the direct
// child leaves the rest running — for a custom command that child is the shell, and the
// command the shell started outlives it (RU-10.2.2 v2 #22). On POSIX the step leads its own
// process group and the whole group gets the signal; on Windows taskkill /T ends the tree.
function killTree(child) {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch (e) {
    // already gone
  }
}

// Runs one step and resolves with its trimmed stdout; a non-zero exit, a spawn error, a
// time-out or over-long output rejects. A command string (args null) runs through the
// platform shell, as execSync did.
function runStep(file, args, limit) {
  return new Promise(function (resolve, reject) {
    const options = {
      cwd: PROJECT_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    };
    let child;
    try {
      child = args ? spawn(file, args, options) : spawn(file, Object.assign({ shell: true }, options));
    } catch (e) {
      reject(e);
      return;
    }
    const out = [];
    const err = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    }
    function abort(reason) {
      if (settled) return;
      killTree(child);
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      finish(new Error(reason));
    }
    const timer = setTimeout(function () { abort('timed out after ' + limit + 'ms'); }, limit);
    child.stdout.on('data', function (d) {
      outBytes += d.length;
      if (outBytes > MAX_OUTPUT_BYTES) abort('output over ' + MAX_OUTPUT_BYTES + ' bytes');
      else out.push(d);
    });
    child.stderr.on('data', function (d) {
      if (errBytes < MAX_OUTPUT_BYTES) { errBytes += d.length; err.push(d); }
    });
    child.on('error', function (e) { finish(e); });
    child.on('close', function (code, signal) {
      if (code === 0) {
        finish(null, Buffer.concat(out).toString('utf8').trim());
        return;
      }
      const stderr = Buffer.concat(err).toString('utf8').trim();
      finish(new Error('exit ' + (code === null ? signal : code) + (stderr ? ': ' + stderr : '')));
    });
  });
}

const ROOT_ARG = process.argv[2] || process.env.CLAUDE_PROJECT_DIR;
if (!ROOT_ARG) process.exit(0);
const PROJECT_ROOT = path.resolve(ROOT_ARG);
const HAMMOC_HOME = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// Same slug as the server (Claude's project-folder encoding of the path the engine works in, links
// followed — the server's encodeClaudeProjectSlug, utils/claudeProjectSlug: a name over 200
// characters is cut to 200 and given "-" and a base-36 hash of that path; RU-09.1.1 v2 #38 · #41).
const SLUG = projectSlug(PROJECT_ROOT);

function projectSlug(p) {
  const real = enginePath(p);
  const named = real.replace(/[^a-zA-Z0-9-]/g, '-');
  if (named.length <= 200) return named;
  let h = 0;
  for (let i = 0; i < real.length; i++) h = ((h << 5) - h + real.charCodeAt(i)) | 0;
  return named.slice(0, 200) + '-' + Math.abs(h).toString(36);
}

// It has to be fs.realpathSync itself: the engine's folder name follows it, not .native.
function enginePath(p) {
  if (process.platform === 'win32' ? !/^[A-Za-z]:[\\/]/.test(p) : !path.isAbsolute(p)) return p;
  const spelled = diskSpelling(path.resolve(p));
  const form = function (q) { return process.platform === 'darwin' ? q.normalize('NFC') : q; };
  const rest = [];
  for (let at = spelled; ; at = path.dirname(at)) {
    try {
      return form(path.join.apply(path, [fs.realpathSync(at)].concat(rest)));
    } catch (e) {
      if (path.dirname(at) === at) return form(spelled);
      rest.unshift(path.basename(at));
    }
  }
}

function diskSpelling(abs) {
  if (process.platform !== 'win32') return abs;
  const drive = /^([A-Za-z]):\\(.*)$/.exec(abs);
  if (!drive) return abs;
  try {
    const real = fs.realpathSync.native(abs);
    if (real.toLowerCase() === abs.toLowerCase() || abs.includes('~')) return real[0].toUpperCase() + real.slice(1);
  } catch (e) {
    // not there (yet) — walk what is
  }
  let cur = drive[1].toUpperCase() + ':\\';
  for (const seg of drive[2].split('\\').filter(Boolean)) {
    let names = [];
    try {
      names = fs.readdirSync(cur);
    } catch (e) {
      names = [];
    }
    const hit = names.find(function (n) { return n === seg; }) || names.find(function (n) { return n.toLowerCase() === seg.toLowerCase(); });
    cur = path.win32.join(cur, hit || longName(cur, seg));
  }
  return cur;
}

function longName(at, seg) {
  if (seg.indexOf('~') < 0) return seg;
  try {
    return path.win32.basename(fs.realpathSync.native(path.win32.join(at, seg)));
  } catch (e) {
    return seg;
  }
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function slugKey(slug) {
  return process.platform === 'win32' ? slug.toLowerCase() : slug;
}

// Whether the baseline folder is this project's — the server's rule (slugRecordAside;
// RU-09.1.1 v2 #33 · verify20): only a folder naming this path, or one from before owner
// records, runs. Another path (of the same slug or not), a record marked not to be carried
// on, or an owner record that cannot be read runs nothing. A move is not guessed here — the
// server rewrites a moved project's owner when it first sees the project.
function ownBaseline(dir) {
  let text;
  try {
    text = fs.readFileSync(path.join(dir, 'owner.json'), 'utf8');
  } catch (e) {
    return !!e && e.code === 'ENOENT';
  }
  try {
    const owner = JSON.parse(text);
    if (!isPlainObject(owner) || owner.version !== 1 || typeof owner.path !== 'string' || !path.isAbsolute(owner.path)) return false;
    if (owner.superseded !== undefined) return false;
    return slugKey(enginePath(path.resolve(owner.path))) === slugKey(enginePath(PROJECT_ROOT));
  } catch (e) {
    return false;
  }
}

// A broken record (not version 1, or accepted / pending not records) runs nothing — the
// server's reading of the same file (guardedBaselineService parseRecord; RU-09.1.1 v2 #7).
function acceptedManifest() {
  try {
    const dir = path.join(HAMMOC_HOME, 'guarded', SLUG);
    if (!ownBaseline(dir)) return null;
    const record = JSON.parse(fs.readFileSync(path.join(dir, 'context-builder.json'), 'utf8'));
    if (!isPlainObject(record) || record.version !== 1) return null;
    if (record.accepted != null && !isPlainObject(record.accepted)) return null;
    if (record.pending != null && !isPlainObject(record.pending)) return null;
    const m = record.accepted;
    return m && m.enabled === true ? m : null;
  } catch (e) {
    return null;
  }
}

const MANIFEST = acceptedManifest();
if (!MANIFEST) process.exit(0);
const CONFIG = {
  files: Array.isArray(MANIFEST.files) ? MANIFEST.files.filter(function (f) { return typeof f === 'string'; }) : [],
  variables: MANIFEST.variables && typeof MANIFEST.variables === 'object' ? MANIFEST.variables : {},
  recentCommitsCount: typeof MANIFEST.recentCommitsCount === 'number' && MANIFEST.recentCommitsCount > 0
    ? Math.floor(MANIFEST.recentCommitsCount) : 5,
  // Only acknowledged commands run (AC5.b).
  customCommands: Array.isArray(MANIFEST.customCommands)
    ? MANIFEST.customCommands.filter(function (c) {
        return c && c.acknowledged === true && typeof c.command === 'string' && c.command.length > 0;
      })
    : [],
};

// git runs without a shell — each argument reaches git as it is (a format such as
// '%h %s' is one argument, not two words; RU-10.2.2 v2 #19).
async function gitOutput(args) {
  const timeout = stepTimeout(5000);
  if (timeout <= 0) throw new Error('time budget used up');
  return runStep('git', args, timeout);
}

// One YAML scalar on one line: a quoted value is taken inside its quotes; a plain value
// ends where a ' #' comment starts (RU-10.2.2 v2 #23 — YAML's own rule).
function yamlScalar(raw) {
  const quoted = raw.match(/^(['"])(.*?)\1/);
  if (quoted) return quoted[2].trim();
  return raw.replace(/\s+#.*$/, '').trim();
}

function readDevStoryLocation() {
  // Resolve devStoryLocation from .bmad-core/core-config.yaml at runtime (no YAML
  // dependency — a single-line regex is enough). Fallback: docs/stories.
  try {
    const cfg = fs.readFileSync(path.join(PROJECT_ROOT, '.bmad-core', 'core-config.yaml'), 'utf8');
    const lines = cfg.split(/\r?\n/);
    for (const ln of lines) {
      const m = ln.match(/^devStoryLocation:\s*(.+?)\s*$/);
      if (m) {
        const value = yamlScalar(m[1]);
        if (value) return value;
      }
    }
  } catch (e) {
    // ignore — fall through to default
  }
  return 'docs/stories';
}

function parseTitle(text, fallback) {
  const lines = text.split(/\r?\n/);
  for (const ln of lines) {
    const m = ln.match(/^#\s+(.+?)\s*$/);
    if (m) return m[1];
  }
  return fallback;
}

function parseStatus(text) {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s+Status\s*$/.test(lines[i])) {
      for (let j = i + 1; j < lines.length; j++) {
        const t = lines[j].trim();
        if (t) return t;
      }
    }
  }
  return 'unknown';
}

function activeBmadStory() {
  // PO-confirmed definition: the latest-mtime .story.md in devStoryLocation,
  // surfaced as "<title> (Status: <status>)".
  try {
    const storyDir = readDevStoryLocation();
    const dirAbs = path.resolve(PROJECT_ROOT, storyDir);
    const files = fs.readdirSync(dirAbs).filter(function (f) { return f.endsWith('.story.md'); });
    if (files.length === 0) return '(no .story.md files in ' + storyDir + ')';
    let latest = files[0];
    let latestMs = -1;
    for (const f of files) {
      const st = fs.statSync(path.join(dirAbs, f));
      if (st.mtimeMs > latestMs) { latestMs = st.mtimeMs; latest = f; }
    }
    const text = fs.readFileSync(path.join(dirAbs, latest), 'utf8');
    return parseTitle(text, latest) + ' (Status: ' + parseStatus(text) + ')';
  } catch (e) {
    return '(unable to resolve active BMad story)';
  }
}

const blocks = [];

// (a) Reference files — read fresh; missing files become a placeholder so the
// whole script never fails (AC2.c).
for (const rel of CONFIG.files) {
  const abs = path.resolve(PROJECT_ROOT, rel);
  try {
    const content = fs.readFileSync(abs, 'utf8');
    blocks.push('## Reference file: ' + rel + '\n\n' + content);
  } catch (e) {
    blocks.push('## Reference file: ' + rel + '\n\n(파일을 찾을 수 없음: ' + rel + ')');
  }
}

// (b) Built-in dynamic variables — recomputed every run (AC2.b).
// A repository whose branch has no commit yet (right after 'git init') is still a git
// repository on a branch: HEAD names the branch, it just does not resolve to a commit.
// Commands that resolve HEAD fail there exactly as they do outside a repository, so the
// failure is told apart by cause instead of being reported as "git unavailable"
// (RU-10.2.2 v2 verify24 A).
async function headIsUnborn() {
  try { await gitOutput(['rev-parse', '--git-dir']); } catch (e) { return false; }
  try { await gitOutput(['rev-parse', '--verify', '-q', 'HEAD']); return false; } catch (e) { return true; }
}

if (CONFIG.variables.gitBranch) {
  let v;
  try {
    // The branch HEAD points at — known even before the first commit.
    v = await gitOutput(['symbolic-ref', '--short', '-q', 'HEAD']);
  } catch (e) {
    // Detached HEAD (prints "HEAD") or no repository / no git (rejects).
    try { v = await gitOutput(['rev-parse', '--abbrev-ref', 'HEAD']); } catch (e2) { v = '(git unavailable)'; }
  }
  blocks.push('## Current git branch\n\n' + v);
}
if (CONFIG.variables.recentCommits) {
  const n = CONFIG.recentCommitsCount || 5;
  let v;
  try {
    v = await gitOutput(['log', '-n', String(n), '--pretty=format:%h %s']);
  } catch (e) {
    v = (await headIsUnborn()) ? '(no commits yet)' : '(git unavailable)';
  }
  blocks.push('## Recent ' + n + ' commit(s)\n\n' + v);
}
if (CONFIG.variables.uncommittedCount) {
  let v;
  try {
    const out = await gitOutput(['status', '--short']);
    v = out ? out.split(/\r?\n/).filter(Boolean).length : 0;
  } catch (e) { v = '(git unavailable)'; }
  blocks.push('## Uncommitted file count\n\n' + String(v));
}
if (CONFIG.variables.today) {
  blocks.push('## Today\n\n' + new Date().toISOString().slice(0, 10));
}
if (CONFIG.variables.activeBmadStory) {
  blocks.push('## Active BMad story\n\n' + activeBmadStory());
}

// (c) Acknowledged custom commands (AC5.b) — CONFIG keeps only acknowledged ones.
for (const cc of CONFIG.customCommands) {
  let out;
  const timeout = stepTimeout(10000);
  if (timeout <= 0) {
    blocks.push('## Command: ' + cc.command + '\n\n' + BUDGET_SPENT);
    continue;
  }
  try {
    out = await runStep(cc.command, null, timeout);
  } catch (e) {
    out = '(command failed: ' + (e && e.message ? e.message : 'error') + ')';
  }
  blocks.push('## Command: ' + cc.command + '\n\n' + out);
}

const additionalContext = blocks.join('\n\n');
process.stdout.write(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'SessionStart',
    additionalContext: additionalContext,
  },
}));
`;

/** The shared runner's text — what `~/.hammoc/bin/context-builder-runner.mjs` must hold. */
export function buildContextBuilderRunner(): string {
  return RUNNER_BODY;
}
