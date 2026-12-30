import fs from 'fs/promises';
import crypto from 'crypto';
import path from 'path';
import yaml from 'js-yaml';
import type {
  BoardItem,
  BoardResponse,
  CreateIssueRequest,
  GrovespecPackageV2,
  UpdateIssueRequest,
  IssueAttachment,
} from '@hammoc/shared';
import { BOARD_ISSUE_SEVERITIES, BOARD_ISSUE_TYPES, weavedocBoardItems, type WeavedocBoardRead } from '@hammoc/shared';
import { bmadStatusService } from './bmadStatusService.js';
import { grovespecStatusService } from './grovespecStatusService.js';
import { weavedocStatusService } from './weavedocStatusService.js';
import { resolveMethodology } from './methodologyRegistry.js';
import { projectService } from './projectService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('issueService');

const VALID_SEVERITIES = new Set<string>(BOARD_ISSUE_SEVERITIES);
const VALID_ISSUE_TYPES = new Set<string>(BOARD_ISSUE_TYPES);

const ATTACHMENT_ACCEPTED_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const ATTACHMENT_MAX_SIZE = 10 * 1024 * 1024; // 10MB
const ATTACHMENT_MAX_COUNT = 10;
const ATTACHMENTS_DIR_NAME = 'attachments';
const REVIEWS_DIR_NAME = 'reviews';

const ISSUE_ID_PREFIX = 'ISSUE-';
const ISSUE_ID_RE = /^ISSUE-(\d+)$/;

/**
 * Validate issueId to prevent path traversal attacks.
 */
function validateIssueId(issueId: string): boolean {
  if (issueId.includes('..') || issueId.includes('/') || issueId.includes('\\')) {
    return false;
  }
  return issueId.length > 0;
}

const GROVESPEC_LINK_SECTION = 'Linked GroveSpec Nodes';

/** The sections the board writes, in file order — a description ends only at one of these. */
const ISSUE_SECTIONS = ['Status', 'Description', 'Severity', 'Type', 'Linked Story', 'Linked Epic', GROVESPEC_LINK_SECTION, 'Attachments'];

/**
 * The `## Name` header line — exactly that name, at a line start — so text that merely
 * mentions it (`### TypeScript`, an inline `## Attachments`) is not taken for it.
 */
function findSectionHeader(content: string, name: string): { start: number; bodyStart: number } | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const header = new RegExp(`^## ${escaped}[ \\t]*\\r?$`, 'm').exec(content);
  if (!header) return undefined;
  const lineEnd = header.index + header[0].length;
  return { start: header.index, bodyStart: Math.min(lineEnd + 1, content.length) };
}

/**
 * Where a section's body ends: the next `## ` header line, or EOF. A description is free
 * text that may carry its own `## ` headings, so it ends only at a board section's header.
 */
function sectionBodyEnd(content: string, name: string, bodyStart: number): number {
  const header = /^## (.+?)[ \t]*\r?$/gm;
  header.lastIndex = bodyStart;
  let match: RegExpExecArray | null;
  while ((match = header.exec(content)) !== null) {
    if (name !== 'Description' || ISSUE_SECTIONS.includes(match[1])) return match.index;
  }
  return content.length;
}

/**
 * Extract the content of a named markdown section, trimmed (undefined when absent or empty).
 */
function extractSection(content: string, sectionName: string): string | undefined {
  const header = findSectionHeader(content, sectionName);
  if (!header) return undefined;
  const value = content.slice(header.bodyStart, sectionBodyEnd(content, sectionName, header.bodyStart)).trim();
  return value || undefined;
}

/**
 * Set one section's value in place; everything outside that section stays as written —
 * sections the board does not know, a description's own headings, line endings
 * (RU-09.1.2 v2 #1). A missing section goes before the next board section present (else at
 * the end); an empty value for a missing section writes nothing.
 */
function setSection(content: string, name: string, value: string): string {
  const header = findSectionHeader(content, name);
  if (header) {
    const end = sectionBodyEnd(content, name, header.bodyStart);
    const head = content.slice(0, header.bodyStart);
    return `${head.endsWith('\n') ? head : `${head}\n`}\n${value}\n${end < content.length ? '\n' : ''}${content.slice(end)}`;
  }
  if (!value) return content;
  const block = `## ${name}\n\n${value}\n`;
  for (const later of ISSUE_SECTIONS.slice(ISSUE_SECTIONS.indexOf(name) + 1)) {
    const next = findSectionHeader(content, later);
    if (next) return `${content.slice(0, next.start)}${block}\n${content.slice(next.start)}`;
  }
  return `${content.trimEnd()}\n\n${block}`;
}

/** Replace the `# Title` line in place (or put one on top). */
function setTitle(content: string, title: string): string {
  const line = `# ${sanitizeLine(title)}`;
  const current = /^#[ \t]+.*$/m.exec(content);
  return current
    ? content.slice(0, current.index) + line + content.slice(current.index + current[0].length)
    : `${line}\n\n${content}`;
}

/**
 * Locate the `## Linked GroveSpec Nodes` section as a whole raw block (header
 * line through the line before the next `## ` header, or EOF), trailing
 * whitespace trimmed. Anchored to a line start so a description that merely
 * quotes the header inline (e.g. in backticks) is not mistaken for it.
 */
function extractGrovespecLinkBlock(content: string): string | undefined {
  const header = new RegExp(`^## ${GROVESPEC_LINK_SECTION}[ \\t]*\\r?$`, 'm').exec(content);
  if (!header) return undefined;
  const nextHeader = content.indexOf('\n## ', header.index + header[0].length);
  const block = nextHeader === -1 ? content.slice(header.index) : content.slice(header.index, nextHeader);
  return block.trimEnd();
}

/**
 * Node ids listed in the `## Linked GroveSpec Nodes` section — one per line,
 * an optional `- ` list marker and surrounding whitespace ignored, blank lines
 * skipped, duplicates dropped in first-seen order (Story BS-42).
 */
