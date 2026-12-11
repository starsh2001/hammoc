/**
 * codexDiff Tests — Codex file-change → before/after excerpt reconstruction.
 * Input vocabularies per codex-upstream-contract.md (Story 41.4 [observed]):
 * live 'file_change' changes arrays and restored 'apply_patch' envelopes.
 */

import { describe, it, expect } from 'vitest';
import { extractCodexFileDiffs } from '../codexDiff';

describe('extractCodexFileDiffs', () => {
  describe('file_change (live/approval cards)', () => {
    it('treats an add-kind diff as raw new content (observed fixture shape)', () => {
      const out = extractCodexFileDiffs('file_change', {
        changes: [
          { path: 'C:\\tmp\\probe.txt', kind: { type: 'add' }, diff: 'PROBE_FILE_CHANGE_41_4\n' },
        ],
      });
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({
        path: 'C:\\tmp\\probe.txt',
        kind: 'add',
        before: '',
        after: 'PROBE_FILE_CHANGE_41_4',
        added: 1,
        removed: 0,
        hasContent: true,
      });
    });

    it('keeps a new file whose content looks like a diff verbatim (RU-08 v2 #13)', () => {
      const content = 'intro\n@@ example\n+literal\n--- a\n+++ b\n';
      const [d] = extractCodexFileDiffs('file_change', {
        changes: [{ path: 'docs/example.patch', kind: { type: 'add' }, diff: content }],
      });
      expect(d).toMatchObject({
        kind: 'add',
        before: '',
        after: 'intro\n@@ example\n+literal\n--- a\n+++ b',
        added: 5,
        removed: 0,
      });
    });

    it('reconstructs before/after from a git-style unified diff (update kind)', () => {
      const diff = [
        'diff --git a/src/a.ts b/src/a.ts',
        'index 1111111..2222222 100644',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1,3 +1,3 @@',
        ' const a = 1;',
        '-const b = 2;',
        '+const b = 3;',
        '@@ -10,2 +10,3 @@',
        ' tail();',
        '+extra();',
        '',
      ].join('\n');
      const out = extractCodexFileDiffs('file_change', {
        changes: [{ path: 'src/a.ts', kind: { type: 'update' }, diff }],
      });
      expect(out).toHaveLength(1);
      const d = out[0];
      expect(d.kind).toBe('update');
      expect(d.added).toBe(2);
      expect(d.removed).toBe(1);
      // Git preamble stripped; hunk headers kept IDENTICALLY on both sides
      expect(d.before).not.toContain('--- a/src/a.ts');
      expect(d.before.split('\n')).toContain('@@ -1,3 +1,3 @@');
      expect(d.after.split('\n')).toContain('@@ -10,2 +10,3 @@');
      expect(d.before).toContain('const b = 2;');
      expect(d.before).not.toContain('const b = 3;');
      expect(d.after).toContain('const b = 3;');
      expect(d.after).toContain('extra();');
      expect(d.after).not.toContain('const b = 2;');
    });

    it('parses a bare-hunk diff without git headers', () => {
      const out = extractCodexFileDiffs('file_change', {
        changes: [{ path: 'x.txt', kind: 'update', diff: '@@ -1 +1 @@\n-old\n+new\n' }],
      });
      expect(out[0]).toMatchObject({ before: '@@ -1 +1 @@\nold', after: '@@ -1 +1 @@\nnew', added: 1, removed: 1 });
    });

    it('drops entries without a path and keeps content-less entries visible', () => {
      const out = extractCodexFileDiffs('file_change', {
        changes: [
          { kind: { type: 'add' }, diff: 'orphan\n' },
          { path: 'kept.txt', kind: { type: 'delete' } },
        ],
      });
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ path: 'kept.txt', kind: 'delete', hasContent: false });
    });

    it('returns [] when changes is missing or not an array', () => {
      expect(extractCodexFileDiffs('file_change', {})).toEqual([]);
      expect(extractCodexFileDiffs('file_change', { changes: 'nope' })).toEqual([]);
      expect(extractCodexFileDiffs('file_change', undefined)).toEqual([]);
    });
  });

  describe('apply_patch (restored history envelopes)', () => {
    const envelope = [
      '*** Begin Patch',
      '*** Add File: notes/new.md',
      '+hello',
      '+world',
      '*** Update File: src/app.ts',
      '*** Move to: src/app2.ts',
      '@@ main',
      ' ctx();',
      '-old line',
      '+new line',
      '*** Delete File: tmp/x.txt',
      '*** End Patch',
      '',
    ].join('\n');

    it('splits the envelope into per-file diffs with kinds and counts', () => {
      const out = extractCodexFileDiffs('apply_patch', { input: envelope });
      expect(out).toHaveLength(3);

      expect(out[0]).toMatchObject({
        path: 'notes/new.md',
        kind: 'add',
        before: '',
        after: 'hello\nworld',
        added: 2,
        removed: 0,
        hasContent: true,
      });

      expect(out[1]).toMatchObject({
        path: 'src/app.ts',
        kind: 'update',
        movePath: 'src/app2.ts',
        added: 1,
        removed: 1,
        hasContent: true,
      });
      expect(out[1].before.split('\n')).toEqual(['@@ main', 'ctx();', 'old line']);
      expect(out[1].after.split('\n')).toEqual(['@@ main', 'ctx();', 'new line']);

      expect(out[2]).toMatchObject({ path: 'tmp/x.txt', kind: 'delete', hasContent: false });
    });

    it('returns [] for non-string or non-envelope input', () => {
      expect(extractCodexFileDiffs('apply_patch', { input: 42 })).toEqual([]);
      expect(extractCodexFileDiffs('apply_patch', { input: 'no directives here' })).toEqual([]);
      expect(extractCodexFileDiffs('apply_patch', undefined)).toEqual([]);
    });
  });

  it('returns [] for unrelated tool names', () => {
    expect(extractCodexFileDiffs('Edit', { file_path: 'a', old_string: 'x', new_string: 'y' })).toEqual([]);
    expect(extractCodexFileDiffs('command_execution', { command: 'ls' })).toEqual([]);
  });
});
