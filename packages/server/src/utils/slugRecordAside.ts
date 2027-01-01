/**
 * Per-project Hammoc records kept in a folder named by the project's Claude slug —
 * `~/.hammoc/guarded/<slug>`, `~/.hammoc/methodology-archive/<slug>`,
 * `~/.claude/local-disabled/<slug>`. A slug folds `_` `.` and spaces into `-`, so
 * `…/my_app` and `…/my-app` share one folder name: a record one path leaves there must not
 * become another path's (RU-09.1.1 v2 #33).
 *
 * The rule is one for the three records: the folder at the slug is the record of the path
 * that holds the slug now. A folder names its owner's path in `owner.json`; the path that
 * takes the slug settles the folder there as soon as Hammoc sees it (`settleSlugRecord`) —
 * another path's is set aside under a name no slug can have (slugs hold no `.`), kept for a
 * backup or a person, and only its owner takes it back. So whatever moves the slug folder
 * afterwards (a relocation, agent-repo-move) carries only the moving project's own records.
 * A folder whose owner is another path is this path's only when a move proves it: the
 * bundled agent-repo-move's journal took the owner path here (verify20 new-A — a folder that
 * merely looks moved is not inherited). A path is one folder under every spelling: a link's and
 * the real path's share one slug and one record, so they never take it from each other, and an
 * owner record names it one way, the real path (`claudeEnginePath`) — the link may not outlive
 * what it leads to. One an earlier version named through a link is rewritten when the path settles
 * it, while the link still leads there (#43).
 *
 * Those rules hold before a move and after a finished one. A move the tool has not finished —
 * interrupted, its rollback or undo left incomplete — leaves the project folder, each record
 * folder and the owner records out of step with one another, so while it stands its paths and
 * slugs are held (`slugRecordHold`): nothing here changes them, the moving project reads and
 * writes its records where the journal shows they are, and anyone else runs on the narrower
 * side. Only the undo sent again tidies, and only by the journal's steps; the move finishing
 * releases the hold (RU-09.1.1 v2 #34 · verify29). One whose backup is gone can never finish:
 * its records are gathered by the journal's steps to the side its project folder is at, owned by
 * that path, the rest of its records follow through the tool's records-only move, and the hold is
 * released (`settleForgottenMoves` — verify32, owner answers 27 ⓐ and 29 ⓐ).
 */

import fs from 'fs/promises';
import path from 'path';
import { comparablePath, isWithin, samePath } from './pathContainment.js';
import { claudeEnginePath, encodeClaudeProjectSlug, legacyClaudeProjectSlugs, projectSlugKey, sameFolder, spelledPath, whereInFolder } from './claudeProjectSlug.js';
import { claudeConfigDir } from './claudeConfigDir.js';
import { productionHomes } from './hammocSelfRoots.js';
import { getHammocHomeRoot, getLocalBackupRoot } from './harnessPaths.js';
import { createLogger } from './logger.js';
import { forgetReadScopeJudgments, judgedInReadScope, markNotReusable } from './readScope.js';
import type { RelocationSettleProblem } from '@hammoc/shared';
import { inJournalSnapshot, journalsStamp, loadAgentRepoMove, outsideJournalSnapshot, unfinishedMoves, type UnfinishedMove } from '../services/agentRepoMoveBundle.js';

const log = createLogger('slugRecordAside');

export const SLUG_RECORD_OWNER_FILE = 'owner.json';
const ASIDE_PREFIX = '.orphan-';

/**
 * Whose the folder at a slug is, seen from one path:
 * - `none`    — there is no folder;
 * - `mine`    — it names this folder (or a move proved its owner came here), or no owner at all
 *   (a folder from before owner records — the path that settles it writes its name);
 * - `unknown` — the owner record cannot be read or is broken: not used, moved or set aside;
 * - `other`   — anything else: another path's, or one marked not to be carried on;
 * - `held`    — an unfinished move holds the slug or the path, and this path's record is not
 *   the folder here (`SlugRecordJudgment.hold` tells where it is): nothing is changed.
 */
export type SlugRecordHolder = 'none' | 'mine' | 'unknown' | 'other' | 'held';

type OwnerRecord =
  | { state: 'absent' }
  | { state: 'broken' }
  | { state: 'owner'; path: string; superseded: boolean };

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function readOwner(dir: string): Promise<OwnerRecord> {
  let text: string;
  try {
    text = await fs.readFile(path.join(dir, SLUG_RECORD_OWNER_FILE), 'utf-8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'absent' } : { state: 'broken' };
  }
  try {
    const raw = JSON.parse(text) as unknown;
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && (raw as { version?: unknown }).version === 1) {
      const owner = (raw as { path?: unknown }).path;
      if (typeof owner === 'string' && path.isAbsolute(owner)) {
        return { state: 'owner', path: owner, superseded: (raw as { superseded?: unknown }).superseded !== undefined };
      }
    }
  } catch { /* not JSON */ }
  return { state: 'broken' };
}

/** The owner a folder names, when it names one that may be carried on. */
async function liveOwnerOf(dir: string): Promise<string | undefined> {
  const owner = await readOwner(dir);
  return owner.state === 'owner' && !owner.superseded ? owner.path : undefined;
}

