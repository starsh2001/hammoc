import { execFile } from 'node:child_process';
import path from 'node:path';
import type {
  WeavedocCorrection,
  WeavedocDisplacement,
  WeavedocEffects,
  WeavedocFragmentEffect,
  WeavedocMaterialFragmentsAnswer,
  WeavedocPropagation,
  WeavedocSearchAnswer,
} from '@hammoc/shared';
import { newestBundledVersionDir } from '../utils/bundledMethodology.js';

/**
 * Reads only Hammoc's BUNDLED WeaveDoc runtime can answer (WeaveDoc 0.11.0).
 *
 * The status parser counts what the files say. Four things it cannot derive
 * without cutting fragments the runtime's way: which `[displaced]` lines still
 * bind their span (or went pending), whether a propagation run is owed, a search
 * over cards and the materials' own lines, and a material's fragments with their
 * current effect. Re-implementing the chunker and the current-effect reader here
 * would be a second reader giving a second answer, so the bundle answers — the
 * GroveSpec dashboard's pattern (`grovespecStatusService` runs its bundled
 * `status --json`).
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
 * check the mine first (`weavedocStatusService.runtimeAccess`) — the runtime
 * honours a configured location outside the project, which the dashboard's own
 * reader refuses.
 */

/** Per-run ceiling — the GroveSpec status reader's. */
const RUN_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 32 * 1024 * 1024;

/** Search packet protocol this reader maps (FORMATS "Search packet — protocol 1"). */
const SEARCH_PROTOCOL = 1;
/** Results per lane the dashboard asks for. */
export const WEAVEDOC_SEARCH_K = 10;
/** A query longer than this is not a search a person typed. */
const MAX_QUERY_LENGTH = 500;
const MATERIAL_ID_RE = /^m[0-9]+$/;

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

/**
 * One CLI run whose stdout is ONE JSON value. Several commands exit 1 while
 * still printing their JSON (effects with a malformed line, a refused search),
 * so the exit code alone decides nothing — what parses is the answer.
 */
