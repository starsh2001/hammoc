/**
 * Project-scoped named-session store (Story 52.2, AC5 — SM Decision 3).
 *
 * `session({ name })` resolves through this store: a FLAT name → session-id
 * table persisted as one JSON file per project, shared across runner
 * instances (the successor of the old @save/@load pair, demoted from the
 * default sharing means to an option). A flat table is the right shape
 * because one session can appear in many instances' histories (many-to-many)
 * — there is deliberately no global session tree.
 *
 * Location: `<script-runner root>/<projectSlug>/named-sessions.json` — a
 * SIBLING of the instance directories (an inter-instance asset does not
 * belong under any one instance). It reuses paths.ts root resolution, so the
 * `HAMMOC_HOME_OVERRIDE` discipline is identical to the checkpoint store's.
 * The registry's restore() scan only looks at directories, so this file is
 * naturally never mistaken for an instance.
 *
 * Writes are synchronous; rebinding a name is allowed (last write wins).
 * Determinism is NOT this store's job: the resolution result is fixed at
 * acquisition time by the checkpoint's `session-loaded` record, and replay
 * never re-reads this store (contract §결정성 경계).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getProjectDir } from './paths.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from './errors.js';

export class NamedSessionStore {
  readonly filePath: string;

  constructor(
    readonly projectSlug: string,
    rootOverride?: string,
  ) {
    this.filePath = path.join(getProjectDir(projectSlug, rootOverride), 'named-sessions.json');
  }

  /** Resolve a name to its bound session id; undefined when unbound.
   * Own-property lookup only (RU-14 #25): the table is a null-prototype map,
   * so names like `toString` or `__proto__` never resolve to inherited
   * Object.prototype members. */
  resolve(name: string): string | undefined {
    const value = this.readAll()[name];
    return typeof value === 'string' ? value : undefined;
  }

  /** Bind (or rebind — last write wins) a name to a session id.
   * Atomic write (RU-14 #19): temp file + rename — the meta.json discipline.
   * A hard kill mid-write used to tear the SHARED per-project file and block
   * every instance's name resolution until manual cleanup. */
  bind(name: string, sessionId: string): void {
    const all = this.readAll();
    all[name] = sessionId;
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(all, null, 2), 'utf8');
    renameSync(tmpPath, this.filePath);
  }

  private readAll(): Record<string, string> {
    // Null-prototype table (RU-14 #25): plain-object assignment of a name
    // like `__proto__` triggers the inherited setter instead of defining an
    // own property — the bind silently vanished and later resolves returned
    // the prototype object. JSON.parse does create own properties, but the
    // WRITE side (bind) and missing-name reads both need the null prototype.
    const out: Record<string, string> = Object.create(null) as Record<string, string>;
    if (!existsSync(this.filePath)) return out;
    let parsed: Record<string, string>;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Record<string, string>;
    } catch (err) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.CHECKPOINT_FORMAT,
        `unreadable named-sessions store at ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    for (const [key, value] of Object.entries(parsed)) {
      out[key] = value;
    }
    return out;
  }
}
