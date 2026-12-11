/**
 * Codex file-change diff extraction — one tool, two record vocabularies
 * (tests/integration/codex-upstream-contract.md, Story 41.4 [observed]):
 *
 *  - live/approval cards: toolName 'file_change', input.changes =
 *    [{ path, kind: {type}|string, diff }] where `diff` carries the RAW new
 *    file content for kind 'add' and a unified diff (@@ hunks) for updates.
 *  - restored history: toolName 'apply_patch', input.input = the raw patch
 *    envelope STRING ('*** Begin Patch\n*** Update File: …').
 *
 * Both reduce to per-file before/after excerpt pairs — the same excerpt
 * category Claude's Edit card feeds the DiffViewer (old_string/new_string).
 * Hunk headers are kept as IDENTICAL lines on both sides so multi-hunk
 * excerpts stay aligned and render as context instead of faking contiguity.
 */

export interface CodexFileDiff {
  path: string;
  /** 'add' | 'update' | 'delete' — unrecognized kinds pass through verbatim */
  kind: string;
  /** Rename target (apply_patch '*** Move to:') */
  movePath?: string;
  before: string;
  after: string;
  added: number;
  removed: number;
  /** False when the record carried nothing reconstructable (e.g. a bare delete) */
  hasContent: boolean;
}

interface ReconstructedPair {
  before: string;
  after: string;
  added: number;
  removed: number;
}

function countContentLines(text: string): number {
  if (!text) return 0;
  return text.replace(/\n$/, '').split('\n').length;
}

/** ' '/'+'/'-'/'@@' hunk-body lines → aligned before/after excerpts. */
function reconstructFromHunkLines(lines: string[]): ReconstructedPair {
  const before: string[] = [];
  const after: string[] = [];
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.startsWith('@@')) {
      before.push(line);
      after.push(line);
      continue;
    }
    if (line.startsWith('\\')) continue; // "\ No newline at end of file"
    if (line.startsWith('+')) {
      after.push(line.slice(1));
      added++;
      continue;
    }
    if (line.startsWith('-')) {
      before.push(line.slice(1));
      removed++;
      continue;
    }
    const ctx = line.startsWith(' ') ? line.slice(1) : line;
    before.push(ctx);
    after.push(ctx);
  }
  return { before: before.join('\n'), after: after.join('\n'), added, removed };
}

// Git preamble lines that may precede the first hunk. Only applied BEFORE the
// first '@@' — inside a hunk a removed line can legitimately read '---- x'
// after its '-' prefix, so header stripping must not reach the body.
const GIT_HEADER =
  /^(diff --git |index |old mode |new mode |new file mode|deleted file mode|similarity index |dissimilarity index |rename from |rename to |copy from |copy to |Binary files |GIT binary patch|--- |\+\+\+ )/;

function looksLikeUnifiedDiff(text: string): boolean {
  return (
    /^@@/m.test(text) ||
    /^diff --git /m.test(text) ||
    (/^--- /m.test(text) && /^\+\+\+ /m.test(text))
  );
}

function reconstructFromUnifiedDiff(text: string): ReconstructedPair {
  const lines = text.replace(/\n$/, '').split('\n');
  const firstHunk = lines.findIndex((l) => l.startsWith('@@'));
  const body = firstHunk === -1 ? lines.filter((l) => !GIT_HEADER.test(l)) : lines.slice(firstHunk);
  return reconstructFromHunkLines(body);
}

function normalizeKind(kind: unknown): string {
  if (typeof kind === 'string') return kind;
  if (kind && typeof kind === 'object' && typeof (kind as { type?: unknown }).type === 'string') {
    return (kind as { type: string }).type;
  }
  return '';
}

function finalize(
  path: string,
  kind: string,
  pair: ReconstructedPair,
  movePath?: string
): CodexFileDiff {
  return {
    path,
    kind,
    ...(movePath ? { movePath } : {}),
    ...pair,
    hasContent: pair.before !== '' || pair.after !== '',
  };
}

