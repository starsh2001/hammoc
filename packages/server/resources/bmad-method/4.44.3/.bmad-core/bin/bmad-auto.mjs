#!/usr/bin/env node
/**
 * bmad-auto runtime — deterministic "which BMad step is due" pick.
 *
 * The %bmad-auto driver (Hammoc built-in snippet / bmad-auto skill) runs this
 * instead of scanning the project with the LLM: the scan and the pick are code,
 * so every loop iteration reads the same state the same way, and the driver
 * prompt shrinks to "run this, do what it says". Mirrors the parsing rules of
 * Hammoc's bmadStatusService (story Status formats, latest-gate-by-mtime with
 * the file-name tie-break, gate decision vocabulary, qa-fix marker counting,
 * planned-story discovery) so the dashboard and the
 * loop never disagree about the state.
 *
 * Usage: node .bmad-core/bin/bmad-auto.mjs [next]   (run from the project root)
 *
 * Output contract (read by the driver):
 *   next: <id> (<title>) <status> → <step>   — one step is due; an
 *     `instructions:` block follows with that step's contract. Zero or more
 *     `parked: …` lines may precede it (skipped non-standard-status stories).
 *   nothing runnable — <reason>              — nothing can proceed without a
 *     human. The driver converts this to its NOTHING_TO_WORK final line; the
 *     token itself is never printed here so a queue loop's substring match
 *     cannot fire off intermediate output.
 *
 * No dependencies. BMad v4 is upstream-frozen, so the file formats this parses
 * are fixed.
 */

import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

const lines = [];
function emit(line) {
  lines.push(line);
}
function flush() {
  process.stdout.write(lines.join('\n') + '\n');
}
function stop(reason) {
  emit(`nothing runnable — ${reason}`);
  flush();
  process.exit(0);
}

// ---------------------------------------------------------------------------
// core-config.yaml (2-level scalar subset — all this runtime needs)
// ---------------------------------------------------------------------------

function coerce(v) {
  const unq = v.replace(/^['"]/, '').replace(/['"]$/, '');
  if (unq === 'true') return true;
  if (unq === 'false') return false;
  return unq;
}

function parseConfig(text) {
  const cfg = {};
  let section = null;
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('-')) continue;
    const m = raw.match(/^(\s*)([A-Za-z][\w-]*):\s*(.*)$/);
    if (!m) continue;
    const [, indent, key, valueRaw] = m;
    const value = valueRaw.replace(/\s+#.*$/, '').trim();
    if (indent.length === 0) {
      if (value === '') {
        section = key;
      } else {
        section = null;
        cfg[key] = coerce(value);
      }
    } else if (section) {
      cfg[`${section}.${key}`] = coerce(value);
    }
  }
  return cfg;
}

// ---------------------------------------------------------------------------
// Story scan (Status extraction ports bmadStatusService.extractStoryMeta)
// ---------------------------------------------------------------------------

// Inline `Status:` line → value (or undefined). Emphasis opened before the key
// may close before the colon (`**Status**: X`) or after it (`**Status:** X`);
// in the second form the closing marker heads the value and is not part of it.
function matchInlineStatus(line) {
  const m = line.match(/^(\*{0,2})Status(\*{0,2})\s*:\s*(.+)/);
  if (!m) return undefined;
  const unclosed = m[1].length - m[2].length;
  let value = m[3];
  if (unclosed > 0 && value.startsWith('*'.repeat(unclosed))) value = value.slice(unclosed);
  value = value.trim();
  return value === '' ? undefined : value;
}

function extractStoryMeta(content) {
  const MAX_LINES = 200;
  let status = 'Unknown';
  let title;
  let awaitingStatusValue = false;
  const fileLines = content.split(/\r?\n/, MAX_LINES + 1);

  for (let i = 0; i < Math.min(fileLines.length, MAX_LINES); i++) {
    const line = fileLines[i];
    if (/^\s*>/.test(line)) continue; // blockquotes never shadow the heading

    if (awaitingStatusValue) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('#')) {
        awaitingStatusValue = false;
        continue;
      }
      status = trimmed;
      awaitingStatusValue = false;
      if (title) break;
      continue;
    }

    const inlineHeading = line.match(/^## Status\s*:\s*(.+)/);
    if (inlineHeading) {
      status = inlineHeading[1].trim();
      if (title) break;
      continue;
    }
    if (/^## Status\s*$/.test(line)) {
      awaitingStatusValue = true;
      continue;
    }
    const inlineKv = matchInlineStatus(line);
    if (inlineKv !== undefined) {
      status = inlineKv;
      if (title) break;
      continue;
    }
    if (!title) {
      const titleMatch = line.match(/^#\s+Story(?:\s+(?:BS-)?[\d]+(?:\.\d+){0,2})?[:\s–-]+(.+)/);
      if (titleMatch) {
        title = titleMatch[1].trim();
        if (status !== 'Unknown') break;
      }
    }
  }
  return { status, title };
}

function extractQaFixMarkers(content) {
  const re = /<!--\s*hammoc:qa-fix\s+gate="([^"]*)"\s+applied="(true|false)"\s*-->/g;
  const markers = [];
  let m;
  while ((m = re.exec(content)) !== null) {
    markers.push({ gate: m[1].trim(), applied: m[2] === 'true' });
  }
  return markers;
}

