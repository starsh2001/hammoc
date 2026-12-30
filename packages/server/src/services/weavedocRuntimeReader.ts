import { execFile } from 'node:child_process';
import path from 'node:path';
import {
  WEAVEDOC_TRUTH_CATEGORIES,
  weavedocCanonId,
  type WeavedocConflictRef,
  type WeavedocCurrentTruths,
  type WeavedocEvidenceEntry,
  type WeavedocFact,
  type WeavedocFactRef,
  type WeavedocFactRelation,
  type WeavedocListSummary,
  type WeavedocPropagation,
  type WeavedocRuntimeRefusal,
  type WeavedocSearchAnswer,
  type WeavedocTruthCategory,
  type WeavedocTruthEvidenceAnswer,
  type WeavedocTruthJudgment,
} from '@hammoc/shared';
import { newestBundledVersionDir } from '../utils/bundledMethodology.js';

/**
 * Reads only Hammoc's BUNDLED WeaveDoc runtime can answer (WeaveDoc 0.12.0, schema 4).
 *
 * The status parser counts what the files say. Whether a card may be used as a
 * fact is not something the files say: the runtime judges every card on four
 * axes (V verification · S grounding · C currentness · W write) through ONE
 * model, and a second judge here would give a second answer (handoff §1). So
 * the bundle answers — the GroveSpec dashboard's pattern (`grovespecStatusService`
 * runs its bundled `status --json`):
 *  - `list --json` — the whole mine judged: per-category counts and each card's judgment;
 *  - `propagate --check --json` — whether documents owe a re-review;
 *  - `search --json` (protocol 2) and `truth evidence --json` — on demand only.
 *
 * Two boundaries hold for every run:
 *  - The runtime is the copy Hammoc ships, never the one inside the project
 *    (Epic 45 hard constraint 7: a server running code a project carries), found
 *    when needed so a swapped bundle is used without a rebuild.
 *  - The semantic search lane is off (`WEAVEDOC_RETRIEVAL=off`): its embedding
 *    command is named by the project's `.weavedoc-retrieval.json`, and running
 *    it would be running the project's code. Search here is lexical and says so.
 *
 * Every run is a child process with a deadline: a large mine's scan must not
 * hold the server's event loop, and a hung run must not hold a request. Callers
 * check the mine first (`weavedocStatusService.runtimeAccess` / `runtimeRefusal`)
 * — the runtime honours a configured location outside the project, which the
 * dashboard's own reader refuses.
 *
 * CLI JSON is read everywhere but one place: the whole-mine list. The CLI
 * serves at most 500 cards a page and judges the WHOLE mine for every page, so
 * a 3,000-card mine took seven full judgments (~40 s) to list. The list driver
 * (LIST_DRIVER) calls the very function the CLI's `list` calls, once, with no
 * page cap — the same packet, one judgment. Its internal names are tracked in
 * methodology-bundle-update.md §5 vi, which a bundle swap checks.
 */

/** Per-run ceiling — the GroveSpec status reader's. */
const RUN_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 32 * 1024 * 1024;

/** Packet protocol this reader maps (FORMATS "Current-truth readers", search/list/truth protocol 2). */
const PROTOCOL = 2;
/** Eligible facts the dashboard asks a search for. */
export const WEAVEDOC_SEARCH_K = 10;
/** A query longer than this is not a search a person typed. */
const MAX_QUERY_LENGTH = 500;
const TRUTH_ID_RE = /^t[0-9]+$/;

/** Read-command refusal codes the shared contract names; any other code is `failed` with its message. */
const KNOWN_REFUSALS = new Set<WeavedocRuntimeRefusal>([
  'mine-changed',
  'conflicts-unreadable',
  'currency-unreadable',
  'inflight-unreadable',
  'relations-unreadable',
]);

async function bundledBinDir(): Promise<string | null> {
  const root = await newestBundledVersionDir('weavedoc');
  return root === null ? null : path.join(root, '.weavedoc', 'bin');
}

function runtimeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, WEAVEDOC_RETRIEVAL: 'off' };
  // The mine is the one named by --root, and no retrieval config is read from anywhere.
  delete env.WEAVEDOC_RETRIEVAL_CONFIG;
  delete env.WEAVEDOC_ROOT;
  return env;
}

interface RunOutcome {
  /** Exit code; null when the process could not be run or was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
}

/**
 * Run node in the project root: a location the runtime holds as a relative
 * path (a drive-letter value off Windows) then means the same folder to it as
 * to the refusal check (`weavedocStatusService.runtimeRefusal`).
 */
function runNode(projectRoot: string, args: string[]): Promise<RunOutcome> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      args,
      { cwd: projectRoot, timeout: RUN_TIMEOUT_MS, maxBuffer: MAX_BUFFER, windowsHide: true, env: runtimeEnv(), encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err === null) {
          resolve({ code: 0, stdout, stderr, timedOut: false });
          return;
        }
        const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
        resolve({
          code: typeof e.code === 'number' ? e.code : null,
          stdout: stdout ?? '',
          stderr: stderr ?? '',
          timedOut: e.killed === true,
          ...(typeof e.code !== 'number' && { spawnError: e.message }),
        });
      },
    );
  });
}

/** Why a run gave nothing usable: the runtime says why on its first line. */
function failureOf(run: RunOutcome): string {
  if (run.timedOut) return `no answer within ${RUN_TIMEOUT_MS / 1000} s`;
  if (run.spawnError !== undefined) return run.spawnError;
  return (
    `${run.stdout}\n${run.stderr}`
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? `exit ${run.code}`
  );
}

type CliJson = { ok: true; json: Record<string, unknown> } | { ok: false; message: string; noRuntime?: true };

/**
 * One CLI run whose stdout is ONE JSON value. A read command refusing (`ok:
 * false`) exits 1 while still printing its JSON, so the exit code alone decides
 * nothing — what parses is the answer. A refused version gate prints nothing on
 * stdout (exit 2) and its first stderr line becomes the message.
 */
async function runCliJson(projectRoot: string, args: string[]): Promise<CliJson> {
  const bin = await bundledBinDir();
  if (bin === null) return { ok: false, message: 'no bundled WeaveDoc runtime', noRuntime: true };
  return jsonOf(await runNode(projectRoot, [path.join(bin, 'weavedoc.mjs'), '--root', projectRoot, ...args]));
}

/**
 * The CLI's `list` path (bin/weavedoc.mjs `case 'list'`: openMine → versionGate →
 * isV4 → current-truth.mjs listCurrent) with the page cap lifted: the whole mine
 * in one page of one judgment. Same refusals as the CLI — a closed gate exits
 * with its code and says why on stderr; a refusal prints its `ok: false` packet.
 * Arguments: the bundled bin dir, the project root.
 */
const LIST_DRIVER = [
  'import { pathToFileURL } from "node:url";',
  'import { join, resolve } from "node:path";',
  'const [bin, root] = process.argv.slice(1);',
  'const lib = (n) => import(pathToFileURL(join(bin, "lib", n)).href);',
  'const { openMine, versionGate } = await lib("mine.mjs");',
  'const { isV4 } = await lib("truth-model.mjs");',
  'const { listCurrent } = await lib("current-truth.mjs");',
  'const mine = openMine(bin, resolve(root));',
  'const gate = versionGate(mine, (s) => process.stderr.write(s + "\\n"));',
  'if (gate) process.exit(gate);',
  'if (!isV4(mine)) { process.stderr.write("weavedoc list: schema 4 only\\n"); process.exit(2); }',
  'const p = listCurrent(mine, { pageSize: Number.MAX_SAFE_INTEGER });',
  'process.stdout.write(JSON.stringify(p));',
  'process.exitCode = p.ok ? 0 : 1;',
].join('\n');