function extractGrovespecLinks(content: string): string[] {
  const block = extractGrovespecLinkBlock(content);
  if (!block) return [];
  const ids: string[] = [];
  for (const line of block.split('\n').slice(1)) {
    const id = line.trim().replace(/^-\s+/, '').trim();
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * Extract attachments from the ## Attachments section.
 * Format: - [originalName](attachments/{issueId}/filename) <!-- size:1234 type:image/png -->
 */
function extractAttachments(content: string): IssueAttachment[] {
  const section = extractSection(content, 'Attachments');
  if (!section) return [];

  const attachments: IssueAttachment[] = [];
  const lineRegex = /^- \[((?:[^\]\\]|\\.)+)\]\([^)]+\/([^/)]+)\)\s*<!--\s*size:(\d+)\s+type:(\S+)\s*-->/gm;
  let match: RegExpExecArray | null;
  while ((match = lineRegex.exec(section)) !== null) {
    // Unescape markdown link text
    const originalName = match[1].replace(/\\([[\\])/g, '$1');
    attachments.push({
      originalName,
      filename: match[2],
      size: parseInt(match[3], 10),
      mimeType: match[4],
    });
  }
  return attachments;
}

/**
 * Scan the reviews/ directory under issuesDir for issue review YAML files.
 * Groups by issueId, keeps newest by mtime. Returns a map of issueId → gate token.
 */
async function scanIssueReviews(issuesDir: string): Promise<Map<string, string>> {
  const reviewsDir = path.join(issuesDir, REVIEWS_DIR_NAME);
  const gateResults = new Map<string, string>();

  let files: string[];
  try {
    files = await fs.readdir(reviewsDir);
  } catch {
    return gateResults; // reviews dir doesn't exist yet
  }

  // Stat all review files in parallel, then group by issueId keeping the newest
  const statted = await Promise.all(
    files.map(async (f) => {
      const match = f.match(/^(.+)-review\.yml$/);
      if (!match) return null;
      try {
        const stat = await fs.stat(path.join(reviewsDir, f));
        return { issueId: match[1], file: f, mtime: stat.mtimeMs };
      } catch {
        return null; // skip unreadable files
      }
    })
  );
  const latestPerIssue = new Map<string, { file: string; mtime: number }>();
  for (const entry of statted) {
    if (!entry) continue;
    const existing = latestPerIssue.get(entry.issueId);
    if (!existing || entry.mtime > existing.mtime) {
      latestPerIssue.set(entry.issueId, { file: entry.file, mtime: entry.mtime });
    }
  }

  // Parse each latest review file in parallel
  await Promise.all(
    Array.from(latestPerIssue.entries()).map(async ([issueId, { file }]) => {
      try {
        const content = await fs.readFile(path.join(reviewsDir, file), 'utf-8');
        const parsed = yaml.load(content) as Record<string, unknown> | null;
        const gate = (typeof parsed?.gate === 'string') ? parsed.gate.trim().toUpperCase() : '';
        if (gate) gateResults.set(issueId, gate);
      } catch { /* skip unparseable files */ }
    })
  );

  return gateResults;
}

/** An issue status in the board's spelling: legacy 'Review' → 'Ready for Review', issues 'Ready for Review' → 'Ready for Done'. */
function boardIssueStatus(raw: string): string {
  const status = raw === 'Review' ? 'Ready for Review' : raw;
  return status === 'Ready for Review' ? 'Ready for Done' : status;
}

/**
 * Parse an issue markdown file into a BoardItem.
 */
function parseIssueMarkdown(content: string, issueId: string): BoardItem {
  const titleMatch = content.match(/^#\s+(.+)/m);
  const title = titleMatch ? titleMatch[1].trim() : issueId;

  const status = boardIssueStatus(extractSection(content, 'Status') || 'Open');
  const description = extractSection(content, 'Description');
  const severity = extractSection(content, 'Severity') as BoardItem['severity'];
  const issueType = extractSection(content, 'Type') as BoardItem['issueType'];
  const linkedStory = extractSection(content, 'Linked Story');
  const linkedEpic = extractSection(content, 'Linked Epic');
  const linkedGrovespecNodes = extractGrovespecLinks(content);
  const attachments = extractAttachments(content);

  return {
    id: issueId,
    type: 'issue',
    title,
    status,
    ...(description && { description }),
    ...(severity && { severity }),
    ...(issueType && { issueType }),
    ...(linkedStory && { linkedStory }),
    ...(linkedEpic && { linkedEpic }),
    ...(linkedGrovespecNodes.length > 0 && { linkedGrovespecNodes }),
    ...(attachments.length > 0 && { attachments }),
  };
}

/**
 * Sanitize a string to prevent markdown header injection.
 * Strips newlines and leading '#' characters.
 */
function sanitizeLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/^#+\s*/, '').trim();
}

/** A new issue's file (updates edit the existing file in place — setSection). */
function generateIssueMarkdown(data: {
  title: string;
  description?: string;
  severity?: string;
  issueType?: string;
}): string {
  const safeTitle = sanitizeLine(data.title);
  const safeSeverity = data.severity && VALID_SEVERITIES.has(data.severity) ? data.severity : '';
  const safeType = data.issueType && VALID_ISSUE_TYPES.has(data.issueType) ? data.issueType : '';
  return `# ${safeTitle}

## Status

Open

## Description

${data.description || ''}

## Severity

${safeSeverity}

## Type

${safeType}

## Linked Story



## Linked Epic


`;
}

/**
 * Per-issue write lock to serialize attachment add/remove operations.
 * Prevents concurrent writes from corrupting the ## Attachments section.
 */
const issueLocks = new Map<string, Promise<unknown>>();

function withIssueLock<T>(issueId: string, fn: () => Promise<T>): Promise<T> {
  const prev = issueLocks.get(issueId) ?? Promise.resolve();
  const next = prev.then(fn, fn); // always run fn after previous settles
  issueLocks.set(issueId, next);
  // Clean up after completion to avoid memory leak — after a failure too: the caller handles
  // the rejection, and this derived promise must not become an unhandled one (RU-09.1.2 v2 #28).
  const cleanup = () => {
    if (issueLocks.get(issueId) === next) {
      issueLocks.delete(issueId);
    }
  };
  next.then(cleanup, cleanup);
  return next;
}

/**
 * Determine the canonical column-level status for epic aggregation.
 * Maps common raw status strings to a simplified set for epic status calculation.
 */
