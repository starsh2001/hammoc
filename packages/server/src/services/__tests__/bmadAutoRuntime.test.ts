/**
 * bmad-auto runtime tests — the bundled deterministic step picker
 * (resources/bmad-method/4.44.3/.bmad-core/bin/bmad-auto.mjs).
 *
 * The runtime is a zero-dependency script installed into BMad projects; these
 * tests run it as a child process against scaffolded fixture projects and
 * assert the output contract the %bmad-auto driver snippet reads (`next: …` +
 * `instructions:` block / `nothing runnable — …` / `parked: …`).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

const SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../resources/bmad-method/4.44.3/.bmad-core/bin/bmad-auto.mjs',
);

const CORE_CONFIG = [
  'qa:',
  '  qaLocation: docs/qa',
  'prd:',
  '  prdFile: docs/prd.md',
  '  prdSharded: true',
  '  prdShardedLocation: docs/prd',
  '  epicFilePattern: epic-{n}*.md',
  'architecture:',
  '  architectureFile: docs/architecture.md',
  '  architectureSharded: true',
  '  architectureShardedLocation: docs/architecture',
  'devStoryLocation: docs/stories',
  '',
].join('\n');

let projectDir: string;

async function write(rel: string, content: string): Promise<void> {
  const abs = path.join(projectDir, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, 'utf-8');
}

/** Scaffold a BMad project past the document phase (epic 1 plans 2 stories). */
async function scaffold(): Promise<void> {
  await write('.bmad-core/core-config.yaml', CORE_CONFIG);
  await write('docs/prd/epic-1-core.md', '# Epic 1: Core\n\n## Story 1.1: First\n\n## Story 1.2: Second\n');
  await write('docs/architecture/index.md', '# Architecture\n');
}

function story(id: string, title: string, status: string, extra = ''): string {
  return `# Story ${id}: ${title}\n\n## Status\n\n${status}\n\n## Story\n\nbody\n${extra}`;
}

function gate(decision: string, updated = '2026-01-01T00:00:00Z'): string {
  return `schema: 1\ngate: ${decision}\nupdated: '${updated}'\nstatus_reason: |\n  reason text\n`;
}

async function run(): Promise<string> {
  const { stdout } = await execFileAsync(process.execPath, [SCRIPT, 'next'], { cwd: projectDir });
  return stdout;
}

beforeEach(async () => {
  projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bmad-auto-test-'));
});

afterEach(async () => {
  await fs.rm(projectDir, { recursive: true, force: true });
});

describe('bmad-auto runtime — floor', () => {
  it('stops when the project is not a BMad project', async () => {
    expect(await run()).toContain('nothing runnable — not a BMad project');
  });

  it('stops during the document phase, naming what is missing', async () => {
    await write('.bmad-core/core-config.yaml', CORE_CONFIG);
    await write('docs/architecture/index.md', '# Architecture\n');
    expect(await run()).toContain('nothing runnable — document phase: PRD missing');
  });
});

