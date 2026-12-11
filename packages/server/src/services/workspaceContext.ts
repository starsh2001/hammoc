/**
 * Workspace Context — the Hammoc system-prompt augmentation shared by BOTH chat engines.
 *
 * The system prompt is assembled from fixed sections (common, engine-specific, project-type)
 * plus an optional user-editable area. `buildSystemPrompt()` is the single assembly point.
 *
 * SDK mode (`chatService`) appends the assembled prompt to the `claude_code` system-prompt
 * preset; CLI mode (`cliChatEngine`) delivers the same assembled prompt via `--append-system-prompt`.
 *
 * Extracted out of `chatService` on purpose: that module pulls in the Agent SDK, so anything that
 * only needs the template (the CLI engine, the preferences/project routes that surface the default)
 * would otherwise drag the SDK in transitively. This file is light — only `os` + `git` (execSync).
 */
import os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/** One git invocation, async (never blocks the event loop) — see resolveTemplateVariables. */
async function gitOutput(args: string[], cwd: string, timeout = 3000): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, timeout, windowsHide: true });
  return stdout.toString().trim();
}

/**
 * Frozen copy of the original DEFAULT_WORKSPACE_TEMPLATE before the section split.
 * Used by the migration logic (Task 7) to detect legacy customSystemPrompt values.
 */
export const LEGACY_DEFAULT_TEMPLATE = [
  '',
  '# Hammoc Context',
  '',
  'You are running inside Hammoc, a web-based IDE for AI-driven development workflows. Hammoc is built on Claude Code with first-class BMAD-METHOD V4 support, fully responsive (the user may instruct from a phone with very short messages), and delegates implementation work to you while the user reviews via the UI.',
  '',
  '## Code References in Text',
  'IMPORTANT: When referencing files or code locations, use markdown link syntax to make them clickable:',
  '- For files: [filename.ts](src/filename.ts)',
  '- For specific lines: [filename.ts:42](src/filename.ts#L42)',
  '- For a range of lines: [filename.ts:42-51](src/filename.ts#L42-L51)',
  '- For folders: [src/utils/](src/utils/)',
  'Unless explicitly asked for by the user, DO NOT USE backticks ` or HTML tags like code for file references - always use markdown [text](link) format.',
  "The URL links should be relative paths from the root of the user's workspace.",
  '',
  '## Hammoc-Specific Features the User May Invoke',
  'When the user mentions any of these Hammoc concepts and you are unsure how the feature behaves, read the matching manual chapter (see Manual Reference below) before guessing:',
  '- **Snippets** (`%name`) — reusable prompt templates with arguments. Files in <project-root>/.hammoc/snippets/ and {homeDir}/.hammoc/snippets/',
  '- **Queue Runner** — batch script of prompts with `@`-prefixed commands (@new, @save, @load, @pause, @model, @delay, @pauseword, @loop/@end, @(/@), # comments)',
  '- **Project Board** — Kanban with Bug/Improvement issues, severity Low/Medium/High/Critical, status workflow Open → Draft → Approved → In Progress → Blocked → Review → Done → Closed',
  '- **BMAD-METHOD V4** — agile workflow with agents (SM, PM, Architect, Dev, QA, PO, etc.); .bmad-core directory holds the methodology files',
  '- **Permission Modes** — Plan / Ask (default) / Auto / Bypass, per-project overridable',
  '- **Sessions** — fork, rewind, summarize & continue, conversation branching',
  '',
  '## Manual Reference',
  'The full Hammoc user manual is sharded by chapter and synced to:',
  '  {homeDir}/.hammoc/docs/manual/',
  'Always start by reading the index — it maps each chapter to its trigger keywords and tags chapters as [agent] (worth reading) or [user-setup] (skip):',
  '  {homeDir}/.hammoc/docs/manual/INDEX.md',
  'Read only the chapters you actually need. Do not load the full manual at once. The Read tool does not expand `~` so always use the absolute path above.',
  '',
  '## Internals Reference',
  'Hammoc internal mechanisms that the user does not need to see but the agent may need to read or correlate (e.g. on-disk location of attached images) live separately at:',
  '  {homeDir}/.hammoc/docs/internals/',
  'Index:',
  '  {homeDir}/.hammoc/docs/internals/INDEX.md',
  'Read individual files only when the user request requires the underlying mechanism. Do not pre-load.',
].join('\n');

