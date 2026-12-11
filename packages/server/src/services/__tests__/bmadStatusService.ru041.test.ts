/**
 * bmadStatusService — RU-04.1 v2 verdict regressions (Story 65.4).
 *
 * Runs against a real scaffolded project on disk (the main suite mocks fs and
 * js-yaml, which cannot show link resolution, the YAML schema, or a directory
 * replaced by a file).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { BmadStatusResponse } from '@hammoc/shared';
import { bmadStatusService } from '../bmadStatusService.js';
import { buildMethodologyStatus } from '../methodologyStatusProvider.js';

let tmp: string;
let projectDir: string;

const CONFIG = [
  'prd:',
  '  prdFile: docs/prd.md',
  '  prdSharded: false',
  'architecture:',
  '  architectureFile: docs/architecture.md',
  '  architectureSharded: false',
  'devStoryLocation: docs/stories',
  'qa:',
  '  qaLocation: docs/qa',
  '',
].join('\n');

async function write(rel: string, content: string): Promise<void> {
  const abs = path.join(projectDir, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, 'utf-8');
}

const story = (id: string, status: string, extra = '') => `# Story ${id}: T\n\n## Status\n\n${status}\n${extra}`;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'bmad-status-ru041-'));
  projectDir = path.join(tmp, 'project');
  await fs.mkdir(projectDir);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('bmadStatusService — RU-04.1 v2 verdict regressions', () => {
  it('#1 drops a config location that climbs out of the project and reports it', async () => {
    await fs.mkdir(path.join(tmp, 'outside'));
    await fs.writeFile(path.join(tmp, 'outside', '1.1.secret.md'), story('1.1', 'Done'));
    await write('.bmad-core/core-config.yaml', CONFIG.replace('devStoryLocation: docs/stories', 'devStoryLocation: ../outside'));

    const result = await bmadStatusService.getStatus(projectDir);

    expect(result.config.devStoryLocation).toBeUndefined();
    expect(result.auxiliaryDocuments.find((d) => d.type === 'stories')).toBeUndefined();
    expect(result.epics.flatMap((e) => e.stories)).toEqual([]);
    expect(result.parseErrors).toContainEqual(
      expect.objectContaining({ source: 'config', message: expect.stringContaining('devStoryLocation points outside') }),
    );
  });

  it('#1 refuses a configured location whose real path leaves the project (junction)', async () => {
    await fs.mkdir(path.join(tmp, 'outside'));
    await fs.writeFile(path.join(tmp, 'outside', '1.1.secret.md'), story('1.1', 'Done'));
    await write('.bmad-core/core-config.yaml', CONFIG);
    await fs.mkdir(path.join(projectDir, 'docs'), { recursive: true });
    await fs.symlink(path.join(tmp, 'outside'), path.join(projectDir, 'docs', 'stories'), 'junction');

    const result = await bmadStatusService.getStatus(projectDir);

    expect(result.epics.flatMap((e) => e.stories)).toEqual([]);
    expect(result.auxiliaryDocuments.find((d) => d.type === 'stories')?.files).toBeUndefined();
    expect(result.parseErrors).toContainEqual(
      expect.objectContaining({ source: 'stories', file: 'docs/stories', message: expect.stringContaining('outside the project') }),
    );
    // RU-04.1.verify10.v2 신규-A (#38): the auxiliary listing and the story
    // scan both read the story folder — the refusal is one fact, one row.
    expect(result.parseErrors?.filter((e) => e.source === 'stories' && e.file === 'docs/stories')).toHaveLength(1);
  });

  // RU-04.1.verify10.v2 신규-A (#38): the sharded PRD folder is read by the
  // document check and the epic scan — the same refusal must appear once.
  it('#38 a sharded PRD folder that resolves outside the project is reported once', async () => {
    await fs.mkdir(path.join(tmp, 'outside-prd'));
    await fs.writeFile(path.join(tmp, 'outside-prd', 'epic-1-secret.md'), '# Epic 1: Secret\n');
    await write(
      '.bmad-core/core-config.yaml',
      CONFIG.replace('  prdSharded: false', '  prdSharded: true\n  prdShardedLocation: docs/prd'),
    );
    await fs.mkdir(path.join(projectDir, 'docs'), { recursive: true });
    await fs.symlink(path.join(tmp, 'outside-prd'), path.join(projectDir, 'docs', 'prd'), 'junction');

    const result = await bmadStatusService.getStatus(projectDir);

    expect(result.epics).toEqual([]);
    const rows = result.parseErrors?.filter((e) => e.file === 'docs/prd') ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'documents', message: expect.stringContaining('outside the project') });
  });

  // RU-04.1.verify10.v2 신규-A (#38): a story folder that cannot be read (a
  // file in its place → ENOTDIR; EACCES/EPERM take the same path) is one row.
  it('#38 an unreadable story folder is reported once', async () => {
    await write('.bmad-core/core-config.yaml', CONFIG);
    await write('docs/stories', 'not a folder');

    const result = await bmadStatusService.getStatus(projectDir);

    const rows = result.parseErrors?.filter((e) => e.file === 'docs/stories') ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'stories', message: expect.stringContaining('could not be read (ENOTDIR)') });
  });

  // RU-04.1.verify11.v2 잔여 (#38): when the PRD location's own stat fails
  // (EACCES under a parent without search permission, ELOOP on a link loop),
  // the document check's stat and the epic scan's read both fail on it — the
  // same fact, which must be one row, not two differently worded ones.
  const failOn = (abs: string, code: string) => {
    const fail = async () => {
      throw Object.assign(new Error(code), { code });
    };
    for (const name of ['stat', 'readdir', 'readFile'] as const) {
      const real = fs[name] as (...a: unknown[]) => Promise<unknown>;
      vi.spyOn(fs, name).mockImplementation((async (p: unknown, ...rest: unknown[]) =>
        String(p) === abs ? fail() : real(p, ...rest)) as never);
    }
  };

  it('#38 a sharded PRD folder whose stat fails is reported once', async () => {
    await write(
      '.bmad-core/core-config.yaml',
      CONFIG.replace('  prdSharded: false', '  prdSharded: true\n  prdShardedLocation: docs/prd'),
    );
    await write('docs/prd/epic-1-a.md', '# Epic 1: A\n');
    failOn(path.join(projectDir, 'docs/prd'), 'EACCES');

    const result = await bmadStatusService.getStatus(projectDir);

    const rows = result.parseErrors?.filter((e) => e.file === 'docs/prd') ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'documents', message: expect.stringContaining('could not be read (EACCES)') });
  });

  it('#38 a single PRD file whose stat fails is reported once', async () => {
    await write('.bmad-core/core-config.yaml', CONFIG);
    await write('docs/prd.md', '# Epic 1: A\n');
    failOn(path.join(projectDir, 'docs/prd.md'), 'EACCES');

    const result = await bmadStatusService.getStatus(projectDir);

    const rows = result.parseErrors?.filter((e) => e.file === 'docs/prd.md') ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'documents', message: expect.stringContaining('could not be read (EACCES)') });
  });

  it('#38 a project whose folders all read cleanly has no parseErrors', async () => {
    await write('.bmad-core/core-config.yaml', CONFIG);
    await write('docs/stories/1.1.a.md', story('1.1', 'Draft'));

    const result = await bmadStatusService.getStatus(projectDir);

    expect(result.parseErrors).toBeUndefined();
  });

  it('#2 a non-string config value is dropped and reported instead of failing the scan', async () => {
    await write('.bmad-core/core-config.yaml', CONFIG.replace('devStoryLocation: docs/stories', 'devStoryLocation:\n  - docs/stories'));

    const result = await bmadStatusService.getStatus(projectDir);

    expect(result.config.devStoryLocation).toBeUndefined();
    expect(result.parseErrors).toContainEqual(
      expect.objectContaining({ source: 'config', message: expect.stringContaining('devStoryLocation must be a string (got a list)') }),
    );
  });

  it('#3 a `.bmad-core` without core-config degrades to parseErrors; the board probe without `.bmad-core` stays NOT_BMAD_PROJECT', async () => {
    await expect(bmadStatusService.scanProject(projectDir)).rejects.toMatchObject({ code: 'NOT_BMAD_PROJECT' });

    await fs.mkdir(path.join(projectDir, '.bmad-core'));
    const result = await bmadStatusService.getStatus(projectDir);
    expect(result.config).toEqual({});
    expect(result.parseErrors).toContainEqual(
      expect.objectContaining({ source: 'config', file: '.bmad-core/core-config.yaml' }),
    );
  });

  // RU-04.1.verify.v2 #3 잔여: methodology set to `bmad` in project settings with
  // no install — the overview dispatch already resolved the project as BMad, so
  // like GroveSpec / WeaveDoc it answers with a status + parseErrors, not 404.
  it('#3 the methodology-status dispatch for a project resolved as bmad without `.bmad-core` degrades to parseErrors', async () => {
    const envelope = await buildMethodologyStatus(projectDir, 'bmad');

    const status = envelope.status as BmadStatusResponse;
    expect(envelope.methodology).toBe('bmad');
    expect(status.config).toEqual({});
    expect(status.epics).toEqual([]);
    expect(status.parseErrors).toContainEqual(
      expect.objectContaining({ source: 'config', file: '.bmad-core/core-config.yaml', message: expect.stringContaining('.bmad-core is missing') }),
    );
  });

  it('#4 an unreadable gates directory degrades instead of failing the whole payload', async () => {
    await write('.bmad-core/core-config.yaml', CONFIG);
    await write('docs/stories/1.1.a.md', story('1.1', 'Review'));
    await write('docs/qa/gates', 'not a directory');

    const result = await bmadStatusService.getStatus(projectDir);

    expect(result.epics.flatMap((e) => e.stories).map((s) => s.status)).toEqual(['Review']);
    expect(result.parseErrors).toContainEqual(
      expect.objectContaining({ source: 'gates', file: 'docs/qa/gates', message: expect.stringContaining('ENOTDIR') }),
    );
  });

  it('#5 reads `**Status:** Done` as Done', async () => {
    await write('.bmad-core/core-config.yaml', CONFIG);
    await write('docs/stories/1.1.a.md', '# Story 1.1: A\n\n**Status:** Done\n');

    const result = await bmadStatusService.getStatus(projectDir);

    expect(result.epics[0].stories[0]).toMatchObject({ status: 'Done', title: 'A' });
  });

  it('#6 a document that exists but cannot be stat-ed is reported, not just "missing"', async () => {
    await write('.bmad-core/core-config.yaml', CONFIG);
    const realStat = fs.stat;
    vi.spyOn(fs, 'stat').mockImplementation(async (p, ...rest) => {
      if (String(p) === path.join(projectDir, 'docs/prd.md')) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      return realStat(p, ...(rest as []));
    });

    const result = await bmadStatusService.getStatus(projectDir);

    expect(result.documents.prd.exists).toBe(false);
    expect(result.parseErrors).toContainEqual(
      expect.objectContaining({ source: 'documents', file: 'docs/prd.md', message: expect.stringContaining('EACCES') }),
    );
  });

  it('#7 a directory link inside a listed tree is listed but not descended (no loop)', async () => {
    await write('.bmad-core/core-config.yaml', CONFIG);
    await write('docs/qa/report.md', 'r');
    await fs.symlink(path.join(projectDir, 'docs', 'qa'), path.join(projectDir, 'docs', 'qa', 'self'), 'junction');

    const result = await bmadStatusService.getStatus(projectDir);

    const qa = result.auxiliaryDocuments.find((d) => d.type === 'qa');
    expect(qa?.files).toEqual([{ name: 'report.md' }, { name: 'self', isDir: true, children: [] }]);
    expect(qa?.fileCount).toBe(1);
  });

  it('#8 an mtime tie between two gate files is broken by file name', async () => {
    await write('.bmad-core/core-config.yaml', CONFIG);
    await write('docs/stories/1.1.a.md', story('1.1', 'Review'));
    await write('docs/qa/gates/1.1-a.yml', 'gate: FAIL\n');
    await write('docs/qa/gates/1.1-b.yml', 'gate: PASS\n');
    const t = new Date('2026-01-01T00:00:00Z');
    await fs.utimes(path.join(projectDir, 'docs/qa/gates/1.1-a.yml'), t, t);
    await fs.utimes(path.join(projectDir, 'docs/qa/gates/1.1-b.yml'), t, t);
    // readdir order must not decide it — serve the names in both orders.
    const realReaddir = fs.readdir;
    for (const order of [['1.1-a.yml', '1.1-b.yml'], ['1.1-b.yml', '1.1-a.yml']]) {
      vi.spyOn(fs, 'readdir').mockImplementation(async (p, ...rest) => {
        if (String(p) === path.join(projectDir, 'docs/qa/gates')) return order as never;
        return realReaddir(p, ...(rest as [])) as never;
      });
      const result = await bmadStatusService.getStatus(projectDir);
      expect(result.epics[0].stories[0].gateResult).toBe('PASS');
      vi.restoreAllMocks();
    }
  });

  it('#9 a gate decision outside the vocabulary is reported and not shown as a decision', async () => {
    await write('.bmad-core/core-config.yaml', CONFIG);
    await write('docs/stories/1.1.a.md', story('1.1', 'Review'));
    await write('docs/qa/gates/1.1-a.yml', 'gate: FIXED\n');

    const result = await bmadStatusService.getStatus(projectDir);

    expect(result.epics[0].stories[0].gateResult).toBeUndefined();
    expect(result.parseErrors).toContainEqual(
      expect.objectContaining({ source: 'gates', file: 'docs/qa/gates/1.1-a.yml', message: expect.stringContaining('"FIXED"') }),
    );
  });

  it('#10 an unquoted `updated:` timestamp still identifies the gate for marker matching', async () => {
    await write('.bmad-core/core-config.yaml', CONFIG);
    await write(
      'docs/stories/1.1.a.md',
      story('1.1', 'Review', '\n<!-- hammoc:qa-fix gate="2026-01-01T00:00:00Z" applied="true" -->\n'),
    );
    await write('docs/qa/gates/1.1-a.yml', 'gate: CONCERNS\nupdated: 2026-01-01T00:00:00Z\n');

    const result = await bmadStatusService.getStatus(projectDir);

    expect(result.epics[0].stories[0].gateFixState).toBe('applied');
  });

  it('#15 a re-review reusing the previous `updated` reads as needing fixes again', async () => {
    await write('.bmad-core/core-config.yaml', CONFIG);
    const m = (applied: boolean) => `<!-- hammoc:qa-fix gate="2026-01-01T00:00:00Z" applied="${applied}" -->`;
    await write(
      'docs/stories/1.1.a.md',
      story('1.1', 'Review', `\n## Completion Notes\n${m(true)}\n\n## QA Results\n${m(false)}\n${m(false)}\n`),
    );
    await write('docs/qa/gates/1.1-a.yml', "gate: CONCERNS\nupdated: '2026-01-01T00:00:00Z'\n");

    const result = await bmadStatusService.getStatus(projectDir);

    expect(result.epics[0].stories[0].gateFixState).toBe('needed');
  });
});
