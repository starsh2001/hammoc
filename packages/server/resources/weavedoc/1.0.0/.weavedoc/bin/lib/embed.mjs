// Optional semantic lane: ONE external embedding command, a content-addressed vector cache, and an
// exact cosine scan (RAG mine plan §7). No SDK, no provider layer, no index: at this scale a scan of
// cached vectors is the whole job, and a DB is a later measurement's decision.
//
// Configuration lives OUTSIDE .weavedoc/config.yaml — config.yaml is inside every document's
// contextDigest, and changing an embedding model must never stale a reviewed final. Read from
// WEAVEDOC_RETRIEVAL_CONFIG (a path) or <mine root>/.weavedoc-retrieval.json:
//   { "embed": { "command": ["prog", "arg", …], "model": "<id>", "revision": "<rev>", "dim": 384,
//                "normalized": true, "query_prefix": "query: ", "passage_prefix": "passage: ",
//                "timeout_ms": 600000 } }
// No secret belongs in it: the command is a program and its arguments, run without a shell; a key
// the program needs is the program's own business (its environment), never written here.
// WEAVEDOC_RETRIEVAL=off switches the lane off for one call. Nothing here sends anything anywhere by
// itself: what the configured program does with its stdin is the configuration the user chose.
//
// The command contract: stdin one JSON line per input {"id","text"} (prefix already applied);
// stdout one JSON line per input, IN ORDER, {"id","model","revision","dim","vector"}. Anything else
// — fewer lines, another model or revision, a short vector, a non-finite number, a non-unit vector
// when normalized is declared, a non-zero exit — fails the WHOLE batch and nothing is cached.
//
// Cache: <root>/.weavedoc-cache/emb/<modelKey>/<k0k1>/<key>.json, key = sha256(modelKey · input
// version · the exact input text). The input carries the heading path and table header with the
// quote, so the same quote under a renamed heading is embedded again; two materials holding the
// same text share one vector while every source keeps its own address. Each file is written to a
// temp name and renamed, carries its own key, and is ignored (counted as missing) when it does not
// parse, names another key, or has the wrong length. The directory is self-ignoring for Git (a
// `.gitignore` of `*` inside it) and can be deleted at any time.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from './mine.mjs'

export const INPUT_VERSION = 'in-1'
const sha = s => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex')

export function retrievalConfig (m, env = process.env) {
  if ((env.WEAVEDOC_RETRIEVAL ?? '') === 'off') return { embed: null, source: 'off', error: null }
  const file = (env.WEAVEDOC_RETRIEVAL_CONFIG ?? '') !== '' ? env.WEAVEDOC_RETRIEVAL_CONFIG : join(m.root, '.weavedoc-retrieval.json')
  if (!existsSync(file)) return { embed: null, source: null, error: null }
  let j
  try { j = JSON.parse(readFileSync(file, 'utf8')) } catch (e) { return { embed: null, source: file, error: `cannot parse ${file} (${e.message})` } }
  const e = j?.embed
  if (e === undefined || e === null) return { embed: null, source: file, error: null }
  const bad = []
  if (!Array.isArray(e.command) || e.command.length === 0 || !e.command.every(x => typeof x === 'string' && x !== '')) bad.push('command must be a non-empty array of strings (program, then arguments — no shell)')
  for (const k of ['model', 'revision']) if (typeof e[k] !== 'string' || e[k] === '') bad.push(`${k} must be a non-empty string`)
  if (!Number.isInteger(e.dim) || e.dim < 1) bad.push('dim must be a positive integer')
  for (const k of ['query_prefix', 'passage_prefix']) if (e[k] !== undefined && typeof e[k] !== 'string') bad.push(`${k} must be a string`)
  if (e.resident !== undefined && typeof e.resident !== 'boolean') bad.push('resident must be true or false')
  if (e.idle_minutes !== undefined && !(typeof e.idle_minutes === 'number' && e.idle_minutes > 0)) bad.push('idle_minutes must be a positive number')
  if (bad.length) return { embed: null, source: file, error: bad.join('; ') }
  // resident / idle_minutes choose HOW the command is run, never what it returns, so they stay out of
  // the model key: turning the helper on or off never re-embeds anything.
  const embed = { command: e.command, model: e.model, revision: e.revision, dim: e.dim, normalized: e.normalized !== false, query_prefix: e.query_prefix ?? '', passage_prefix: e.passage_prefix ?? '', timeout_ms: Number.isInteger(e.timeout_ms) ? e.timeout_ms : 600000, resident: e.resident === true, idle_minutes: e.idle_minutes ?? 15 }
  embed.modelKey = sha([embed.model, embed.revision, embed.dim, embed.normalized, embed.query_prefix, embed.passage_prefix].join('\u0000')).slice(0, 12)
  return { embed, source: file, error: null }
}

