/**
 * Story 65.7 — RU-10.1.1 v2 verify14 regression tests (#23, #24). Every case
 * except the "kept as is" guards fails on the pre-fix code.
 *
 * #23: the text the structured editor inserts was indented by a fixed two
 * spaces, so a one-space, four-space or tab file got mixed indentation.
 * #24: a path running through an existing value that is not a map (a string,
 * a list) threw the library's uncoded error — a 500 instead of the 422
 * "fix it in Raw" the editor promises for a file whose shape does not fit.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { HARNESS_ERRORS, type HarnessStructuredPatchOp } from '@hammoc/shared';
import { applyJsoncPatch, applyYamlPatch } from '../structuredEditor.js';
import { harnessService } from '../../services/harnessService.js';
import { bmadCoreConfigService } from '../../services/bmadCoreConfigService.js';
import { projectService } from '../../services/projectService.js';

const ADD_SERVER: HarnessStructuredPatchOp[] = [{ path: ['mcpServers', 'zdemo'], value: { command: 'c', args: ['x'] } }];
const PARSE_ERROR = { code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code };

/** Re-indent a two-space text to `unit` per level. */
const reindent = (text: string, unit: string): string =>
  text.replace(/^((?: {2})+)/gm, (lead: string) => unit.repeat(lead.length / 2));

