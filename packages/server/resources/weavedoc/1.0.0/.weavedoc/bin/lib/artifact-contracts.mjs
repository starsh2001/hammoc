// Artifact version negotiation, and the two bridge pins a below-floor mine is refused toward —
// as an EXECUTABLE SPEC, not as production code. No production module imports this file (measured,
// 0.6.19 — a cold review caught the previous header claiming the version gate "resolves through
// here"): the live gates in mine.mjs and cmd-validate carry their own per-surface strings, and the
// property driver is this module's only executor. What keeps the two spellings honest is doccheck's
// bridge-pin sync check: the pin values below must appear verbatim in every surface on ITS ROSTER
// (each owner with the token set it actually carries — the roster, not this sentence, is the
// census), so editing a constant here without moving the surfaces — or a surface without this
// spec — goes red.
// The other half of the old module, the Phase-1 role-contract apparatus, retired in 0.6.18; the
// note below records what left and why.

// The runtime's own supported range — deliberately NOT `schema.version` from the mine's schema.
// Conflating "what this runtime can read" with "what this mine declares" is how a mine's own file
// gets to certify itself; the plan names them as two values and this is where they stay apart.
// 0.12.0 (current-truth plan §6–§7, P4 gate): the runtime reads and writes schema 4 only. A v3 mine is
// below the floor and is refused toward THIS runtime's own `migrate v4` (no bridge: the pinned
// bridges below stop at v3) — the property driver pins the set.
export const ARTIFACT_FLOOR = 4
export const ARTIFACT_MAX = 4
export const SUPPORTED_ARTIFACT_VERSIONS = [4]

// The one v1 runtime a below-floor mine is sent to. Pinned as a commit, not a moving branch: a
// bridge whose bytes drift is not a bridge.
export const V1_BRIDGE = { tag: 'v0.5.21', commit: 'a1c3687' }
// The v2→v3 migrator retired in 0.6.15, the same way the v1 path did before it: pinned to the last
// bundle that carried it. Two bridges, one pattern — a mine below the floor is refused toward a
// checkout, never toward a command this runtime no longer has.
export const V2_BRIDGE = { tag: 'v0.6.14', commit: 'ccdd8f8' }
// Both commits are the PUBLIC repository's (github.com/starsh2001/weavedoc), where users check them
// out. Since the repository split (2026-10-08) its history is one snapshot commit per release,
// built from the private development history, so one release has a different hash on each side.
// The development hashes (0257167, 924e97e) were the pins through 0.7.8 and a public clone has
// neither. Pin what the user can fetch.

// (The Phase-1 role-contract apparatus — CONTRACT_FILE/ADAPTER tables, contractFileFor, the role
// assembly, loadArtifactContracts — retired in 0.6.18 together with `.weavedoc/schemas/v3`, the
// frozen draft it loaded. Phase 2 never arrived, its only executor was its own property test, and
// the draft had drifted four axes behind the live schema — a bundled file declaring a retired
// model as "the contract" is the cite-a-file-to-prove-a-wrong-rule hazard. Same judgment as the
// migrator: no constituency, pinned in git, deleted from the live tree. What this file KEEPS is
// the negotiation spec and the two bridge pins above — the rules the production gates hand-carry,
// stated once in executable form.)

// a CANONICAL integer (Codex P4 review R1): digits, no sign, no leading zero — the production gates'
// reading; `03` is not a spelling of 3 here, because the migrator and the hook gate read the bytes
const isInt = s => typeof s === 'string' && /^(0|[1-9][0-9]*)$/.test(s)

// Version negotiation is TOTAL in both directions and picks no winner. project.md and config.yaml
// are two records of one fact; when they disagree neither is authority, because a runtime that
// silently prefers one has just chosen the mine's format for the user.
export function resolveArtifactVersion (projectVersion, configVersion) {
  const p = projectVersion ?? ''
  const c = configVersion ?? ''
  const fail = (reason, detail) => ({ ok: false, code: 'VERSION-MISMATCH', reason, detail, version: null })
  if (p === '' || c === '') {
    return fail('missing', `project.md version '${p}', config.yaml version '${c}' — both are required`)
  }
  if (!isInt(p) || !isInt(c)) {
    return fail('not-integer', `project.md version '${p}', config.yaml version '${c}' — the negotiation handle is an integer`)
  }
  if (p !== c) {
    return fail('disagree', `project.md version ${p} and config.yaml version ${c} disagree — two records of one fact must agree`)
  }
  const v = Number(p)
  if (v < ARTIFACT_FLOOR) {
    // Below the floor is NOT the same event as above the ceiling, and merging them would tell a v1
    // user to upgrade the runtime when what they need is to migrate the mine. The two hops below
    // the floor are themselves different events: a v2 mine takes the pinned v2→v3 bridge, a v1
    // mine takes the older bridge runtime to v2 first.
    // v3 is one hop below, and the hop is this runtime's own command — never a bridge checkout.
    const detail = v === 3
      ? `this mine declares artifact version 3; this runtime reads only ${ARTIFACT_MAX}. Move it with this runtime's 'migrate v4' (--check, then --apply; --rollback restores the v3 bytes)`
      : v === 2
        ? `this mine declares artifact version 2; this runtime reads only ${ARTIFACT_MAX}. Migrate with the pinned bridge runtime ${V2_BRIDGE.tag} (${V2_BRIDGE.commit}) — the last bundle carrying the v2→v3 migrator — then with this runtime's 'migrate v4'`
        : `this mine declares artifact version ${v}; this runtime reads only ${ARTIFACT_MAX}. Migrate it to 2 first with the pinned bridge runtime ${V1_BRIDGE.tag} (${V1_BRIDGE.commit}), then to 3 with ${V2_BRIDGE.tag} (${V2_BRIDGE.commit}), then with this runtime's 'migrate v4'`
    return { ok: false, code: 'VERSION-BELOW-FLOOR', reason: 'below-floor', detail, version: null }
  }
  if (v > ARTIFACT_MAX) {
    return fail('future', `this mine declares artifact version ${v}, newer than this runtime supports (<=${ARTIFACT_MAX}) — upgrade the runtime bundle rather than guessing at a future format`)
  }
  return { ok: true, code: null, reason: null, detail: null, version: v }
}

