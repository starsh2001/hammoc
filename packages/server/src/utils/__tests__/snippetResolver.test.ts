/**
 * Snippet Resolver Tests
 * Story BS-2: Prompt Snippet System
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import fs from 'fs/promises';
import os from 'os';
import { parseSnippetRef, isSnippetRef, resolveSnippet, listSnippets, SnippetError, MAX_NESTING_DEPTH } from '../snippetResolver.js';
import { symlinkSync } from 'fs';

// --- parseSnippetRef ---

describe('parseSnippetRef', () => {
  it('parses name and multiple args', () => {
    expect(parseSnippetRef('%commit_and_done story-3 PASSED')).toEqual({
      name: 'commit_and_done',
      args: ['story-3', 'PASSED'],
    });
  });

  it('parses name with no args', () => {
    expect(parseSnippetRef('%simple')).toEqual({ name: 'simple', args: [] });
  });

  it('parses name with dash and extension', () => {
    expect(parseSnippetRef('%with-dash.ext arg1')).toEqual({
      name: 'with-dash.ext',
      args: ['arg1'],
    });
  });

  it('returns null for regular text', () => {
    expect(parseSnippetRef('regular text')).toBeNull();
  });

  it('handles leading/trailing whitespace', () => {
    expect(parseSnippetRef('  %spaced   ')).toEqual({ name: 'spaced', args: [] });
  });

  it('returns null for bare %', () => {
    expect(parseSnippetRef('%')).toBeNull();
  });

  it('returns null for empty string', () => {
    expect(parseSnippetRef('')).toBeNull();
  });

  it('returns null for name with path separator', () => {
    expect(parseSnippetRef('%../etc/passwd')).toBeNull();
  });

  // BS-3: Quoted args
  it('parses quoted multi-word arg', () => {
    expect(parseSnippetRef('%fix "multi word" arg2')).toEqual({
      name: 'fix',
      args: ['multi word', 'arg2'],
    });
  });

  it('handles escaped quotes inside quoted arg', () => {
    expect(parseSnippetRef('%fix "say \\"hello\\""')).toEqual({
      name: 'fix',
      args: ['say "hello"'],
    });
  });

  it('handles escaped backslash inside quoted arg', () => {
    expect(parseSnippetRef('%fix "a\\\\b"')).toEqual({
      name: 'fix',
      args: ['a\\b'],
    });
  });

  it('parses mixed plain and quoted args', () => {
    expect(parseSnippetRef('%fix plain "quoted" plain2')).toEqual({
      name: 'fix',
      args: ['plain', 'quoted', 'plain2'],
    });
  });

  it('handles unclosed quote leniently', () => {
    expect(parseSnippetRef('%fix "no end')).toEqual({
      name: 'fix',
      args: ['no end'],
    });
  });

  it('handles empty quotes', () => {
    expect(parseSnippetRef('%fix ""')).toEqual({
      name: 'fix',
      args: [''],
    });
  });
});

// --- isSnippetRef ---

describe('isSnippetRef', () => {
  it('returns true for %name', () => {
    expect(isSnippetRef('%name')).toBe(true);
  });

  it('returns false for regular text', () => {
    expect(isSnippetRef('regular')).toBe(false);
  });

  it('returns true for spaced %name', () => {
    expect(isSnippetRef(' %spaced')).toBe(true);
  });

  it('returns false for bare %', () => {
    expect(isSnippetRef('%')).toBe(false);
  });
});

// --- resolveSnippet ---

describe('resolveSnippet', () => {
  let tmpDir: string;
  let snippetsDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'snippet-test-'));
    snippetsDir = path.join(tmpDir, '.hammoc', 'snippets');
    await fs.mkdir(snippetsDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('resolves single prompt snippet', async () => {
    await fs.writeFile(path.join(snippetsDir, 'hello'), 'Hello world');
    const result = await resolveSnippet('%hello', tmpDir);
    expect(result).toEqual(['Hello world']);
  });

  it('resolves multi-prompt snippet with --- separator', async () => {
    await fs.writeFile(path.join(snippetsDir, 'multi'), 'prompt one\n---\nprompt two');
    const result = await resolveSnippet('%multi', tmpDir);
    expect(result).toEqual(['prompt one', 'prompt two']);
  });

  it('substitutes {arg1} and {arg2}', async () => {
    await fs.writeFile(path.join(snippetsDir, 'greet'), 'Hello {arg1}, welcome to {arg2}');
    const result = await resolveSnippet('%greet Alice Wonderland', tmpDir);
    expect(result).toEqual(['Hello Alice, welcome to Wonderland']);
  });

  it('leaves unreplaced placeholders as-is', async () => {
    await fs.writeFile(path.join(snippetsDir, 'partial'), 'Hello {arg1} and {arg2}');
    const result = await resolveSnippet('%partial Alice', tmpDir);
    expect(result).toEqual(['Hello Alice and {arg2}']);
  });

  it('falls back to .md extension', async () => {
    await fs.writeFile(path.join(snippetsDir, 'readme.md'), 'Markdown content');
    const result = await resolveSnippet('%readme', tmpDir);
    expect(result).toEqual(['Markdown content']);
  });

  it('prefers exact name over .md extension', async () => {
    await fs.writeFile(path.join(snippetsDir, 'doc'), 'exact');
    await fs.writeFile(path.join(snippetsDir, 'doc.md'), 'md version');
    const result = await resolveSnippet('%doc', tmpDir);
    expect(result).toEqual(['exact']);
  });

  it('throws NOT_FOUND for missing snippet', async () => {
    await expect(resolveSnippet('%nonexistent', tmpDir)).rejects.toThrow(SnippetError);
    await expect(resolveSnippet('%nonexistent', tmpDir)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('throws NOT_FOUND when snippets directory does not exist', async () => {
    const emptyDir = path.join(tmpDir, 'empty-project');
    await fs.mkdir(emptyDir, { recursive: true });
    await expect(resolveSnippet('%anything', emptyDir)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('throws PARSE_ERROR for path traversal attempt', async () => {
    await expect(resolveSnippet('%../etc/passwd', tmpDir)).rejects.toThrow(SnippetError);
    await expect(resolveSnippet('%../etc/passwd', tmpDir)).rejects.toMatchObject({ code: 'PARSE_ERROR' });
  });

  it('throws SIZE_EXCEEDED for file exceeding 100KB', async () => {
    const bigContent = 'x'.repeat(102_401);
    await fs.writeFile(path.join(snippetsDir, 'big'), bigContent);
    await expect(resolveSnippet('%big', tmpDir)).rejects.toMatchObject({ code: 'SIZE_EXCEEDED' });
  });

  it('throws PARSE_ERROR for empty content after split', async () => {
    await fs.writeFile(path.join(snippetsDir, 'empty'), '---\n---');
    await expect(resolveSnippet('%empty', tmpDir)).rejects.toMatchObject({ code: 'PARSE_ERROR' });
  });

  it('handles --- separator with surrounding whitespace', async () => {
    await fs.writeFile(path.join(snippetsDir, 'spaced'), 'first\n  ---  \nsecond');
    const result = await resolveSnippet('%spaced', tmpDir);
    expect(result).toEqual(['first', 'second']);
  });

  it('combines arg substitution with multi-prompt split', async () => {
    await fs.writeFile(
      path.join(snippetsDir, 'commit_and_done'),
      '{arg1}와 관련된 내용을 커밋해줘\n---\n{arg1}의 qa-gate 상태가 {arg2}이면 상태를 done으로 바꿔줘',
    );
    const result = await resolveSnippet('%commit_and_done story-3 PASSED', tmpDir);
    expect(result).toEqual([
      'story-3와 관련된 내용을 커밋해줘',
      'story-3의 qa-gate 상태가 PASSED이면 상태를 done으로 바꿔줘',
    ]);
  });

  // BS-3: Context block
  it('resolves {context} from ---context block', async () => {
    await fs.writeFile(path.join(snippetsDir, 'ctx'), '{context}\n\nIssue: {arg1}');
    const result = await resolveSnippet('%ctx myfile\n---context\nHello World', tmpDir);
    expect(result).toEqual(['Hello World\n\nIssue: myfile']);
  });

  it('leaves {context} as literal when no context block provided', async () => {
    await fs.writeFile(path.join(snippetsDir, 'noctx'), '{context} remains');
    const result = await resolveSnippet('%noctx', tmpDir);
    expect(result).toEqual(['{context} remains']);
  });

  it('context preserves newlines, quotes, and special chars', async () => {
    await fs.writeFile(path.join(snippetsDir, 'preserve'), 'Content: {context}');
    const contextContent = 'line1\nline2\n"quoted"\n---\nmore';
    const result = await resolveSnippet(`%preserve\n---context\n${contextContent}`, tmpDir);
    // --- in context should NOT split into extra prompts
    expect(result).toEqual([`Content: ${contextContent}`]);
  });

  it('---context only recognized in invocation, not in snippet file --- separators', async () => {
    await fs.writeFile(path.join(snippetsDir, 'twoprompt'), 'Prompt 1 {context}\n---\nPrompt 2 {context}');
    const result = await resolveSnippet('%twoprompt\n---context\nMyContext', tmpDir);
    expect(result).toEqual(['Prompt 1 MyContext', 'Prompt 2 MyContext']);
  });

  // BS-3: Fallback to ~/.hammoc/snippets/ (global custom)
  describe('global custom fallback (~/.hammoc/snippets)', () => {
    let fakeHome: string;
    let globalSnippetsDir: string;
    let emptyBundled: string;

    beforeEach(async () => {
      fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'snippet-home-'));
      globalSnippetsDir = path.join(fakeHome, '.hammoc', 'snippets');
      await fs.mkdir(globalSnippetsDir, { recursive: true });
      emptyBundled = await fs.mkdtemp(path.join(os.tmpdir(), 'snippet-bundled-empty-'));
      vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await fs.rm(fakeHome, { recursive: true, force: true });
      await fs.rm(emptyBundled, { recursive: true, force: true });
    });

    it('resolves from ~/.hammoc/snippets when project has no match', async () => {
      await fs.writeFile(path.join(globalSnippetsDir, 'global'), 'From global');
      const result = await resolveSnippet('%global', tmpDir, emptyBundled);
      expect(result).toEqual(['From global']);
    });

    it('project .hammoc/snippets takes precedence over global', async () => {
      await fs.writeFile(path.join(snippetsDir, 'both'), 'Project version');
      await fs.writeFile(path.join(globalSnippetsDir, 'both'), 'Global version');
      const result = await resolveSnippet('%both', tmpDir, emptyBundled);
      expect(result).toEqual(['Project version']);
    });

    it('propagates SIZE_EXCEEDED from project without falling back to global', async () => {
      await fs.writeFile(path.join(snippetsDir, 'toobig'), 'x'.repeat(102_401));
      await fs.writeFile(path.join(globalSnippetsDir, 'toobig'), 'Small global');
      await expect(resolveSnippet('%toobig', tmpDir, emptyBundled)).rejects.toMatchObject({ code: 'SIZE_EXCEEDED' });
    });

    it('resolves .md extension from global directory', async () => {
      await fs.writeFile(path.join(globalSnippetsDir, 'readme.md'), 'Global MD');
      const result = await resolveSnippet('%readme', tmpDir, emptyBundled);
      expect(result).toEqual(['Global MD']);
    });
  });

  // BS-3: Bundled standard snippets (3rd tier)
  describe('bundled standard snippets fallback', () => {
    let fakeHome: string;
    let globalSnippetsDir: string;
    let bundledDir: string;

    beforeEach(async () => {
      fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'snippet-home-'));
      globalSnippetsDir = path.join(fakeHome, '.hammoc', 'snippets');
      await fs.mkdir(globalSnippetsDir, { recursive: true });
      bundledDir = await fs.mkdtemp(path.join(os.tmpdir(), 'snippet-bundled-'));
      vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await fs.rm(fakeHome, { recursive: true, force: true });
      await fs.rm(bundledDir, { recursive: true, force: true });
    });

    it('resolves from bundled when project and global have no match', async () => {
      await fs.writeFile(path.join(bundledDir, 'standard'), 'From bundled');
      const result = await resolveSnippet('%standard', tmpDir, bundledDir);
      expect(result).toEqual(['From bundled']);
    });

    it('project takes precedence over bundled', async () => {
      await fs.writeFile(path.join(snippetsDir, 'shared'), 'Project version');
      await fs.writeFile(path.join(bundledDir, 'shared'), 'Bundled version');
      const result = await resolveSnippet('%shared', tmpDir, bundledDir);
      expect(result).toEqual(['Project version']);
    });

    it('global takes precedence over bundled', async () => {
      await fs.writeFile(path.join(globalSnippetsDir, 'shared'), 'Global version');
      await fs.writeFile(path.join(bundledDir, 'shared'), 'Bundled version');
      const result = await resolveSnippet('%shared', tmpDir, bundledDir);
      expect(result).toEqual(['Global version']);
    });

    it('full 3-tier precedence: project > global > bundled', async () => {
      await fs.writeFile(path.join(snippetsDir, 'all'), 'Project');
      await fs.writeFile(path.join(globalSnippetsDir, 'all'), 'Global');
      await fs.writeFile(path.join(bundledDir, 'all'), 'Bundled');
      const result = await resolveSnippet('%all', tmpDir, bundledDir);
      expect(result).toEqual(['Project']);
    });

    it('SIZE_EXCEEDED from global does NOT fall back to bundled', async () => {
      await fs.writeFile(path.join(globalSnippetsDir, 'toobig'), 'x'.repeat(102_401));
      await fs.writeFile(path.join(bundledDir, 'toobig'), 'Small bundled');
      await expect(resolveSnippet('%toobig', tmpDir, bundledDir)).rejects.toMatchObject({ code: 'SIZE_EXCEEDED' });
    });

    it('throws NOT_FOUND when snippet in none of the three tiers', async () => {
      await expect(resolveSnippet('%nowhere', tmpDir, bundledDir)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('resolves .md extension from bundled directory', async () => {
      await fs.writeFile(path.join(bundledDir, 'readme.md'), 'Bundled MD');
      const result = await resolveSnippet('%readme', tmpDir, bundledDir);
      expect(result).toEqual(['Bundled MD']);
    });
  });
});

// --- RU-03.3 v2 verdict fixes ---

describe('RU-03.3 v2 — snippet resolution', () => {
  let tmpDir: string;
  let snippetsDir: string;
  let emptyBundled: string;
  let fakeHome: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'snippet-ru033-'));
    snippetsDir = path.join(tmpDir, '.hammoc', 'snippets');
    await fs.mkdir(snippetsDir, { recursive: true });
    emptyBundled = await fs.mkdtemp(path.join(os.tmpdir(), 'snippet-ru033-bundled-'));
    fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'snippet-ru033-home-'));
    vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true });
    await fs.rm(emptyBundled, { recursive: true, force: true });
    await fs.rm(fakeHome, { recursive: true, force: true });
  });

  // #1 — a string replacement reads `$$`, `$&`, `` $` `` and `$'` as patterns.
  it('inserts context text holding $ patterns verbatim', async () => {
    await fs.writeFile(path.join(snippetsDir, 'ctx'), 'pre {context} post');
    const context = "echo $$ && echo $'x' $& $`";
    const result = await resolveSnippet(`%ctx\n---context\n${context}`, tmpDir, emptyBundled);
    expect(result).toEqual([`pre ${context} post`]);
  });

  it('inserts an argument holding $ patterns verbatim', async () => {
    await fs.writeFile(path.join(snippetsDir, 'arg'), 'cost: {arg1}');
    const result = await resolveSnippet('%arg "$& $$5"', tmpDir, emptyBundled);
    expect(result).toEqual(['cost: $& $$5']);
  });

  // #7 — filling one placeholder after another re-read the inserted values.
  it('does not re-substitute placeholder text inside an argument value', async () => {
    await fs.writeFile(path.join(snippetsDir, 'fix'), 'x {arg1} y {arg2} z {context}');
    const result = await resolveSnippet('%fix "use {arg2} and {context}" foo\n---context\nCTX', tmpDir, emptyBundled);
    expect(result).toEqual(['x use {arg2} and {context} y foo z CTX']);
  });

  it('a --- line inside an argument does not split the prompt', async () => {
    await fs.writeFile(path.join(snippetsDir, 'one'), 'note: {arg1}');
    const result = await resolveSnippet('%one "a\n---\nb"', tmpDir, emptyBundled);
    expect(result).toEqual(['note: a\n---\nb']);
  });

  // #19 — the string containment check cannot see a symbolic link.
  it('refuses a snippet file whose real path is outside the snippets directory', async () => {
    const outside = path.join(tmpDir, 'outside-secret.txt');
    await fs.writeFile(outside, 'secret');
    const link = path.join(snippetsDir, 'leak');
    try {
      symlinkSync(outside, link, 'file');
    } catch {
      // Windows without the symlink privilege: a regular file plus a real path
      // that answers "outside" is the same situation for the resolver.
      await fs.writeFile(link, 'secret');
      const realpath = fs.realpath.bind(fs);
      vi.spyOn(fs, 'realpath').mockImplementation((async (p: string) =>
        path.resolve(p) === path.resolve(link) ? outside : realpath(p)) as typeof fs.realpath);
    }
    await expect(resolveSnippet('%leak', tmpDir, emptyBundled)).rejects.toMatchObject({ code: 'PARSE_ERROR' });
  });
});

describe('parseSnippetRef — backslashes in quotes (RU-03.3 v2 #6)', () => {
  it('keeps a quoted Windows path intact', () => {
    expect(parseSnippetRef('%demo "C:\\repo\\my project\\file.ts"')).toEqual({
      name: 'demo',
      args: ['C:\\repo\\my project\\file.ts'],
    });
  });
});

describe('listSnippets — preview read (RU-03.3 v2 #18)', () => {
  let tmpDir: string;
  let emptyBundled: string;
  let fakeHome: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'snippet-ru033-list-'));
    emptyBundled = await fs.mkdtemp(path.join(os.tmpdir(), 'snippet-ru033-list-bundled-'));
    fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'snippet-ru033-list-home-'));
    vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true });
    await fs.rm(emptyBundled, { recursive: true, force: true });
    await fs.rm(fakeHome, { recursive: true, force: true });
  });

  it('builds the preview from the head of a large file without reading all of it', async () => {
    const dir = path.join(tmpDir, '.hammoc', 'snippets');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'huge.md'), '\n\nFirst line of a huge snippet\n' + 'x'.repeat(2 * 1024 * 1024));
    const readFile = vi.spyOn(fs, 'readFile');

    const items = await listSnippets(tmpDir, emptyBundled);

    expect(items).toEqual([{ name: 'huge', preview: 'First line of a huge snippet', source: 'project' }]);
    expect(readFile).not.toHaveBeenCalled();
  });
});

describe('nested %name% references (RU-11.2 v2 #22)', () => {
  let tmpDir: string;
  let snippetsDir: string;
  let bundledDir: string;
  let fakeHome: string;
  let globalDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'snippet-nested-'));
    snippetsDir = path.join(tmpDir, '.hammoc', 'snippets');
    await fs.mkdir(snippetsDir, { recursive: true });
    bundledDir = await fs.mkdtemp(path.join(os.tmpdir(), 'snippet-nested-bundled-'));
    fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'snippet-nested-home-'));
    globalDir = path.join(fakeHome, '.hammoc', 'snippets');
    await fs.mkdir(globalDir, { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true });
    await fs.rm(bundledDir, { recursive: true, force: true });
    await fs.rm(fakeHome, { recursive: true, force: true });
  });

  const write = (dir: string, name: string, body: string) => fs.writeFile(path.join(dir, name), body);

  it('expands a %name% reference in the body into that snippet\'s body', async () => {
    await write(snippetsDir, 'outer.md', 'Before %inner% after');
    await write(snippetsDir, 'inner.md', 'INNER TEXT');
    expect(await resolveSnippet('%outer', tmpDir, bundledDir)).toEqual(['Before INNER TEXT after']);
  });

  it('expands references several levels deep', async () => {
    await write(snippetsDir, 'a', 'A[%b%]');
    await write(snippetsDir, 'b', 'B[%c%]');
    await write(snippetsDir, 'c', 'C');
    expect(await resolveSnippet('%a', tmpDir, bundledDir)).toEqual(['A[B[C]]']);
  });

  it('looks nested names up with the invocation precedence (project > global > bundled)', async () => {
    await write(snippetsDir, 'outer', '%x% %y% %z%');
    await write(snippetsDir, 'x', 'project-x');
    await write(globalDir, 'x', 'global-x');
    await write(globalDir, 'y', 'global-y');
    await write(bundledDir, 'y', 'bundled-y');
    await write(bundledDir, 'z', 'bundled-z');
    expect(await resolveSnippet('%outer', tmpDir, bundledDir)).toEqual(['project-x global-y bundled-z']);
  });

  it('fills an included body\'s placeholders with the invocation\'s args and context', async () => {
    await write(snippetsDir, 'outer', 'Story {arg1}: %inner%');
    await write(snippetsDir, 'inner', 'status {arg2} / {context}');
    expect(await resolveSnippet('%outer S-1 DONE\n---context\nnotes', tmpDir, bundledDir)).toEqual([
      'Story S-1: status DONE / notes',
    ]);
  });

  it('splits prompts on --- lines that come from an included body', async () => {
    await write(snippetsDir, 'outer', 'first\n%inner%\nlast');
    await write(snippetsDir, 'inner', 'mid-1\n---\nmid-2');
    expect(await resolveSnippet('%outer', tmpDir, bundledDir)).toEqual(['first\nmid-1', 'mid-2\nlast']);
  });

  it('does not expand a %name% typed in an argument or the context', async () => {
    await write(snippetsDir, 'outer', '{arg1} | {context}');
    await write(snippetsDir, 'inner', 'SHOULD NOT APPEAR');
    expect(await resolveSnippet('%outer %inner%\n---context\n%inner%', tmpDir, bundledDir)).toEqual([
      '%inner% | %inner%',
    ]);
  });

  it('keeps a %name% that names no snippet as typed', async () => {
    await write(snippetsDir, 'outer', 'range 10%-20% and %missing% and %..%');
    expect(await resolveSnippet('%outer', tmpDir, bundledDir)).toEqual(['range 10%-20% and %missing% and %..%']);
  });

  it('refuses a snippet that references itself instead of looping', async () => {
    await write(snippetsDir, 'self', 'echo %self%');
    await expect(resolveSnippet('%self', tmpDir, bundledDir)).rejects.toMatchObject({
      code: 'PARSE_ERROR',
      snippetName: 'self',
      message: expect.stringContaining('%self% → %self%'),
    });
  });

  it('refuses a reference cycle and names the path', async () => {
    await write(snippetsDir, 'a', '%b%');
    await write(snippetsDir, 'b', '%c%');
    await write(snippetsDir, 'c', '%a%');
    const err = await resolveSnippet('%a', tmpDir, bundledDir).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SnippetError);
    expect((err as SnippetError).message).toContain('%a% → %b% → %c% → %a%');
  });

  it('allows the same snippet twice when it is not a cycle', async () => {
    await write(snippetsDir, 'outer', '%x% + %x%');
    await write(snippetsDir, 'x', '%y%');
    await write(snippetsDir, 'y', 'Y');
    expect(await resolveSnippet('%outer', tmpDir, bundledDir)).toEqual(['Y + Y']);
  });

  it('accepts nesting at the depth limit and refuses one level more', async () => {
    // s0 → s1 → … → sN, where sN is plain text: N levels below the invoked snippet.
    const seed = async (levels: number) => {
      for (let i = 0; i < levels; i++) await write(snippetsDir, `s${i}`, `${i}<%s${i + 1}%>`);
      await write(snippetsDir, `s${levels}`, 'end');
    };
    await seed(MAX_NESTING_DEPTH);
    expect((await resolveSnippet('%s0', tmpDir, bundledDir))[0]).toContain('end');

    await seed(MAX_NESTING_DEPTH + 1);
    await expect(resolveSnippet('%s0', tmpDir, bundledDir)).rejects.toMatchObject({
      code: 'PARSE_ERROR',
      message: expect.stringContaining(`deeper than ${MAX_NESTING_DEPTH} levels`),
    });
  });

  it('applies the depth limit to an expansion reused from a shallower spot', async () => {
    // `deep` (one level of its own) is first reached right below `top`, where it fits,
    // then again at level MAX from the bottom of an l1 → … → l(MAX-1) chain, where its
    // own reference would land one level too deep.
    await write(snippetsDir, 'top', '%deep% %l1%');
    for (let i = 1; i < MAX_NESTING_DEPTH - 1; i++) await write(snippetsDir, `l${i}`, `%l${i + 1}%`);
    await write(snippetsDir, `l${MAX_NESTING_DEPTH - 1}`, '%deep%');
    await write(snippetsDir, 'deep', '%leaf%');
    await write(snippetsDir, 'leaf', 'leaf');
    await expect(resolveSnippet('%top', tmpDir, bundledDir)).rejects.toMatchObject({
      code: 'PARSE_ERROR',
      message: expect.stringContaining(`deeper than ${MAX_NESTING_DEPTH} levels`),
    });
  });

  it('refuses an expansion that grows past the size ceiling, reading a repeated snippet once', async () => {
    await write(snippetsDir, 'big', 'x'.repeat(60_000));
    // 20 × 60KB ≈ 1.2MB once expanded, though each file is small.
    await write(snippetsDir, 'outer', '%big%'.repeat(20));
    const readFile = vi.spyOn(fs, 'readFile');
    await expect(resolveSnippet('%outer', tmpDir, bundledDir)).rejects.toMatchObject({
      code: 'PARSE_ERROR',
      message: expect.stringContaining('once nested references are expanded'),
    });
    expect(readFile.mock.calls.filter(([p]) => String(p).endsWith(`${path.sep}big`))).toHaveLength(1);
  });
});