async function writeOwnerRecord(dir: string, record: { path: string; superseded?: string }): Promise<void> {
  const file = path.join(dir, SLUG_RECORD_OWNER_FILE);
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fs.writeFile(tmp, `${JSON.stringify({ version: 1, ...record, path: claudeEnginePath(path.resolve(record.path)) }, null, 2)}\n`, 'utf-8');
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.unlink(tmp).catch(() => { /* never written */ });
    throw err;
  }
}

// ── one change at a time per folder, and the settled memo ──

const turns = new Map<string, Promise<unknown>>();

/** Run `fn` after every earlier change of the same slug folder has finished. */
export function serializeSlugRecord<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const key = comparablePath(dir);
  const next = (turns.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = next.catch(() => { /* reported by its caller */ });
  turns.set(key, tail);
  void tail.then(() => {
    if (turns.get(key) === tail) turns.delete(key);
  });
  return next;
}

/** Folders already settled for a path in this process — the settle a read passes each time. */
const settled = new Set<string>();
const settledKey = (dir: string, ownerPath: string) => `${comparablePath(dir)}\0${comparablePath(ownerPath)}`;
/** One more each time the settled memo is forgotten — part of what a reused project-list entry checks. */
let settledGeneration = 0;

/**
 * Forget every settled folder: a relocation, whose tool renames record folders, calls it, and
 * every change here does too. What changes the roots behind this process's back (a backup
 * restore, a person) is still settled again where the records are used — the transition and
 * the harness settle without the memo. The path spellings and record holds a read open now has
 * worked out are made again too (Story 66.3 — `utils/readScope`), and every project-list entry
 * made before is made again at the next read ({@link slugRecordJudgmentStamp}).
 */
export function forgetSettledSlugRecords(): void {
  settled.clear();
  settledGeneration++;
  forgetReadScopeJudgments();
}

/**
 * What every judgment of a project's records reads besides the project's own folders, as one
 * value a later read compares (Story 66.3): the move journals — each id with its file's stamp —
 * and the generation of the settled memo, which every change of a slug record moves on
 * ({@link forgetSettledSlugRecords}). Looked at once per read. Null when the journals cannot be
 * looked at — the judgments then go by no move (as `heldMoves` does) — or one changed too
 * recently for its stamp to be trusted: nothing made of them is reused.
 */
export async function slugRecordJudgmentStamp(): Promise<string | null> {
  const generation = settledGeneration;
  try {
    const journals = await journalsStamp(productionHomes().home);
    return journals === null ? null : `${generation}|${journals}`;
  } catch {
    return null;
  }
}

// ── moves ──

interface MoveStep {
  at: number;
  from: string;
  to: string;
  /**
   * Where the moving folder really was (the journal's `fromEngine`, or `toEngine` for an undone
   * move's way back): what is inside it is found by it once a link on the way to `from` is gone
   * (agent-repo-move 0.5.5 — RU-09.1.1 v2 #46, the #43 remaining edge). Absent in an older journal.
   */
  fromEngine?: string;
  /** Where it really is after the step: what was reached only by `fromEngine` is there (0.5.6 — #48). */
  toEngine?: string;
  /**
   * An undone move's way back, where the move took the folder's two spellings to one path: the
   * spelling each recorded path had (the journal's `pathPairs` turned around — 0.5.7, #48).
   */
  spelled?: Array<{ from: string; to: string }>;
}

/**
 * The moves agent-repo-move journaled, in their order — a finished move, and an undone one
 * moving back at its undo. The journal is the same one Hammoc's relocation writes (the tool
 * keeps it after its backup is forgotten). No journal, or one that cannot be read, proves
 * nothing.
 *
 * Finished moves stay in this list, however old (Story 66.3 · ISSUE-179). A finished move is
 * the only proof that an owner record still naming the old path is this project's — a project
 * moved by agent-repo-move outside Hammoc keeps its old owner records until a read settles
 * them. Left out, such a record would be judged another path's and set aside, and the baseline
 * adopted afresh: whatever the settings file gained by hand would be accepted as it stands
 * (Epic 62). Which records still lean on a move cannot be told without reading every slug's
 * records, so no cut-off is safe; the cost is small — one look at the journals per read, and the
 * path spellings the steps need worked out once per path ({@link follow} through `readScope`).
 */
async function journaledMoves(): Promise<MoveStep[]> {
  return inJournalSnapshot(`moves\0${productionHomes().home}`, readJournaledMoves);
}

async function readJournaledMoves(): Promise<MoveStep[]> {
  let moves: Awaited<ReturnType<Awaited<ReturnType<typeof loadAgentRepoMove>>['listMoves']>>;
  try {
    moves = await (await loadAgentRepoMove()).listMoves({ home: productionHomes().home });
  } catch {
    return [];
  }
  const steps: MoveStep[] = [];
  for (const m of moves) {
    if (typeof m.from !== 'string' || typeof m.to !== 'string') continue;
    const done = Date.parse(m.finishedAt ?? '');
    if (!Number.isFinite(done)) continue; // never finished (rolled back, interrupted)
    const real = (from: string | null | undefined, to: string | null | undefined) => ({
      ...(typeof from === 'string' && from ? { fromEngine: from } : {}),
      ...(typeof to === 'string' && to ? { toEngine: to } : {}),
    });
    if (m.status === 'done') steps.push({ at: done, from: m.from, to: m.to, ...real(m.fromEngine, m.toEngine) });
    else if (m.status === 'rolled-back' && m.undoneAt) {
      const undone = Date.parse(m.undoneAt);
      if (!Number.isFinite(undone)) continue;
      const spelled = m.pathPairs?.filter((p) => typeof p?.from === 'string' && typeof p.to === 'string').map(({ from, to }) => ({ from: to, to: from }));
      steps.push(
        { at: done, from: m.from, to: m.to, ...real(m.fromEngine, m.toEngine) },
        { at: undone, from: m.to, to: m.from, ...real(m.toEngine, m.fromEngine), ...(spelled ? { spelled } : {}) },
      );
    }
  }
  return steps.sort((a, b) => a.at - b.at);
}