async function runListDriver(projectRoot: string): Promise<CliJson> {
  const bin = await bundledBinDir();
  if (bin === null) return { ok: false, message: 'no bundled WeaveDoc runtime', noRuntime: true };
  return jsonOf(await runNode(projectRoot, ['--input-type=module', '-e', LIST_DRIVER, bin, projectRoot]));
}

function jsonOf(run: RunOutcome): CliJson {
  const text = run.stdout.trim();
  if (!run.timedOut && text.startsWith('{')) {
    try {
      const json = JSON.parse(text) as unknown;
      if (typeof json === 'object' && json !== null && !Array.isArray(json)) {
        return { ok: true, json: json as Record<string, unknown> };
      }
    } catch {
      // fall through — not one JSON value
    }
  }
  return { ok: false, message: failureOf(run) };
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const strListOrNull = (v: unknown): string[] | null => (Array.isArray(v) ? strList(v) : null);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const rec = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** A refused packet (`ok: false`) → the shared refusal: known codes verbatim, anything else `failed`. */
function refusalOf(p: Record<string, unknown>): Refused {
  const code = str(p.error);
  const message = str(p.message) || code || 'the runtime refused';
  const reason = KNOWN_REFUSALS.has(code as WeavedocRuntimeRefusal) ? (code as WeavedocRuntimeRefusal) : 'failed';
  return { ok: false, reason, message, code };
}

/** A refusal plus the runtime's own error code (`cursor-stale` …) — the code stays server-side. */
type Refused = { ok: false; reason: WeavedocRuntimeRefusal; message?: string; code?: string };
const answerOf = ({ ok, reason, message }: Refused) => ({ ok, reason, ...(message !== undefined && { message }) });

/** A run that gave no packet, or a packet of another protocol/command → `failed` (or `no-runtime`). */
function packetOf(
  res: CliJson,
  command: string,
): { ok: true; p: Record<string, unknown> } | Refused {
  if (!res.ok) return { ok: false, reason: res.noRuntime ? 'no-runtime' : 'failed', message: res.message };
  const p = res.json;
  if (p.protocol !== PROTOCOL) {
    return { ok: false, reason: 'failed', message: `${command} answered protocol '${String(p.protocol)}', expected ${PROTOCOL}` };
  }
  if (p.command !== command) return { ok: false, reason: 'failed', message: `${command} answered '${String(p.command)}'` };
  if (p.ok !== true) return refusalOf(p);
  return { ok: true, p };
}

/** In-flight status-time runs, one per project and kind: overlapping status reads share them. */
const inFlight = new Map<string, Promise<unknown>>();
function shared<T>(key: string, run: () => Promise<T>): Promise<T> {
  const running = inFlight.get(key);
  if (running) return running as Promise<T>;
  const p = run().finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

const axesOf = (v: unknown): { V: string; S: string; C: string; W: string } | undefined => {
  if (typeof v !== 'object' || v === null) return undefined;
  const a = rec(v);
  return { V: str(a.V), S: str(a.S), C: str(a.C), W: str(a.W) };
};

/**
 * A card the runtime could not read carries no axes (`ref()` of a missing card):
 * every axis is then unknown, which is what its `blocked` category already says.
 */
const UNREAD_AXES = { V: 'unknown', S: 'unknown', C: 'unknown', W: 'unknown' } as const;

/** One card's judgment from a compact fact (eligible) or a reference (`not_a_fact`). */
function judgmentOf(raw: unknown): WeavedocTruthJudgment {
  const r = rec(raw);
  const fact = r.not_a_fact !== true;
  const judgment: WeavedocTruthJudgment = {
    category: str(r.category) || (fact ? 'eligible' : 'blocked'),
    eligible: fact && r.eligible === true,
    axes: axesOf(r.axes) ?? { ...UNREAD_AXES },
    blockers: strList(r.blockers),
  };
  if (fact) {
    const v = rec(r.verification);
    judgment.verification = { state: str(v.state), reason: strOrNull(v.reason), limit: strOrNull(v.limit) };
    const cite = r.cite === null ? null : rec(r.cite);
    judgment.cite =
      cite === null ? null : { material: str(cite.material), title: str(cite.title) || null, location: strOrNull(cite.location) };
    const ev = rec(r.evidence);
    judgment.evidence = { count: num(ev.count), live: num(ev.live), legacy: num(ev.legacy) };
  }
  const conflicts = strList(r.conflicts);
  if (conflicts.length > 0) judgment.conflicts = conflicts;
  return judgment;
}

const categoryCounts = (v: unknown): Record<WeavedocTruthCategory, number> => {
  const r = rec(v);
  return Object.fromEntries(WEAVEDOC_TRUTH_CATEGORIES.map((c) => [c, num(r[c])])) as Record<WeavedocTruthCategory, number>;
};

function summaryOf(raw: unknown): WeavedocListSummary {
  const s = rec(raw);
  const m = rec(s.materials);
  return {
    authority: str(s.authority),
    total: num(s.total),
    counts: categoryCounts(s),
    byTag: list(s.by_tag).map((b) => ({ tag: str(rec(b).tag), total: num(rec(b).total), counts: categoryCounts(b) })),
    conflicts: num(s.conflicts),
    unknownScope: num(s.unknown_scope),
    // `materials.unknown`: coverage.md could not be read to its end — which materials are unmapped is unknown.
    materials:
      m.unknown === false
        ? {
            live: num(m.live),
            unmapped: num(m.unmapped),
            unmappedIds: strList(m.unmapped_ids),
            unmappedTruncated: m.unmapped_truncated === true,
            cardedWithoutRecord: num(m.carded_without_record),
          }
        : null,
    fingerprint: str(s.fingerprint),
  };
}

export type WeavedocCurrentTruthsRead =
  | {
      ok: true;
      currentTruths: WeavedocCurrentTruths & { state: 'ok'; summary: WeavedocListSummary };
      /** Canonical truth id → the runtime's judgment of that card. */
      judgments: Map<string, WeavedocTruthJudgment>;
    }
  | { ok: false; reason: string; message: string };

/**
 * The whole mine judged once (LIST_DRIVER — the CLI's `list` packet with no page
 * cap): the summary counts the range, the items give each card's judgment. The
 * runtime reads one snapshot and retries itself when the mine changes under it;
 * a mine that keeps changing comes back as `mine-changed`, never a partial count.
 */
export function readWeavedocCurrentTruths(projectRoot: string): Promise<WeavedocCurrentTruthsRead> {
  return shared(`list\0${path.resolve(projectRoot)}`, async () => {
    const got = packetOf(await runListDriver(projectRoot), 'list');
    if (!got.ok) return { ok: false as const, reason: got.reason, message: got.message ?? got.reason };
    const pg = rec(got.p.page);
    if (pg.end_of_list !== true) {
      return { ok: false as const, reason: 'failed', message: 'list did not return the whole mine in one page' };
    }
    const judgments = new Map<string, WeavedocTruthJudgment>();
    for (const item of list(got.p.items)) {
      const id = str(rec(item).id);
      if (id !== '') judgments.set(weavedocCanonId(id) ?? id, judgmentOf(item));
    }
    return {
      ok: true as const,
      currentTruths: {
        state: 'ok' as const,
        summary: summaryOf(got.p.summary),
        warnings: list(got.p.warnings).map((w) => ({ code: str(rec(w).code), message: str(rec(w).message) })),
      },
      judgments,
    };
  });
}

/**
 * `weavedoc propagate --check --json` — read-only (no lock, nothing written).
 * Owed exactly as the runtime's `status` judges it (`propagationOwed`): changes
 * since the record, and either a document they would mark or no record yet.
 */
export function readWeavedocPropagation(
  projectRoot: string,
): Promise<{ ok: true; propagation: WeavedocPropagation } | { ok: false; message: string }> {
  return shared(`propagation\0${path.resolve(projectRoot)}`, async () => {
    const res = await runCliJson(projectRoot, ['propagate', '--check', '--json']);
    if (!res.ok) return { ok: false as const, message: res.message };
    const j = res.json;
    if (j.ok !== true) return { ok: false as const, message: str(j.error) || 'propagate --check refused' };
    const changes = strList(j.changes);
    const documents = list(j.marked).map((raw) => {
      const d = rec(raw);
      return { docId: str(d.doc), certain: d.certain === true, reason: str(d.reason) };
    });
    const recordAbsent = j.record === 'absent';
    return {
      ok: true as const,
      propagation: {
        state: 'ok',
        owed: changes.length > 0 && (documents.length > 0 || recordAbsent),
        recordAbsent,
        changes,
        documents,
      },
    };
  });
}

const relationsOf = (v: unknown): WeavedocFactRelation[] =>
  list(v).map((raw) => {
    const r = rec(raw);
    return { verdict: str(r.verdict), with: strList(r.with), tighter: strOrNull(r.tighter), issue: strOrNull(r.issue) };
  });

const viaOf = (v: unknown): { via?: { verdict: string; with: string } } => {
  if (typeof v !== 'object' || v === null) return {};
  return { via: { verdict: str(rec(v).verdict), with: str(rec(v).with) } };
};

/** A compact fact (protocol 2). `fullText` is filled by the caller from `truth content`. */
function factOf(raw: unknown): WeavedocFact {
  const f = rec(raw);
  return {
    ...judgmentOf({ ...f, category: str(f.category) || 'eligible' }),
    id: str(f.id),
    claim: str(f.claim),
    tags: strList(f.tags),
    provenance: str(f.provenance),
    asOf: strOrNull(f.as_of),
    assumptions: strListOrNull(f.assumptions),
    derivedFrom: strListOrNull(f.derived_from),
    labels: str(f.labels),
    fullText: null,
    relations: relationsOf(f.relations),
    ...viaOf(f.via),
  };
}

const isFact = (x: WeavedocFact | WeavedocFactRef): x is WeavedocFact => 'claim' in x;

function factRefOf(raw: unknown): WeavedocFactRef {
  const r = rec(raw);
  const axes = axesOf(r.axes);
  const conflicts = strList(r.conflicts);
  return {
    id: str(r.id),
    category: str(r.category),
    ...(axes !== undefined && { axes }),
    blockers: strList(r.blockers),
    ...(conflicts.length > 0 && { conflicts }),
    ...viaOf(r.via),
  };
}

const conflictRefOf = (raw: unknown): WeavedocConflictRef => {
  const c = rec(raw);
  return { id: str(c.id), targets: strList(c.targets), candidates: num(c.candidates), tags: strList(c.tags), note: strOrNull(c.note) };
};

/**
 * `weavedoc search --json` (protocol 2), lexical only, mapped to the dashboard's
 * shape. A fact whose card is an adopted full-text artifact (`full_text`) carries
 * only a pointer and a byte count in the packet; its exact bytes come from
 * `truth content` (the runtime's own read, after the same eligibility check). That
 * is a second read on its own snapshot — the two fingerprints cover different
 * files, so they cannot be compared — and text whose length is not the one the
 * search counted is `mine-changed`, never a fact paired with another state's text.
 */
export async function searchWeavedoc(projectRoot: string, rawQuery: string): Promise<WeavedocSearchAnswer> {
  // A leading `--` would read as a flag; dashes carry no search weight.
  const query = rawQuery.replace(/^[-\s]+/, '').trim();
  // The query goes to the runtime as a process argument, which cannot carry a NUL.
  if (query === '' || query.length > MAX_QUERY_LENGTH || query.includes('\0')) {
    return { ok: false, reason: 'invalid-request' };
  }
  const got = packetOf(await runCliJson(projectRoot, ['search', '--json', '--k', String(WEAVEDOC_SEARCH_K), query]), 'search');
  if (!got.ok) return answerOf(got);
  const p = got.p;
  const lanes = rec(p.lanes);
  const counts = rec(p.counts);

  const facts = list(p.facts).map(factOf);
  const related = list(p.related).map((raw) => (rec(raw).not_a_fact === true ? factRefOf(raw) : factOf(raw)));
  const artifacts = new Map<string, number>();
  for (const raw of [...list(p.facts), ...list(p.related)]) {
    const r = rec(raw);
    if (r.not_a_fact !== true && typeof r.full_text === 'object' && r.full_text !== null) {
      artifacts.set(str(r.id), num(rec(r.full_text).bytes));
    }
  }
  if (artifacts.size > 0) {
    const contents = await Promise.all(
      [...artifacts].map(async ([id, bytes]) => [id, await readTruthContent(projectRoot, id, bytes)] as const),
    );
    for (const [id, content] of contents) {
      if (!content.ok) return answerOf(content);
      for (const fact of [...facts, ...related]) if (fact.id === id && isFact(fact)) fact.fullText = content.text;
    }
  }

  return {
    ok: true,
    query: str(p.query),
    authority: str(p.authority),
    lanes: { lexical: str(rec(lanes.lexical).state), semantic: str(rec(lanes.semantic).state) },
    facts,
    related,
    pending: list(p.pending).map(factRefOf),
    blocked: list(p.blocked).map(factRefOf),
    unknownScope: list(p.unknown_scope).map(conflictRefOf),
    conflicts: list(p.conflicts).map(conflictRefOf),
    truncated: {
      pending: p.pending_truncated === true,
      blocked: p.blocked_truncated === true,
      unknownScope: p.unknown_scope_truncated === true,
    },
    counts: {
      cards: num(counts.cards),
      matched: num(counts.matched),
      eligibleMatched: num(counts.eligible_matched),
      pendingMatched: num(counts.pending_matched),
      blockedMatched: num(counts.blocked_matched),
      unknownScopeMatched: num(counts.unknown_scope_matched),
    },
    noneFound: p.none_found === true,
  };
}

/** `weavedoc truth content <tNNN> --json` — the exact bytes of an adopted full-text artifact, `bytes` long. */
async function readTruthContent(projectRoot: string, id: string, bytes: number): Promise<{ ok: true; text: string } | Refused> {
  const got = packetOf(await runCliJson(projectRoot, ['truth', 'content', id, '--json']), 'content');
  if (!got.ok) return { ok: false, reason: got.reason, message: `the full text of ${id} could not be read (${got.message ?? got.reason})` };
  const text = str(got.p.content);
  if (Buffer.byteLength(text, 'utf8') !== bytes) {
    return { ok: false, reason: 'mine-changed', message: `the mine changed between the search and the full text of ${id}` };
  }
  return { ok: true, text };
}

/**
 * `weavedoc truth evidence <tNNN> --json` — what grounds one fact, each entry
 * with its state now. An AUDIT read: a quote here is a source line, never the
 * fact (the claim is).
 */
export async function readWeavedocTruthEvidence(projectRoot: string, truthId: string): Promise<WeavedocTruthEvidenceAnswer> {
  if (!TRUTH_ID_RE.test(truthId)) return { ok: false, reason: 'invalid-request' };
  const got = packetOf(await runCliJson(projectRoot, ['truth', 'evidence', truthId, '--json']), 'evidence');
  if (!got.ok) return answerOf(got);
  const p = got.p;
  const s = rec(p.S);
  return {
    ok: true,
    id: str(p.id),
    claim: str(p.claim),
    grounding: { state: str(s.state), reasons: strList(s.reasons) },
    readable: p.evidence_readable === true,
    entries: list(p.entries).map((raw): WeavedocEvidenceEntry => {
      const e = rec(raw);
      const anchor = e.anchor === null || e.anchor === undefined ? null : strListOrNull(rec(e.anchor).path);
      return {
        id: str(e.id),
        role: str(e.role),
        material: str(e.material),
        location: strOrNull(e.location),
        anchor,
        quote: str(e.quote),
        state: str(e.state),
        reasons: strList(e.reasons),
      };
    }),
  };
}