function fromFileChangeEntry(entry: Record<string, unknown>): CodexFileDiff | null {
  const path = typeof entry.path === 'string' ? entry.path : '';
  if (!path) return null;
  const kind = normalizeKind(entry.kind);
  const diffText = typeof entry.diff === 'string' ? entry.diff : '';

  let pair: ReconstructedPair;
  // 'add' always carries the raw new content ([observed]) — never sniffed as a
  // diff: a new file may itself contain '@@' or '---'/'+++' lines (a .patch
  // example, a doc about diffs), and reading them as hunks would show the
  // approval card a different file than the one being created (RU-08 v2 #13).
  if (kind !== 'add' && diffText && looksLikeUnifiedDiff(diffText)) {
    pair = reconstructFromUnifiedDiff(diffText);
  } else if (kind === 'delete') {
    // Whatever rode the field is the content being removed.
    pair = {
      before: diffText.replace(/\n$/, ''),
      after: '',
      added: 0,
      removed: countContentLines(diffText),
    };
  } else {
    // 'add' carries the raw new content ([observed]); unknown kinds get the
    // same honest treatment — show the text as the resulting content.
    pair = {
      before: '',
      after: diffText.replace(/\n$/, ''),
      added: countContentLines(diffText),
      removed: 0,
    };
  }
  return finalize(path, kind, pair);
}

function fromApplyPatchEnvelope(patch: string): CodexFileDiff[] {
  const out: CodexFileDiff[] = [];
  let current: { path: string; kind: string; movePath?: string; body: string[] } | null = null;

  const flush = () => {
    if (!current) return;
    const body = [...current.body];
    while (body.length > 0 && body[body.length - 1] === '') body.pop();

    let pair: ReconstructedPair;
    if (current.kind === 'add') {
      const content = body.map((l) => (l.startsWith('+') ? l.slice(1) : l)).join('\n');
      pair = { before: '', after: content, added: body.length, removed: 0 };
    } else if (current.kind === 'delete') {
      const content = body.map((l) => (l.startsWith('-') ? l.slice(1) : l)).join('\n');
      pair = { before: content, after: '', added: 0, removed: body.length };
    } else {
      pair = reconstructFromHunkLines(body);
    }
    out.push(finalize(current.path, current.kind, pair, current.movePath));
    current = null;
  };

  for (const line of patch.split('\n')) {
    const add = line.match(/^\*\*\* Add File: (.+)$/);
    const update = line.match(/^\*\*\* Update File: (.+)$/);
    const del = line.match(/^\*\*\* Delete File: (.+)$/);
    if (add || update || del) {
      flush();
      current = {
        path: (add ?? update ?? del)![1].trim(),
        kind: add ? 'add' : update ? 'update' : 'delete',
        body: [],
      };
      continue;
    }
    const move = line.match(/^\*\*\* Move to: (.+)$/);
    if (move) {
      if (current) current.movePath = move[1].trim();
      continue;
    }
    // Remaining '*** …' directives (Begin/End Patch, End of File) are framing.
    if (/^\*\*\* /.test(line.trimEnd())) continue;
    if (current) current.body.push(line);
  }
  flush();
  return out;
}

/**
 * Per-file diffs for a Codex file-change tool card (live or restored).
 * Empty array = nothing extractable; callers keep their generic rendering.
 */
export function extractCodexFileDiffs(
  toolName: string,
  toolInput?: Record<string, unknown>
): CodexFileDiff[] {
  if (!toolInput) return [];
  if (toolName === 'file_change') {
    const changes = toolInput.changes;
    if (!Array.isArray(changes)) return [];
    return changes
      .map((c) => (c && typeof c === 'object' ? fromFileChangeEntry(c as Record<string, unknown>) : null))
      .filter((d): d is CodexFileDiff => d !== null);
  }
  if (toolName === 'apply_patch') {
    const raw = toolInput.input;
    if (typeof raw !== 'string' || !raw.includes('*** ')) return [];
    return fromApplyPatchEnvelope(raw);
  }
  return [];
}