function toEpicAggregationStatus(rawStatus: string): 'done' | 'open' | 'other' {
  const lower = rawStatus.toLowerCase().trim();
  if (lower === 'done' || lower === 'complete' || lower === 'completed') return 'done';
  if (lower === 'draft' || lower === 'open' || lower === 'new' || lower === 'pending' || lower === 'approved') return 'open';
  return 'other';
}

/**
 * Story BS-55: a GroveSpec 1.0 project's work packages as board cards — read-only kinds of their
 * own (`package` · `work`), never stories, so no status change or card action reaches a package
 * file. Every package but a dropped one is a card (a closed one in Close) carrying all its works
 * for its dialog; a live package's works are cards too. A card's time is its package file's.
 */
async function grovespecPackageItems(
  projectPath: string,
  read: { packages: GrovespecPackageV2[]; filesReadable: boolean },
): Promise<BoardItem[]> {
  const shown = read.packages.filter((p) => p.status !== 'dropped');
  const times = await Promise.all(
    shown.map(async (p) => {
      if (!read.filesReadable) return undefined;
      try {
        return (await fs.stat(path.join(projectPath, p.filePath))).mtimeMs;
      } catch {
        return undefined; // Gone since the runtime read it — the next read drops the card.
      }
    }),
  );
  const items: BoardItem[] = [];
  shown.forEach((pkg, i) => {
    const updatedAt = times[i];
    const works = pkg.works.map(({ id, title, status }) => ({ id, title, status }));
    items.push({
      id: pkg.id,
      type: 'package',
      title: pkg.title || pkg.nodes.join(' · '),
      status: pkg.status,
      storyProgress: { total: works.length, done: works.filter((w) => w.status === 'Done').length },
      works,
      filePath: pkg.filePath,
      ...(updatedAt !== undefined && { updatedAt }),
    });
    // A closed package's works stay in its dialog; an unknown status counts as live (the overview's rule).
    if (pkg.status === 'closed') return;
    for (const w of works) {
      items.push({
        id: `${pkg.id}/${w.id}`,
        type: 'work',
        title: w.title,
        status: w.status,
        filePath: pkg.filePath,
        ...(updatedAt !== undefined && { updatedAt }),
      });
    }
  });
  return items;
}

/**
 * Story BS-57: a WeaveDoc project's open items, from the read the dashboard draws — null on any
 * other methodology (decided as the dashboard decides it, override included). Unreadable project
 * settings fall back to detection, as a project with no settings does.
 */
async function readWeavedocBoard(projectPath: string): Promise<WeavedocBoardRead | null> {
  const settings = await projectService.readProjectSettings(projectPath).catch(() => ({}));
  if ((await resolveMethodology(projectPath, settings)) !== 'weavedoc') return null;
  return weavedocBoardItems(await weavedocStatusService.readBoardStatus(projectPath));
}

class IssueService {
  /**
   * Resolve the issues directory for a project.
   * Reads issuesLocation from core-config.yaml, defaults to 'docs/issues'.
   */
  async resolveIssuesDir(projectPath: string): Promise<string> {
    let issuesLocation = 'docs/issues';

    try {
      const configPath = path.join(projectPath, '.bmad-core', 'core-config.yaml');
      const content = await fs.readFile(configPath, 'utf-8');
      const parsed = yaml.load(content) as Record<string, unknown>;
      if (parsed && typeof parsed.issuesLocation === 'string') {
        issuesLocation = parsed.issuesLocation;
      }
    } catch {
      // Config not found or parse error — use default
    }

    // Enforce boundary: resolved path must be within projectPath
    const resolved = path.resolve(projectPath, issuesLocation);
    const projectRoot = path.resolve(projectPath);
    if (!resolved.startsWith(projectRoot + path.sep) && resolved !== projectRoot) {
      return path.join(projectPath, 'docs', 'issues');
    }

    return resolved;
  }

  /**
   * Ensure the issues directory exists.
   */
  private async ensureIssuesDir(issuesDir: string): Promise<void> {
    await fs.mkdir(issuesDir, { recursive: true });
  }

  /**
   * Scan existing issue files and return the next sequential number.
   */
  private async nextIssueNumber(issuesDir: string): Promise<number> {
    let files: string[];
    try {
      files = await fs.readdir(issuesDir);
    } catch {
      return 1;
    }
    let max = 0;
    for (const f of files) {
      const match = f.replace(/\.md$/, '').match(ISSUE_ID_RE);
      if (match) {
        const num = parseInt(match[1], 10);
        if (num > max) max = num;
      }
    }
    return max + 1;
  }

  /**
   * List all issues in the project.
   */
  async listIssues(projectPath: string): Promise<BoardItem[]> {
    const issuesDir = await this.resolveIssuesDir(projectPath);

    let files: string[];
    try {
      files = await fs.readdir(issuesDir);
    } catch {
      return [];
    }

    const mdFiles = files.filter((f) => f.endsWith('.md'));

    const results = await Promise.all(
      mdFiles.map(async (file) => {
        try {
          const filePath = path.join(issuesDir, file);
          const [content, stat] = await Promise.all([
            fs.readFile(filePath, 'utf-8'),
            fs.stat(filePath),
          ]);
          const issueId = file.replace(/\.md$/, '');
          const item = parseIssueMarkdown(content, issueId);
          if (item) {
            item.updatedAt = stat.mtimeMs;
          }
          return item;
        } catch {
          // Skip files that can't be read (deleted, permissions, etc.)
          return null;
        }
      })
    );

    return results.filter((item): item is BoardItem => item !== null);
  }

  /**
   * Count legacy (non-ISSUE-N) issue files.
   */
  async countLegacyIssues(projectPath: string): Promise<number> {
    const issuesDir = await this.resolveIssuesDir(projectPath);
    let files: string[];
    try {
      files = await fs.readdir(issuesDir);
    } catch {
      return 0;
    }
    return files.filter((f) => f.endsWith('.md') && !ISSUE_ID_RE.test(f.replace(/\.md$/, ''))).length;
  }

