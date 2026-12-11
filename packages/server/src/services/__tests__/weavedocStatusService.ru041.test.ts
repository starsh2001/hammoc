/**
 * weavedocStatusService — RU-04.1 v2 verdict regressions (Story 65.4).
 * Real-fs fixtures, like the main suite; each case writes a minimal v3 mine.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { execFileSync } from 'child_process';
import { readdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { weavedocStatusService } from '../weavedocStatusService.js';

let tmp: string;
let root: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'weavedoc-ru041-'));
  root = path.join(tmp, 'mine');
  await fs.mkdir(root);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(tmp, { recursive: true, force: true });
});

async function writeFiles(files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf-8');
  }
}

/** A v3 mine skeleton: both version records plus the machine state. */
async function mine(files: Record<string, string> = {}, configVersion = '3'): Promise<void> {
  await writeFiles({
    '.weavedoc/config.yaml': `version: ${configVersion}\nlanguage: ko\n`,
    'project.md': '---\nversion: 3\nlanguage: ko\n---\n\nfixture\n',
    '.weavedoc-state/conflicts.json': '{"version":1,"open":[]}',
    '.weavedoc-state/id-sequences.json': '{}',
    ...files,
  });
}

const status = () => weavedocStatusService.getStatus(root);
const messages = (res: Awaited<ReturnType<typeof status>>) => (res.parseErrors ?? []).map((e) => e.message).join('\n');

const card = (body: string) => `---\nclaim: c\nsource: m001\n---\n${body}\n`;