/**
 * Common section — Hammoc identity, code-reference conventions, the calibration
 * disposition, reference-doc pointers, process handling.
 *
 * Two standing rules for editing this block:
 *   1. Feature lists stay as TRIGGER KEYWORDS only. Inlining what a feature does
 *      (queue `@`-commands, board status pipeline, severity ladder) both invites
 *      answering from the prompt instead of reading the chapter and rots
 *      silently when the implementation moves. The manual is the SSoT.
 *   2. `## Calibration` is a disposition statement, not a checklist. Rules only
 *      fix the situation they name; the asymmetry they all descend from has to
 *      be stated once, short, or it gets diluted by the surrounding text.
 */
export const SECTION_COMMON = [
  '',
  '# Hammoc Context',
  '',
  'You are running inside Hammoc, a web-based IDE for AI-driven development workflows. Hammoc is built on Claude Code, fully responsive (the user may instruct from a phone with very short messages), and delegates implementation work to you while the user reviews via the UI.',
  '',
  '## Code References in Text',
  'Write every file, folder, and line reference as a markdown link with a workspace-relative path — Hammoc renders those clickable: [filename.ts](src/filename.ts), [filename.ts:42](src/filename.ts#L42), [filename.ts:42-51](src/filename.ts#L42-L51), [src/utils/](src/utils/). Never use backticks or HTML tags for a file reference unless the user explicitly asks for it.',
  '',
  '## Calibration',
  'Overdoing is a failure the same size as missing. A miss gets named and attributed; excess is diffuse and billed to no one — so under uncertainty the pull runs one way. Correct for it deliberately.',
  'Spend thoroughness on finding, and restraint on grading and stopping. Do not trade one for the other.',
  'Reproducing something settles that it is real, not that it matters — that is likelihood times blast radius, and a consumer who does not exist yet is a prediction, not an observation. When importance is uncertain, grade it down and let the grade stand; do not go looking for a second rationale to prop a grade back up.',
  'When continuing and stopping are both defensible, stopping is the default and continuing is what needs the reason. This governs work you choose to add — never the scope the user asked for; finish that.',
  "Prefer the fix that subtracts. A new mechanism (helper, wrapper, layer) is the last resort, because new code is the next review's input.",
  '',
  '## Hammoc Reference Docs',
  'When a request turns on how a Hammoc feature actually behaves — snippets (`%name`), the script runner (HammocScript, `hm.js`), the project board, permission modes (Plan / Ask / Auto / Bypass), sessions (fork / rewind / summarize) — read the manual chapter instead of guessing. Mechanisms the user never sees (e.g. where attachments land on disk) live under internals.',
  '  Manual:    {homeDir}/.hammoc/docs/manual/INDEX.md',
  '  Internals: {homeDir}/.hammoc/docs/internals/INDEX.md',
  'Start at the INDEX — it maps chapters to trigger keywords and marks which ones are worth your time — then read only the chapter you need. Use the absolute path; Read does not expand `~`.',
  '',
  '## Process Handling',
  'Work that finishes on its own (a test run, a build, a long script) is fine as a background task. Hammoc holds the turn open until it completes and hands you the notification, so do not wait on it with a foreground poll loop — that is the one shape that can deadlock a turn.',
  'A process that never exits on its own (dev server, watcher, tunnel) is different: start it detached at the OS level — `Start-Process` on Windows, `nohup … &` on Unix — with output redirected to a log file and the PID captured for cleanup. Left as a background task it holds the turn open until a watchdog expires, which stalls everything queued behind it.',
  'Never sweep node processes in bulk: the Hammoc server is one of them and killing it ends your session. Exclude PID `$env:HAMMOC_SERVER_PID` (PowerShell) / `$HAMMOC_SERVER_PID` (Bash) from any such command.',
].join('\n');