/**
 * Where `steps` took `p` (a move of a parent folder takes what is inside it along, however either
 * is spelled): reached by the step's path as given, under its destination as given; reached only
 * by the real path, under the real one after it — the destination as given can lead through a
 * link gone by now (agent-repo-move 0.5.6 — RU-09.1.1 v2 #48). The undo of a move that kept each
 * recorded path's spelling takes a path back by it, and one none of them holds to the real path (0.5.7).
 */
function follow(p: string, steps: MoveStep[]): string {
  let at = path.resolve(p);
  for (const s of steps) {
    const kept = s.spelled ? spelledPath(at, s.spelled) : null;
    if (kept !== null) {
      at = kept;
      continue;
    }
    const given = isWithin(at, s.from) ? path.relative(path.resolve(s.from), at) : null;
    const real = given === null ? (whereInFolder(at, s.from) ?? (s.fromEngine ? whereInFolder(at, s.fromEngine) : null)) : null;
    if (given !== null) at = path.join(path.resolve(s.spelled && s.toEngine ? s.toEngine : s.to), given);
    else if (real !== null) at = path.join(path.resolve(s.toEngine ?? s.to), real);
  }
  return at;
}

async function whereMovesTook(p: string): Promise<string> {
  return follow(p, await journaledMoves());
}

// ── unfinished moves: the hold ──

/**
 * An unfinished move holding a slug folder or a path. `at` is the folder holding the record for
 * the path, by the journal — the moving project (or a project inside it) on the side its folder
 * is now reads and writes there, whoever its owner record names: before the first attempt the
 * plan settled both slugs to the project's own, and the hold keeps them so. `null` for anyone
 * else — the other side, another path of a held slug — or when the journal cannot tell: the
 * record is not used (the narrower side, as for an owner record that cannot be read).
 */
export interface SlugRecordHold {
  journalId: string;
  at: string | null;
}

async function heldMoves(): Promise<UnfinishedMove[]> {
  try {
    const { home } = productionHomes();
    return await settleForgottenMoves(home, await unfinishedMoves(home));
  } catch {
    return [];
  }
}

/** Whether `m` touched the slug folder `dir` — one of its slugs, or a step's own folder. */
function touches(m: UnfinishedMove, dir: string): boolean {
  const key = projectSlugKey(path.basename(dir));
  // Whole slugs only: the hold of `…-app` does not reach a sibling `…-app-v2`.
  return m.slugPairs.some((p) => projectSlugKey(p.from) === key || projectSlugKey(p.to) === key)
    || (m.steps ?? []).some((s) => samePath(s.from, dir) || samePath(s.to, dir));
}

/** Which end of `m` the project folder is at, by its journal; `null` when it cannot tell. */
export async function projectSide(m: UnfinishedMove): Promise<'from' | 'to' | null> {
  if (m.gatheredSide) return m.gatheredSide;
  const move = m.steps?.find((s) => s.type === 'move');
  if (move) {
    if (move.undone) return 'from';
    if (move.state !== 'done') return null;
    return move.sourceKept ? 'from' : 'to';
  }
  // No project folder step: a move of the records alone, or one cut off before it began.
  const [atFrom, atTo] = await Promise.all([isDirectory(m.from), isDirectory(m.to)]);
  return atFrom === atTo ? null : atFrom ? 'from' : 'to';
}

/** Where the journal shows the record of root `root` for `fromPath` (a path at the move's origin). */
async function recordAt(m: UnfinishedMove, root: string, fromPath: string, toPath: string): Promise<string | null> {
  const fromKey = projectSlugKey(encodeClaudeProjectSlug(fromPath));
  const step = m.steps?.find((s) => s.type === 'rename' && samePath(path.dirname(s.from), root) && projectSlugKey(path.basename(s.from)) === fromKey);
  // Gathered: each renamed record is at its slug on the project folder's side (verify36).
  if (step && m.gatheredSide) return m.gatheredSide === 'from' ? step.from : step.to;
  if (step) return step.undone ? step.from : step.state === 'done' ? step.to : null;
  // Never renamed: it stays at the origin's slug — when it is the project's.
  const origin = path.join(root, encodeClaudeProjectSlug(fromPath));
  const owner = await readOwner(origin);
  if (owner.state === 'broken' || (owner.state === 'owner' && (owner.superseded || (!sameFolder(owner.path, fromPath) && !sameFolder(owner.path, toPath))))) return null;
  return origin;
}

/**
 * The unfinished move holding the record folder `dir` or the path `ownerPath`, or null. Nothing
 * judged by owner records alone may change a held folder: that state is the tool's to finish
 * (RU-09.1.1 v2 #34 · verify29 — each fix that taught one more place the half-way state left the
 * next place to mistake it for another path's records, or for none, and adopt the files).
 */