describe('RU-10.1.1 v2 verify14 #23 — inserted text follows the file indentation', () => {
  const withServer = '{\n  "mcpServers": {\n    "a": {\n      "command": "a"\n    }\n  }\n}\n';
  const withServerAdded =
    '{\n  "mcpServers": {\n    "a": {\n      "command": "a"\n    },\n    "zdemo": {\n      "command": "c",\n      "args": [\n        "x"\n      ]\n    }\n  }\n}\n';
  const otherOnly = '{\n  "other": 1\n}\n';
  const otherAdded =
    '{\n  "other": 1,\n  "mcpServers": {\n    "zdemo": {\n      "command": "c",\n      "args": [\n        "x"\n      ]\n    }\n  }\n}\n';
  const emptyServers = '{\n  "mcpServers": {}\n}\n';
  const emptyFilled = '{\n  "mcpServers": {\n    "zdemo": {\n      "command": "c",\n      "args": [\n        "x"\n      ]\n    }\n  }\n}\n';

  for (const [label, unit] of [['one-space', ' '], ['four-space', '    '], ['tab', '\t']] as const) {
    it(`${label} JSONC: a server added next to another one`, () => {
      expect(applyJsoncPatch(reindent(withServer, unit), ADD_SERVER)).toBe(reindent(withServerAdded, unit));
    });
    it(`${label} JSONC: a new top-level key`, () => {
      expect(applyJsoncPatch(reindent(otherOnly, unit), ADD_SERVER)).toBe(reindent(otherAdded, unit));
    });
    it(`${label} JSONC: an empty {} filled`, () => {
      expect(applyJsoncPatch(reindent(emptyServers, unit), ADD_SERVER)).toBe(reindent(emptyFilled, unit));
    });
  }

  it('four-space JSONC: an existing value replaced by an object', () => {
    const source = reindent(withServer, '    ');
    const out = applyJsoncPatch(source, [{ path: ['mcpServers', 'a'], value: { command: 'b', args: ['y'] } }]);
    expect(out).toBe(reindent('{\n  "mcpServers": {\n    "a": {\n      "command": "b",\n      "args": [\n        "y"\n      ]\n    }\n  }\n}\n', '    '));
  });

  it('one-space CRLF JSONC: line ends stay CRLF and the new lines take one space per level', () => {
    const source = reindent(withServer, ' ').replace(/\n/g, '\r\n');
    expect(applyJsoncPatch(source, ADD_SERVER)).toBe(reindent(withServerAdded, ' ').replace(/\n/g, '\r\n'));
  });

  it('a comment line does not decide the unit', () => {
    const source = '{\n    /*\n     * note\n     */\n    "other": 1\n}\n';
    expect(applyJsoncPatch(source, [{ path: ['x'], value: { y: 1 } }])).toBe(
      '{\n    /*\n     * note\n     */\n    "other": 1,\n    "x": {\n        "y": 1\n    }\n}\n',
    );
  });

  // Kept as is: two-space, one-line and empty files had no unit to follow.
  it('two-space, one-line and empty JSONC files keep the old output', () => {
    expect(applyJsoncPatch(withServer, ADD_SERVER)).toBe(withServerAdded);
    expect(applyJsoncPatch(otherOnly, ADD_SERVER)).toBe(otherAdded);
    expect(applyJsoncPatch(emptyServers, ADD_SERVER)).toBe(emptyFilled);
    expect(applyJsoncPatch('{"mcpServers":{"a":{"command":"a"}}}', ADD_SERVER)).toBe(
      '{"mcpServers":{"a":{"command":"a"},\n    "zdemo": {\n      "command": "c",\n      "args": [\n        "x"\n      ]\n    }}}',
    );
    expect(applyJsoncPatch('', ADD_SERVER)).toBe(
      '{\n  "mcpServers": {\n    "zdemo": {\n      "command": "c",\n      "args": [\n        "x"\n      ]\n    }\n  }\n}',
    );
  });

  it('four-space YAML: a new nested map, a new top-level map, an existing value made a map', () => {
    const source = 'a:\n    b: 1\n';
    expect(applyYamlPatch(source, [{ path: ['a', 'c'], value: { d: 1 } }])).toBe('a:\n    b: 1\n    c:\n        d: 1\n');
    expect(applyYamlPatch(source, [{ path: ['x'], value: { y: { z: 1 } } }])).toBe('a:\n    b: 1\nx:\n    y:\n        z: 1\n');
    expect(applyYamlPatch(source, [{ path: ['a', 'b'], value: { d: 1 } }])).toBe('a:\n    b:\n        d: 1\n');
  });

  it('a YAML block scalar line does not decide the unit', () => {
    const source = 'a:\n    b: |\n      text\n';
    expect(applyYamlPatch(source, [{ path: ['a', 'c'], value: { d: 1 } }])).toBe('a:\n    b: |\n      text\n    c:\n        d: 1\n');
  });

  it('two-space and flat YAML keep the old output', () => {
    expect(applyYamlPatch('a:\n  b: 1\n', [{ path: ['a', 'c'], value: { d: 1 } }])).toBe('a:\n  b: 1\n  c:\n    d: 1\n');
    expect(applyYamlPatch('a: 1\n', [{ path: ['x'], value: { y: { z: 1 } } }])).toBe('a: 1\nx:\n  y:\n    z: 1\n');
  });
});