  /**
   * Migrate all legacy issue files to ISSUE-N format.
   * Renames files and their attachment directories. Returns count of migrated files.
   */
  async migrateIssues(projectPath: string): Promise<number> {
    return (await this.migrateIssuesWithNames(projectPath)).length;
  }

  /**
   * migrateIssues, reporting each renamed issue as old id → new id (Story 61.3 — the board
   * tool says what it renamed).
   */
  async migrateIssuesWithNames(projectPath: string): Promise<Array<{ from: string; to: string }>> {
    const issuesDir = await this.resolveIssuesDir(projectPath);
    let files: string[];
    try {
      files = await fs.readdir(issuesDir);
    } catch {
      return [];
    }

    const legacyFiles = files
      .filter((f) => f.endsWith('.md') && !ISSUE_ID_RE.test(f.replace(/\.md$/, '')))
      .sort(); // deterministic order

    if (legacyFiles.length === 0) return [];

    let nextNum = await this.nextIssueNumber(issuesDir);
    const migrated: Array<{ from: string; to: string }> = [];

    for (const file of legacyFiles) {
      const oldId = file.replace(/\.md$/, '');
      const newId = `${ISSUE_ID_PREFIX}${nextNum}`;
      const oldPath = path.join(issuesDir, file);
      const newPath = path.join(issuesDir, `${newId}.md`);

      await fs.rename(oldPath, newPath);

      // Rename attachment directory if it exists
      const oldAttachDir = path.join(issuesDir, ATTACHMENTS_DIR_NAME, oldId);
      const newAttachDir = path.join(issuesDir, ATTACHMENTS_DIR_NAME, newId);
      try {
        await fs.access(oldAttachDir);
        await fs.rename(oldAttachDir, newAttachDir);
      } catch {
        // No attachments directory — skip
      }

      // The document's attachment links name that folder — follow it (RU-09.1.2 v2 #22).
      const oldLinkPrefix = `${ATTACHMENTS_DIR_NAME}/${oldId}/`;
      const content = await fs.readFile(newPath, 'utf-8');
      if (content.includes(oldLinkPrefix)) {
        const tmpPath = `${newPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        await fs.writeFile(tmpPath, content.split(oldLinkPrefix).join(`${ATTACHMENTS_DIR_NAME}/${newId}/`), 'utf-8');
        await fs.rename(tmpPath, newPath);
      }

      // Rename review file if it exists
      const oldReview = path.join(issuesDir, REVIEWS_DIR_NAME, `${oldId}-review.yml`);
      const newReview = path.join(issuesDir, REVIEWS_DIR_NAME, `${newId}-review.yml`);
      try {
        await fs.access(oldReview);
        await fs.rename(oldReview, newReview);
      } catch {
        // No review file — skip
      }

      nextNum++;
      migrated.push({ from: oldId, to: newId });
    }

    return migrated;
  }

  /**
   * Create a new issue file.
   */
  async createIssue(projectPath: string, data: CreateIssueRequest): Promise<BoardItem> {
    const issuesDir = await this.resolveIssuesDir(projectPath);
    await this.ensureIssuesDir(issuesDir);

    const markdown = generateIssueMarkdown({
      title: data.title,
      description: data.description,
      severity: data.severity,
      issueType: data.issueType,
    });

    // Exclusive create: two creates that read the same next number must not both write
    // ISSUE-N — the one that loses takes the next free number (RU-09.1.2 v2 #3).
    for (let num = await this.nextIssueNumber(issuesDir); ; num++) {
      const issueId = `${ISSUE_ID_PREFIX}${num}`;
      try {
        await fs.writeFile(path.join(issuesDir, `${issueId}.md`), markdown, { encoding: 'utf-8', flag: 'wx' });
        return parseIssueMarkdown(markdown, issueId);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
  }

  /**
   * Get a single issue by ID.
   */
  async getIssue(projectPath: string, issueId: string): Promise<BoardItem | null> {
    if (!validateIssueId(issueId)) {
      return null;
    }

    const issuesDir = await this.resolveIssuesDir(projectPath);
    const filePath = path.join(issuesDir, `${issueId}.md`);

    try {
      const content = await fs.readFile(filePath, 'utf-8');
      return parseIssueMarkdown(content, issueId);
    } catch {
      return null;
    }
  }

  /**
   * Update an existing issue.
   * @throws Error with code 'ISSUE_NOT_FOUND' if issue doesn't exist
   * @throws Error with code 'INVALID_ISSUE_ID' if issueId contains path traversal
   * @throws Error with code 'ISSUE_STATUS_CONFLICT' if `opts.expectedStatus` is given and the file says otherwise
   */
  async updateIssue(projectPath: string, issueId: string, data: UpdateIssueRequest, opts: { expectedStatus?: string } = {}): Promise<BoardItem> {
    if (!validateIssueId(issueId)) {
      const err = new Error('Invalid issue ID');
      (err as NodeJS.ErrnoException).code = 'INVALID_ISSUE_ID';
      throw err;
    }

    // The attachment writers' lock: a read-modify-write that overlapped an attachment change
    // (or another edit) would write back what it read before it (RU-09.1.2 v2 #5).
    return withIssueLock(issueId, async () => {
      const issuesDir = await this.resolveIssuesDir(projectPath);
      const filePath = path.join(issuesDir, `${issueId}.md`);

      let content: string;
      try {
        content = await fs.readFile(filePath, 'utf-8');
      } catch {
        const err = new Error(`Issue not found: ${issueId}`);
        (err as NodeJS.ErrnoException).code = 'ISSUE_NOT_FOUND';
        throw err;
      }

      const existing = parseIssueMarkdown(content, issueId);
      // updateStoryStatus's expectedStatus for issues: a write meant to undo this caller's own
      // change must not overwrite one somebody made since (RU-05.3 v2 #7).
      if (opts.expectedStatus !== undefined && existing.status !== boardIssueStatus(opts.expectedStatus)) {
        const err = new Error(`Issue ${issueId} is "${existing.status}", not "${opts.expectedStatus}"`);
        (err as NodeJS.ErrnoException).code = 'ISSUE_STATUS_CONFLICT';
        throw err;
      }

      // Only the fields the request names are rewritten, each in place: the rest of the file —
      // sections the board does not know, a status outside the settable list (RU-09.1.2 v2 #6),
      // the GroveSpec links, the attachments — stays as written.
      let updated = content;
      if (data.title !== undefined) updated = setTitle(updated, data.title);
      if (data.status !== undefined) updated = setSection(updated, 'Status', sanitizeLine(data.status));
      if (data.description !== undefined) updated = setSection(updated, 'Description', data.description);
      if (data.severity !== undefined) updated = setSection(updated, 'Severity', VALID_SEVERITIES.has(data.severity) ? data.severity : '');
      if (data.issueType !== undefined) updated = setSection(updated, 'Type', VALID_ISSUE_TYPES.has(data.issueType) ? data.issueType : '');
      if (data.linkedStory !== undefined) updated = setSection(updated, 'Linked Story', data.linkedStory);
      if (data.linkedEpic !== undefined) updated = setSection(updated, 'Linked Epic', data.linkedEpic);

      // BS-42: the GroveSpec link block sits before Attachments — one an agent wrote after
      // Attachments moves up, content intact.
      const links = findSectionHeader(updated, GROVESPEC_LINK_SECTION);
      const attachmentsHeader = findSectionHeader(updated, 'Attachments');
      if (links && attachmentsHeader && links.start > attachmentsHeader.start) {
        const end = sectionBodyEnd(updated, GROVESPEC_LINK_SECTION, links.bodyStart);
        const block = updated.slice(links.start, end).trimEnd();
        const rest = `${updated.slice(0, links.start).trimEnd()}\n${end < updated.length ? `\n${updated.slice(end)}` : ''}`;
        updated = `${rest.slice(0, attachmentsHeader.start)}${block}\n\n${rest.slice(attachmentsHeader.start)}`;
      }

      // Atomic write: write to temp file then rename to prevent partial writes
      const tmpPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fs.writeFile(tmpPath, updated, 'utf-8');
      await fs.rename(tmpPath, filePath);

      return parseIssueMarkdown(updated, issueId);
    });
  }

  /**
   * Update a story's status by modifying its markdown file.
   * @param projectPath - absolute path to the project root
   * @param storyId - story ID (e.g. "story-1.1")
   * @param status - new status string
   * @param expectedStatus - the status the caller acted on; when given and the
   *   story no longer has it, nothing is written (a screen showing an old state
   *   must not overwrite what another device or the CLI set meanwhile)
   * @throws Error with code 'STORY_NOT_FOUND' if story file doesn't exist
   * @throws Error with code 'STORY_STATUS_CONFLICT' if the story moved off `expectedStatus`
   */
  async updateStoryStatus(projectPath: string, storyId: string, status: string, expectedStatus?: string): Promise<void> {
    // Get the board to find the story's filePath
    const board = await this.getBoard(projectPath);
    const story = board.items.find((item) => item.id === storyId && item.type === 'story');
    if (!story || !story.filePath) {
      if (board.storyScanError) {
        // The stories could not be read at all — report why, not "not found".
        const err = new Error(`Story scan failed: ${board.storyScanError.code}`);
        (err as NodeJS.ErrnoException).code = board.storyScanError.code;
        throw err;
      }
      const err = new Error(`Story not found: ${storyId}`);
      (err as NodeJS.ErrnoException).code = 'STORY_NOT_FOUND';
      throw err;
    }
    const filePath = path.join(projectPath, story.filePath);
    // SR-B v2 verify #18: the expected-status check and the write are one step per story
    // file. Compared against the board scan, two overlapping writers (two MCP start-devs, an
    // MCP call and a dashboard button) both saw the old status during the scan and both
    // passed. Inside the lock the file itself is re-read and compared — the issue path's rule.
    return withIssueLock(`story-file:${filePath}`, async () => {
      let content: string;
      try {
        content = await fs.readFile(filePath, 'utf-8');
      } catch {
        const err = new Error(`Story file not found: ${story.filePath}`);
        (err as NodeJS.ErrnoException).code = 'STORY_NOT_FOUND';
        throw err;
      }
      // The board spells a raw `Review` as `Ready for Review`; compare in its spelling.
      const boardSpelling = (s: string) => (s === 'Review' ? 'Ready for Review' : s);
      if (expectedStatus !== undefined) {
        const current = boardSpelling(bmadStatusService.extractStoryMeta(content).status);
        if (current !== boardSpelling(expectedStatus)) {
          const err = new Error(`Story ${storyId} is "${current}", not "${expectedStatus}"`);
          (err as NodeJS.ErrnoException).code = 'STORY_STATUS_CONFLICT';
          throw err;
        }
      }

      // Replace status in the markdown content using the same formats extractStoryMeta recognizes.
      // A value never runs past its own line or onto a heading: an empty status must not take the
      // next `## ` line for its value (RU-09.1.2 v2 #27).
      let updated = content;
      const replacements: [RegExp, string][] = [
        [/^(## Status[ \t]*\r?\n(?:[ \t]*\r?\n)+[ \t]*)[^\s#][^\r\n]*/m, `$1${status}`], // format 1: heading + blank + value
        [/^(## Status\s*\n\s*)([^\n#].+)/m, `$1${status}`],      // format 2: heading + value
        [/^(## Status[ \t]*:[ \t]*)\S[^\r\n]*/m, `$1${status}`],   // format 3: heading with inline
        [/^(\*{0,2}Status\*{0,2}[ \t]*:[ \t]*)\S[^\r\n]*/m, `$1${status}`], // format 4 & 5: key-value
      ];

      let replaced = false;
      for (const [pattern, replacement] of replacements) {
        if (pattern.test(content)) {
          updated = content.replace(pattern, replacement);
          replaced = true;
          break;
        }
      }

      const emptyStatusHeading = replaced ? null : /^## Status[ \t]*$/m.exec(content);
      if (emptyStatusHeading) {
        // A `## Status` heading with no value — fill it in
        const insertPos = emptyStatusHeading.index + emptyStatusHeading[0].length;
        updated = content.slice(0, insertPos) + `\n\n${status}` + content.slice(insertPos);
      } else if (!replaced) {
        // No status found — insert after the first heading
        const headingMatch = content.match(/^#\s+.+$/m);
        if (headingMatch) {
          const insertPos = (headingMatch.index ?? 0) + headingMatch[0].length;
          updated = content.slice(0, insertPos) + `\n\n## Status: ${status}` + content.slice(insertPos);
        } else {
          updated = `## Status: ${status}\n\n${content}`;
        }
      }

      // Atomic write
      const tmpPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fs.writeFile(tmpPath, updated, 'utf-8');
      await fs.rename(tmpPath, filePath);
    });
  }

  /**
   * Delete an issue.
   * @throws Error with code 'ISSUE_NOT_FOUND' if issue doesn't exist
   * @throws Error with code 'INVALID_ISSUE_ID' if issueId contains path traversal
   */
  async deleteIssue(projectPath: string, issueId: string): Promise<void> {
    if (!validateIssueId(issueId)) {
      const err = new Error('Invalid issue ID');
      (err as NodeJS.ErrnoException).code = 'INVALID_ISSUE_ID';
      throw err;
    }

    const issuesDir = await this.resolveIssuesDir(projectPath);
    const filePath = path.join(issuesDir, `${issueId}.md`);

    try {
      await fs.unlink(filePath);
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === 'ENOENT') {
        const err = new Error(`Issue not found: ${issueId}`);
        (err as NodeJS.ErrnoException).code = 'ISSUE_NOT_FOUND';
        throw err;
      }
      throw error;
    }

    // Clean up attachment directory if it exists
    const attachDir = await this.resolveAttachmentsDir(issuesDir, issueId);
    try {
      await fs.rm(attachDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup — don't fail the delete
    }

    // Clean up review file if it exists
    const reviewFile = path.join(issuesDir, REVIEWS_DIR_NAME, `${issueId}-review.yml`);
    try {
      await fs.unlink(reviewFile);
    } catch {
      // Best-effort cleanup
    }
  }

  /**
   * Get unified board data: issues + epics + stories from bmadStatusService.
   * Raw status strings are preserved as-is — no normalization layer.
   */
  async getBoard(
    projectPath: string,
  ): Promise<Pick<BoardResponse, 'items' | 'storyScanError' | 'packageScanError' | 'weavedocScanError' | 'weavedocConflictsUnknown'>> {
    const issuesDir = await this.resolveIssuesDir(projectPath);
    // The story side (BMad scan) and the issue side are separate failure units: an
    // unreadable `.bmad-core` or a broken core-config.yaml empties the stories and is
    // reported, but never takes the issues down with it (RU-09.1.2 v2 #32). A GroveSpec
    // 1.0 project's packages are a third (Story BS-55): a runtime that does not answer
    // empties them and is reported the same way. A WeaveDoc project's open items are a
    // fourth (Story BS-57).
    let storyScanError: BoardResponse['storyScanError'];
    let packageScanError: BoardResponse['packageScanError'];
    let weavedocScanError: BoardResponse['weavedocScanError'];
    const [issues, statusResponse, reviewResults, packageRead, weavedocRead] = await Promise.all([
      this.listIssues(projectPath),
      bmadStatusService.scanProject(projectPath).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'NOT_BMAD_PROJECT') return null;
        const code = err.code || 'SCAN_ERROR';
        log.warn(`Board story scan failed (${code}) for ${projectPath} — showing issues only:`, err.message);
        storyScanError = { code };
        return null;
      }),
      scanIssueReviews(issuesDir),
      grovespecStatusService.readBoardPackages(projectPath).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        log.warn(`Board package read failed for ${projectPath} — showing the rest:`, message);
        packageScanError = { message };
        return null;
      }),
      readWeavedocBoard(projectPath).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        log.warn(`Board WeaveDoc read failed for ${projectPath} — showing the rest:`, message);
        weavedocScanError = { message };
        return null;
      }),
    ]);
    if (weavedocRead?.closedGate) {
      const { state, code } = weavedocRead.closedGate;
      weavedocScanError = { message: `the mine's version gate is closed (${state}${code ? `, ${code}` : ''}) — the overview says what to run` };
    }
    const scanErrors = {
      ...(storyScanError && { storyScanError }),
      ...(packageScanError && { packageScanError }),
      ...(weavedocScanError && { weavedocScanError }),
      ...(weavedocRead?.conflictsUnknown && { weavedocConflictsUnknown: true as const }),
    };

    // Compute project-relative issues path for externalRef
    const relativeIssuesDir = path.relative(projectPath, issuesDir).replace(/\\/g, '/');

    // Issues keep their raw status as-is
    const items: BoardItem[] = issues.map((issue) => {
      const gateResult = reviewResults.get(issue.id);
      return {
        ...issue,
        ...(gateResult && { gateResult }),
        externalRef: `${relativeIssuesDir}/${issue.id}.md`,
      };
    });
    if (packageRead) items.push(...(await grovespecPackageItems(projectPath, packageRead)));
    if (weavedocRead) items.push(...weavedocRead.items);

    if (!statusResponse) {
      return { items, ...scanErrors };
    }

    // Resolve story directory (project-relative) for filePath
    const storyLocation = statusResponse.config.devStoryLocation || 'docs/stories';

    for (const epic of statusResponse.epics) {
      // Determine epic key prefix for ID extraction
      const epicKey = epic.number;
      const isBfStandalone = epicKey === 'BS';

      // Convert stories to BoardItems — raw status preserved directly
      const storyItems: BoardItem[] = await Promise.all(
        epic.stories.map(async (story) => {
          // Extract story ID from filename based on prefix type
          let storyId: string;
          let epicNumber: number | string | undefined;

          const bfStandaloneMatch = story.file.match(/^BS-(\d+)/);
          // Allow optional patch segment (e.g. 28.0.5) for inserted prerequisite stories
          const regularMatch = story.file.match(/^(\d+\.\d+(?:\.\d+)?)/);

          if (bfStandaloneMatch) {
            storyId = `BS-${bfStandaloneMatch[1]}`;
            epicNumber = 'BS';
          } else if (regularMatch) {
            storyId = regularMatch[1];
            const epicMatch = story.file.match(/^(\d+)\./);
            epicNumber = epicMatch ? parseInt(epicMatch[1], 10) : undefined;
          } else {
            storyId = story.file.replace(/\.md$/, '');
          }

          let updatedAt: number | undefined;
          try {
            const stat = await fs.stat(path.join(projectPath, storyLocation, story.file));
            updatedAt = stat.mtimeMs;
          } catch { /* file may not exist */ }

          return {
            id: `story-${storyId}`,
            type: 'story' as const,
            title: story.title ?? story.file,
            status: story.status === 'Review' ? 'Ready for Review' : story.status,
            ...(epicNumber !== undefined && { epicNumber }),
            ...(story.gateResult && { gateResult: story.gateResult }),
            ...(story.gateFixState && { gateFixState: story.gateFixState }),
            filePath: `${storyLocation}/${story.file}`,
            ...(updatedAt !== undefined && { updatedAt }),
          };
        })
      );

      items.push(...storyItems);

      // Skip epic card for standalone brownfield stories (BS) — they have no parent epic
      if (isBfStandalone) continue;

      // Calculate epic status from story statuses
      const aggregated = epic.stories.map((s) => toEpicAggregationStatus(s.status));
      let epicStatus: string;
      if (aggregated.length === 0) {
        epicStatus = 'Open';
      } else {
        const allStoriesCreated = !epic.plannedStories || aggregated.length >= epic.plannedStories;
        const allDone = aggregated.every((s) => s === 'done');
        const allOpen = aggregated.every((s) => s === 'open');

        if (allDone && allStoriesCreated) {
          epicStatus = 'Done';
        } else if (allOpen) {
          epicStatus = 'Open';
        } else {
          epicStatus = 'In Progress';
        }
      }

      // Calculate story progress: use planned count from PRD as denominator when available
      const planned = epic.plannedStories ?? aggregated.length;
      const total = Math.max(planned, aggregated.length);
      const done = aggregated.filter((s) => s === 'done').length;

      // Epic updatedAt: use the most recent story mtime
      const epicUpdatedAt = storyItems.reduce((max, s) =>
        s.updatedAt && s.updatedAt > max ? s.updatedAt : max, 0) || undefined;

      items.push({
        id: `epic-${epic.number}`,
        type: 'epic',
        title: epic.name,
        status: epicStatus,
        epicNumber: epic.number,
        storyProgress: { total, done },
        ...(epic.filePath && { filePath: epic.filePath }),
        ...(epicUpdatedAt && { updatedAt: epicUpdatedAt }),
      });
    }

    return { items, ...scanErrors };
  }

