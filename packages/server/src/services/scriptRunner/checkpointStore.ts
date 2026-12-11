/**
 * Persistent per-instance checkpoint store (Story 52.1, AC2).
 *
 * On-disk layout — the format decided by this story and recorded in the
 * execution contract document (§영속 실행 기록):
 *
 *   <root>/<projectSlug>/<instanceId>/meta.json        — instance descriptor
 *   <root>/<projectSlug>/<instanceId>/checkpoint.jsonl — append-only records
 *
 * meta.json carries `formatVersion` for the WHOLE instance directory; readers
 * reject a newer version instead of guessing. checkpoint.jsonl is written
 * with SYNCHRONOUS appends — the intent record must be on disk before the
 * engine send for recovery to hold (51.3 hard-kill measurement). A torn final
 * line after a crash simply means "not recorded", which is exactly the state
 * the recovery ladder judges from the transcript.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getInstanceDir } from './paths.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from './errors.js';
import type { InstanceState } from './stateModel.js';
import type { CheckpointRecord } from './types.js';

export const SCRIPT_RUNNER_FORMAT_VERSION = 1;

/**
 * Optional module-level state-change notifier (Story 53.2, SM Decision 6).
 * Every lifecycle transition passes through updateState — the persistence
 * chokepoint — so one notifier here is enough to keep the project-card runner
 * axis live. Unregistered by default (= today's behavior); the websocket layer
 * registers the dashboard trigger at init. Fired AFTER the atomic write, and
 * isolated so a faulty notifier can never break state persistence.
 */
let stateChangeNotifier: ((projectSlug: string) => void) | undefined;

export function setCheckpointStateNotifier(notifier: ((projectSlug: string) => void) | undefined): void {
  stateChangeNotifier = notifier;
}

export interface InstanceMeta {
  formatVersion: number;
  instanceId: string;
  projectSlug: string;
  /** null = ad-hoc (unsaved) script. */
  scriptName: string | null;
  /** "script name #N" / "label #N" / "ad-hoc #N" — display only, never identity. */
  displayName: string;
  /** The launcher's label of an unsaved script (the "label #N" base). Absent
   * on saved scripts, unlabeled runs, and runs recorded before it was kept. */
  label?: string;
  createdAt: string;
  /** Last persisted lifecycle state — the registry restores instances from this. */
  state: 'created' | InstanceState;
  stateReason?: string;
  /** Script source at instance creation (history/debugging — never a gate).
   * Later starts/resumes append 'source' records to the JSONL instead. */
  initialSource: string;
  // --- Story 52.3: optional parent linkage for CHILD instances. Readers
  // tolerate additive optional fields, so formatVersion stays 1.
  /** Direct parent instance (absent = top-level instance). */
  parentInstanceId?: string;
  /** Tree root — the ownership-ledger registration identity for the whole
   * tree (lock batch-release happens when the ROOT ends). */
  rootInstanceId?: string;
  /** Spawn depth (root = 0). Enforced against MAX_CHILD_INSTANCE_DEPTH. */
  depth?: number;
  /** A member born in a conversation the tree holds (2026-10-09): that
   * conversation — the run joined the tree from an MCP spawn there instead
   * of a script's run() call (the parent's `child-adopted` record). */
  originSessionId?: string;
  /** Saved-script invocation arguments (plain JSON data — the serialization
   * boundary was validated container-side before the spawn). A standalone
   * child resume replays with these. */
  invocationArgs?: unknown;
  /** Total-call budget handed down by the parent at spawn (RU-14 2nd-pass
   * #14 — the parent's remaining budget), persisted so a restarted child
   * keeps it. Absent = the policy default. */
  callBudget?: number;
  /** Permission ceiling for the instance's Claude turns (2026-10 unattended-
   * mode change): the calling session's mode at an MCP-originated spawn,
   * inherited by children. Persisted so a server restart cannot drop the
   * 40.2 one-way valve. A screen launch stores the person's confirmed run level;
   * absent = no ceiling. */
  permissionModeCeiling?: string;
  /** 58.2 — no-park auto-deny for approval/question requests; set only by
   * hammoc_project_ask. Inherited by children and persisted so a restarted
   * instance's resume turns stay unattended. Absent = attended (written only
   * when true, so an unflagged meta is byte-identical). */
  unattended?: boolean;
  /** Run level ('auto' | 'bypassPermissions'): the run never waits for a tool
   * approval — its unpinned Claude turns run in this mode, its Codex turns
   * with approval `never` and the matching sandbox. Fixed at launch and
   * inherited by children. Absent = a run launched before run levels, which
   * follows the project's effective setting per turn. */
  runLevel?: string;
  /** Final completion value, persisted at instance end so a parent
   * reattaching AFTER the child completed can still harvest the result. */
  finalValue?: unknown;
  /** Story 60.5 — when the instance entered a terminal state (completed /
   * aborted), written in the same meta write as that state. Absent = still
   * going, or ended before this field was recorded. */
  endedAt?: string;
  /** Story 63.2 — a one-step conversation run (hammoc_session_start and the
   * three that share its body): a person keeps using the conversation it
   * opens, so its turn ends are conversation news and its end / stop is not
   * runner news. Written only when true, like `unattended`. */
  conversationRun?: true;
  /** Story 63.2 — when the instance last entered paused / error-paused,
   * written in the same meta write as that state and renewed on every entry
   * (a second stop is new news). Absent = never stopped, or stopped before
   * this field was recorded. */
  stoppedAt?: string;
}