export async function slugRecordHold(dir: string, ownerPath: string): Promise<SlugRecordHold | null> {
  // Once per folder and path in a read until a slug record changes (Story 66.3 — a guarded
  // settings read asked it four to five times). A held record is read where the journal shows
  // it, which nothing a reused project-list entry checks can see: what is made of it is not reused.
  const hold = await judgedInReadScope(`hold\0${comparablePath(dir)}\0${comparablePath(ownerPath)}`, () => holdNow(dir, ownerPath));
  if (hold) markNotReusable();
  return hold;
}

async function holdNow(dir: string, ownerPath: string): Promise<SlugRecordHold | null> {
  for (const m of await heldMoves()) {
    const fromInside = whereInFolder(ownerPath, m.from);
    const rel = fromInside ?? whereInFolder(ownerPath, m.to);
    if (rel === null) {
      if (touches(m, dir)) return { journalId: m.id, at: null };
      continue;
    }
    if (!m.steps) return { journalId: m.id, at: null };
    const side = await projectSide(m);
    if (side !== (fromInside !== null ? 'from' : 'to')) return { journalId: m.id, at: null };
    return { journalId: m.id, at: await recordAt(m, path.dirname(dir), path.join(m.from, rel), path.join(m.to, rel)) };
  }
  return null;
}

/** Whether an unfinished move holds the slug folder `dir` (seen from no path in particular). */
async function slugFolderHeld(dir: string): Promise<boolean> {
  return (await heldMoves()).some((m) => touches(m, dir));
}

// ── forgotten unfinished moves: settled by their steps ──

/** The roots of the three records — `guardedBaselineService.root()`, the archive's and the local items'. */
function recordRoots(): string[] {
  return [path.join(getHammocHomeRoot(), 'guarded'), path.join(getHammocHomeRoot(), 'methodology-archive'), getLocalBackupRoot()];
}

/**
 * Gather the records the forgotten unfinished move `m` renamed to `side`, the end its project
 * folder is at: each rename of a slug-named record or of a Claude conversation-history folder goes
 * to that side's slug — wherever the journal shows the folder (taken back or not) — and a slug-named
 * record's owner record names that side's path. The journal proves the folder is the project's:
 * before the first attempt the plan left both slugs to it, and the hold kept them, so a slug-named
 * record standing at the target instead is not the move's and goes aside (kept). A conversation
 * history is a person's, not Hammoc's, and only the one the tool's records-only move cannot find is
 * gathered — a history whose rename back failed already names the origin inside (verify36 new-B).
 * One the tool finds by what it names (`toolTakes`) is left to it: the tool merges it into a history
 * already at the target, as a relocation does (verify37 new-E — that one is the project's newer
 * conversations, used at its folder since). A gathered one standing at the target is neither set
 * aside nor merged — nothing moves, and the problem names it. The accepted values travel with their
 * folders — nothing is adopted afresh. `unknown` when the journal cannot tell where a record is (a
 * step begun and never finished, an owner outside the move): the move stays held, the narrower side.
 * `checkOnly` answers the problem and moves nothing.
 */
export async function gatherForgottenMoveRecords(
  m: UnfinishedMove,
  side: 'from' | 'to',
  options: { toolTakes?: (dir: string) => boolean; checkOnly?: boolean } = {},
): Promise<RelocationSettleProblem | null> {
  if (!m.steps) return { reason: 'unknown' };
  const roots = recordRoots();
  // The engine's history folder, which Hammoc's moves hand the tool as its Claude config folder
  // (agent-repo-move 0.5.11 `claudeHome` — CLAUDE_CONFIG_DIR, else `<home>/.claude`): the journal's
  // steps are there (RU-09.1.2 v2 #55).
  const histories = path.join(claudeConfigDir(), 'projects');
  const ownKey = projectSlugKey(encodeClaudeProjectSlug(m.from));
  const plan: Array<{ at: string; target: string; history: boolean; owner?: string }> = [];
  for (const step of m.steps) {
    if (step.type !== 'rename') continue;
    const history = samePath(path.dirname(step.from), histories);
    if (!history && !roots.some((root) => samePath(path.dirname(step.from), root))) continue;
    const at = step.undone ? step.from : step.state === 'done' ? step.to : null;
    if (at === null) return { reason: 'unknown' };
    const target = side === 'from' ? step.from : step.to;
    if (history) {
      if (options.toolTakes?.(at)) continue;
      if (!samePath(at, target) && (await isDirectory(at)) && (await isDirectory(target))) return { reason: 'record-in-the-way', path: target };
      plan.push({ at, target, history });
      continue;
    }
    let owner: string | undefined;
    if (projectSlugKey(path.basename(step.from)) === ownKey) owner = m[side];
    else {
      // A project inside the moved folder: its owner record names it at one end of the move.
      const named = await readOwner((await isDirectory(at)) ? at : target);
      if (named.state === 'owner') {
        const inside = whereInFolder(named.path, m.from) ?? whereInFolder(named.path, m.to);
        if (inside === null) return { reason: 'unknown' };
        owner = path.join(m[side], inside);
      }
    }
    plan.push({ at, target, history, owner });
  }
  if (options.checkOnly) return null;
  for (const { at, target, history, owner } of plan) {
    if (!samePath(at, target) && (await isDirectory(at))) {
      if (!history) await setAsideSlugRecord(target);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.rename(at, target);
    }
    // An owner record that cannot be read stays so — the folder is not used (`unknown`).
    if (owner !== undefined && (await isDirectory(target)) && (await readOwner(target)).state !== 'broken') {
      await writeOwnerRecord(target, { path: owner });
    }
  }
  forgetSettledSlugRecords();
  return null;
}