// Prefix-based status matching (statusMatch.ts): exact, or prefix + space —
// tolerates annotations like "Ready for Review (fixes applied)".
function statusMatches(actual, expected) {
  return actual === expected || actual.startsWith(expected + ' ');
}
function matchesAny(actual, expectedList) {
  return expectedList.some((e) => statusMatches(actual, e));
}

const REVIEWISH = ['Review', 'Ready for Review', 'Ready for Done'];
const IN_PROGRESS = ['In Progress', 'InProgress'];
const ACTIONABLE = [...REVIEWISH, ...IN_PROGRESS, 'Approved', 'Draft'];

// ---------------------------------------------------------------------------
// Planned stories (ports bmadStatusService epic discovery + countPlannedStories)
// ---------------------------------------------------------------------------

const EPIC_HEADER_RE = /^(?:#{1,3}\s+)?(?:\d+\.\s+)?Epic\s+(\d+)[\s:–-]+(.+)/m;

// Port of Hammoc's shared epicFilePatternToRegExp (packages/shared/src/utils/
// bmadEpicFilePattern.ts) — keep the two identical; Hammoc's tests compare them.
// {n} = epic number (captured), * = any run, ? = one character, the rest literal,
// optional leading "digits-" prefix. No {n} → null: no epic file is selected.
function epicFilePatternToRegExp(pattern) {
  if (!pattern.includes('{n}')) return null;
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    if (pattern.startsWith('{n}', i)) {
      out += '(\\d+)';
      i += 2;
      continue;
    }
    const c = pattern[i];
    if (c === '*') out += '.*';
    else if (c === '?') out += '.';
    else out += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^(?:\\d+-)?${out}$`);
}

function countPlannedStories(content, plannedMap, epicContext) {
  const regex = /^#{2,3}\s+Story\s+(\d+(?:\.\d+){0,2})/gm;
  let match;
  while ((match = regex.exec(content)) !== null) {
    const rawId = match[1];
    let epicKey;
    let storyId;
    if (rawId.includes('.')) {
      epicKey = parseInt(rawId.split('.')[0], 10);
      storyId = rawId;
    } else if (epicContext !== undefined) {
      epicKey = epicContext;
      storyId = `${epicContext}.${rawId}`;
    } else {
      continue;
    }
    if (!plannedMap.has(epicKey)) plannedMap.set(epicKey, new Set());
    plannedMap.get(epicKey).add(storyId);
  }
}

function scanPlanned(config) {
  const plannedMap = new Map(); // epicNum -> Set<storyId>
  if (config['prd.prdSharded'] && config['prd.prdShardedLocation']) {
    const shardedDir = path.join(root, config['prd.prdShardedLocation']);
    let files;
    try {
      files = fs.readdirSync(shardedDir);
    } catch {
      return plannedMap;
    }
    const scanned = new Set();
    const pat = config['prd.epicFilePattern']
      ? epicFilePatternToRegExp(config['prd.epicFilePattern'])
      : null;
    if (pat) {
      for (const file of files) {
        const m = file.match(pat);
        if (!m) continue;
        scanned.add(file);
        try {
          const content = fs.readFileSync(path.join(shardedDir, file), 'utf-8');
          countPlannedStories(content, plannedMap, parseInt(m[1], 10));
        } catch { /* skip unreadable */ }
      }
    }
    for (const file of files) {
      if (!file.endsWith('.md') || scanned.has(file)) continue;
      let content;
      try {
        content = fs.readFileSync(path.join(shardedDir, file), 'utf-8');
      } catch {
        continue;
      }
      const headerRe = new RegExp(EPIC_HEADER_RE.source, 'gm');
      const epicsInFile = [];
      let hm;
      while ((hm = headerRe.exec(content)) !== null) epicsInFile.push(parseInt(hm[1], 10));
      if (epicsInFile.length === 0) continue;
      countPlannedStories(content, plannedMap, epicsInFile.length === 1 ? epicsInFile[0] : undefined);
    }
  } else if (config['prd.prdFile']) {
    try {
      const content = fs.readFileSync(path.join(root, config['prd.prdFile']), 'utf-8');
      countPlannedStories(content, plannedMap);
    } catch { /* no PRD */ }
  }
  return plannedMap;
}

// ---------------------------------------------------------------------------
// Per-step instruction blocks (the driver executes these verbatim)
// ---------------------------------------------------------------------------

const GATE_YAML_RULE =
  'The gate YAML must parse: write every free-text field as a block scalar (`status_reason: |`), never a quoted string; re-read the file after writing and confirm it parses before finishing.';

function markerFalseRule(story) {
  return `If the gate decision is CONCERNS or FAIL, append inside ${story}'s QA Results section, with the gate's \`updated:\` value you just wrote: <!-- hammoc:qa-fix gate="<updated value>" applied="false" -->. For PASS/WAIVED, no marker.`;
}

const STEP_CONTRACTS = {
  'commit-done': (s) => [
    `Set ${s.id}'s Status to Done, then commit the files related to ${s.id} — including that status change — following this repo's commit conventions (commit only that story's files).`,
  ],
  'qa-review': (s) => [
    `Run .bmad-core/tasks/review-story.md against ${s.file} as the QA agent (.bmad-core/agents/qa.md).`,
    GATE_YAML_RULE,
    markerFalseRule(s.id),
  ],
  'qa-re-review': (s) => [
    `The Dev fixes for the current gate are recorded — re-review: run .bmad-core/tasks/review-story.md against ${s.file} as the QA agent (.bmad-core/agents/qa.md). The new gate supersedes the old one.`,
    GATE_YAML_RULE,
    markerFalseRule(s.id),
  ],
  'apply-fixes': (s) => [
    `Run .bmad-core/tasks/apply-qa-fixes.md against ${s.file} as the Dev agent (.bmad-core/agents/dev.md).`,
    `After the fixes, append inside the story's Completion Notes, with the CURRENT gate's \`updated:\` value: <!-- hammoc:qa-fix gate="<updated value>" applied="true" -->. Do NOT change Status and do NOT edit the gate file.`,
  ],
  develop: (s) => [
    `Run the Dev agent's *develop-story procedure (.bmad-core/agents/dev.md) for ${s.file} — implement, test, and mark Ready for Review per that agent's rules.`,
  ],
  validate: (s) => [
    `Run .bmad-core/tasks/validate-next-story.md against ${s.file}. It reports findings graded Critical / Should-Fix / Nice-to-Have. Your verdict comes from that graded list itself, not from the task's own GO/NO-GO wording.`,
    `Blank-slate requirement: the gating pass must be run by a context with no prior contact with this story. A fresh loop iteration satisfies it; if THIS session already read, edited, fixed, or validated the story, run the validation through a cold subagent and take its report as the pass.`,
    `Pass — the blank-slate pass natively found zero Critical and zero Should-Fix, before any fixes → set Status to Approved. Step done. Nice-to-Have items never block and are left as-is.`,
    `Fail — anything Critical or Should-Fix surfaced (or the pass wasn't blank-slate) → fix EVERY finding in all three categories (Critical, Should-Fix, AND Nice-to-Have) in the story document. Do NOT change the status, do NOT re-validate-and-approve in this same session (a post-fix pass can never confirm). End the invocation — the next iteration's blank-slate pass is the re-validation.`,
  ],
  draft: (s) => [
    `Draft story ${s.id}: run .bmad-core/tasks/create-next-story.md as the SM agent (.bmad-core/agents/sm.md). It lands as Draft — the next invocation validates it.`,
  ],
};

function emitPick(step, s) {
  const title = s.title ? ` (${s.title})` : '';
  emit(`next: ${s.id}${title} ${s.status} → ${step}`);
  emit('instructions:');
  for (const line of STEP_CONTRACTS[step](s)) emit(`- ${line}`);
  flush();
  process.exit(0);
}

// ---------------------------------------------------------------------------
// 1. Floor
// ---------------------------------------------------------------------------

const configPath = path.join(root, '.bmad-core', 'core-config.yaml');
if (!fs.existsSync(configPath)) stop('not a BMad project (.bmad-core/core-config.yaml missing)');
const config = parseConfig(fs.readFileSync(configPath, 'utf-8'));

// 'present' | 'unsharded' (sharding is configured but only the single file
// exists — the dashboard shows that document as present, and the loop must not
// call it missing) | 'missing'.
function docState(sharded, shardedLocation, file) {
  const fileExists = file ? fs.existsSync(path.join(root, file)) : false;
  if (sharded && shardedLocation) {
    const dir = path.join(root, shardedLocation);
    try {
      if (fs.readdirSync(dir).some((f) => f.endsWith('.md'))) return 'present';
    } catch { /* no sharded folder yet */ }
    return fileExists ? 'unsharded' : 'missing';
  }
  return fileExists ? 'present' : 'missing';
}

const docStates = [
  ['PRD', config['prd.prdSharded'], config['prd.prdShardedLocation'], config['prd.prdFile']],
  [
    'architecture',
    config['architecture.architectureSharded'],
    config['architecture.architectureShardedLocation'],
    config['architecture.architectureFile'],
  ],
].map(([label, sharded, loc, file]) => ({ label, loc, file, state: docState(sharded, loc, file) }));
const missingDocs = docStates.filter((d) => d.state === 'missing');
if (missingDocs.length > 0) {
  stop(`document phase: ${missingDocs.map((d) => d.label).join(' and ')} missing — build it in conversation, not in a loop`);
}
// Sharding is a document-phase step too: with sharding configured, the story
// tasks read only the sharded folder, so the loop cannot proceed past it.
const unsharded = docStates.filter((d) => d.state === 'unsharded');
if (unsharded.length > 0) {
  stop(
    `document phase: ${unsharded.map((d) => `${d.label} not sharded yet (${d.file} exists, ${d.loc}/ has no .md files)`).join(' and ')} — shard it in conversation (shard-doc), not in a loop`,
  );
}

// ---------------------------------------------------------------------------
// 2. Scan
// ---------------------------------------------------------------------------

const storiesDir = path.join(root, config.devStoryLocation ?? 'docs/stories');
const stories = []; // { id, epicKey, file (project-relative), status, title, markers }
try {
  const storyFileRegex = /^(\d+)\.(\d+)\..+\.md$/;
  const bfStandaloneRegex = /^BS-(\d+)\..+\.md$/;
  for (const file of fs.readdirSync(storiesDir)) {
    let epicKey;
    let m = file.match(storyFileRegex);
    if (m) {
      epicKey = parseInt(m[1], 10);
    } else if ((m = file.match(bfStandaloneRegex))) {
      epicKey = 'BS';
    } else {
      continue;
    }
    const id = file.match(/^(\d+\.\d+(?:\.\d+)?)/)?.[1] ?? file.match(/^(BS-\d+)/)?.[1];
    if (!id) continue;
    let content;
    try {
      content = fs.readFileSync(path.join(storiesDir, file), 'utf-8');
    } catch {
      continue;
    }
    const meta = extractStoryMeta(content);
    stories.push({
      id,
      epicKey,
      file: `${(config.devStoryLocation ?? 'docs/stories').replace(/\/$/, '')}/${file}`,
      status: meta.status,
      title: meta.title,
      markers: extractQaFixMarkers(content),
    });
  }
} catch { /* no stories dir yet — the planned-stories path below decides */ }

// Numbered epics ascending, BS last; within an epic, file-name numeric order.
stories.sort((a, b) => {
  const aNum = typeof a.epicKey === 'number';
  const bNum = typeof b.epicKey === 'number';
  if (aNum && bNum && a.epicKey !== b.epicKey) return a.epicKey - b.epicKey;
  if (aNum !== bNum) return aNum ? -1 : 1;
  return a.file.localeCompare(b.file, undefined, { numeric: true });
});

// A top-level YAML scalar (`key: value`) as text — quotes removed, a trailing
// `# comment` dropped (the qa-gate template ends the gate line with one).
// undefined = no such line; null = a quoted value that never closes.
function topScalar(content, key) {
  const m = content.match(new RegExp(`^${key}:[ \\t]*(.*?)[ \\t]*\\r?$`, 'm'));
  if (!m) return undefined;
  const v = m[1];
  if (v.startsWith('"')) {
    const q = v.match(/^"((?:[^"\\]|\\.)*)"(?:[ \t]+#.*)?$/);
    return q ? q[1] : null;
  }
  if (v.startsWith("'")) {
    const q = v.match(/^'((?:[^']|'')*)'(?:[ \t]+#.*)?$/);
    return q ? q[1].replace(/''/g, "'") : null;
  }
  return v.replace(/(?:^|[ \t]+)#.*$/, '').trim();
}

