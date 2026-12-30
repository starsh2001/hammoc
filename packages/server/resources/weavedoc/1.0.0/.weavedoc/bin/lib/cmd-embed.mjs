// `weavedoc embed status|stop` — the semantic lane's embedding command and its resident helper
// (0.12.4), made visible and stoppable. The helper runs only when .weavedoc-retrieval.json says
// "resident": true (written by init after the user agreed); `status` shows the same one line.
import { existsSync, unlinkSync } from 'node:fs'
import { callHelper, helperPath, pidAlive, readHelper, retrievalConfig } from './embed.mjs'

const USAGE = 'usage: weavedoc embed status [--json] | embed stop'

// One line (and its data) saying what the semantic lane uses now. Never starts anything.
export function embedState (m) {
  const cfg = retrievalConfig(m)
  if (cfg.error) return { lane: 'misconfigured', line: `semantic search: retrieval config error — ${cfg.error}` }
  if (!cfg.embed) return { lane: cfg.source === 'off' ? 'off (WEAVEDOC_RETRIEVAL=off)' : 'off', line: `semantic search: off${cfg.source === 'off' ? ' (WEAVEDOC_RETRIEVAL=off)' : ' — no embedding command configured; search ranks by words only'}` }
  const e = cfg.embed
  const base = { lane: 'on', model: e.model, revision: e.revision, resident: e.resident, idle_minutes: e.idle_minutes }
  if (!e.resident) return { ...base, helper: 'one-shot', line: `semantic search: on · ${e.model} · one-shot (the model is loaded for each search; no resident helper)` }
  const d = readHelper(m, e)
  if (!d) return { ...base, helper: 'not running', line: `semantic search: on · ${e.model} · resident helper not running — it starts on the next semantic search and exits after ${e.idle_minutes} min idle` }
  if (!pidAlive(d.pid)) return { ...base, helper: 'stale', line: `semantic search: on · ${e.model} · resident helper descriptor is stale (pid ${d.pid} is gone) — the next search starts a new one` }
  const ping = callHelper(helperPath(m, e), 'ping', null, 5000)
  let left = null
  if (ping.rc === 0) { try { left = JSON.parse(ping.out.split('\n')[0]).idle_left_s } catch {} }
  return {
    ...base, helper: 'running', pid: d.pid, port: d.port, started: d.started, model_mb: d.model_mb, idle_left_s: left,
    line: `semantic search: on · ${e.model} · resident helper running — pid ${d.pid}, since ${d.started}, model ~${d.model_mb ?? '?'} MB in memory, exits after ${d.idle_minutes ?? e.idle_minutes} min idle${left !== null ? ` (${Math.ceil(left / 60)} min left)` : ''} · stop: weavedoc embed stop`
  }
}

export function cmdEmbed (m, out, args) {
  const [sub, ...rest] = args
  if (sub === 'status') {
    const json = rest.includes('--json')
    if (rest.some(x => x !== '--json')) { out(USAGE); return 2 }
    const s = embedState(m)
    out(json ? JSON.stringify(s) : s.line)
    return 0
  }
  if (sub === 'stop') {
    if (rest.length) { out(USAGE); return 2 }
    const cfg = retrievalConfig(m)
    if (!cfg.embed) { out('embed stop: no embedding command is configured — nothing runs'); return 0 }
    const desc = helperPath(m, cfg.embed)
    const d = readHelper(m, cfg.embed)
    if (!d) { out('embed stop: no resident helper is running'); return 0 }
    if (pidAlive(d.pid)) {
      callHelper(desc, 'stop', null, 5000)
      const until = Date.now() + 5000
      const wait = new Int32Array(new SharedArrayBuffer(4))
      while (pidAlive(d.pid) && Date.now() < until) Atomics.wait(wait, 0, 0, 100)
      if (pidAlive(d.pid)) { try { process.kill(d.pid) } catch {} }
    }
    if (existsSync(desc)) { try { unlinkSync(desc) } catch {} }
    out(pidAlive(d.pid) ? `embed stop: pid ${d.pid} did not exit — end it with the OS tools` : `embed stop: the resident helper (pid ${d.pid}) is stopped; the next semantic search starts it again while "resident" is true`)
    return pidAlive(d.pid) ? 1 : 0
  }
  out(USAGE)
  return 2
}