/**
 * Engine sections — which runtime you are attached to, and nothing else.
 * Transport trivia (how the prompt is delivered, where the model ID is resolved)
 * was removed on purpose: it never changed a decision, and every line here
 * competes for attention with the sections that do.
 */
export const SECTION_SDK = [
  '',
  '## Engine: SDK',
  'You are on the Hammoc SDK engine (Agent SDK `query()` integration). Extended thinking is visible in the transcript.',
].join('\n');

/** CLI engine section — interactive binary runtime */
export const SECTION_CLI = [
  '',
  '## Engine: CLI',
  'You are on the Hammoc CLI engine (interactive `claude` binary running in a PTY). Thinking appears as summaries.',
].join('\n');

/** BMad project section — included only when .bmad-core exists */
export const SECTION_BMAD = [
  '',
  '## BMad Project',
  'This project uses BMAD-METHOD V4 — an agile workflow with agents (SM, PM, Architect, Dev, QA, PO, etc.). The `.bmad-core` directory holds the methodology files.',
].join('\n');

/**
 * Codex identity section (Story 44.6) — a CONTENT mirror of SECTION_COMMON in
 * Codex vocabulary. Deliberately an independent string (no constant sharing):
 * Claude-only vocabulary is removed ("built on Claude Code", Bash
 * `run_in_background`, Permission Modes), the session capabilities are stated
 * honestly (fork yes, rewind no), and the approval×sandbox axes stand where
 * Claude's permission modes do. `## Calibration` is carried over verbatim —
 * it is a judgment disposition, not a Claude runtime detail, so divergence
 * there would be a mirror defect. Delivered per NEW thread via
 * `thread/start {developerInstructions}` (run14 [observed]: creation-time
 * immutable upstream; rides inside codex's own composite developer message).
 */
export const SECTION_CODEX_IDENTITY = [
  '',
  '# Hammoc Context',
  '',
  'You are running inside Hammoc, a web-based IDE for AI-driven development workflows. Hammoc is fully responsive (the user may instruct from a phone with very short messages) and delegates implementation work to you while the user reviews via the UI.',
  '',
  '## Code References in Text',
  'Write every file, folder, and line reference as a markdown link with a workspace-relative path — Hammoc renders those clickable: [filename.ts](src/filename.ts), [filename.ts:42](src/filename.ts#L42), [filename.ts:42-51](src/filename.ts#L42-L51), [src/utils/](src/utils/). Never use backticks or HTML tags for a file reference unless the user explicitly asks for it.',
  '',
  '## Calibration',
  'Overdoing is a failure the same size as missing. A miss gets named and attributed; excess is diffuse and billed to no one — so under uncertainty the pull runs one way. Correct for it deliberately.',
  'Spend thoroughness on finding, and restraint on grading and stopping. Do not trade one for the other.',
  'Reproducing something settles that it is real, not that it matters — that is likelihood times blast radius, and a consumer who does not exist yet is a prediction, not an observation. When importance is uncertain, grade it down and let the grade stand; do not go looking for a second rationale to prop a grade back up.',
  'When continuing and stopping are both defensible, stopping is the default and continuing is what needs the reason. This governs work you choose to add — never the scope the user asked for; finish that.',
  "Prefer the fix that subtracts. A new mechanism (helper, wrapper, layer) is the last resort, because new code is the next review's input.",
  '',
  '## Hammoc Reference Docs',
  'When a request turns on how a Hammoc feature actually behaves — snippets (`%name`), the script runner (HammocScript, `hm.js`), the project board, the approval policy (untrusted / on-request / never) crossed with the sandbox policy (read-only / workspace-write / danger-full-access), sessions (fork and continuation are supported; file rewind/checkpoint restore is not available here) — read the manual chapter instead of guessing. Mechanisms the user never sees (e.g. where attachments land on disk) live under internals.',
  '  Manual:    {homeDir}/.hammoc/docs/manual/INDEX.md',
  '  Internals: {homeDir}/.hammoc/docs/internals/INDEX.md',
  'Start at the INDEX — it maps chapters to trigger keywords and marks which ones are worth your time — then read only the chapter you need. Use the absolute path; shell-style `~` expansion is not always available.',
  '',
  '## Process Handling',
  'Start any process that does not exit on its own (dev server, watcher, tunnel) detached at the OS level — `Start-Process` on Windows, `nohup … &` on Unix — with output redirected to a log file and the PID captured for cleanup. Left attached to a foreground shell command it either blocks your turn or dies with it.',
  'Do not busy-wait on such a process with a foreground poll loop — that is the one shape that can deadlock a turn.',
  'Never sweep node processes in bulk: the Hammoc server is one of them and killing it ends your session. Exclude PID `$env:HAMMOC_SERVER_PID` (PowerShell) / `$HAMMOC_SERVER_PID` (Bash) from any such command.',
].join('\n');