describe('bmad-auto runtime — pick order', () => {
  it('picks validate for a Draft story, with the blank-slate contract', async () => {
    await scaffold();
    await write('docs/stories/1.1.first.story.md', story('1.1', 'First', 'Draft'));
    const out = await run();
    expect(out).toContain('next: 1.1 (First) Draft → validate');
    expect(out).toContain('validate-next-story.md');
    expect(out).toContain('Blank-slate requirement');
  });

  it('picks develop for Approved and In Progress stories', async () => {
    await scaffold();
    await write('docs/stories/1.1.first.story.md', story('1.1', 'First', 'Approved'));
    expect(await run()).toContain('next: 1.1 (First) Approved → develop');

    await write('docs/stories/1.1.first.story.md', story('1.1', 'First', 'In Progress'));
    expect(await run()).toContain('next: 1.1 (First) In Progress → develop');
  });

  it('picks qa-review for a Review story without a gate', async () => {
    await scaffold();
    await write('docs/stories/1.1.first.story.md', story('1.1', 'First', 'Ready for Review'));
    const out = await run();
    expect(out).toContain('next: 1.1 (First) Ready for Review → qa-review');
    expect(out).toContain('applied="false"');
  });

  it('routes a gated story by its qa-fix marker: no marker → apply-fixes, applied → qa-re-review', async () => {
    await scaffold();
    await write('docs/qa/gates/1.1-first.yml', gate('CONCERNS'));
    await write('docs/stories/1.1.first.story.md', story('1.1', 'First', 'Ready for Review'));
    expect(await run()).toContain('→ apply-fixes');

    await write(
      'docs/stories/1.1.first.story.md',
      story('1.1', 'First', 'Ready for Review', '\n<!-- hammoc:qa-fix gate="2026-01-01T00:00:00Z" applied="true" -->\n'),
    );
    expect(await run()).toContain('→ qa-re-review');
  });

  it('ignores a marker pointing at a superseded gate', async () => {
    await scaffold();
    await write('docs/qa/gates/1.1-first.yml', gate('CONCERNS', '2026-02-02T00:00:00Z'));
    await write(
      'docs/stories/1.1.first.story.md',
      story('1.1', 'First', 'Ready for Review', '\n<!-- hammoc:qa-fix gate="2026-01-01T00:00:00Z" applied="true" -->\n'),
    );
    expect(await run()).toContain('→ apply-fixes');
  });

  it('picks commit-done for a PASS gate, and prefers it over earlier-stage stories', async () => {
    await scaffold();
    await write('docs/qa/gates/1.1-first.yml', gate('PASS'));
    await write('docs/stories/1.1.first.story.md', story('1.1', 'First', 'Ready for Review'));
    await write('docs/stories/1.2.second.story.md', story('1.2', 'Second', 'Draft'));
    const out = await run();
    expect(out).toContain('next: 1.1 (First) Ready for Review → commit-done');
    expect(out).not.toContain('→ validate');
  });

  it('stops on an unparseable gate for a review story, naming the file', async () => {
    await scaffold();
    await write('docs/qa/gates/1.1-first.yml', 'status_reason: "broken: no gate line\n');
    await write('docs/stories/1.1.first.story.md', story('1.1', 'First', 'Ready for Review'));
    expect(await run()).toContain('nothing runnable — unparseable gate file: 1.1-first.yml');
  });

  it('drafts the next planned story when nothing is in flight', async () => {
    await scaffold();
    await write('docs/stories/1.1.first.story.md', story('1.1', 'First', 'Done'));
    const out = await run();
    expect(out).toContain('next: 1.2 planned → draft');
    expect(out).toContain('create-next-story.md');
  });
});