const GATE_DECISIONS = ['PASS', 'CONCERNS', 'FAIL', 'WAIVED'];

// Latest gate per story (by mtime, mirroring the dashboard scan).
// storyId -> { gate, updated, file } | { parseError, file } | { unknownGate, file }
const gates = new Map();
const gatesDir = path.join(root, config['qa.qaLocation'] ?? 'docs/qa', 'gates');
try {
  const latest = new Map();
  for (const gf of fs.readdirSync(gatesDir)) {
    const gm = gf.match(/^(\d+\.\d+(?:\.\d+)?|BS-\d+)-.*\.yml$/);
    if (!gm) continue;
    let mtime;
    try {
      mtime = fs.statSync(path.join(gatesDir, gf)).mtimeMs;
    } catch {
      continue;
    }
    const prev = latest.get(gm[1]);
    // Equal mtimes (a fresh clone) fall back to the file name, same as the dashboard.
    if (!prev || mtime > prev.mtime || (mtime === prev.mtime && gf > prev.file)) {
      latest.set(gm[1], { file: gf, mtime });
    }
  }
  for (const [storyId, { file }] of latest) {
    let content;
    try {
      content = fs.readFileSync(path.join(gatesDir, file), 'utf-8');
    } catch {
      continue;
    }
    const gate = topScalar(content, 'gate');
    const updated = topScalar(content, 'updated');
    if (!gate || updated === null) {
      gates.set(storyId, { parseError: true, file });
    } else if (!GATE_DECISIONS.includes(gate.toUpperCase())) {
      gates.set(storyId, { unknownGate: gate, file });
    } else {
      gates.set(storyId, { gate: gate.toUpperCase(), updated: updated || undefined, file });
    }
  }
} catch { /* no gates dir yet */ }