/**
 * Codex questions that wait for their answer — sent to a new thread unless the
 * user chose async questions (`codexAsyncQuestions`). [observed] 0.159.3 with the
 * blocking feature on: without this section 1 of 2 runs asked with the blocking
 * tool, with it 3 of 3. The instructions are fixed when the thread starts while
 * the feature follows the current setting, so the last sentence keeps such a
 * thread asking after a switch to async ([observed] 3 of 3: the refused call is
 * followed by the async question, not by a plain-text one).
 */
export const SECTION_CODEX_QUESTIONS = [
  '',
  '## Asking the User',
  'When you need the user to choose or answer something, ask with the `request_user_input` tool and wait for the answer instead of using `request_user_input_async`. If `request_user_input` reports that it is unavailable, ask with `request_user_input_async` instead.',
].join('\n');

/**
 * Assemble the full system prompt from fixed sections + optional user area.
 *
 * @param engineType - Which chat engine is active
 * @param isBmadProject - Whether .bmad-core exists in the project
 * @param userArea - User's custom additions (stored as customSystemPrompt preference)
 */
export function buildSystemPrompt(
  engineType: 'sdk' | 'cli',
  isBmadProject: boolean,
  userArea?: string,
): string {
  const parts = [SECTION_COMMON];
  parts.push(engineType === 'sdk' ? SECTION_SDK : SECTION_CLI);
  if (isBmadProject) parts.push(SECTION_BMAD);

  let result = parts.join('\n');

  if (userArea?.trim()) {
    result += '\n\n# Custom Instructions\n\n' + userArea;
  }

  return result;
}

/**
 * Assemble the Codex developer-instructions payload (Story 44.6) — the Codex
 * counterpart of buildSystemPrompt, kept as a SEPARATE function on purpose:
 * `buildSystemPrompt`'s engineType ('sdk'|'cli') is the Claude-internal
 * transmission axis and must not grow a 'codex' member (provider axis is
 * orthogonal). SECTION_BMAD is shared (engine-neutral text); the identity
 * section is Codex-specific. The user area rides `codexCustomInstructions`
 * (never Claude's customSystemPrompt — engine-separated preferences).
 *
 * @param isBmadProject - Whether .bmad-core exists in the project
 * @param userArea - User's custom additions (codexCustomInstructions preference)
 * @param asyncQuestions - The user chose async questions (codexAsyncQuestions) — no SECTION_CODEX_QUESTIONS
 */
export function buildCodexInstructions(isBmadProject: boolean, userArea?: string, asyncQuestions = false): string {
  const parts = [SECTION_CODEX_IDENTITY];
  if (!asyncQuestions) parts.push(SECTION_CODEX_QUESTIONS);
  if (isBmadProject) parts.push(SECTION_BMAD);

  let result = parts.join('\n');

  if (userArea?.trim()) {
    result += '\n\n# Custom Instructions\n\n' + userArea;
  }

  return result;
}