describe('bmad-auto runtime — RU-04.1 v2 verdict regressions', () => {
  it('#5 reads `**Status:** X` as X, not "** X"', async () => {
    await scaffold();
    await write('docs/stories/1.1.first.story.md', '# Story 1.1: First\n\n**Status:** Approved\n');
    const out = await run();
    expect(out).not.toContain('parked');
    expect(out).toContain('next: 1.1 (First) Approved → develop');
  });

  it('#8 breaks an mtime tie between two gate files by file name, not readdir order', async () => {
    await scaffold();
    await write('docs/qa/gates/1.1-a.yml', gate('FAIL'));
    await write('docs/qa/gates/1.1-b.yml', gate('PASS'));
    const t = new Date('2026-01-01T00:00:00Z');
    await fs.utimes(path.join(projectDir, 'docs/qa/gates/1.1-a.yml'), t, t);
    await fs.utimes(path.join(projectDir, 'docs/qa/gates/1.1-b.yml'), t, t);
    await write('docs/stories/1.1.first.story.md', story('1.1', 'First', 'Ready for Review'));
    expect(await run()).toContain('→ commit-done');
  });

  it('#11 drafts the first planned id without a file — an inserted 1.1.1 does not fill 1.2', async () => {
    await scaffold();
    await write('docs/stories/1.1.first.story.md', story('1.1', 'First', 'Done'));
    await write('docs/stories/1.1.1.inserted.story.md', story('1.1.1', 'Inserted', 'Done'));
    expect(await run()).toContain('next: 1.2 planned → draft');
  });

  it('#11 drafts a skipped planned id instead of max+1', async () => {
    await scaffold();
    await write('docs/prd/epic-1-core.md', '# Epic 1: Core\n\n## Story 1.1: A\n\n## Story 1.2: B\n\n## Story 1.3: C\n');
    await write('docs/stories/1.1.a.story.md', story('1.1', 'A', 'Done'));
    await write('docs/stories/1.3.c.story.md', story('1.3', 'C', 'Done'));
    const out = await run();
    expect(out).toContain('next: 1.2 planned → draft');
    expect(out).not.toContain('1.4');
  });

  it('#12 stops on a gate decision outside the vocabulary instead of reporting all done', async () => {
    await scaffold();
    await write('docs/qa/gates/1.1-first.yml', gate('PASSED'));
    await write('docs/stories/1.1.first.story.md', story('1.1', 'First', 'Review'));
    await write('docs/stories/1.2.second.story.md', story('1.2', 'Second', 'Done'));
    const out = await run();
    expect(out).toContain('nothing runnable — unrecognized gate value "PASSED" in 1.1-first.yml (story 1.1)');
    expect(out).not.toContain('all planned stories done');
  });

  it('#13 reads the qa-gate template line with its trailing comment', async () => {
    await scaffold();
    await write(
      'docs/qa/gates/1.1-first.yml',
      'schema: 1\ngate: "PASS" # PASS|CONCERNS|FAIL|WAIVED\nupdated: "2026-01-01T00:00:00Z"\n',
    );
    await write('docs/stories/1.1.first.story.md', story('1.1', 'First', 'Ready for Review'));
    expect(await run()).toContain('→ commit-done');
  });

  it('#14 stops on a CONCERNS gate without `updated:` instead of repeating apply-fixes', async () => {
    await scaffold();
    await write('docs/qa/gates/1.1-first.yml', 'schema: 1\ngate: CONCERNS\n');
    await write(
      'docs/stories/1.1.first.story.md',
      story('1.1', 'First', 'Ready for Review', '\n<!-- hammoc:qa-fix gate="" applied="true" -->\n'),
    );
    const out = await run();
    expect(out).toContain('nothing runnable — gate file 1.1-first.yml (story 1.1) has no updated: value');
    expect(out).not.toContain('→ apply-fixes');
  });

  it('#15 a re-review that reuses the previous `updated` routes back to apply-fixes', async () => {
    await scaffold();
    await write('docs/qa/gates/1.1-first.yml', gate('CONCERNS'));
    const m = (applied: boolean) => `<!-- hammoc:qa-fix gate="2026-01-01T00:00:00Z" applied="${applied}" -->`;
    // Completion Notes (Dev, round 1) sit above QA Results (QA, rounds 1 and 2).
    await write(
      'docs/stories/1.1.first.story.md',
      story('1.1', 'First', 'Ready for Review', `\n## Completion Notes\n${m(true)}\n\n## QA Results\n${m(false)}\n${m(false)}\n`),
    );
    expect(await run()).toContain('→ apply-fixes');
  });

  it('#16 names an unsharded PRD instead of calling it missing', async () => {
    await write('.bmad-core/core-config.yaml', CORE_CONFIG);
    await write('docs/prd.md', '# PRD\n\n## Story 1.1: First\n');
    await write('docs/architecture/index.md', '# Architecture\n');
    const out = await run();
    expect(out).toContain('nothing runnable — document phase: PRD not sharded yet (docs/prd.md exists');
    expect(out).not.toContain('missing');
  });

  it('#17 commit-done sets Done before committing, so the status change is in the commit', async () => {
    await scaffold();
    await write('docs/qa/gates/1.1-first.yml', gate('PASS'));
    await write('docs/stories/1.1.first.story.md', story('1.1', 'First', 'Ready for Review'));
    const out = await run();
    const line = out.split('\n').find((l) => l.startsWith('- ') && l.includes('Done'))!;
    expect(line.indexOf('Status to Done')).toBeLessThan(line.indexOf('commit'));
  });
});