// ---------------------------------------------------------------------------
// 3. Pick — reverse workflow order (finish what's closest to done first)
// ---------------------------------------------------------------------------

const parked = stories.filter((s) => !statusMatches(s.status, 'Done') && !matchesAny(s.status, ACTIONABLE));
for (const p of parked) emit(`parked: ${p.id} (${p.status}) — skipped, needs a human to re-status it`);

function firstReviewish(pred) {
  return stories.find((s) => matchesAny(s.status, REVIEWISH) && pred(gates.get(s.id)));
}

// An unparseable gate on a review-ish story silently misroutes the pick — stop.
const broken = firstReviewish((g) => g?.parseError);
if (broken) {
  stop(`unparseable gate file: ${gates.get(broken.id).file} (story ${broken.id}) — fix its YAML first`);
}
// A decision outside the vocabulary matches no step below, so the story would
// be skipped without a word and the loop could report "all done" — stop.
const unknown = firstReviewish((g) => g?.unknownGate !== undefined);
if (unknown) {
  const g = gates.get(unknown.id);
  stop(`unrecognized gate value "${g.unknownGate}" in ${g.file} (story ${unknown.id}) — expected ${GATE_DECISIONS.join('|')}; fix the gate first`);
}
// CONCERNS/FAIL route by the qa-fix markers, which name the gate by its
// `updated:` value. Without one no marker can ever match, so apply-fixes would
// repeat forever — stop instead.
const unnamed = firstReviewish((g) => g && ['FAIL', 'CONCERNS'].includes(g.gate) && !g.updated);
if (unnamed) {
  stop(`gate file ${gates.get(unnamed.id).file} (story ${unnamed.id}) has no updated: value — the qa-fix markers cannot be matched to it; add it first`);
}