/**
 * Settles one forgotten unfinished move: gathers its records ({@link gatherForgottenMoveRecords}),
 * brings the rest of its records — the Claude and Codex histories, runner records, schedules — to
 * its project folder through the tool's records-only move, and marks its journal settled. Answers
 * why it could not (the move stays held), or null once settled. Registered by the relocation
 * service, which holds what such a move needs (its window, the schedule ledger's lock, the cleanup
 * after a move).
 */
export type ForgottenMoveSettler = (m: UnfinishedMove) => Promise<RelocationSettleProblem | null>;

let settler: ForgottenMoveSettler | null = null;

export function registerForgottenMoveSettler(fn: ForgottenMoveSettler | null): void {
  settler = fn;
}

/** A settle that could not finish is tried again after this — one whose records-only move failed, not. */
const SETTLE_RETRY_MS = 30_000;
const settling = new Map<string, Promise<void>>();
const problems = new Map<string, { problem: RelocationSettleProblem; at: number }>();

/**
 * Why the forgotten unfinished move `id` is still held — `settling` while it is being (or about
 * to be) settled.
 */
export function forgottenMoveProblem(id: string): RelocationSettleProblem {
  return problems.get(id)?.problem ?? { reason: 'settling' };
}

/**
 * Try the settle of `id` again at the next look: what stopped it is gone — its own records-only
 * move, unfinished, was undone (verify37 new-C). That undo leaves no move behind, so even one whose
 * records-only move failed may run again.
 */
export function retryForgottenMoveSettle(id: string): void {
  problems.delete(id);
}

/** Resolves once every settle running now has ended (tests). */
export async function forgottenMoveSettlesIdle(): Promise<void> {
  while (settling.size > 0) await Promise.all([...settling.values()]);
}

/** Forget every settle problem, so the next look tries again at once (tests). */
export function resetForgottenMoveSettlesForTests(): void {
  problems.clear();
}

/**
 * `moves` (unfinished, from the journals under `home`), each forgotten one still among them until
 * it is settled. A move whose backup is gone can never be undone — held, it would keep its banner,
 * defer both slugs' schedules, refuse other moves and run the other side narrower for good — so
 * its records are brought to its project folder and the journal is marked, and from then on it
 * holds nothing (RU-09.1.1 v2 verify32 — owner answer 27 ⓐ; the conversation histories with them —
 * #35, owner answer 29 ⓐ). The settle runs on its own, never awaited here: this is read inside the
 * schedule ledger's lock (a schedule tick, a backup's forget), which the settle's records-only move
 * takes itself. Until it ends the move stays held — its schedules deferred, its banner shown with
 * why. A settle that failed is tried again after a while; one whose records-only move failed is not
 * (each try leaves a journal and a backup) until Hammoc starts again — or, its rollback left
 * incomplete, until that move is undone.
 */
export async function settleForgottenMoves(_home: string, moves: UnfinishedMove[]): Promise<UnfinishedMove[]> {
  for (const m of moves) {
    if (!m.backupForgotten || !settler || settling.has(m.id)) continue;
    const last = problems.get(m.id);
    // A records-only move left held itself (`apply-incomplete`) is what a try meets until its undo,
    // which opens this one again (retryForgottenMoveSettle) — a try before only words it `busy`.
    if (last && (last.problem.reason === 'apply-failed' || last.problem.reason === 'apply-incomplete' || Date.now() - last.at < SETTLE_RETRY_MS)) continue;
    const settle = settler;
    // Started after it is registered: whatever the settle reads sees it running and starts no other.
    // Outside a read's shared look at the journals: the settle changes them and reads them back.
    const run = Promise.resolve()
      .then(() => outsideJournalSnapshot(() => settle(m)))
      .then(
        (problem) => {
          if (problem) problems.set(m.id, { problem, at: Date.now() });
          else {
            problems.delete(m.id);
            log.info(`the move ${m.id} (${m.from} → ${m.to}) can no longer be undone (its backup is gone): its records are settled where its project folder is`);
          }
        },
        (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          problems.set(m.id, { problem: { reason: 'plan-failed', code: 'INTERNAL', message }, at: Date.now() });
          log.warn(`could not settle the records of the move ${m.id}, whose backup is gone: ${message}`);
        },
      )
      .finally(() => settling.delete(m.id));
    settling.set(m.id, run);
  }
  return moves;
}

/**
 * Every slug the journaled moves may have taken the project at `slug` to — the project's
 * slug now among them, when the journal knows its move — for a record that kept only a
 * project's slug (a runner interjection's calling project — RU-15.1 v2 #13). A slug encodes
 * its path character by character, so a move of a folder holding the project swaps the
 * folder's part of the slug; but a slug does not tell the project's own move from another
 * path's that folds into it — the move of a sibling `…\app` matches `…\app-v2`, and a move
 * made before a new project took a path matches that project's slug (verify7). So each
 * matching move both takes the slug along and leaves it: whoever reads the record keeps the
 * one its conversation is in (a conversation id is unique). Nearest to every move followed
 * first; the slug itself is never among them.
 */
