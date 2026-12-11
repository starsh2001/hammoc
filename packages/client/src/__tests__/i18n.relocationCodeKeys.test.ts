/**
 * RU-09.2.1 v2 #23 (verify13): every reason code the server can hand the relocation dialog,
 * the failure toast or the unfinished-move banner has its own text in all six locales — a code
 * the `relocation.code` table lacks falls back to the server's English text (`defaultValue`).
 *
 * The universe is the pinned agent-repo-move bundle's `CODES` plus Hammoc's own `INTERNAL`, so
 * bumping the bundle to a version with a new code fails here instead of leaving a blank again.
 * Codes drawn by another table or never reaching the screen are listed with the reason.
 */

import { describe, it, expect } from 'vitest';
import i18n from '../i18n';

const LOCALES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;
const PIN = import.meta.glob('../../../server/src/services/agentRepoMoveBundle.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const BUNDLE_ERRORS = import.meta.glob('../../../server/resources/agent-repo-move/*/src/errors.mjs', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

/** The pinned bundle's codes (the server's `AGENT_REPO_MOVE_VERSION`). */
function bundleCodes(): string[] {
  const version = /AGENT_REPO_MOVE_VERSION = '([^']+)'/.exec(Object.values(PIN)[0] ?? '')?.[1];
  const errors = BUNDLE_ERRORS[`../../../server/resources/agent-repo-move/${version}/src/errors.mjs`];
  if (!version || !errors) throw new Error(`agent-repo-move ${version} errors.mjs not found`);
  return [...errors.matchAll(/^\s+([A-Z][A-Z0-9_]*): '\1',$/gm)].map((m) => m[1]);
}

/** Hammoc's own codes on the same paths (its exception catchers — pre-checks and settles). */
const HAMMOC_CODES = ['INTERNAL'];

/** Drawn by another key, not `relocation.code.*` — the key must exist instead. */
const OTHER_KEY: Record<string, string> = {
  // path errors are classified `invalid-path` and drawn from the path-error table
  MISSING_ARGS: 'relocation.pathError.MISSING_ARGS',
  UNSUPPORTED_PATH: 'relocation.pathError.UNSUPPORTED_PATH',
  DEST_INVALID_CHARS: 'relocation.pathError.DEST_INVALID_CHARS',
  SAME_PATH: 'relocation.pathError.SAME_PATH',
  NESTED_PATH: 'relocation.pathError.NESTED_PATH',
  SOURCE_NOT_DIR: 'relocation.pathError.SOURCE_NOT_DIR',
  DEST_EXISTS: 'relocation.pathError.DEST_EXISTS',
  // the settle turns it into its `source-exists` reason, with its own banner text
  SOURCE_STILL_EXISTS: 'relocation.settle.sourceExists',
  // the success screen draws this warning with its own text
  SOURCE_DELETE_FAILED: 'relocation.warning.sourceDeleteFailed',
};

/** Never reach a place that reads the code table. */
const NOT_SHOWN = new Set([
  'HAMMOC_SERVER_RUNNING', // dropped from the plan notes by the server
  'HAMMOC_RESTART_NEEDED', // dropped from the plan notes by the server
  'UNDONE', // an undo progress line, not a reason
  'NOT_FINISHED', // refusing to delete a backup — the dialog shows its generic failure toast
  'NO_MOVE_TO_UNDO', // Hammoc always names the journal to undo
  'UNKNOWN_PROVIDER', // Hammoc never narrows the providers
  'PLAN_BLOCKED', // Hammoc refuses or re-plans with force; a blocked plan is never applied
]);

/** Generic failures whose server text (an OS error, a file name) is the only clue left — kept as detail. */
const KEEPS_DETAIL = ['APPLY_FAILED', 'UNDO_STEP_FAILED', 'JOURNAL_CREATE_FAILED', 'INTERNAL'];

const ALL = [...bundleCodes(), ...HAMMOC_CODES];
const DRAWN = ALL.filter((c) => !(c in OTHER_KEY) && !NOT_SHOWN.has(c));
const SERVER_TEXT = 'SERVER-ENGLISH-TEXT';

describe('relocation reason codes (RU-09.2.1 v2 #23)', () => {
  it('reads the pinned bundle, and every listed exception is one of its codes', () => {
    expect(ALL.length).toBeGreaterThan(50);
    for (const c of [...Object.keys(OTHER_KEY), ...NOT_SHOWN, ...KEEPS_DETAIL]) expect(ALL, c).toContain(c);
  });

  describe.each(LOCALES)('locale: %s', (lng) => {
    const t = i18n.getFixedT(lng, 'common');

    it('has its own text for every code the screen draws from the code table', () => {
      const missing = DRAWN.filter((c) => !i18n.exists(`relocation.code.${c}`, { lng, ns: 'common', fallbackLng: false }));
      expect(missing).toEqual([]);
      for (const c of DRAWN) {
        const text = t(`relocation.code.${c}`, { defaultValue: SERVER_TEXT, path: '/x/y', detail: 'D', n: 2 });
        expect(text, c).not.toContain('{{');
      }
    });

    it('has the key that draws each code kept out of the code table', () => {
      for (const [c, key] of Object.entries(OTHER_KEY)) {
        expect(i18n.exists(key, { lng, ns: 'common', fallbackLng: false }), `${c} → ${key}`).toBe(true);
      }
    });

    // RU-09.1.1 v2 #68: a running step is worded by its kind, never by the tool's English label.
    it('words every step kind of a move and of an undo', () => {
      const kinds = { apply: ['move-dir', 'rename', 'rewrite', 'remove', 'sqlite', 'exec'], undo: ['move', 'rename', 'replace', 'sqlite', 'remove', 'exec'] };
      for (const [kind, steps] of Object.entries(kinds)) {
        for (const s of steps) expect(i18n.exists(`relocation.progress.action.${kind}.${s}`, { lng, ns: 'common', fallbackLng: false }), `${kind}.${s}`).toBe(true);
      }
      for (const key of ['working', 'stepOf']) expect(i18n.exists(`relocation.progress.${key}`, { lng, ns: 'common', fallbackLng: false }), key).toBe(true);
    });

    // RU-09.1.1 v2 #66: an undo's "kept" notes come once, with how many files they stand for.
    it('tells the kept files of an undo by their number, not a path', () => {
      for (const c of ['KEPT_LATER_CHANGES', 'KEPT_RECREATED']) {
        const text = t(`relocation.code.${c}`, { path: '/gone/x.jsonl', n: 3 });
        expect(text, c).toContain('3');
        expect(text, c).not.toContain('/gone/x.jsonl');
      }
    });

    it('keeps the server text of a generic failure as its detail', () => {
      for (const c of KEEPS_DETAIL) {
        expect(t(`relocation.code.${c}`, { detail: 'ENOENT: x.json' }), c).toContain('ENOENT: x.json');
      }
    });
  });
});