export class CheckpointStore {
  readonly dir: string;
  readonly metaPath: string;
  readonly logPath: string;

  /** Story 60.5 — the end time as this store last read or wrote it, so the
   * registry's listAll() never re-reads meta for it. */
  private knownEndedAt: string | undefined;
  /** Story 63.2 — the stop time and conversation-run flag, remembered the same way. */
  private knownStoppedAt: string | undefined;
  private knownConversationRun = false;

  constructor(
    readonly projectSlug: string,
    readonly instanceId: string,
    readonly rootOverride?: string,
  ) {
    this.dir = getInstanceDir(projectSlug, instanceId, rootOverride);
    this.metaPath = path.join(this.dir, 'meta.json');
    this.logPath = path.join(this.dir, 'checkpoint.jsonl');
  }

  /**
   * Atomic meta write (Story 52.5, Task 5.1 — 52.1 QA handover): temp file +
   * rename, so a hard kill mid-write leaves either the OLD meta or the NEW
   * one, never a torn half. meta.json has no torn-line tolerance (unlike the
   * JSONL log), so tearing it used to break the whole project restore.
   */
  private writeMeta(meta: InstanceMeta): void {
    const tmpPath = `${this.metaPath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(meta, null, 2), 'utf8');
    renameSync(tmpPath, this.metaPath);
  }

  /** Create the instance directory and write the initial meta (sync, atomic). */
  init(meta: Omit<InstanceMeta, 'formatVersion' | 'projectSlug' | 'instanceId'>): InstanceMeta {
    mkdirSync(this.dir, { recursive: true });
    const full: InstanceMeta = {
      formatVersion: SCRIPT_RUNNER_FORMAT_VERSION,
      instanceId: this.instanceId,
      projectSlug: this.projectSlug,
      ...meta,
    };
    this.writeMeta(full);
    this.remember(full);
    return full;
  }

  /** Read meta; null when the instance was never initialized. */
  readMeta(): InstanceMeta | null {
    if (!existsSync(this.metaPath)) return null;
    let parsed: InstanceMeta;
    try {
      parsed = JSON.parse(readFileSync(this.metaPath, 'utf8')) as InstanceMeta;
    } catch (err) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.CHECKPOINT_FORMAT,
        `unreadable meta.json at ${this.metaPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (typeof parsed.formatVersion !== 'number' || parsed.formatVersion > SCRIPT_RUNNER_FORMAT_VERSION) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.CHECKPOINT_FORMAT,
        `checkpoint format version ${String(parsed.formatVersion)} is newer than supported ${SCRIPT_RUNNER_FORMAT_VERSION}`,
      );
    }
    this.remember(parsed);
    return parsed;
  }

  private remember(meta: InstanceMeta): void {
    if (meta.endedAt !== undefined) this.knownEndedAt = meta.endedAt;
    if (meta.stoppedAt !== undefined) this.knownStoppedAt = meta.stoppedAt;
    if (meta.conversationRun === true) this.knownConversationRun = true;
  }

  /** The end time this store has seen (memory — no meta read). */
  get endedAt(): string | undefined {
    return this.knownEndedAt;
  }

  /** The last stop time this store has seen (memory — no meta read). */
  get stoppedAt(): string | undefined {
    return this.knownStoppedAt;
  }

  /** Whether this store has seen the conversation-run flag (memory — no meta read). */
  get conversationRun(): boolean {
    return this.knownConversationRun;
  }

  /**
   * Persist a lifecycle-state change (sync read-modify-write, atomic write).
   * `patch` merges extra fields into the SAME single write (Story 52.5, Task
   * 5.3 — 52.3 QA handover): completion persists state AND finalValue in one
   * meta write, so no death window can leave "completed without its value".
   * Entering completed / aborted records `endedAt` in that same write (Story
   * 60.5 — terminal states never leave, so the first entry is the end).
   * Entering paused / error-paused records a fresh `stoppedAt` every time
   * (Story 63.2 — each stop is its own news).
   */
  updateState(
    state: InstanceMeta['state'],
    reason?: string,
    patch?: Partial<Pick<InstanceMeta, 'finalValue'>>,
  ): void {
    const meta = this.readMeta();
    if (!meta) return; // state changes on an uninitialized store have nothing to persist
    meta.state = state;
    if (reason !== undefined) meta.stateReason = reason;
    else delete meta.stateReason;
    if (patch) Object.assign(meta, patch);
    if ((state === 'completed' || state === 'aborted') && meta.endedAt === undefined) {
      meta.endedAt = new Date().toISOString();
    }
    if (state === 'paused' || state === 'error-paused') {
      meta.stoppedAt = new Date().toISOString();
    }
    this.writeMeta(meta);
    this.remember(meta);
    try {
      stateChangeNotifier?.(this.projectSlug);
    } catch {
      // Observation-side fault — write semantics already completed above.
    }
  }

  /** Merge optional fields into meta (sync read-modify-write, atomic write). */
  patchMeta(patch: Partial<Pick<InstanceMeta, 'finalValue'>>): void {
    const meta = this.readMeta();
    if (!meta) return;
    Object.assign(meta, patch);
    this.writeMeta(meta);
  }

  /** Whether this store generation has verified the log's tail newline. */
  private tailRepaired = false;

  /** Append one record (synchronous — see module header). */
  append(record: CheckpointRecord): void {
    mkdirSync(this.dir, { recursive: true });
    // RU-14 #18: a hard kill can leave the file ending in a TORN line with no
    // newline. Appending straight onto it used to weld the next record —
    // always the resume's 'source' snapshot — onto the torn tail, losing BOTH
    // ("찢긴 끝줄 = 그 레코드만 기록 안 됨" widened to eat its neighbor). Seal
    // the tail with a newline once per store generation before the first
    // append, so the torn fragment fails to parse alone.
    if (!this.tailRepaired) {
      if (existsSync(this.logPath)) {
        const existing = readFileSync(this.logPath, 'utf8');
        if (existing.length > 0 && !existing.endsWith('\n')) {
          appendFileSync(this.logPath, '\n', 'utf8'); // a failing seal leaves the flag down (11th verify)
        }
      }
      this.tailRepaired = true;
    }
    try {
      appendFileSync(this.logPath, JSON.stringify(record) + '\n', 'utf8');
    } catch (err) {
      // A failed append may have left a TORN tail of its own (ENOSPC after a
      // partial write) — the next append re-seals it (11th pass); "once per
      // store" welded the resume's source snapshot onto the fragment.
      this.tailRepaired = false;
      throw err;
    }
  }

  /** Load all records, tolerating a torn final line. */
  load(): CheckpointRecord[] {
    if (!existsSync(this.logPath)) return [];
    const records: CheckpointRecord[] = [];
    for (const line of readFileSync(this.logPath, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        records.push(JSON.parse(trimmed) as CheckpointRecord);
      } catch {
        // torn tail after a hard kill — the record it would have carried is
        // simply "not recorded"; the recovery ladder covers that state.
      }
    }
    return records;
  }
}