  /**
   * Get the next available number for backlog stories (BS) or epics.
   */
  async getNextNum(projectPath: string, type: 'BS' | 'epic'): Promise<number> {
    if (type === 'BS') {
      let storyLocation = 'docs/stories';
      try {
        const configPath = path.join(projectPath, '.bmad-core', 'core-config.yaml');
        const content = await fs.readFile(configPath, 'utf-8');
        const parsed = yaml.load(content) as Record<string, unknown>;
        if (parsed && typeof parsed.devStoryLocation === 'string') {
          storyLocation = parsed.devStoryLocation;
        }
      } catch { /* use default */ }

      const storiesDir = path.join(projectPath, storyLocation);
      const regex = /^BS-(\d+)\./;
      const nums: number[] = [];
      try {
        const files = await fs.readdir(storiesDir);
        for (const file of files) {
          const match = file.match(regex);
          if (match) nums.push(parseInt(match[1], 10));
        }
      } catch { /* directory not found */ }
      return nums.length > 0 ? Math.max(...nums) + 1 : 1;
    }

    // epic: scan docs/prd/ for epic-{number}-*.md files
    const prdDir = path.join(projectPath, 'docs', 'prd');
    const regex = /^epic-(\d+)-/;
    const nums: number[] = [];
    try {
      const files = await fs.readdir(prdDir);
      for (const file of files) {
        const match = file.match(regex);
        if (match) nums.push(parseInt(match[1], 10));
      }
    } catch { /* directory not found */ }
    return nums.length > 0 ? Math.max(...nums) + 1 : 1;
  }

