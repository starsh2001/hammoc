/**
 * Staged build of a development checkout (Story BS-53).
 *
 * `npm run build` writes each package's `dist` in place — while it runs the client folder is
 * empty (vite clears it first) and the server folder holds half-new code, and a failed build
 * leaves both behind. A server running from those folders serves a broken screen meanwhile,
 * and anything it spawns from `dist` (runner children, helpers) may load a mix.
 *
 * Here every package builds beside its `dist`, into `dist.next`, and the running folders are
 * not touched until {@link installStagedBuild} swaps them in — right before the restart:
 *   shared  → tsc into shared/dist.next
 *   server  → tsc into server/dist.next (against shared/dist.next), + locales and snippets
 *   client  → tsc check (against shared/dist.next), vite build into client/dist.next
 *             (`@hammoc/shared` aliased to shared/dist.next — HAMMOC_SHARED_ENTRY)
 * These mirror the packages' own `build` scripts; a test pins those scripts so a change there
 * is mirrored here.
 */
import { execFile } from 'child_process';
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';

/** The packages a build produces, in build order. */
export const STAGED_PACKAGES = ['shared', 'server', 'client'] as const;

const NEXT = 'dist.next';
const PREV = 'dist.prev';
const STAGED_TSCONFIG = 'tsconfig.staged-build.json';

const pkgDir = (root: string, pkg: string) => path.join(root, 'packages', pkg);

/** Run a node script; rejects with the tail of its output. */
function runNode(script: string, args: string[], cwd: string, timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [script, ...args], { cwd, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, env: env ?? process.env }, (err, stdout, stderr) => {
      if (!err) {
        resolve();
        return;
      }
      const lines = `${stdout}\n${stderr}`.split(/\r?\n/).filter((line) => line.trim());
      const tail = lines.slice(-8).join(' | ').slice(-800);
      const what = `${path.basename(cwd)}: ${path.basename(script)} ${args.join(' ')}`;
      reject(new Error(`${what} failed${(err as { killed?: boolean }).killed ? ' (timed out)' : ''}${tail ? ` — ${tail}` : ''}`));
    });
  });
}

/** A tsconfig beside the package's own, extending it (paths in it are relative to the package). */
async function withStagedTsconfig<T>(dir: string, compilerOptions: Record<string, unknown>, fn: (configPath: string) => Promise<T>): Promise<T> {
  const configPath = path.join(dir, STAGED_TSCONFIG);
  fs.writeFileSync(configPath, JSON.stringify({ extends: './tsconfig.json', compilerOptions }, null, 2));
  try {
    return await fn(configPath);
  } finally {
    fs.rmSync(configPath, { force: true });
  }
}

/** Remove what an earlier staged build left (an abandoned `dist.next`, a swapped-out `dist.prev`). */
export function discardStagedBuild(root: string): void {
  for (const pkg of STAGED_PACKAGES) {
    for (const name of [NEXT, PREV, STAGED_TSCONFIG]) {
      try {
        fs.rmSync(path.join(pkgDir(root, pkg), name), { recursive: true, force: true });
      } catch { /* best effort — the next build clears it again */ }
    }
  }
}

/** Build every package into its `dist.next`. Rejects with what failed; nothing running is touched. */
export async function buildStaged(root: string, opts: { timeoutMs: number }): Promise<void> {
  discardStagedBuild(root);
  const deadline = Date.now() + opts.timeoutMs;
  const left = () => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw new Error('the build took too long');
    return ms;
  };
  const shared = pkgDir(root, 'shared');
  const server = pkgDir(root, 'server');
  const client = pkgDir(root, 'client');
  const requireFrom = (dir: string) => createRequire(path.join(dir, 'package.json'));
  const tsc = requireFrom(root).resolve('typescript/bin/tsc');
  const vite = path.join(path.dirname(requireFrom(client).resolve('vite/package.json')), 'bin', 'vite.js');
  const sharedTypes = { '@hammoc/shared': [`../shared/${NEXT}/index.d.ts`] };

  try {
    await withStagedTsconfig(shared, { outDir: `./${NEXT}` }, (config) => runNode(tsc, ['-p', config], shared, left()));

    await withStagedTsconfig(server, { outDir: `./${NEXT}`, paths: sharedTypes }, (config) => runNode(tsc, ['-p', config], server, left()));
    for (const dir of ['locales', 'snippets']) {
      fs.cpSync(path.join(server, 'src', dir), path.join(server, NEXT, dir), { recursive: true });
    }

    await withStagedTsconfig(client, { paths: sharedTypes }, (config) => runNode(tsc, ['-p', config], client, left()));
    await runNode(vite, ['build', '--outDir', NEXT, '--emptyOutDir'], client, left(), {
      ...process.env,
      HAMMOC_SHARED_ENTRY: path.join(shared, NEXT, 'index.js'),
    });
  } catch (err) {
    discardStagedBuild(root);
    throw err;
  }
}

/** Whether a complete staged build waits to be installed. */
export function hasStagedBuild(root: string): boolean {
  return STAGED_PACKAGES.every((pkg) => fs.existsSync(path.join(pkgDir(root, pkg), NEXT)));
}

/** A rename that retries briefly — on Windows a file being read in the folder refuses it. */
function renameWithRetry(from: string, to: string): void {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  throw lastErr;
}

/**
 * Swap the staged build in: each `dist` becomes `dist.prev` and `dist.next` becomes `dist`.
 * All or nothing — a rename that fails puts back what was moved and throws. The returned
 * rollback undoes a swap that succeeded (a restart that then could not start).
 */
export function installStagedBuild(root: string): { rollback(): void } {
  if (!hasStagedBuild(root)) throw new Error('no complete staged build to install');
  const done: Array<{ from: string; to: string }> = [];
  const undo = () => {
    for (const { from, to } of done.reverse()) {
      try { renameWithRetry(to, from); } catch { /* left for a person — the error below says so */ }
    }
    done.length = 0;
  };
  try {
    for (const pkg of STAGED_PACKAGES) {
      const dir = pkgDir(root, pkg);
      fs.rmSync(path.join(dir, PREV), { recursive: true, force: true });
      if (fs.existsSync(path.join(dir, 'dist'))) {
        renameWithRetry(path.join(dir, 'dist'), path.join(dir, PREV));
        done.push({ from: path.join(dir, 'dist'), to: path.join(dir, PREV) });
      }
    }
    for (const pkg of STAGED_PACKAGES) {
      const dir = pkgDir(root, pkg);
      renameWithRetry(path.join(dir, NEXT), path.join(dir, 'dist'));
      done.push({ from: path.join(dir, NEXT), to: path.join(dir, 'dist') });
    }
  } catch (err) {
    undo();
    throw new Error(`the new build could not be put in place: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { rollback: undo };
}