export async function whereMovesMayHaveTakenSlug(slug: string): Promise<string[]> {
  let ats = [slug];
  for (const s of await journaledMoves()) {
    const from = encodeClaudeProjectSlug(path.resolve(s.from));
    const to = encodeClaudeProjectSlug(path.resolve(s.to));
    const fromKey = projectSlugKey(from);
    const next = new Map<string, string>();
    for (const at of ats) {
      const key = projectSlugKey(at);
      if (key === fromKey || key.startsWith(`${fromKey}-`)) {
        const moved = to + at.slice(from.length);
        if (!next.has(projectSlugKey(moved))) next.set(projectSlugKey(moved), moved);
      }
      if (!next.has(key)) next.set(key, at);
    }
    ats = [...next.values()];
  }
  return ats.filter((at) => projectSlugKey(at) !== projectSlugKey(slug));
}

/** Whether one of `steps` brought a folder to the slug `slug` (or a project inside one there). */
function carriedTo(slug: string, steps: MoveStep[]): boolean {
  const key = projectSlugKey(slug);
  return steps.some((s) => {
    const to = projectSlugKey(encodeClaudeProjectSlug(path.resolve(s.to)));
    return key === to || key.startsWith(`${to}-`);
  });
}

// ── judging ──

export interface SlugRecordJudgment {
  holder: SlugRecordHolder;
  /** `mine`, but `owner.json` does not name this folder's real path yet (no owner record, a proven move, a link's spelling). */
  claim: boolean;
  /** An unfinished move holds the folder or the path: `mine` = the record is here, never claimed. */
  hold?: SlugRecordHold;
}

/** Whose the folder at `dir` is for `ownerPath`, and whether its owner record must name it. */
export async function judgeSlugRecord(dir: string, ownerPath: string): Promise<SlugRecordJudgment> {
  const hold = await slugRecordHold(dir, ownerPath);
  if (hold) return { holder: hold.at !== null && samePath(hold.at, dir) && (await isDirectory(dir)) ? 'mine' : 'held', claim: false, hold };
  if (!(await isDirectory(dir))) return { holder: 'none', claim: false };
  const owner = await readOwner(dir);
  if (owner.state === 'absent') return { holder: 'mine', claim: true };
  if (owner.state === 'broken') return { holder: 'unknown', claim: false };
  if (owner.superseded) return { holder: 'other', claim: false };
  if (sameFolder(owner.path, ownerPath)) return { holder: 'mine', claim: !samePath(owner.path, claudeEnginePath(owner.path)) };
  if (sameFolder(await whereMovesTook(owner.path), ownerPath)) return { holder: 'mine', claim: true };
  return { holder: 'other', claim: false };
}

/** Whose the folder at `dir` is, seen from `ownerPath` (see {@link SlugRecordHolder}). */
export async function slugRecordHolder(dir: string, ownerPath: string): Promise<SlugRecordHolder> {
  return (await judgeSlugRecord(dir, ownerPath)).holder;
}

/**
 * Whose the folder at `dir` is by its owner record alone — no move is looked up. For reads
 * that come after the path settled the folder (`settleSlugRecord` rewrote a proven owner).
 */
export async function slugRecordOwnedBy(dir: string, ownerPath: string): Promise<SlugRecordHolder> {
  if (!(await isDirectory(dir))) return 'none';
  const owner = await readOwner(dir);
  if (owner.state === 'absent') return 'mine';
  if (owner.state === 'broken') return 'unknown';
  return !owner.superseded && sameFolder(owner.path, ownerPath) ? 'mine' : 'other';
}

/**
 * Whether the folder at `dir` names `ownerPath` by a record of Hammoc's own: its owner record is
 * that folder, or a move the journal shows took its owner there. Unlike {@link judgeSlugRecord}, a
 * folder without an owner record, a broken one, one marked not to be carried on or one an unfinished
 * move holds proves nothing — the proof a folder whose recorded path is gone is this path's
 * (RU-09.1.1 v2 verify75 new-A).
 */
export async function slugRecordNames(dir: string, ownerPath: string): Promise<boolean> {
  if (await slugRecordHold(dir, ownerPath)) return false;
  const owner = await liveOwnerOf(dir);
  if (owner === undefined) return false;
  return sameFolder(owner, ownerPath) || sameFolder(await whereMovesTook(owner), ownerPath);
}

// ── changes ──

/** Write `ownerPath` as the owner of the folder at `dir`. */
export async function writeSlugRecordOwner(dir: string, ownerPath: string): Promise<void> {
  forgetSettledSlugRecords();
  await writeOwnerRecord(dir, { path: ownerPath });
}

/**
 * Name `ownerPath` as the owner of the folder at `dir` when it is that path's (a list-only
 * delete keeps it at the slug this way) — another path's folder keeps its owner.
 */
export async function markSlugRecordOwner(dir: string, ownerPath: string): Promise<void> {
  await serializeSlugRecord(dir, async () => {
    const { holder, claim } = await judgeSlugRecord(dir, ownerPath);
    if (holder === 'mine' && claim) await writeSlugRecordOwner(dir, ownerPath);
  });
}

/**
 * Make the folder at `dir` `ownerPath`'s: another path's is set aside (its owner record kept),
 * one without an owner or proven moved here is written as this path's, and with no folder
 * left this path's own comes back from wherever it is (`reclaimSlugRecord`). A folder whose
 * owner record cannot be read is left as it is. Answers what the slug holds for the path now.
 *
 * `memo` skips a folder this process settled for the path before — the settle every read
 * passes; a write's settle runs it again. A hold comes first, memo or not: a held folder is
 * left as it is (`held`, or `mine` when the path's record is this folder) and never memoized.
 */