export const cacheDir = (m, embed) => join(m.root, '.weavedoc-cache', 'emb', embed.modelKey)
export const unitKey = (embed, input) => sha(`${embed.modelKey}\u0000${INPUT_VERSION}\u0000${input}`)
const keyPath = (m, embed, key) => join(cacheDir(m, embed), key.slice(0, 2), `${key}.json`)

// Run the command on [{id, text}] (text WITHOUT prefix; `kind` picks the prefix). Returns
// { ok, vectors: Map id→Float64Array, helper } or { ok:false, error, helper }.
// With `m` and `"resident": true` the request goes to the resident helper (helperEmbed), started on
// first use; any failure there falls back to the one-shot run, so the helper can make a search faster
// and never make one fail. `helper` says which path answered.
export function runEmbed (embed, items, kind, m = null) {
  const prefix = kind === 'query' ? embed.query_prefix : embed.passage_prefix
  const prefixed = items.map(it => ({ id: it.id, text: prefix + it.text }))
  let helper = embed.resident ? 'not used' : 'off'
  if (m && embed.resident) {
    const h = helperEmbed(m, embed, prefixed)
    if (h.out !== undefined) { const p = parseVectors(embed, items, h.out); p.helper = h.started ? 'started' : 'resident'; return p }
    helper = `one-shot (${h.fallback})`
  }
  const input = prefixed.map(it => JSON.stringify(it)).join('\n') + '\n'
  const r = spawnSync(embed.command[0], embed.command.slice(1), { input, encoding: 'utf8', maxBuffer: 1 << 30, timeout: embed.timeout_ms, windowsHide: true })
  if (r.error) return { ok: false, helper, error: `the embedding command did not run (${r.error.code ?? r.error.message})` }
  if (r.status !== 0) return { ok: false, helper, error: `the embedding command exited ${r.status}${r.stderr ? `: ${r.stderr.trim().split('\n').slice(-1)[0].slice(0, 200)}` : ''}` }
  const p = parseVectors(embed, items, r.stdout ?? ''); p.helper = helper
  return p
}

// ---- the resident helper (0.12.4) ---------------------------------------------------------------------
// Started only when .weavedoc-retrieval.json says "resident": true — written by init after the user
// was told what it is (a background process holding the model, its memory, its idle exit, how to stop
// it) and agreed. One helper per mine and model: its descriptor is <cache>/helper.json, written by the
// helper when it is ready ({"protocol":1,"pid","port","token","model","revision","dim",…}); whoever
// started it — this runtime or a host like Hammoc — the runtime only reads the descriptor. It exits by
// itself after idle_minutes without a request; `weavedoc embed status|stop` show and end it.
const CLIENT = fileURLToPath(new URL('../embed/client.mjs', import.meta.url))
const LAUNCHER = fileURLToPath(new URL('../embed/launch.mjs', import.meta.url))
export const helperPath = (m, embed) => join(cacheDir(m, embed), 'helper.json')
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
export const pidAlive = pid => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
export function callHelper (desc, op, items = null, timeout = 120000) {
  const r = spawnSync(process.execPath, [CLIENT, desc, op], { input: items ? JSON.stringify(items) : '', encoding: 'utf8', maxBuffer: 1 << 30, timeout, windowsHide: true })
  return { rc: r.error ? 3 : r.status, out: r.stdout ?? '' }
}
export function readHelper (m, embed) {
  try { const d = JSON.parse(readFileSync(helperPath(m, embed), 'utf8')); return d?.protocol === 1 && Number.isInteger(d.pid) ? d : null } catch { return null }
}
function startHelper (m, embed) {
  const desc = helperPath(m, embed); const lock = `${desc}.lock`
  mkdirSync(cacheDir(m, embed), { recursive: true })
  const ign = join(m.root, '.weavedoc-cache', '.gitignore')
  if (!existsSync(ign)) writeFileSync(ign, '*\n')
  let pid = null; let mine = false
  for (let tries = 0; tries < 2 && !mine; tries++) {
    try { writeFileSync(lock, String(process.pid), { flag: 'wx' }); mine = true } catch {
      // another search is starting it: wait for its descriptor; a lock older than 2 minutes is stale
      try { if (Date.now() - statSync(lock).mtimeMs > 120000) { unlinkSync(lock); continue } } catch { continue }
      break
    }
  }
  if (mine) {
    // through the launcher (embed/launch.mjs): it is the helper's parent for the first second, so a
    // command that exits at once is reported at once and never left an unreaped child of this process
    const r = spawnSync(process.execPath, [LAUNCHER, embed.command[0], ...embed.command.slice(1), '--serve', '--descriptor', desc, '--idle', String(embed.idle_minutes)], { encoding: 'utf8', windowsHide: true, timeout: 30000 })
    if (r.status !== 0) { try { unlinkSync(lock) } catch {} ; return { ok: false, error: r.status === 3 ? 'the embedding command does not stay resident (--serve)' : 'the embedding command could not be started' } }
    pid = Number(r.stdout.trim())
  }
  const deadline = Date.now() + 90000
  while (Date.now() < deadline && !existsSync(desc)) {
    if (pid && !pidAlive(pid)) break   // it died while loading the model
    sleep(100)
  }
  if (mine) try { unlinkSync(lock) } catch {}
  return existsSync(desc) ? { ok: true } : { ok: false, error: pid && !pidAlive(pid) ? 'the helper exited before it was ready' : 'the helper did not come up within 90 s' }
}
function helperEmbed (m, embed, items) {
  const desc = helperPath(m, embed)
  let started = false
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!existsSync(desc)) { const s = startHelper(m, embed); if (!s.ok) return { fallback: s.error }; started = true }
    const d = readHelper(m, embed)
    if (d && (d.model !== embed.model || d.revision !== embed.revision || d.dim !== embed.dim)) return { fallback: `the running helper serves ${d.model}@${d.revision}, configured ${embed.model}@${embed.revision}` }
    const r = callHelper(desc, 'embed', items, embed.timeout_ms)
    if (r.rc === 0) return { out: r.out, started }
    // unreachable, unreadable or refusing: a descriptor whose process is gone is stale — remove it and
    // start once more; a live process that does not answer is left alone (the one-shot run answers)
    if (d === null || !pidAlive(d.pid) || r.rc === 5) { try { unlinkSync(desc) } catch {} ; continue }
    return { fallback: `the helper (pid ${d.pid}) did not answer (client exit ${r.rc})` }
  }
  return { fallback: 'the helper could not be reached after a restart' }
}