describe('RU-10.1.1 v2 verify14 #24 — a path through a value that is not a map is a 422', () => {
  const op = (p: Array<string | number>, value: unknown = 'x'): HarnessStructuredPatchOp[] => [{ path: p, value }];

  for (const [label, source, p] of [
    ['a string', 'prd: nope\nother: 1\n', ['prd', 'epicFilePattern']],
    ['a list', 'prd:\n  - a\n', ['prd', 'epicFilePattern']],
    ['a value two levels down', 'a:\n  b: 1\n', ['a', 'b', 'c']],
  ] as const) {
    it(`YAML ${label} → HARNESS_PARSE_ERROR naming the path`, () => {
      expect(() => applyYamlPatch(source, op([...p]))).toThrow(expect.objectContaining(PARSE_ERROR));
      expect(() => applyYamlPatch(source, op([...p]))).toThrow(new RegExp(String(p[p.length - 2])));
    });
  }

  for (const [label, source] of [['a string', '{"permissions": "x"}'], ['a list', '{"permissions": []}'], ['a number', '{"permissions": 1}']] as const) {
    it(`JSONC ${label} → HARNESS_PARSE_ERROR naming the path`, () => {
      expect(() => applyJsoncPatch(source, op(['permissions', 'allow'], ['a']))).toThrow(expect.objectContaining(PARSE_ERROR));
      expect(() => applyJsoncPatch(source, op(['permissions', 'allow'], ['a']))).toThrow(/permissions/);
    });
  }

  it('JSONC a value two levels down → HARNESS_PARSE_ERROR', () => {
    expect(() => applyJsoncPatch('{"a": {"b": 1}}', op(['a', 'b', 'c']))).toThrow(expect.objectContaining(PARSE_ERROR));
  });

  it('a list index still reaches into a list', () => {
    expect(applyYamlPatch('prd:\n  - a\n  - b\n', op(['prd', 1], 'c'))).toBe('prd:\n  - a\n  - c\n');
    expect(applyJsoncPatch('{"p": [1, 2]}', op(['p', 1], 3))).toBe('{"p": [1, 3]}');
  });

  it('an empty value in the middle is filled as a new map, its neighbours left as written', () => {
    expect(applyYamlPatch('prd:\nother: [a, b]\n', op(['prd', 'epicFilePattern']))).toBe('prd:\n  epicFilePattern: x\nother: [a, b]\n');
    // The line-end comment stays a comment, as when any one-line value becomes a map (verify7 new-17c).
    expect(applyYamlPatch('prd: ~ # none yet\nother: 1\n', op(['prd', 'epicFilePattern']))).toBe(
      'prd:\n  epicFilePattern: x\n  # none yet\nother: 1\n',
    );
    expect(applyJsoncPatch('{\n  "permissions": null,\n  "x": [1, 2]\n}\n', op(['permissions', 'allow'], ['a']))).toBe(
      '{\n  "permissions": {\n    "allow": [\n      "a"\n    ]\n  },\n  "x": [1, 2]\n}\n',
    );
  });

  it('deleting under a value that is not a map stays a no-op', () => {
    expect(applyYamlPatch('prd: nope\n', [{ path: ['prd', 'epicFilePattern'], value: undefined }])).toBe('prd: nope\n');
    expect(applyJsoncPatch('{"permissions": "x"}', [{ path: ['permissions', 'allow'], value: undefined }])).toBe('{"permissions": "x"}');
  });

  describe('through the services', () => {
    let base: string;

    beforeEach(async () => {
      base = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1011v14-'));
      process.env.HAMMOC_HARNESS_HOME_OVERRIDE = base;
      await fs.mkdir(path.join(base, '.bmad-core'), { recursive: true });
      vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(base);
    });

    afterEach(async () => {
      delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
      vi.restoreAllMocks();
      await fs.rm(base, { recursive: true, force: true });
    });

    it('BMad settings save on `prd: nope` → 422, file untouched', async () => {
      const file = path.join(base, '.bmad-core', 'core-config.yaml');
      await fs.writeFile(file, 'prd: nope\nother: 1\n', 'utf-8');
      await expect(bmadCoreConfigService.patchKey('p', op(['prd', 'epicFilePattern']))).rejects.toMatchObject(PARSE_ERROR);
      expect(await fs.readFile(file, 'utf-8')).toBe('prd: nope\nother: 1\n');
    });

    it('the general structured patch API on such a settings file → 422, file untouched', async () => {
      const file = path.join(base, 'settings.json');
      await fs.writeFile(file, '{\n  "permissions": "x"\n}\n', 'utf-8');
      await expect(
        harnessService.patchStructured({ scope: 'user', relativePath: 'settings.json' }, { format: 'jsonc', ops: op(['permissions', 'allow'], ['a']) }),
      ).rejects.toMatchObject(PARSE_ERROR);
      expect(await fs.readFile(file, 'utf-8')).toBe('{\n  "permissions": "x"\n}\n');
    });
  });
});