  /**
   * Resolve the attachments directory for an issue.
   */
  private async resolveAttachmentsDir(issuesDir: string, issueId: string): Promise<string> {
    return path.join(issuesDir, ATTACHMENTS_DIR_NAME, issueId);
  }

  /**
   * Add an attachment to an issue.
   * Saves the file to disk and updates the ## Attachments section in the markdown.
   */
  async addAttachment(
    projectPath: string,
    issueId: string,
    file: { originalname: string; buffer: Buffer; mimetype: string; size: number }
  ): Promise<IssueAttachment> {
    return withIssueLock(issueId, () => this._addAttachment(projectPath, issueId, file));
  }

  private async _addAttachment(
    projectPath: string,
    issueId: string,
    file: { originalname: string; buffer: Buffer; mimetype: string; size: number }
  ): Promise<IssueAttachment> {
    if (!validateIssueId(issueId)) {
      const err = new Error('Invalid issue ID');
      (err as NodeJS.ErrnoException).code = 'INVALID_ISSUE_ID';
      throw err;
    }

    if (!ATTACHMENT_ACCEPTED_TYPES.has(file.mimetype)) {
      const err = new Error(`Unsupported file type: ${file.mimetype}`);
      (err as NodeJS.ErrnoException).code = 'INVALID_FILE_TYPE';
      throw err;
    }

    if (file.size > ATTACHMENT_MAX_SIZE) {
      const err = new Error('File too large');
      (err as NodeJS.ErrnoException).code = 'FILE_TOO_LARGE';
      throw err;
    }

    const issuesDir = await this.resolveIssuesDir(projectPath);
    const issueFilePath = path.join(issuesDir, `${issueId}.md`);

    // Verify issue exists
    let content: string;
    try {
      content = await fs.readFile(issueFilePath, 'utf-8');
    } catch {
      const err = new Error(`Issue not found: ${issueId}`);
      (err as NodeJS.ErrnoException).code = 'ISSUE_NOT_FOUND';
      throw err;
    }

    // Check attachment count
    const existing = extractAttachments(content);
    if (existing.length >= ATTACHMENT_MAX_COUNT) {
      const err = new Error('Maximum attachment count reached');
      (err as NodeJS.ErrnoException).code = 'MAX_ATTACHMENTS';
      throw err;
    }

    // Generate unique filename. The extension follows the accepted image type, never the
    // client's file name — a declared image/png named x.html must not be stored (and served)
    // as HTML (RU-09.1.2 v2 #2).
    const ext = mimeToExt(file.mimetype);
    const baseName = path.basename(file.originalname, path.extname(file.originalname))
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 50);
    const uniqueSuffix = crypto.randomBytes(4).toString('hex');
    const filename = `${baseName}-${uniqueSuffix}${ext}`;

