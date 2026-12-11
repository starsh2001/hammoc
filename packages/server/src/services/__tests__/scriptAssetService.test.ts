/**
 * Story 54.2 Tasks 1.3 / 3.4 / 4.6 — the script asset service: the single
 * name→file rule, the parameter declaration parser, and the CRUD functions.
 * The project root is a temp directory; the runner registry has a temp root.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fsp from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HARNESS_ERRORS } from '@hammoc/shared';
import { CheckpointStore } from '../scriptRunner/checkpointStore.js';
import { MockScriptEngine } from '../scriptRunner/mockEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunner/scriptRunnerRegistry.js';
import {
  deleteScript,
  listScripts,
  parseScriptParams,
  readScript,
  resolveScriptSource,
  saveScript,
} from '../scriptAssetService.js';

let root = '';
let runnerRoot = '';
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hs-assets-test-'));
  runnerRoot = mkdtempSync(join(tmpdir(), 'hs-assets-runner-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(runnerRoot, { recursive: true, force: true });
});

const scriptsDir = () => join(root, '.hammoc-scripts');
function put(fileName: string, content: string): void {
  mkdirSync(scriptsDir(), { recursive: true });
  writeFileSync(join(scriptsDir(), fileName), content, 'utf8');
}

describe('Task 1.3 — the single name→file rule', () => {
  it('resolves <name>.hm.js to its source', () => {
    put('greet.hm.js', 'return 1;');
    expect(resolveScriptSource(root, 'greet')).toBe('return 1;');
  });

  it('rule-breaking names resolve to nothing', () => {
    put('greet.hm.js', 'return 1;');
    for (const name of ['../x', 'a/b', 'a.b', '-a', '', 'greet.hm']) {
      expect(resolveScriptSource(root, name)).toBeUndefined();
    }
  });

  it('a name differing only by case resolves to nothing (even on a case-insensitive FS)', () => {
    put('greet.hm.js', 'return 1;');
    expect(resolveScriptSource(root, 'Greet')).toBeUndefined();
  });

  it('a missing directory resolves to nothing', () => {
    expect(resolveScriptSource(root, 'greet')).toBeUndefined();
  });

  it('a directory named <name>.hm.js resolves to nothing', () => {
    mkdirSync(join(scriptsDir(), 'greet.hm.js'), { recursive: true });
    expect(resolveScriptSource(root, 'greet')).toBeUndefined();
  });
});

describe('Task 3.4 — parameter declaration', () => {
  it('parses a leading @hammoc-params comment', () => {
    const src = `
      /* @hammoc-params {
        "count": { "type": "number", "required": true, "description": "how many" },
        "tag": { "type": "string", "default": "x" },
        "opts": { "type": "json", "default": { "a": [1] } }
      } */
      return api.args;`;
    expect(parseScriptParams(src)).toEqual({
      params: {
        count: { type: 'number', required: true, description: 'how many' },
        tag: { type: 'string', default: 'x' },
        opts: { type: 'json', default: { a: [1] } },
      },
    });
  });

  it('no declaration → no parameters', () => {
    expect(parseScriptParams('return 1;')).toEqual({ params: {} });
    expect(parseScriptParams('/* just a comment */ return 1;')).toEqual({ params: {} });
  });

  it('a declaration that is not the first token is not a declaration', () => {
    expect(parseScriptParams('const a = 1;\n/* @hammoc-params { "x": { "type": "string" } } */')).toEqual({ params: {} });
    expect(parseScriptParams('// lead\n/* @hammoc-params { "x": { "type": "string" } } */')).toEqual({ params: {} });
  });

  it('bad JSON, a bad type, a bad name or a mistyped default → an error string', () => {
    const cases = [
      '/* @hammoc-params { nope } */',
      '/* @hammoc-params [1] */',
      '/* @hammoc-params { "x": { "type": "date" } } */',
      '/* @hammoc-params { "1x": { "type": "string" } } */',
      '/* @hammoc-params { "x": { "type": "number", "default": "1" } } */',
      '/* @hammoc-params { "x": { "type": "string", "extra": 1 } } */',
      '/* @hammoc-params { "x": { "type": "string" } }',
    ];
    for (const src of cases) {
      expect(parseScriptParams(src)).toEqual({ paramsError: expect.any(String) });
    }
  });
});

describe('Task 4.6 — CRUD', () => {
  it('lists rule-passing scripts only; a bad declaration stays listed with its error', async () => {
    put('b.hm.js', 'return 1;');
    put('a.hm.js', '/* @hammoc-params { oops } */ return 1;');
    put('my script.hm.js', 'return 1;');
    put('a.b.hm.js', 'return 1;');
    put('.a.123.tmp', 'return 1;');
    put('notes.md', '#');
    const list = await listScripts(root);
    expect(list.map((e) => e.name)).toEqual(['a', 'b']);
    expect(list[0]).toEqual(expect.objectContaining({ paramsError: expect.any(String), size: expect.any(Number) }));
    expect(list[1]).toEqual(expect.objectContaining({ params: {}, mtime: expect.any(String) }));
  });

  it('a missing directory lists empty', async () => {
    expect(await listScripts(root)).toEqual([]);
  });

  it('reads source, mtime and declaration; a missing script is FILE_NOT_FOUND', async () => {
    put('a.hm.js', '/* @hammoc-params { "x": { "type": "boolean" } } */ return 1;');
    const read = await readScript(root, 'a');
    expect(read).toEqual(expect.objectContaining({ name: 'a', params: { x: { type: 'boolean' } } }));
    expect(read.source).toContain('return 1;');
    await expect(readScript(root, 'nope')).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code });
    await expect(readScript(root, '../x')).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PATH_DENIED.code });
  });

  it('create makes the directory; a same-name or case-only clash is FILE_EXISTS', async () => {
    const { mtime } = await saveScript(root, 'greet', 'return 1;', { mode: 'create' });
    expect(mtime).toEqual(expect.any(String));
    expect(resolveScriptSource(root, 'greet')).toBe('return 1;');
    await expect(saveScript(root, 'greet', 'x', { mode: 'create' })).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_FILE_EXISTS.code });
    await expect(saveScript(root, 'GREET', 'x', { mode: 'create' })).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_FILE_EXISTS.code });
  });

  it('update refuses a stale mtime and a missing script; the resolver then reads the new source', async () => {
    const { mtime } = await saveScript(root, 'greet', 'return 1;', { mode: 'create' });
    await expect(saveScript(root, 'greet', 'x', { mode: 'update', expectedMtime: '2000-01-01T00:00:00.000Z' })).rejects.toMatchObject({
      code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code,
      currentMtime: mtime,
    });
    await expect(saveScript(root, 'other', 'x', { mode: 'update' })).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code });
    await saveScript(root, 'greet', 'return 2;', { mode: 'update', expectedMtime: mtime });
    expect(resolveScriptSource(root, 'greet')).toBe('return 2;');
    // the atomic write leaves no temp file behind
    expect(readdirSync(scriptsDir())).toEqual(['greet.hm.js']);
  });

  it('delete removes the file and reports unfinished instances of that script only', async () => {
    put('greet.hm.js', 'return 1;');
    const registry = new ScriptRunnerRegistry(runnerRoot);
    const init = (id: string, scriptName: string, state: 'paused' | 'completed') =>
      new CheckpointStore('proj', id, runnerRoot).init({
        scriptName,
        displayName: `${scriptName} #1`,
        createdAt: '2026-09-26T00:00:00.000Z',
        state,
        initialSource: 'return 1;',
      });
    init('paused-greet', 'greet', 'paused');
    init('done-greet', 'greet', 'completed');
    init('paused-other', 'other', 'paused');
    registry.restore('proj');
    const created = registry.create({ projectSlug: 'proj', source: 'return 1;', engine: new MockScriptEngine(), scriptName: 'greet' });

    const { affectedInstances } = await deleteScript(root, 'proj', 'greet', registry);
    expect(resolveScriptSource(root, 'greet')).toBeUndefined();
    expect(affectedInstances.map((i) => i.instanceId).sort()).toEqual([created.descriptor.instanceId, 'paused-greet'].sort());
    expect(affectedInstances.find((i) => i.instanceId === 'paused-greet')).toEqual({
      instanceId: 'paused-greet',
      displayName: 'greet #1',
      state: 'paused',
    });
    await expect(deleteScript(root, 'proj', 'greet', registry)).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code });
  });
});