export async function settleSlugRecord(
  dir: string,
  ownerPath: string,
  options: { memo?: boolean } = {},
): Promise<'mine' | 'none' | 'unknown' | 'reclaimed' | 'held'> {
  if (await slugRecordHold(dir, ownerPath)) return (await judgeSlugRecord(dir, ownerPath)).holder === 'mine' ? 'mine' : 'held';
  const key = settledKey(dir, ownerPath);
  if (options.memo && settled.has(key)) return 'mine';
  return serializeSlugRecord(dir, async () => {
    const { holder, claim, hold } = await judgeSlugRecord(dir, ownerPath);
    let outcome: 'mine' | 'none' | 'unknown' | 'reclaimed';
    if (hold) return holder === 'mine' ? 'mine' : 'held';
    if (holder === 'unknown') return 'unknown';
    if (holder === 'mine') {
      if (claim) await writeSlugRecordOwner(dir, ownerPath);
      outcome = 'mine';
    } else {
      if (holder === 'other') await setAsideSlugRecord(dir);
      outcome = (await reclaimSlugRecord(dir, ownerPath)) ? 'reclaimed' : 'none';
    }
    settled.add(key);
    return outcome;
  });
}

/** A relocation moved `fromPath`'s folder to `dir`: it is `toPath`'s now. */
export async function relocateSlugRecordOwner(dir: string, fromPath: string, toPath: string): Promise<void> {
  await serializeSlugRecord(dir, async () => {
    if (!(await isDirectory(dir))) return;
    const owner = await liveOwnerOf(dir);
    if (owner !== undefined && sameFolder(owner, fromPath)) await writeSlugRecordOwner(dir, toPath);
  });
}

/**
 * Move `dir` aside, keeping whatever owner record it has. Answers the new location, or null
 * when there was no folder.
 */
export async function setAsideSlugRecord(dir: string): Promise<string | null> {
  if (!(await isDirectory(dir))) return null;
  forgetSettledSlugRecords();
  let at = Date.now();
  let aside = path.join(path.dirname(dir), `${ASIDE_PREFIX}${path.basename(dir)}-${at}`);
  while (await isDirectory(aside)) aside = path.join(path.dirname(dir), `${ASIDE_PREFIX}${path.basename(dir)}-${++at}`);
  await fs.rename(dir, aside);
  return aside;
}

/**
 * Every folder under the record root of `dir` other than `dir` itself that names `ownerPath`
 * as its live owner: the ones set aside (newest first), then the ones at another slug that a
 * journaled move carried there — a move of another path, made before that path settled its
 * slug. A folder at another slug no move brought there is not taken (it may be the same
 * project's records under another spelling of its slug), nor one at the slug a move took
 * `ownerPath` itself to: there it is the moved project's. The one exception is a name of the path
 * from before folders were named like the engine's — written in full (RU-09.1.1 v2 #38), or the
 * spelling a link gives it (#41): no spelling of the path is read there any more. That name comes
 * from the spelling the folder's owner names too: the real path has no link's name of its own (#43).
 */
async function ownedElsewhere(dir: string, ownerPath: string): Promise<string[]> {
  const root = path.dirname(dir);
  const here = projectSlugKey(path.basename(dir));
  const names = await fs.readdir(root).catch(() => [] as string[]);
  const asides: Array<{ dir: string; at: number }> = [];
  const atSlugs: Array<{ dir: string; owner: string }> = [];
  for (const name of names) {
    const isAside = name.startsWith(ASIDE_PREFIX);
    // A slug holds only what the encoding writes — never a `.` (temp folders, asides).
    if (!isAside && (!/^[A-Za-z0-9-]+$/.test(name) || projectSlugKey(name) === here)) continue;
    const candidate = path.join(root, name);
    if (!(await isDirectory(candidate))) continue;
    const owner = await liveOwnerOf(candidate);
    if (owner === undefined || !sameFolder(owner, ownerPath)) continue;
    if (isAside) asides.push({ dir: candidate, at: Number(/-(\d+)$/.exec(name)?.[1] ?? 0) });
    // A folder an unfinished move holds is where the tool left it, to be finished (verify29).
    else if (!(await slugFolderHeld(candidate))) atSlugs.push({ dir: candidate, owner });
  }
  let reached: string[] = [];
  if (atSlugs.length > 0) {
    const steps = await journaledMoves();
    const now = follow(ownerPath, steps);
    const movedTo = samePath(now, ownerPath) ? null : projectSlugKey(encodeClaudeProjectSlug(now));
    reached = atSlugs.filter(({ dir: d, owner }) => {
      const slug = path.basename(d);
      // The names this folder's records had before folders were named like the engine's (#38 · #41 · #43).
      if ([ownerPath, owner].flatMap(legacyClaudeProjectSlugs).some((n) => projectSlugKey(n) === projectSlugKey(slug))) return true;
      return carriedTo(slug, steps) && projectSlugKey(slug) !== movedTo;
    }).map(({ dir: d }) => d);
  }
  return [...asides.sort((a, b) => b.at - a.at).map((a) => a.dir), ...reached];
}