    // Save file to disk
    const attachDir = await this.resolveAttachmentsDir(issuesDir, issueId);
    await fs.mkdir(attachDir, { recursive: true });
    await fs.writeFile(path.join(attachDir, filename), file.buffer);

    const attachment: IssueAttachment = {
      filename,
      // The Attachments section keeps one attachment per line, and a browser can send a
      // name with a line break in it (multer decodes `%0A`/`%0D`) — one would split the
      // entry and drop it from the list.
      originalName: file.originalname.replace(/[\r\n]+/g, ' '),
      mimeType: file.mimetype,
      size: file.size,
    };

    // Update markdown
    const updatedAttachments = [...existing, attachment];
    const updatedContent = updateAttachmentsSection(content, updatedAttachments, issueId);
    const tmpPath = `${issueFilePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(tmpPath, updatedContent, 'utf-8');
    await fs.rename(tmpPath, issueFilePath);

    return attachment;
  }

  /**
   * Remove an attachment from an issue.
   */
  async removeAttachment(projectPath: string, issueId: string, filename: string): Promise<void> {
    return withIssueLock(issueId, () => this._removeAttachment(projectPath, issueId, filename));
  }

  private async _removeAttachment(projectPath: string, issueId: string, filename: string): Promise<void> {
    if (!validateIssueId(issueId)) {
      const err = new Error('Invalid issue ID');
      (err as NodeJS.ErrnoException).code = 'INVALID_ISSUE_ID';
      throw err;
    }

    // Validate filename to prevent path traversal
    if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
      const err = new Error('Invalid filename');
      (err as NodeJS.ErrnoException).code = 'INVALID_FILENAME';
      throw err;
    }

    const issuesDir = await this.resolveIssuesDir(projectPath);
    const issueFilePath = path.join(issuesDir, `${issueId}.md`);

    let content: string;
    try {
      content = await fs.readFile(issueFilePath, 'utf-8');
    } catch {
      const err = new Error(`Issue not found: ${issueId}`);
      (err as NodeJS.ErrnoException).code = 'ISSUE_NOT_FOUND';
      throw err;
    }

    // Delete file from disk
    const attachDir = await this.resolveAttachmentsDir(issuesDir, issueId);
    try {
      await fs.unlink(path.join(attachDir, filename));
    } catch {
      // File may already be deleted, continue to update markdown
    }

    // Update markdown
    const existing = extractAttachments(content);
    const updatedAttachments = existing.filter((a) => a.filename !== filename);
    const updatedContent = updateAttachmentsSection(content, updatedAttachments, issueId);
    const tmpPath = `${issueFilePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(tmpPath, updatedContent, 'utf-8');
    await fs.rename(tmpPath, issueFilePath);
  }