// Each QA review asking for fixes leaves one applied="false" marker and each
// Dev pass one applied="true" for the gate it handled. Counting them (not "any
// applied wins") stays right when a re-review reuses the previous `updated`:
// the new "needed" then outnumbers the old "applied". Same rule as the dashboard.
const gateFixState = (s) => {
  const g = gates.get(s.id);
  if (!g?.updated) return undefined;
  const forThisGate = s.markers.filter((mk) => mk.gate === g.updated);
  if (forThisGate.length === 0) return undefined;
  const applied = forThisGate.filter((mk) => mk.applied).length;
  return applied >= forThisGate.length - applied ? 'applied' : 'needed';
};

let s;
if ((s = firstReviewish((g) => g && ['PASS', 'WAIVED'].includes(g.gate)))) emitPick('commit-done', s);
if ((s = firstReviewish((g) => g && ['FAIL', 'CONCERNS'].includes(g.gate)))) {
  emitPick(gateFixState(s) === 'applied' ? 'qa-re-review' : 'apply-fixes', s);
}
if ((s = firstReviewish((g) => g === undefined))) emitPick('qa-review', s);
if ((s = stories.find((st) => matchesAny(st.status, IN_PROGRESS)))) emitPick('develop', s);
if ((s = stories.find((st) => statusMatches(st.status, 'Approved')))) emitPick('develop', s);
if ((s = stories.find((st) => statusMatches(st.status, 'Draft')))) emitPick('validate', s);

// Nothing in flight — draft the next planned story, if the PRD still has one.
// "Next" is the first planned id with no story file, compared by id: counting
// files against the plan misses a planned story when an inserted one (1.1.1)
// fills its slot, and "highest file + 1" names an unplanned id when stories
// were written out of order.
const plannedMap = scanPlanned(config);
const existingIds = new Set(stories.map((st) => st.id));
const compareIds = (a, b) => {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? -1) - (pb[i] ?? -1);
    if (d !== 0) return d;
  }
  return 0;
};
for (const epicNum of [...plannedMap.keys()].sort((a, b) => a - b)) {
  const nextId = [...plannedMap.get(epicNum)].filter((id) => !existingIds.has(id)).sort(compareIds)[0];
  if (nextId) emitPick('draft', { id: nextId, file: `(new story ${nextId})`, status: 'planned', title: undefined });
}

// ---------------------------------------------------------------------------
// 4. Nothing runnable — say why
// ---------------------------------------------------------------------------

if (parked.length > 0) {
  stop(`waiting on you: ${parked.map((p) => `${p.id}: ${p.status}`).join(' · ')}`);
}
stop('all planned stories done');