describe('weavedocStatusService — RU-04.1 v2 verdict regressions', () => {
  it('#19 a truths directory whose real path leaves the project is not read', async () => {
    await fs.mkdir(path.join(tmp, 'outside'));
    await fs.writeFile(path.join(tmp, 'outside', 't001.md'), card('API_KEY=secret'));
    await mine();
    await fs.symlink(path.join(tmp, 'outside'), path.join(root, 'truths'), 'junction');

    const res = await status();

    expect(res.truths).toEqual([]);
    expect(JSON.stringify(res)).not.toContain('API_KEY=secret');
    expect(messages(res)).toContain("paths.truths ('truths') resolves outside the project");
  });

  it('#20 indented peer bullets under a round heading are each their own entry', async () => {
    await mine({
      'truths/verify.md': [
        '---',
        'status: in-progress',
        '---',
        '',
        '## Human queue',
        '',
        '### Round 1',
        '  - [open] [user-only] t001 — wanted to dismiss — breaks X',
        '  - [open] [recommended] t002 — wanted to dismiss — breaks Y',
        '',
      ].join('\n'),
    });

    const res = await status();

    expect(res.verify.humanQueue).toHaveLength(2);
    expect(res.derived.openItems.humanQueueOpen).toMatchObject({ userOnly: 1, recommended: 1 });
  });

  it('#21 questions.md with unterminated frontmatter or fence is diagnosed, not silently empty', async () => {
    await mine({ 'questions.md': '---\n- [open] hidden question\n' });
    expect(messages(await status())).toContain("questions.md opens a '---' block that never closes");

    await writeFiles({ 'questions.md': '# Q\n\n```\n- [open] hidden question\n' });
    expect(messages(await status())).toContain('questions.md ends inside an unterminated code fence');
  });

  it('#22 a documents directory that cannot be listed is reported, not counted as zero', async () => {
    await mine({ documents: 'a file where the directory belongs' });

    const res = await status();

    expect(res.documents).toEqual([]);
    expect(messages(res)).toMatch(/documents\/ could not be listed \(.*ENOTDIR.*\) — its documents are unknown, not absent/);
  });

  it('#24 each truth card is read once — the digest uses the parsed bytes', async () => {
    await mine({
      'truths/t001.md': card('body'),
      'truths/verify-ledger.tsv': `t001\t${'a'.repeat(64)}\tverified\t1\tstandard\t2026-01-01\n`,
    });
    const spy = vi.spyOn(fs, 'readFile');

    const res = await status();

    const cardReads = spy.mock.calls.filter(([p]) => String(p).endsWith(`${path.sep}t001.md`));
    expect(cardReads).toHaveLength(1);
    expect(res.truths[0].verification).toBe('stale');
  });

  it('#25 config.yaml version is read as the CLI reads it: quoted / 3.0 / 03 are refused', async () => {
    await mine({}, '"3"');
    expect((await status()).mineVersion).toMatchObject({ state: 'unknown', code: 'VER-NOT-INT' });

    await mine({}, '3.0');
    expect((await status()).mineVersion).toMatchObject({ state: 'unknown', code: 'VER-NOT-INT' });

    await mine({}, '03');
    expect((await status()).mineVersion).toMatchObject({ state: 'unsupported', code: 'VER-DISAGREE' });

    await mine({}, '3 # schema');
    expect((await status()).mineVersion.state).toBe('supported');
  });

  it('#26 an untouched review.md Human queue template line is not an entry', async () => {
    await mine({
      'documents/d1/plan.md': '---\nstatus: draft\n---\n',
      'documents/d1/review.md': [
        '# Human queue',
        '',
        '- [{state}] [{ownership}] {where} — {what the machine wanted to dismiss + its reason} — {what breaks if the dismissal is wrong}',
        '',
      ].join('\n'),
    });

    const res = await status();

    expect(res.verify.humanQueue).toEqual([]);
    expect(res.derived.openItems.humanQueueOpen.untagged).toBe(0);
  });

  it('#27 a shorter fence inside a four-backtick block does not close it', async () => {
    await mine({
      'questions.md': ['# Questions', '', '````md', '```', '- [open] EXAMPLE ONLY', '```', '````', ''].join('\n'),
    });

    const res = await status();

    expect(res.derived.openItems.questions).toBe(0);
    expect(res.questions).toEqual([]);
  });

  it('#23 the Human queue is counted entry for entry as the bundled `weavedoc status` counts it', async () => {
    // The bundled runtime (0.7.14, WeaveDoc ISSUE-11) declares only `open` and
    // `ruled`: any other state word waits as untagged whatever its second
    // bracket says, and the slot is compared verbatim (`[ open ]` is not open).
    const queue = [
      '- [open] [user-only] a',
      '- [open] [recommended] b',
      '- [open] [machine] c',
      '- [open] d — no ownership',
      '- [resolved] [user-only] e',
      '- [ open ] [machine] f',
      '- [done] g',
      '- [ruled] [user-only] h',
      '- [ ruled ] i',
      '- [] j',
    ];
    await mine({
      'truths/verify.md': ['---', 'status: in-progress', '---', '', '## Human queue', '', ...queue, ''].join('\n'),
    });
    const bundles = fileURLToPath(new URL('../../../resources/weavedoc/', import.meta.url));
    const [version] = readdirSync(bundles);
    await fs.cp(path.join(bundles, version, '.weavedoc'), path.join(root, '.weavedoc'), { recursive: true });
    const out = execFileSync(process.execPath, [path.join(root, '.weavedoc', 'bin', 'weavedoc.mjs'), 'status'], {
      cwd: root,
      encoding: 'utf-8',
    });
    const open = out.match(
      /human queue: open (\d+) — you decide (\d+) · recommendation ready (\d+) · machine can just do (\d+)(?: · (\d+) missing an ownership tag)?/,
    );
    const untagged = out.match(
      /human queue: (\d+) entry\(s\) with no '\[open\]'\/'\[ruled\]' state tag, not counted above(?: · (\d+) with an undeclared state word)?/,
    );
    expect(open, out).not.toBeNull();
    expect(untagged, out).not.toBeNull();
    const n = (v: string | undefined) => Number(v ?? 0);

    const res = await status();

    expect(res.derived.openItems.humanQueueOpen).toEqual({
      userOnly: n(open![2]),
      recommended: n(open![3]),
      machine: n(open![4]),
      // Hammoc's untagged bucket = the bundle's untagged entries plus the open
      // entries it reports as missing an ownership tag (no bucket either way).
      untagged: n(untagged![1]) + n(open![5]),
    });
    expect(res.verify.humanQueue.filter((e) => e.undeclaredState).length).toBe(n(untagged![2]));
    // Pinned too, so a bundle change that shifts both sides at once still shows.
    expect(res.derived.openItems.humanQueueOpen).toEqual({ userOnly: 1, recommended: 1, machine: 1, untagged: 6 });
    expect(res.verify.humanQueue.filter((e) => e.undeclaredState).map((e) => e.text)).toEqual([
      '- [resolved] [user-only] e',
      '- [ open ] [machine] f',
      '- [done] g',
      '- [ ruled ] i',
    ]);
  });
});