  /**
   * List attachments for an issue.
   */
  async listAttachments(projectPath: string, issueId: string): Promise<IssueAttachment[]> {
    if (!validateIssueId(issueId)) {
      return [];
    }

    const issuesDir = await this.resolveIssuesDir(projectPath);
    const issueFilePath = path.join(issuesDir, `${issueId}.md`);

    try {
      const content = await fs.readFile(issueFilePath, 'utf-8');
      return extractAttachments(content);
    } catch {
      return [];
    }
  }

  /**
   * Resolve the absolute path to an attachment file (for serving).
   */
  async resolveAttachmentPath(projectPath: string, issueId: string, filename: string): Promise<string | null> {
    if (!validateIssueId(issueId)) return null;
    if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) return null;

    const issuesDir = await this.resolveIssuesDir(projectPath);
    const filePath = path.join(issuesDir, ATTACHMENTS_DIR_NAME, issueId, filename);

    try {
      await fs.access(filePath);
      return filePath;
    } catch {
      return null;
    }
  }
}

/**
 * Escape markdown link-breaking characters in display text.
 */
function escapeMarkdownLinkText(text: string): string {
  return text.replace(/[[\]\\]/g, (ch) => `\\${ch}`);
}

/**
 * Update or create the ## Attachments section in issue markdown.
 */
function updateAttachmentsSection(content: string, attachments: IssueAttachment[], issueId: string): string {
  const attachmentLines = attachments.map(
    (a) => `- [${escapeMarkdownLinkText(a.originalName)}](${ATTACHMENTS_DIR_NAME}/${issueId}/${a.filename}) <!-- size:${a.size} type:${a.mimeType} -->`
  );
  const newSection = attachments.length > 0
    ? `## Attachments\n\n${attachmentLines.join('\n')}\n`
    : '';

  // The section's own header line — a description that mentions `## Attachments` is not it
  // (RU-09.1.2 v2 #26).
  const header = findSectionHeader(content, 'Attachments');

  if (header) {
    // The section runs to the next ## header or EOF
    const end = sectionBodyEnd(content, 'Attachments', header.bodyStart);
    if (end === content.length) {
      return newSection ? content.slice(0, header.start) + newSection : content.slice(0, header.start).trimEnd() + '\n';
    }
    return newSection
      ? content.slice(0, header.start) + newSection + '\n' + content.slice(end)
      : content.slice(0, header.start) + content.slice(end);
  }

  // No existing section — append at end
  if (!newSection) return content;
  return content.trimEnd() + '\n\n' + newSection;
}

/**
 * Map MIME type to file extension.
 */
function mimeToExt(mimeType: string): string {
  switch (mimeType) {
    case 'image/png': return '.png';
    case 'image/jpeg': return '.jpg';
    case 'image/gif': return '.gif';
    case 'image/webp': return '.webp';
    default: return '.bin';
  }
}

export const issueService = new IssueService();
