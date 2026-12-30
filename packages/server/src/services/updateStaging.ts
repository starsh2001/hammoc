/**
 * Update staging (Story BS-53): install the new version into a folder of its own while the
 * server still runs, before anything stops.
 *
 * The real install has to wait until the server has exited — on Windows npm cannot replace the
 * package folder a running server uses (EBUSY). Installing a copy first proves the version
 * installs on this machine (its dependencies resolve, native modules build or download) and
 * leaves every package in npm's cache, so the install after the exit is short. A copy that
 * does not install stops the update here, with the server still up. The copy is then removed:
 * it was a rehearsal, the cache is what carries over.
 */
import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';

/** Run npm in `cwd`; rejects with the tail of its output. */
export type NpmRunner = (args: string[], cwd: string, timeoutMs: number) => Promise<void>;

export const UPDATE_STAGING_TIMEOUT_MS = 15 * 60_000;

export function createNpmRunner(npmPath: string): NpmRunner {
  return (args, cwd, timeoutMs) => new Promise((resolve, reject) => {
    // shell:true joins command + args into one line — quote the npm path (see checkForUpdate).
    execFile(`"${npmPath}"`, args, { cwd, timeout: timeoutMs, shell: true, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) {
        resolve();
        return;
      }
      const lines = `${stdout}\n${stderr}`.split(/\r?\n/)
        .filter((line) => line.trim() && !/^\s*npm (warn|notice)\b/i.test(line));
      reject(new Error(lines.slice(-6).join(' | ').slice(-800) || err.message));
    });
  });
}

/**
 * Install `<name>@<version>` into `stagingDir` and check what landed. Resolves once the version
 * is known to install; the folder is gone either way.
 */
export async function stageUpdate(opts: { name: string; version: string; stagingDir: string; runNpm: NpmRunner; timeoutMs?: number }): Promise<void> {
  const { name, version, stagingDir, runNpm } = opts;
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { recursive: true });
  try {
    // A package.json of its own keeps npm from walking up to a project above the folder.
    fs.writeFileSync(path.join(stagingDir, 'package.json'), JSON.stringify({ name: 'hammoc-update-staging', private: true }));
    await runNpm(['install', `${name}@${version}`, '--no-audit', '--no-fund', '--no-save'], stagingDir, opts.timeoutMs ?? UPDATE_STAGING_TIMEOUT_MS);
    const installed = JSON.parse(fs.readFileSync(path.join(stagingDir, 'node_modules', name, 'package.json'), 'utf8')) as { version?: unknown };
    if (installed.version !== version) {
      throw new Error(`npm installed ${String(installed.version)} instead of ${version}`);
    }
  } finally {
    // A copy that cannot be removed now (a file still held) is removed by the next staging.
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