describe('Story 54.3 Task 4.3 — 54.2 QA carry-overs', () => {
  it('REL-001: concurrent creates of one name — exactly one wins, the other is FILE_EXISTS, the winner is intact', async () => {
    const results = await Promise.allSettled([
      saveScript(root, 'race', 'return "a";', { mode: 'create' }),
      saveScript(root, 'race', 'return "b";', { mode: 'create' }),
      saveScript(root, 'race', 'return "c";', { mode: 'create' }),
    ]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(won).toHaveLength(1);
    for (const r of lost) expect(r.reason).toMatchObject({ code: HARNESS_ERRORS.HARNESS_FILE_EXISTS.code });
    const index = results.findIndex((r) => r.status === 'fulfilled');
    expect((await readScript(root, 'race')).source).toBe(`return "${'abc'[index]}";`);
    expect(readdirSync(scriptsDir()).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('REL-002: a file vanishing between lookup and I/O is FILE_NOT_FOUND, not a raw ENOENT', async () => {
    put('gone.hm.js', 'return 1;');
    const enoent = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
    // readScript opens ONE handle for stat+read (RU-15 #5) — the vanish
    // window is now the open itself.
    const open = vi.spyOn(fsp, 'open').mockRejectedValueOnce(enoent);
    await expect(readScript(root, 'gone')).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code });
    open.mockRestore();
    const unlink = vi.spyOn(fsp, 'unlink').mockRejectedValueOnce(enoent);
    const registry = new ScriptRunnerRegistry(runnerRoot);
    await expect(deleteScript(root, 'proj', 'gone', registry)).rejects.toMatchObject({
      code: HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code,
    });
    unlink.mockRestore();
  });
});

describe('RU-15 remediation', () => {
  it('#4: two updates racing on one read mtime — the first wins, the second is STALE_WRITE', async () => {
    put('greet.hm.js', 'return 1;');
    // Push the file's mtime into the past so the winner's rename visibly changes it.
    const past = new Date(Date.now() - 60_000);
    await fsp.utimes(join(scriptsDir(), 'greet.hm.js'), past, past);
    const { mtime } = await readScript(root, 'greet');
    const results = await Promise.allSettled([
      saveScript(root, 'greet', 'return "A";', { mode: 'update', expectedMtime: mtime }),
      saveScript(root, 'greet', 'return "B";', { mode: 'update', expectedMtime: mtime }),
    ]);
    expect(results[0].status).toBe('fulfilled');
    expect(results[1].status).toBe('rejected');
    expect((results[1] as PromiseRejectedResult).reason).toMatchObject({
      code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code,
    });
    expect(resolveScriptSource(root, 'greet')).toBe('return "A";');
    expect(readdirSync(scriptsDir()).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('#5: readScript pins one file generation — source and mtime come from the same handle', async () => {
    put('pair.hm.js', 'return "old";');
    const read = await readScript(root, 'pair');
    expect(read.source).toBe('return "old";');
    // The pair must survive a save that lands right after: the NEXT read sees
    // both the new source and the new mtime together.
    const { mtime } = await saveScript(root, 'pair', 'return "new";', { mode: 'update', expectedMtime: read.mtime });
    const after = await readScript(root, 'pair');
    expect(after.source).toBe('return "new";');
    expect(after.mtime).toBe(mtime);
  });
});

/** Another program's write to the script file, with an mtime of its own. */
async function externalWrite(file: string, source: string): Promise<Date> {
  writeFileSync(file, source, 'utf8');
  const at = new Date(Date.now() - 30_000);
  await fsp.utimes(file, at, at);
  return at;
}

describe('RU-15.1 v2 #3 — external writes around an update', () => {
  const target = () => join(scriptsDir(), 'ext.hm.js');
  async function readPast(): Promise<string> {
    put('ext.hm.js', 'return "read";');
    const past = new Date(Date.now() - 60_000);
    await fsp.utimes(target(), past, past);
    return (await readScript(root, 'ext')).mtime;
  }

  it('a write landing while the temp file is written is refused, not overwritten', async () => {
    const expectedMtime = await readPast();
    const realWriteFile = fsp.writeFile.bind(fsp);
    const spy = vi.spyOn(fsp, 'writeFile').mockImplementation(async (file, data, opts) => {
      await realWriteFile(file, data, opts);
      if (String(file).endsWith('.tmp')) await externalWrite(target(), 'return "editor";');
    });
    try {
      await expect(saveScript(root, 'ext', 'return "hub";', { mode: 'update', expectedMtime })).rejects.toMatchObject({
        code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code,
      });
    } finally {
      spy.mockRestore();
    }
    expect(resolveScriptSource(root, 'ext')).toBe('return "editor";');
    expect(readdirSync(scriptsDir()).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it("the returned mtime is the written file's, so a write right after the save is not taken for ours", async () => {
    const expectedMtime = await readPast();
    const realRename = fsp.rename.bind(fsp);
    let editorAt: Date | undefined;
    const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      await realRename(from, to);
      editorAt = await externalWrite(target(), 'return "editor";');
    });
    let saved: { mtime: string };
    try {
      saved = await saveScript(root, 'ext', 'return "hub";', { mode: 'update', expectedMtime });
    } finally {
      spy.mockRestore();
    }
    expect(saved.mtime).not.toBe(editorAt!.toISOString());
    // The next save based on what the hub wrote must not swallow the editor's write.
    await expect(
      saveScript(root, 'ext', 'return "hub again";', { mode: 'update', expectedMtime: saved.mtime }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    expect(resolveScriptSource(root, 'ext')).toBe('return "editor";');
  });

  it('a create still answers the mtime the next update checks', async () => {
    const { mtime } = await saveScript(root, 'fresh', 'return 1;', { mode: 'create' });
    await expect(saveScript(root, 'fresh', 'return 2;', { mode: 'update', expectedMtime: mtime })).resolves.toBeDefined();
    expect(resolveScriptSource(root, 'fresh')).toBe('return 2;');
  });

  // Hole 2 (owner decision 2026-10-27): on a coarse-mtime volume (FAT32 /
  // exFAT 2 s) an external write in the same tick keeps the mtime, and the
  // mtime-only check let the save overwrite it.
  it('a write that kept the mtime is refused by the content version the caller read', async () => {
    await readPast();
    const read = await readScript(root, 'ext');
    const keptAt = new Date(read.mtime);
    writeFileSync(target(), 'return "editor";');
    await fsp.utimes(target(), keptAt, keptAt); // the coarse clock shows the same tick
    expect((await readScript(root, 'ext')).mtime).toBe(read.mtime);
    await expect(
      saveScript(root, 'ext', 'return "hub";', { mode: 'update', expectedMtime: read.mtime, expectedVersion: read.version }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code, currentMtime: read.mtime, currentVersion: (await readScript(root, 'ext')).version });
    expect(resolveScriptSource(root, 'ext')).toBe('return "editor";');
  });

  it('every read and write names the content version, and a save on the written version goes through', async () => {
    const { mtime, version } = await saveScript(root, 'ver', 'return 1;', { mode: 'create' });
    expect((await readScript(root, 'ver')).version).toBe(version);
    expect((await listScripts(root)).find((e) => e.name === 'ver')?.version).toBe(version);
    const next = await saveScript(root, 'ver', 'return 2;', { mode: 'update', expectedMtime: mtime, expectedVersion: version });
    expect(next.version).not.toBe(version);
    expect((await readScript(root, 'ver')).version).toBe(next.version);
  });
});