async function runCliJson(
  projectRoot: string,
  args: string[],
): Promise<{ ok: true; json: Record<string, unknown> } | { ok: false; message: string; noRuntime?: true }> {
  const bin = await bundledBinDir();
  if (bin === null) return { ok: false, message: 'no bundled WeaveDoc runtime', noRuntime: true };
  const run = await runNode(projectRoot, [path.join(bin, 'weavedoc.mjs'), '--root', projectRoot, ...args]);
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
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const rec = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const lineRange = (v: unknown): [number, number] => {
  const a = Array.isArray(v) ? v : [];
  return [num(a[0]), num(a[1] ?? a[0])];
};

const DISPLACEMENT_STATES = new Set<WeavedocDisplacement['state']>(['in-force', 'pending', 'released', 'rebound']);

/** In-flight status-time runs, one per project and kind: overlapping status reads share them. */
const inFlight = new Map<string, Promise<unknown>>();
function shared<T>(key: string, run: () => Promise<T>): Promise<T> {
  const running = inFlight.get(key);
  if (running) return running as Promise<T>;
  const p = run().finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

/**
 * `weavedoc effects --json`: the displacement lines' state now, and how every
 * `corrects:` resolves. `readable: false` (verify.md not readable as its section
 * contract) is an unknown, not an empty list.
 */
export function readWeavedocEffects(
  projectRoot: string,
): Promise<{ ok: true; effects: WeavedocEffects } | { ok: false; message: string }> {
  return shared(`effects\0${path.resolve(projectRoot)}`, async () => {
    const res = await runCliJson(projectRoot, ['effects', '--json']);
    if (!res.ok) return { ok: false as const, message: res.message };
    const j = res.json;
    if (j.command !== 'effects') return { ok: false as const, message: 'effects answered another command' };
    if (j.readable !== true) {
      // 0.11.0 (ISSUE-12): an existing verify.md is read whole only with an
      // Adjudications section, an undamaged scan and no ruling line outside it.
      const outside = (Array.isArray(j.outside_section) ? j.outside_section : []).filter((n): n is number => typeof n === 'number');
      return {
        ok: false as const,
        message:
          outside.length > 0
            ? `truths/verify.md holds [displaced]/[released] line(s) outside every ## Adjudications section (line ${outside.join(', ')})`
            : 'truths/verify.md cannot be read whole (unreadable, no ## Adjudications section, an unterminated frontmatter, comment or fence, or a broken section contract)',
      };
    }
    const displaced: WeavedocDisplacement[] = [];
    for (const raw of Array.isArray(j.displaced) ? j.displaced : []) {
      const d = rec(raw);
      const state = str(d.state) as WeavedocDisplacement['state'];
      if (!DISPLACEMENT_STATES.has(state)) continue;
      displaced.push({
        key: str(d.key),
        state,
        material: str(d.material),
        sides: str(d.sides),
        date: str(d.date),
        ...(typeof d.reason === 'string' && { reason: d.reason }),
        ...(typeof d.by === 'string' && { by: d.by }),
      });
    }
    const corrections: WeavedocCorrection[] = [];
    for (const raw of Array.isArray(j.corrections) ? j.corrections : []) {
      const c = rec(raw);
      corrections.push({
        target: str(c.target),
        by: str(c.by),
        section: str(c.section),
        scope: c.scope === 'section' ? 'section' : 'needs-check',
      });
    }
    const malformedLines = (Array.isArray(j.malformed) ? j.malformed : []).filter(
      (n): n is number => typeof n === 'number',
    );
    return { ok: true as const, effects: { state: 'ok', displaced, corrections, malformedLines } };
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
    const documents = (Array.isArray(j.marked) ? j.marked : []).map((raw) => {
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

function mapEffect(raw: unknown, camel: boolean): WeavedocFragmentEffect {
  const e = rec(raw);
  return {
    mayAnswer: (camel ? e.mayAnswer : e.may_answer) === true,
    labels: strList(e.labels),
    displaced: (Array.isArray(e.displaced) ? e.displaced : []).map((x) => {
      const d = rec(x);
      return { key: str(d.key), text: str(d.text), by: strOrNull(d.by), said: str(d.said) };
    }),
    correctedBy: strList(camel ? e.correctedBy : e.corrected_by),
    needsCheck: (camel ? e.needsCheck : e.needs_check) === true,
  };
}

/** `weavedoc search --json` (protocol 1), lexical only, mapped to the dashboard's shape. */
export async function searchWeavedoc(projectRoot: string, rawQuery: string): Promise<WeavedocSearchAnswer> {
  // A leading `--` would read as a flag; dashes carry no search weight.
  const query = rawQuery.replace(/^[-\s]+/, '').trim();
  // The query goes to the runtime as a process argument, which cannot carry a NUL.
  if (query === '' || query.length > MAX_QUERY_LENGTH || query.includes('\0')) {
    return { ok: false, reason: 'invalid-request' };
  }
  const res = await runCliJson(projectRoot, ['search', '--json', '--k', String(WEAVEDOC_SEARCH_K), query]);
  if (!res.ok) return { ok: false, reason: res.noRuntime ? 'no-runtime' : 'failed', message: res.message };
  const p = res.json;
  if (p.protocol !== SEARCH_PROTOCOL) {
    return { ok: false, reason: 'failed', message: `search answered protocol '${String(p.protocol)}', expected ${SEARCH_PROTOCOL}` };
  }
  if (p.ok !== true) {
    if (p.error === 'mine-changed') return { ok: false, reason: 'mine-changed' };
    if (p.error === 'conflicts-unreadable') return { ok: false, reason: 'conflicts-unreadable', message: str(p.message) };
    return { ok: false, reason: 'failed', message: str(p.message) || str(p.error) };
  }
  const lanes = rec(p.lanes);
  const corpus = rec(p.corpus);
  const effects = rec(p.effects);
  const lineList = (v: unknown): number[] => (Array.isArray(v) ? v.filter((n): n is number => typeof n === 'number') : []);
  return {
    ok: true,
    query: str(p.query),
    lanes: { lexical: str(rec(lanes.lexical).state), semantic: str(rec(lanes.semantic).state) },
    corpus: {
      materials: num(corpus.materials),
      fragments: num(corpus.fragments),
      cards: num(corpus.cards),
      withheldRetractedFragments: num(corpus.withheld_retracted_fragments),
    },
    truths: (Array.isArray(p.truths) ? p.truths : []).map((raw) => {
      const t = rec(raw);
      return {
        id: str(t.id),
        claim: str(t.claim),
        source: str(t.source),
        location: str(t.location),
        tags: strList(t.tags),
        labels: str(t.labels),
        verification: str(t.verification),
        body: str(t.body),
        conflicts: strList(t.conflicts),
        adjudications: strList(t.adjudications),
        linked: rec(t.lanes).linked === true,
        recordWith: rec(t.lanes).via === 'record' ? strOrNull(rec(t.lanes).with) : null,
      };
    }),
    fragments: (Array.isArray(p.fragments) ? p.fragments : []).map((raw) => {
      const f = rec(raw);
      const address = rec(f.address);
      const material = rec(f.material);
      const context = rec(f.context);
      return {
        cite: str(f.cite),
        path: strList(context.path),
        kind: str(f.kind),
        lines: lineRange(address.lines),
        quote: str(f.quote),
        tableHeader: strOrNull(context.table_header),
        machineProposed: f.machine_proposed === true,
        effect: mapEffect(f.effect, false),
        cards: strList(f.cards),
        material: {
          id: str(material.id),
          title: str(material.title),
          origin: str(material.origin),
          status: str(material.status),
          stage: str(material.stage),
          dated: str(material.dated),
          answerBasis: material.answer_basis === 'fragments' ? 'fragments' : 'truths',
          conversion: str(material.conversion),
        },
        labels: strList(f.labels),
        conflicts: strList(f.conflicts),
        sameTextElsewhere: (Array.isArray(f.same_text_elsewhere) ? f.same_text_elsewhere : []).map((x) => str(rec(x).cite)),
        notes: (Array.isArray(context.notes) ? context.notes : []).map((x) => {
          const n = rec(x);
          return { kind: str(n.kind), text: str(n.text) };
        }),
      };
    }),
    conflicts: (Array.isArray(p.conflicts) ? p.conflicts : []).map((raw) => {
      const c = rec(raw);
      return {
        id: str(c.id),
        candidates: (Array.isArray(c.candidates) ? c.candidates : []).map((x) => {
          const k = rec(x);
          return { claim: str(k.claim), source: str(k.source), location: strOrNull(k.location), quote: strOrNull(k.quote) };
        }),
      };
    }),
    pendingDisplacements: (Array.isArray(p.pending_displacements) ? p.pending_displacements : []).map((raw) => {
      const d = rec(raw);
      return { key: str(d.key), material: str(d.material), reason: str(d.reason) };
    }),
    // Only an explicit `known: true` is known: a packet without the object says nothing about the rulings.
    effects: {
      known: effects.known === true,
      malformedLines: lineList(effects.malformed),
      outsideSection: lineList(effects.outside_section),
    },
    noneFound: p.none_found === true,
  };
}

/**
 * One material's fragments as the runtime cuts them NOW, each with its current
 * effect and the cards of that material whose verbatim body it holds.
 *
 * No CLI command lists a whole material's fragments, so a short driver imports
 * the bundle's own modules — the version gate every command passes first
 * (`mine.mjs` `versionGate`), the chunker (`fragments.mjs`) and the one
 * current-effect reader (`current-effect.mjs`), the functions `weavedoc search`
 * itself calls — in a child process. Its imports are internal module names, not
 * a protocol: a bundle swap checks them (methodology-bundle-update.md §5 vi).
 * The card match is search's own rule (same material, whitespace-folded
 * containment either way).
 */
const MATERIAL_DRIVER = `
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
const [binDir, root, mid] = process.argv.slice(1);
const lib = (f) => import(pathToFileURL(join(binDir, 'lib', f)).href);
const { openMine, truthFiles, versionGate } = await lib('mine.mjs');
const { materialFragments, displayAddress } = await lib('fragments.mjs');
const { loadEffects, fragmentStatus, effectsKnown } = await lib('current-effect.mjs');
const { canonId, isFence, splitLines, wsnorm } = await lib('core.mjs');
const { fmParse } = await lib('read.mjs');
const m = openMine(binDir, root);
// The gate every mine-reading command passes first (version, schema ledger names): what the CLI
// refuses, this driver refuses too — before anything of the mine is read.
const refusal = [];
if (versionGate(m, (line) => refusal.push(line)) !== 0) { console.log(JSON.stringify({ ok: false, message: refusal[0] ?? 'the version gate refused' })); process.exit(0); }
const mat = materialFragments(m, mid);
if (mat === null) { console.log(JSON.stringify({ ok: false, message: 'converted.md cannot be read' })); process.exit(0); }
const cache = new Map([[mid, mat]]);
const eff = loadEffects(m, { materials: (x) => { if (!cache.has(x)) cache.set(x, materialFragments(m, x)); return cache.get(x); } });
const bodyOf = (text) => { const ls = splitLines(text); if (!isFence(ls[0] ?? '')) return ls.join('\\n').trim(); let i = 1; while (i < ls.length && !isFence(ls[i])) i++; return ls.slice(i + 1).join('\\n').trim(); };
const cards = [];
for (const f of truthFiles(m)) {
  let text; try { text = readFileSync(f, 'utf8'); } catch { continue; }
  const fm = fmParse(text); const src = fm.get('source') ?? '';
  if ((canonId(src) ?? src) !== mid) continue;
  cards.push({ id: f.slice(f.lastIndexOf('/') + 1).replace(/\\.md$/, ''), w: wsnorm(bodyOf(text)) });
}
const fragments = mat.fragments.map((f) => {
  const st = fragmentStatus(m, eff, f); const w = wsnorm(f.quote);
  return { cite: displayAddress(f), path: f.path.filter(Boolean), kind: f.kind, lines: f.lines, quote: f.quote, tableHeader: f.ctx, evidence: f.evidence, machineProposed: f.machineProposed,
    effect: { mayAnswer: st.eligible, labels: st.labels, displaced: st.displaced, correctedBy: st.correctedBy, needsCheck: st.needsCheck },
    cards: cards.filter((c) => c.w !== '' && (w.includes(c.w) || c.w.includes(w))).map((c) => c.id) };
});
console.log(JSON.stringify({ ok: true, material: mid, rev: mat.rev, effectsKnown: effectsKnown(eff), fragments,
  pending: eff.pending.filter((d) => d.material === mid).map((d) => ({ key: d.key, reason: d.reason })),
  corrections: (eff.corrections.get(mid) ?? []).map((c) => ({ by: c.by, section: c.section, scope: c.scope })) }));
`;

export async function readWeavedocMaterialFragments(
  projectRoot: string,
  materialId: string,
): Promise<WeavedocMaterialFragmentsAnswer> {
  if (!MATERIAL_ID_RE.test(materialId)) return { ok: false, reason: 'invalid-request' };
  const bin = await bundledBinDir();
  if (bin === null) return { ok: false, reason: 'no-runtime' };
  const run = await runNode(projectRoot, ['--input-type=module', '-e', MATERIAL_DRIVER, bin, projectRoot, materialId]);
  let j: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(run.stdout.trim()) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) j = parsed as Record<string, unknown>;
  } catch {
    j = null;
  }
  if (j === null || run.timedOut) return { ok: false, reason: 'failed', message: failureOf(run) };
  if (j.ok !== true) return { ok: false, reason: 'failed', message: str(j.message) };
  return {
    ok: true,
    material: str(j.material),
    rev: str(j.rev),
    effectsKnown: j.effectsKnown === true,
    fragments: (Array.isArray(j.fragments) ? j.fragments : []).map((raw) => {
      const f = rec(raw);
      return {
        cite: str(f.cite),
        path: strList(f.path),
        kind: str(f.kind),
        lines: lineRange(f.lines),
        quote: str(f.quote),
        tableHeader: strOrNull(f.tableHeader),
        evidence: f.evidence !== false,
        machineProposed: f.machineProposed === true,
        effect: mapEffect(f.effect, true),
        cards: strList(f.cards),
      };
    }),
    pending: (Array.isArray(j.pending) ? j.pending : []).map((raw) => {
      const d = rec(raw);
      return { key: str(d.key), reason: str(d.reason) };
    }),
    corrections: (Array.isArray(j.corrections) ? j.corrections : []).map((raw) => {
      const c = rec(raw);
      return { by: str(c.by), section: str(c.section), scope: c.scope === 'section' ? 'section' : 'needs-check' };
    }),
  };
}