function parseVectors (embed, items, stdout) {
  const lines = stdout.split('\n').filter(l => l.trim() !== '')
  if (lines.length !== items.length) return { ok: false, error: `the embedding command returned ${lines.length} vector(s) for ${items.length} input(s) — a short or long answer is never cached` }
  const out = new Map()
  for (let i = 0; i < lines.length; i++) {
    let o
    try { o = JSON.parse(lines[i]) } catch { return { ok: false, error: `output line ${i + 1} is not JSON (truncated?)` } }
    if (o?.id !== items[i].id) return { ok: false, error: `output line ${i + 1} answers ${JSON.stringify(o?.id)}, expected ${JSON.stringify(items[i].id)} — outputs must come in input order` }
    if (o.model !== embed.model || o.revision !== embed.revision) return { ok: false, error: `output line ${i + 1} is from ${o.model}@${o.revision}, configured ${embed.model}@${embed.revision}` }
    if (o.dim !== embed.dim || !Array.isArray(o.vector) || o.vector.length !== embed.dim) return { ok: false, error: `output line ${i + 1} is not a ${embed.dim}-dimensional vector` }
    if (!o.vector.every(x => typeof x === 'number' && Number.isFinite(x))) return { ok: false, error: `output line ${i + 1} holds a non-finite number` }
    const v = Float64Array.from(o.vector)
    const n = norm(v)
    if (n === 0) return { ok: false, error: `output line ${i + 1} is a zero vector — it has no direction to compare` }
    if (embed.normalized && Math.abs(n - 1) > 1e-3) return { ok: false, error: `output line ${i + 1} is not unit-length though normalized is declared` }
    out.set(items[i].id, v)
  }
  return { ok: true, vectors: out }
}