describe('bmad-auto runtime — nothing runnable', () => {
  it('reports all planned stories done', async () => {
    await scaffold();
    await write('docs/stories/1.1.first.story.md', story('1.1', 'First', 'Done'));
    await write('docs/stories/1.2.second.story.md', story('1.2', 'Second', 'Done'));
    expect(await run()).toContain('nothing runnable — all planned stories done');
  });

  it('skips parked stories with a parked: line and waits on the human when only they remain', async () => {
    await scaffold();
    await write('docs/stories/1.1.first.story.md', story('1.1', 'First', 'Done'));
    await write('docs/stories/1.2.second.story.md', story('1.2', 'Second', 'Deferred — scope review'));
    const out = await run();
    expect(out).toContain('parked: 1.2 (Deferred — scope review)');
    expect(out).toContain('nothing runnable — waiting on you: 1.2: Deferred — scope review');
  });

  it('a parked story never wedges an actionable one', async () => {
    await scaffold();
    await write('docs/stories/1.1.first.story.md', story('1.1', 'First', 'Deferred'));
    await write('docs/stories/1.2.second.story.md', story('1.2', 'Second', 'Draft'));
    const out = await run();
    expect(out).toContain('parked: 1.1');
    expect(out).toContain('next: 1.2 (Second) Draft → validate');
  });
});

// RU-11.2 v2 verify27 new-B (verdict #46): the runtime's port of the shared
// prd.epicFilePattern rule gives the same answers, and a pattern without {n}
// no longer files planned stories under epic NaN.
describe('bmad-auto runtime — epic file pattern (RU-11.2 #46)', () => {
  /** The runtime's own function, lifted from the script text (it runs on load, so it cannot be imported). */
  async function runtimeEpicRule(): Promise<(pattern: string) => RegExp | null> {
    const source = await fs.readFile(SCRIPT, 'utf-8');
    const fn = /^function epicFilePatternToRegExp\(pattern\) \{[\s\S]*?^\}/m.exec(source);
    expect(fn, 'bmad-auto.mjs defines epicFilePatternToRegExp').not.toBeNull();
    return new Function(`${fn![0]}\nreturn epicFilePatternToRegExp;`)() as (pattern: string) => RegExp | null;
  }

  it('matches the shared rule over the pattern table', async () => {
    const { epicFilePatternToRegExp } = await import('@hammoc/shared');
    const port = await runtimeEpicRule();
    const patterns = ['epic-{n}*.md', 'epic-{n}?.md', 'epic?{n}.md', 'epic+{n}.md', '(epic)-{n}.md', '{n}*', 'epic-*.md', '*.md', ''];
    const files = ['epic-1-a.md', '6-epic-2-b.md', 'epic-1a.md', 'epic-1.md', 'epic-3.md', 'epic3.md', 'epic+4.md', 'epicc4.md', '(epic)-6.md', 'index.md'];
    for (const pattern of patterns) {
      const shared = epicFilePatternToRegExp(pattern);
      const ported = port(pattern);
      expect(ported === null, pattern).toBe(shared === null);
      for (const file of files) {
        expect(ported?.exec(file)?.[1], `${pattern} × ${file}`).toBe(shared?.exec(file)?.[1]);
      }
    }
  });

  it('a pattern without {n} keeps standalone stories under the header epic, not NaN', async () => {
    await scaffold();
    await write('.bmad-core/core-config.yaml', CORE_CONFIG.replace('epic-{n}*.md', 'epic-*.md'));
    await write('docs/prd/epic-1-core.md', '# Epic 1: Core\n\n## Story 1.1: First\n\n### Story 2: Second\n');
    await write('docs/stories/1.1.first.story.md', story('1.1', 'First', 'Done'));
    const out = await run();
    expect(out).toContain('next: 1.2 planned → draft');
    expect(out).not.toContain('NaN');
  });

  it('? is one character: a header-less epic file is still read as its epic', async () => {
    await scaffold();
    await write('.bmad-core/core-config.yaml', CORE_CONFIG.replace('epic-{n}*.md', 'epic-{n}-?.md'));
    await fs.rm(path.join(projectDir, 'docs/prd/epic-1-core.md'));
    await write('docs/prd/epic-1-x.md', '## Story 1.1: First\n\n## Story 1.2: Second\n');
    await write('docs/stories/1.1.first.story.md', story('1.1', 'First', 'Done'));
    expect(await run()).toContain('next: 1.2 planned → draft');
  });
});
