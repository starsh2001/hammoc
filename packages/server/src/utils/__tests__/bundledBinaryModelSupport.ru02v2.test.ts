/**
 * RU-02 v2 #7 — the SDK looks the engine binary up on every query() that lacks
 * `pathToClaudeCodeExecutable`, and on Linux that lookup builds a diagnostic report whose
 * network section reverse-resolves every open connection with synchronous DNS on the main
 * thread — the whole server froze for seconds per engine spawn. Hammoc resolves the bundled
 * engine itself (the SDK's package order, glibc/musl decided once without network handles)
 * and every query() names it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const state = vi.hoisted(() => ({ root: '' }));

// The resolver's package lookup, rooted at a temp tree holding fake platform packages.
vi.mock('module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('module')>();
  const createRequire = () => actual.createRequire(path.join(state.root, 'index.js'));
  return { ...actual, default: { ...actual, createRequire }, createRequire };
});
vi.mock('../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), verbose: vi.fn() }),
}));

const SDK = '@anthropic-ai/claude-agent-sdk';

function installPackage(name: string, exe: string): string {
  const dir = path.join(state.root, 'node_modules', ...name.split('/'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '0.0.0' }));
  fs.writeFileSync(path.join(dir, exe), '');
  return path.join(dir, exe);
}

const realPlatform = process.platform;
const realArch = process.arch;
function setPlatform(platform: NodeJS.Platform, arch = 'x64'): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  Object.defineProperty(process, 'arch', { value: arch, configurable: true });
}

type Report = { getReport: () => object; excludeNetwork?: boolean };
const report = process.report as unknown as Report;
const realExclude = report.excludeNetwork;

/** Fake the libc in the report header; record whether network handles were excluded per call. */
function fakeLibc(libc: 'glibc' | 'musl'): { excludedAtCall: Array<boolean | undefined> } {
  const excludedAtCall: Array<boolean | undefined> = [];
  vi.spyOn(report, 'getReport').mockImplementation(() => {
    excludedAtCall.push(report.excludeNetwork);
    return { header: libc === 'glibc' ? { glibcVersionRuntime: '2.36' } : {} };
  });
  return { excludedAtCall };
}

async function load(): Promise<typeof import('../bundledBinaryModelSupport.js')> {
  vi.resetModules();
  return import('../bundledBinaryModelSupport.js');
}

beforeEach(() => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'ru02v2-engine-'));
  report.excludeNetwork = false;
});

afterEach(() => {
  vi.restoreAllMocks();
  setPlatform(realPlatform, realArch);
  report.excludeNetwork = realExclude;
  fs.rmSync(state.root, { recursive: true, force: true });
});

describe('resolveBundledBinaryPath — the SDK package order (RU-02 v2 #7)', () => {
  it('picks the glibc package on a glibc runtime even when the musl one is installed too', async () => {
    setPlatform('linux');
    fakeLibc('glibc');
    const glibc = installPackage(`${SDK}-linux-x64`, 'claude');
    installPackage(`${SDK}-linux-x64-musl`, 'claude');
    expect((await load()).resolveBundledBinaryPath()).toBe(glibc);
  });

  it('picks the musl package on a musl runtime even when the glibc one is installed too', async () => {
    setPlatform('linux');
    fakeLibc('musl');
    installPackage(`${SDK}-linux-x64`, 'claude');
    const musl = installPackage(`${SDK}-linux-x64-musl`, 'claude');
    expect((await load()).resolveBundledBinaryPath()).toBe(musl);
  });

  it('falls back to the other libc package when only that one is installed', async () => {
    setPlatform('linux', 'arm64');
    fakeLibc('glibc');
    const musl = installPackage(`${SDK}-linux-arm64-musl`, 'claude');
    expect((await load()).resolveBundledBinaryPath()).toBe(musl);
  });

  it('skips a package whose binary is missing, and returns null when nothing is installed', async () => {
    setPlatform('linux');
    fakeLibc('musl');
    const dir = path.join(state.root, 'node_modules', '@anthropic-ai', 'claude-agent-sdk-linux-x64-musl');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{}');
    const mod = await load();
    expect(mod.resolveBundledBinaryPath()).toBeNull();
    const glibc = installPackage(`${SDK}-linux-x64`, 'claude');
    expect(mod.resolveBundledBinaryPath()).toBe(glibc);
  });

  it('uses claude.exe from the win32 package and never builds a report off Linux', async () => {
    setPlatform('win32');
    const { excludedAtCall } = fakeLibc('glibc');
    const exe = installPackage(`${SDK}-win32-x64`, 'claude.exe');
    expect((await load()).resolveBundledBinaryPath()).toBe(exe);
    expect(excludedAtCall).toEqual([]);
  });
});

describe('libc check — once, without network handles (RU-02 v2 #7)', () => {
  it('builds at most one report, with network handles excluded, however often the path is resolved', async () => {
    setPlatform('linux');
    const { excludedAtCall } = fakeLibc('glibc');
    installPackage(`${SDK}-linux-x64`, 'claude');
    const mod = await load();
    for (let i = 0; i < 5; i++) mod.resolveBundledBinaryPath();
    expect(excludedAtCall).toEqual([true]);
    expect(report.excludeNetwork).toBe(false); // the caller's setting is put back
  });

  it('boot preparation turns network resolution off for every later report and settles the check', async () => {
    setPlatform('linux');
    const { excludedAtCall } = fakeLibc('musl');
    const mod = await load();
    mod.prepareBundledEngineResolution();
    expect(report.excludeNetwork).toBe(true);
    expect(excludedAtCall).toEqual([true]);
    expect(mod.isMuslRuntime()).toBe(true);
    expect(excludedAtCall).toHaveLength(1);
  });
});

describe('every SDK query() names the bundled engine (RU-02 v2 #7)', () => {
  // A structural guard so a query() added later cannot bring the per-call lookup back.
  const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const IMPORTS_QUERY = /import\s*\{[^}]*\bquery\b[^}]*\}\s*from\s*'@anthropic-ai\/claude-agent-sdk'/;

  function sources(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === '__tests__' ? [] : sources(p);
      return e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [p] : [];
    });
  }

  it('passes pathToClaudeCodeExecutable from the resolver at each call', () => {
    const callers = sources(SRC)
      .map((file) => ({ file, text: fs.readFileSync(file, 'utf8') }))
      .filter(({ text }) => IMPORTS_QUERY.test(text))
      .map(({ file, text }) => {
        const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
        return {
          file: path.relative(SRC, file).replace(/\\/g, '/'),
          calls: (code.match(/\bquery\(\{/g) ?? []).length,
          named: (code.match(/pathToClaudeCodeExecutable: resolveBundledBinaryPath\(\)/g) ?? []).length,
        };
      });
    expect(callers.map((c) => c.file).sort()).toEqual([
      'services/accountInfoService.ts',
      'services/chatService.ts',
      'services/fileRewind.ts',
      'services/harnessOutputStyleService.ts',
      'services/summarizeService.ts',
    ]);
    expect(callers.filter((c) => c.calls === 0 || c.named < c.calls)).toEqual([]);
  });
});