/**
 * When `dir` is absent, bring back the record `ownerPath` owns from wherever it is under the
 * same root — set aside, or carried to another slug. Answers whether one came back — a folder
 * at `dir` (anyone's) is never replaced.
 */
export async function reclaimSlugRecord(dir: string, ownerPath: string): Promise<boolean> {
  if ((await isDirectory(dir)) || (await slugRecordHold(dir, ownerPath))) return false;
  for (const candidate of await ownedElsewhere(dir, ownerPath)) {
    await fs.mkdir(path.dirname(dir), { recursive: true });
    forgetSettledSlugRecords();
    try {
      await fs.rename(candidate, dir);
      return true;
    } catch (err) {
      // Another taker got there first — its folder stands; a candidate gone meanwhile is skipped.
      if (await isDirectory(dir)) return false;
      if (await isDirectory(candidate)) throw err;
    }
  }
  return false;
}

/**
 * A full deletion of `ownerPath`: its folder at `dir` and every folder it owns elsewhere
 * under the same root go — another path's folder at `dir`, or one whose owner record cannot
 * be read, stays.
 */
export async function removeSlugRecords(dir: string, ownerPath: string): Promise<void> {
  await serializeSlugRecord(dir, async () => {
    forgetSettledSlugRecords();
    const { holder, hold } = await judgeSlugRecord(dir, ownerPath);
    if (holder === 'mine') await fs.rm(dir, { recursive: true, force: true });
    // Held: the folder the journal shows is the project's record, wherever it is (verify29).
    else if (holder === 'held' && hold?.at) await fs.rm(hold.at, { recursive: true, force: true });
    for (const other of await ownedElsewhere(dir, ownerPath)) await fs.rm(other, { recursive: true, force: true });
  });
}

/**
 * `ownerPath` is taken by a folder that never held a project that kept these records — one
 * Hammoc made for a new project, or one a relocation just brought a project to: nothing
 * `ownerPath` owns is carried on. Its folder at `dir` (or one without an owner) is set aside
 * and every one it owns is marked not to be taken back (`superseded`) — kept for a backup or a
 * person, as a full delete would not keep it (RU-09.1.1 v2 #33 · verify20 rule 5).
 *
 * `atSlug: false` leaves the folder at `dir` alone — after a relocation it holds what the move
 * just brought (the tool may have rewritten its owner to `ownerPath` already), and what an
 * earlier project left there was set aside before the move (`setAsideSlugRecordForArrival`).
 *
 * The settled memo is forgotten only before a record is changed: forgetting it makes every
 * project-list entry again at the next read (Story 66.3), and a new project's folder — with no
 * record an earlier project left — changes none.
 */
export async function supersedeSlugRecords(dir: string, ownerPath: string, options: { atSlug?: boolean } = {}): Promise<void> {
  await serializeSlugRecord(dir, async () => {
    if (await slugRecordHold(dir, ownerPath)) return;
    const stamp = new Date().toISOString();
    if (options.atSlug !== false && (await isDirectory(dir))) {
      const owner = await readOwner(dir);
      if (owner.state === 'absent' || (owner.state === 'owner' && !owner.superseded && sameFolder(owner.path, ownerPath))) {
        forgetSettledSlugRecords();
        await writeOwnerRecord(dir, { path: ownerPath, superseded: stamp });
        await setAsideSlugRecord(dir);
      }
    }
    const elsewhere = await ownedElsewhere(dir, ownerPath);
    if (elsewhere.length > 0) forgetSettledSlugRecords();
    for (const other of elsewhere) await writeOwnerRecord(other, { path: ownerPath, superseded: stamp });
  });
}

/**
 * Before a relocation brings a project to `ownerPath` (the tool has not run yet): the folder at
 * `dir` is what an earlier project of the slug left, whether or not the moving project carries
 * one of this kind (RU-09.1.1 v2 #34), so it is set aside — not marked yet, so `ownerPath` takes
 * it back should the move fail or not be applied; the move's success marks it
 * (`supersedeSlugRecords`). One without an owner names `ownerPath` (the path that settles it
 * would); one whose owner record cannot be read stays (verify21 new-A).
 */
export async function setAsideSlugRecordForArrival(dir: string, ownerPath: string): Promise<void> {
  await serializeSlugRecord(dir, async () => {
    if (await slugRecordHold(dir, ownerPath)) return;
    await setAsideForeign(dir, ownerPath);
  });
}

/** Set aside, unmarked, a folder that is not the record of what comes to its slug. False = it stays. */
async function setAsideForeign(dir: string, ownerPath: string | undefined): Promise<boolean> {
  if (!(await isDirectory(dir))) return true;
  const owner = await readOwner(dir);
  if (owner.state === 'broken') return false;
  if (owner.state === 'absent' && ownerPath !== undefined) await writeOwnerRecord(dir, { path: ownerPath });
  await setAsideSlugRecord(dir);
  return true;
}

/**
 * Before an unfinished move's undo is sent again: a folder at the origin of a record rename the
 * journal has not taken back is not that move's (its folder is still at the moved slug) — it is
 * set aside unmarked, as an arrival would be, named for `ownerPath` when it names no one. The one
 * tidying a hold allows, by the journal's steps. Answers false when it stays (an owner record that
 * cannot be read — the undo refuses on it).
 */
export async function setAsideBeforeRetry(dir: string, ownerPath: string | undefined): Promise<boolean> {
  return serializeSlugRecord(dir, () => setAsideForeign(dir, ownerPath));
}