// The pack: every vector `search --prepare` last saw, in one binary file (Float64, key order in the
// index), so a search reads one file instead of one per card (0.12.4: 3,167 small reads were most of a
// semantic search's own time). A key the pack lacks falls back to its own file; a pack whose index
// does not match its bytes, model, revision or dimension is ignored — never trusted in part.
const packPaths = (m, embed) => ({ idx: join(cacheDir(m, embed), 'pack.json'), bin: join(cacheDir(m, embed), 'pack.bin') })
const packs = new Map()
function loadPack (m, embed) {
  const { idx, bin } = packPaths(m, embed)
  if (packs.has(idx)) return packs.get(idx)
  let pack = null
  try {
    const ix = JSON.parse(readFileSync(idx, 'utf8'))
    const buf = readFileSync(bin)
    if (ix.model === embed.model && ix.revision === embed.revision && ix.dim === embed.dim && Array.isArray(ix.keys) && buf.length === ix.keys.length * embed.dim * 8) {
      const all = new Float64Array(buf.buffer, buf.byteOffset, buf.length / 8)
      pack = new Map(ix.keys.map((k, i) => [k, all.subarray(i * embed.dim, (i + 1) * embed.dim)]))
    }
  } catch { pack = null }
  packs.set(idx, pack)
  return pack
}
function writePack (m, embed, keys) {
  const { idx, bin } = packPaths(m, embed)
  const vs = []; const ok = []
  for (const k of keys) { const c = readCachedFile(m, embed, k); if (c.state === 'ok') { ok.push(k); vs.push(c.vector) } }
  const all = new Float64Array(ok.length * embed.dim)
  vs.forEach((v, i) => all.set(v, i * embed.dim))
  mkdirSync(cacheDir(m, embed), { recursive: true })
  const tag = `${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  writeFileSync(`${bin}.${tag}`, Buffer.from(all.buffer)); renameSync(`${bin}.${tag}`, bin)
  writeFileSync(`${idx}.${tag}`, JSON.stringify({ model: embed.model, revision: embed.revision, dim: embed.dim, keys: ok })); renameSync(`${idx}.${tag}`, idx)
  packs.delete(idx)
  return ok.length
}

export function readCached (m, embed, key) {
  const v = loadPack(m, embed)?.get(key)
  return v ? { state: 'ok', vector: v } : readCachedFile(m, embed, key)
}
function readCachedFile (m, embed, key) {
  const p = keyPath(m, embed, key)
  if (!existsSync(p)) return { state: 'missing' }
  try {
    const o = JSON.parse(readFileSync(p, 'utf8'))
    if (o.k !== key || o.model !== embed.model || o.revision !== embed.revision || !Array.isArray(o.v) || o.v.length !== embed.dim) return { state: 'corrupt' }
    // The same qualification runEmbed demands of a fresh vector (review R9): finite numbers, a
    // non-zero length, unit length when normalized is declared. Anything else counts as corrupt.
    if (!o.v.every(x => typeof x === 'number' && Number.isFinite(x))) return { state: 'corrupt' }
    const n = norm(o.v)
    if (n === 0 || (embed.normalized && Math.abs(n - 1) > 1e-3)) return { state: 'corrupt' }
    return { state: 'ok', vector: Float64Array.from(o.v) }
  } catch { return { state: 'corrupt' } }
}

function writeCached (m, embed, key, vector) {
  const p = keyPath(m, embed, key)
  const dir = p.slice(0, p.lastIndexOf('/'))
  mkdirSync(dir, { recursive: true })
  const ign = join(m.root, '.weavedoc-cache', '.gitignore')
  if (!existsSync(ign)) writeFileSync(ign, '*\n')
  const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  writeFileSync(tmp, JSON.stringify({ k: key, model: embed.model, revision: embed.revision, v: Array.from(vector) }))
  renameSync(tmp, p)
}

// Embed every unit whose vector is not cached. units: [{ input }]. Batches of 256; a failed batch
// stops the run (earlier batches stay cached — each is complete on its own).
export function prepare (m, embed, units, batch = 256) {
  const t0 = Date.now()
  const todo = new Map(); const seen = new Set(); let reused = 0; let corrupt = 0
  for (const u of units) {
    const key = unitKey(embed, u.input)
    if (seen.has(key)) continue
    seen.add(key)
    const c = readCached(m, embed, key)
    if (c.state === 'ok') { reused++; continue }
    if (c.state === 'corrupt') corrupt++
    todo.set(key, u.input)
  }
  const keys = [...todo.keys()]
  let embedded = 0
  for (let s = 0; s < keys.length; s += batch) {
    const part = keys.slice(s, s + batch)
    const r = runEmbed(embed, part.map(k => ({ id: k.slice(0, 24), text: todo.get(k) })), 'passage', m)
    if (!r.ok) return { ok: false, error: r.error, embedded, reused, corrupt, remaining: keys.length - s, ms: Date.now() - t0 }
    for (const k of part) writeCached(m, embed, k, r.vectors.get(k.slice(0, 24)))
    embedded += part.length
  }
  const packed = writePack(m, embed, [...seen])
  return { ok: true, embedded, reused, corrupt, unique: seen.size, units: units.length, packed, ms: Date.now() - t0 }
}

// The real cosine, whatever the vectors' lengths (normalized:false is allowed, review R8); a zero
// vector has no direction, so no cosine — null, never 0 or NaN.
const norm = v => { let n = 0; for (const x of v) n += x * x; return Math.sqrt(n) }
export const cosine = (a, b) => {
  let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]
  const d = norm(a) * norm(b)
  return d === 0 ? null : s / d
}