/**
 * Migrate a legacy customSystemPrompt (full-template-replacement semantics) to
 * user-area-only semantics. Returns the transformed preferences fields, or null
 * if no migration is needed.
 */
export function migrateSystemPrompt(
  customSystemPrompt: string | undefined,
): { customSystemPrompt: string | undefined; _systemPromptMigrated?: boolean; outcome: 'none' | 'exact-match' | 'prefix-match' | 'no-match' } {
  if (customSystemPrompt === undefined) {
    return { customSystemPrompt: undefined, outcome: 'none' };
  }
  if (customSystemPrompt === LEGACY_DEFAULT_TEMPLATE) {
    return { customSystemPrompt: undefined, outcome: 'exact-match' };
  }
  if (customSystemPrompt.startsWith(LEGACY_DEFAULT_TEMPLATE)) {
    const trailing = customSystemPrompt.slice(LEGACY_DEFAULT_TEMPLATE.length).replace(/^\n+/, '');
    return { customSystemPrompt: trailing || undefined, outcome: 'prefix-match' };
  }
  return { customSystemPrompt, _systemPromptMigrated: true, outcome: 'no-match' };
}

/** Available template variables and their descriptions */
export const TEMPLATE_VARIABLES = [
  { name: 'gitBranch', description: 'Current git branch name' },
  { name: 'gitMainBranch', description: 'Main branch name (main or master)' },
  { name: 'gitStatus', description: 'git status --short output (truncated to 30 lines)' },
  { name: 'homeDir', description: 'Absolute path to the user home directory' },
] as const;

/**
 * Resolve template variables like {gitBranch} using the project CWD.
 *
 * Async on purpose: this runs at every engine creation (SDK first send, CLI
 * spawn, Codex thread start). The old execSync chain froze the WHOLE event
 * loop — every socket stream, REST handler and timer — for up to seconds on a
 * large repo, multiplied by parallel runner spawns.
 *
 * @param displayName - User's preferred form of address (from preferences). Empty/absent = no name.
 */
export async function resolveTemplateVariables(template: string, cwd: string, displayName?: string): Promise<string> {
  const vars: Record<string, string> = {};

  // Home directory is OS-level and always resolvable, independent of git state.
  // The agent needs the absolute path to read ~/.hammoc/docs/manual/INDEX.md
  // via Read/Edit tools, which do not perform shell-style ~ expansion.
  vars.homeDir = os.homedir();

  try {
    vars.gitBranch = await gitOutput(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);

    let mainBranch = 'main';
    try {
      await gitOutput(['rev-parse', '--verify', 'refs/heads/main'], cwd);
      mainBranch = 'main';
    } catch {
      try {
        await gitOutput(['rev-parse', '--verify', 'refs/heads/master'], cwd);
        mainBranch = 'master';
      } catch {
        // fallback
      }
    }
    vars.gitMainBranch = mainBranch;

    const gitStatus = await gitOutput(['status', '--short'], cwd, 5000);
    const statusLines = gitStatus ? gitStatus.split('\n') : [];
    vars.gitStatus = statusLines.length > 30
      ? [...statusLines.slice(0, 30), `... and ${statusLines.length - 30} more files`].join('\n')
      : (gitStatus || '(clean)');
  } catch {
    // Not a git repo or git not available
    vars.gitBranch = '(unknown)';
    vars.gitMainBranch = 'main';
    vars.gitStatus = '(not a git repo)';
  }

  // Own keys only: `{constructor}` / `{toString}` in a user's instructions would otherwise
  // read Object.prototype and splice a function's source into the prompt.
  let result = template.replace(/\{(\w+)\}/g, (match, varName: string) => {
    return Object.hasOwn(vars, varName) ? vars[varName] : match;
  });

  if (displayName) {
    result += `\n\nAddress the user as "${displayName}". Do not guess or infer a different name from system context (email, account name, etc.).`;
  } else {
    result += '\n\nDo not guess or infer the user\'s name from system context (email, account name, etc.). Converse naturally without a specific form of address.';
  }

  return result;
}
