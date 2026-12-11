/**
 * Story BS-40: Codex project hook approval — read Codex's own verdict on the
 * project's hooks and record the approvals a person confirmed on screen.
 *
 * Codex runs project hooks (`.codex/hooks.json`, a `hooks` table in
 * `.codex/config.toml`) only once the project is trusted AND each hook is
 * approved; until then it skips them silently. Both records live in Codex's
 * user config (`$CODEX_HOME/config.toml`). Hammoc never opens that file: every
 * read and write goes through a short-lived `codex app-server` (cwd = project
 * root) — `config/read` · `hooks/list` · `config/batchWrite` — so formatting
 * and comments stay Codex's business.
 *
 * Shapes and record forms are the Task 0 observations (codex-cli 0.159.3,
 * tests/integration/fixtures/codex-spike/run18-hook-trust-probe.jsonl):
 *  - an untrusted project carries a project layer with `disabledReason`
 *    ("… add <path> as a trusted project in …" — <path> is the git root,
 *    lowercased on Windows) and `hooks/list` omits its hooks;
 *  - project trust = upsert `projects` with `{ [path]: { trust_level } }`;
 *  - hook approval = upsert `hooks.state` with `{ [key]: { trusted_hash } }`
 *    (a quoted-segment keyPath loses the key's backslashes — not usable);
 *  - removal = replace the whole `hooks.state` table without the key
 *    (a null value is accepted but changes nothing);
 *  - a stale `expectedVersion` fails with `config_write_error_code:
 *    configVersionConflict`; an unknown method fails with -32600
 *    "unknown variant".
 *
 * No approval is ever automatic: one hook per call, the hash the user saw,
 * re-read and compared right before the write (what was confirmed = what is
 * recorded). Writes run one at a time per server. Besides the screen, only the
 * revoke is reached — by the R4 MCP tool `hammoc_harness_codex_hook_revoke`
 * (Story 61.14); approval and project trust have no tool.
 */

import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import {
  HARNESS_ERRORS,
  type CodexHookCard,
  type CodexHookHandlerType,
  type CodexHookState,
  type CodexHookTrustStatus,
  type CodexProjectTrust,
} from '@hammoc/shared';
import { CodexAppServerClient, CodexRpcError } from './codexAppServerClient.js';
import { codexCliService } from './codexCliService.js';
import { hasCodexProjectHooks } from './harnessOnboardingService.js';
import { resolveProjectClaudeMdPath } from '../utils/harnessPaths.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('codexHookTrustService');

/** Summary reads (overview notice · onboarding axis) are reused this long while the hook files
 *  stay as they were (SR-C v2 #12); writes drop them. */
const SUMMARY_TTL_MS = 30_000;

/** The project hook files a state is read from — {@link CodexHookTrustService.hookFiles}' candidates. */
function hookFileCandidates(root: string): string[] {
  return [path.join(root, '.codex', 'hooks.json'), path.join(root, '.codex', 'config.toml')];
}

/** The hook files as they are on disk now: a summary read of other files is not reused. */
async function hookFilesStamp(root: string): Promise<string> {
  const stamps = await Promise.all(hookFileCandidates(root).map(async (file) => {
    try {
      const st = await fs.stat(file);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return 'absent';
    }
  }));
  return stamps.join('|');
}

/** Transport surface this service drives (subset of CodexAppServerClient) — DI seam for tests. */
export type CodexHookClient = Pick<CodexAppServerClient, 'start' | 'request' | 'shutdown'>;

export interface CodexHookTrustServiceDeps {
  appServerClientFactory?: (opts: { binaryPath: string; cwd: string }) => CodexHookClient;
  resolveCodexPath?: () => string | null;
  resolveProjectRoot?: (projectSlug: string) => Promise<string>;
  now?: () => number;
}

interface ConfigLayer {
  name?: { type?: string; dotCodexFolder?: string };
  version?: string;
  config?: Record<string, unknown> | null;
  disabledReason?: string | null;
}

interface RawHook {
  key?: unknown;
  currentHash?: unknown;
  trustStatus?: unknown;
  source?: unknown;
  sourcePath?: unknown;
  eventName?: unknown;
  matcher?: unknown;
  handlerType?: unknown;
  command?: unknown;
  server?: unknown;
  tool?: unknown;
  timeoutSec?: unknown;
  statusMessage?: unknown;
  enabled?: unknown;
  isManaged?: unknown;
}

/** One read through an open app-server: the state plus what a write needs. */
interface Snapshot {
  state: CodexHookState;
  /** Version of the user config layer — the `expectedVersion` of the next write. */
  userVersion?: string;
  userConfig: Record<string, unknown>;
}

const TRUST_STATUSES: readonly CodexHookTrustStatus[] = ['managed', 'untrusted', 'trusted', 'modified'];
const HANDLER_TYPES: readonly CodexHookHandlerType[] = ['command', 'mcpTool', 'prompt', 'agent'];
const TRUST_TARGET_RE = /add (.+?) as a trusted project/;

function throwMapped(code: string, message: string, extras?: Record<string, unknown>): never {
  const err = new Error(message) as NodeJS.ErrnoException & Record<string, unknown>;
  err.code = code;
  if (extras) Object.assign(err, extras);
  throw err;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const samePath = (a: string, b: string): boolean =>
  process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);

/** The installed Codex predates the method (-32600 "unknown variant" on 0.159.3; -32601 per JSON-RPC). */
function isUnsupported(error: unknown): boolean {
  if (!(error instanceof CodexRpcError)) return false;
  const { code, message } = error.rpcError;
  return code === -32601 || /unknown variant|method not found/i.test(message ?? '');
}

function isVersionConflict(error: unknown): boolean {
  if (!(error instanceof CodexRpcError)) return false;
  const data = error.rpcError.data;
  return isObject(data) && data.config_write_error_code === 'configVersionConflict';
}

function toCard(raw: RawHook): CodexHookCard | null {
  const key = str(raw.key);
  const currentHash = str(raw.currentHash);
  if (!key || !currentHash) return null;
  const trustStatus = TRUST_STATUSES.includes(raw.trustStatus as CodexHookTrustStatus)
    ? (raw.trustStatus as CodexHookTrustStatus)
    : 'untrusted';
  const handlerType = HANDLER_TYPES.includes(raw.handlerType as CodexHookHandlerType)
    ? (raw.handlerType as CodexHookHandlerType)
    : 'command';
  const source = str(raw.source) ?? 'unknown';
  const isManaged = raw.isManaged === true;
  return {
    key,
    currentHash,
    trustStatus,
    source,
    sourcePath: str(raw.sourcePath) ?? '',
    eventName: str(raw.eventName) ?? '',
    matcher: str(raw.matcher) ?? null,
    handlerType,
    ...(handlerType === 'command' && str(raw.command) !== undefined ? { command: str(raw.command) } : {}),
    ...(handlerType === 'mcpTool' && str(raw.server) ? { mcpServer: str(raw.server) } : {}),
    ...(handlerType === 'mcpTool' && str(raw.tool) ? { mcpTool: str(raw.tool) } : {}),
    timeoutSec: typeof raw.timeoutSec === 'number' ? raw.timeoutSec : 0,
    statusMessage: str(raw.statusMessage) ?? null,
    enabled: raw.enabled !== false,
    isManaged,
    actionable: source === 'project' && !isManaged,
  };
}

const isPending = (c: CodexHookCard): boolean =>
  c.actionable && c.enabled && (c.trustStatus === 'untrusted' || c.trustStatus === 'modified');

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

export class CodexHookTrustService {
  private readonly clientFactory: (opts: { binaryPath: string; cwd: string }) => CodexHookClient;
  private readonly resolveCodexPath: () => string | null;
  private readonly resolveProjectRoot: (projectSlug: string) => Promise<string>;
  private readonly now: () => number;

  private readonly inFlight = new Map<string, Promise<CodexHookState>>();
  private readonly summaryMemo = new Map<string, { state: CodexHookState; at: number; stamp: string }>();
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(deps: CodexHookTrustServiceDeps = {}) {
    this.clientFactory = deps.appServerClientFactory ?? ((opts) => new CodexAppServerClient(opts));
    this.resolveCodexPath = deps.resolveCodexPath ?? (() => codexCliService.resolveCodexPath());
    this.resolveProjectRoot =
      deps.resolveProjectRoot ?? (async (slug) => (await resolveProjectClaudeMdPath(slug)).resolvedRoot);
    this.now = deps.now ?? Date.now;
  }

  /**
   * The project's Codex hook state. Throws only when the project itself cannot
   * be resolved (HARNESS_ROOT_MISSING / HARNESS_PATH_DENIED); every Codex-side
   * failure is an `availability` value. `summary` drops the card list, may be
   * served from a 30 s memo, and spawns nothing when there are no hook files.
   */
  async getState(projectSlug: string, opts: { summary?: boolean } = {}): Promise<CodexHookState> {
    const root = await this.resolveProjectRoot(projectSlug);
    const summary = opts.summary === true;
    const flightKey = `${summary ? 's' : 'f'}:${root}`;

    if (summary) {
      const memo = this.summaryMemo.get(root);
      if (memo && this.now() - memo.at < SUMMARY_TTL_MS && memo.stamp === await hookFilesStamp(root)) return memo.state;
    }
    const running = this.inFlight.get(flightKey);
    if (running) return running;

    const promise = this.readState(root, summary).finally(() => this.inFlight.delete(flightKey));
    this.inFlight.set(flightKey, promise);
    return promise;
  }

  /** Record one hook's approval — the hash the user confirmed, compared against a fresh read. */
  async approve(input: { projectSlug: string; key: string; expectedHash: string; acknowledged?: unknown }): Promise<CodexHookState> {
    if (input.acknowledged !== true) {
      throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'approval requires the confirmation flag', {
        cause: 'not-acknowledged',
      });
    }
    return this.write(input.projectSlug, 'approve', async (client, root, snap) => {
      const card = this.requireActionable(snap, input.key);
      if (card.currentHash !== input.expectedHash) {
        throwMapped(HARNESS_ERRORS.HARNESS_CODEX_HOOK_CHANGED.code, 'the hook changed since it was shown', {
          details: { hook: card },
        });
      }
      if (card.trustStatus === 'trusted') return snap; // already recorded with this very hash
      await this.batchWrite(client, snap, {
        keyPath: 'hooks.state',
        value: { [input.key]: { trusted_hash: input.expectedHash } },
        mergeStrategy: 'upsert',
      });
      const after = await this.snapshot(client, root);
      if (after.state.hooks.find((c) => c.key === input.key)?.trustStatus !== 'trusted') {
        throwMapped(HARNESS_ERRORS.HARNESS_WRITE_ERROR.code, 'Codex did not report the hook as trusted after the write', {
          cause: 'not-applied',
        });
      }
      return after;
    });
  }

  /** Remove one approved project hook's approval record. */
  async revoke(input: { projectSlug: string; key: string }): Promise<CodexHookState> {
    return this.write(input.projectSlug, 'revoke', async (client, root, snap) => {
      const card = this.requireActionable(snap, input.key);
      if (card.trustStatus !== 'trusted') {
        throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'only an approved hook can be revoked', { cause: 'not-approved' });
      }
      const hooks = isObject(snap.userConfig.hooks) ? snap.userConfig.hooks : {};
      const state = isObject(hooks.state) ? { ...hooks.state } : {};
      if (!(input.key in state)) {
        // The approval lives somewhere Hammoc does not write (another layer).
        throwMapped(HARNESS_ERRORS.HARNESS_WRITE_ERROR.code, 'the approval is not recorded in the Codex user config', {
          cause: 'not-in-user-config',
        });
      }
      delete state[input.key];
      await this.batchWrite(client, snap, { keyPath: 'hooks.state', value: state, mergeStrategy: 'replace' });
      const after = await this.snapshot(client, root);
      if (after.state.hooks.find((c) => c.key === input.key)?.trustStatus === 'trusted') {
        throwMapped(HARNESS_ERRORS.HARNESS_WRITE_ERROR.code, 'Codex still reports the hook as trusted after the write', {
          cause: 'not-applied',
        });
      }
      return after;
    });
  }

  /** Record project trust for the path Codex asks for — the one the user saw. */
  async trustProject(input: { projectSlug: string; trustTarget: string }): Promise<CodexHookState> {
    return this.write(input.projectSlug, 'trust-project', async (client, root, snap) => {
      if (snap.state.projectTrust !== 'untrusted') return snap; // idempotent
      if (snap.state.trustTarget !== input.trustTarget) {
        throwMapped(HARNESS_ERRORS.HARNESS_CODEX_HOOK_CHANGED.code, 'the trust target changed since it was shown', {
          details: { state: snap.state },
        });
      }
      const previousProjects = isObject(snap.userConfig.projects) ? snap.userConfig.projects : {};
      const written = await this.batchWrite(client, snap, {
        keyPath: 'projects',
        value: { [input.trustTarget]: { trust_level: 'trusted' } },
        mergeStrategy: 'upsert',
      });
      const after = await this.snapshot(client, root);
      if (after.state.projectTrust !== 'trusted') {
        // Do not leave a trust entry Codex does not honour — put the table back.
        await this.batchWrite(client, { ...snap, userVersion: written }, {
          keyPath: 'projects',
          value: previousProjects,
          mergeStrategy: 'replace',
        }).catch((error) => log.warn(`trust-project rollback failed: ${(error as Error).message}`));
        throwMapped(HARNESS_ERRORS.HARNESS_WRITE_ERROR.code, 'Codex did not enable the project layer after the write', {
          cause: 'not-applied',
        });
      }
      return after;
    });
  }

  // ---- internals -------------------------------------------------------------

  private requireActionable(snap: Snapshot, key: string): CodexHookCard {
    if (snap.state.projectTrust === 'untrusted') {
      throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'the project is not trusted by Codex', { cause: 'project-untrusted' });
    }
    const card = snap.state.hooks.find((c) => c.key === key);
    if (!card) throwMapped(HARNESS_ERRORS.HARNESS_HOOK_NOT_FOUND.code, 'Codex does not report this hook');
    if (!card.actionable) {
      throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'only project hooks Codex does not manage can be changed here', {
        cause: 'not-actionable',
      });
    }
    return card;
  }

  /** Returns the version Codex reports for the written user config. */
  private async batchWrite(
    client: CodexHookClient,
    snap: Pick<Snapshot, 'userVersion'>,
    edit: { keyPath: string; value: unknown; mergeStrategy: 'upsert' | 'replace' },
  ): Promise<string | undefined> {
    try {
      const result = (await client.request('config/batchWrite', {
        edits: [edit],
        ...(snap.userVersion ? { expectedVersion: snap.userVersion } : {}),
      })) as { version?: unknown } | undefined;
      return str(result?.version);
    } catch (error) {
      if (isVersionConflict(error)) {
        throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'the Codex config changed since it was read');
      }
      throwMapped(HARNESS_ERRORS.HARNESS_WRITE_ERROR.code, `Codex config write failed: ${(error as Error).message}`);
    }
  }

  /** Serialize writes server-wide; each opens its own app-server and re-reads first. */
  private write(
    projectSlug: string,
    action: string,
    body: (client: CodexHookClient, root: string, snap: Snapshot) => Promise<Snapshot>,
  ): Promise<CodexHookState> {
    const run = async (): Promise<CodexHookState> => {
      const root = await this.resolveProjectRoot(projectSlug);
      const binaryPath = this.resolveCodexPath();
      if (!binaryPath) throwMapped(HARNESS_ERRORS.HARNESS_CODEX_UNAVAILABLE.code, 'Codex CLI not found');
      const client = this.clientFactory({ binaryPath, cwd: root });
      try {
        let snap: Snapshot;
        try {
          await client.start();
          snap = await this.snapshot(client, root);
        } catch (error) {
          throwMapped(HARNESS_ERRORS.HARNESS_CODEX_UNAVAILABLE.code, `Codex could not be read: ${(error as Error).message}`);
        }
        const result = await body(client, root, snap);
        log.info(`codex hook ${action} ok (project=${projectSlug})`);
        return result.state;
      } catch (error) {
        log.warn(`codex hook ${action} refused (project=${projectSlug}): ${(error as NodeJS.ErrnoException).code ?? 'error'}`);
        throw error;
      } finally {
        this.summaryMemo.clear();
        await client.shutdown().catch(() => {
          /* best-effort teardown */
        });
      }
    };
    const next = this.writeChain.then(run, run);
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  private async hookFiles(root: string): Promise<{ files: string[]; present: boolean }> {
    const candidates = hookFileCandidates(root);
    const files: string[] = [];
    for (const file of candidates) {
      try {
        if ((await fs.stat(file)).isFile()) files.push(file);
      } catch {
        /* absent */
      }
    }
    let present: boolean;
    try {
      present = await hasCodexProjectHooks(root);
    } catch {
      // An unparsable hooks.json is still a hook file — Codex reports the parse error.
      present = files.length > 0;
    }
    return { files: present ? files : [], present };
  }

  private async readState(root: string, summary: boolean): Promise<CodexHookState> {
    // Taken before the read: a file changed while it runs leaves a memo that no longer matches.
    const stamp = summary ? await hookFilesStamp(root) : '';
    const { files, present } = await this.hookFiles(root);
    const base: CodexHookState = {
      availability: 'ok',
      hasProjectHookFiles: present,
      hookFiles: files,
      projectTrust: 'not-applicable',
      hooks: [],
      warnings: [],
      errors: [],
      pendingCount: null,
      needsAttention: false,
      signature: null,
    };
    const binaryPath = this.resolveCodexPath();
    if (!binaryPath) return { ...base, availability: 'cli-missing' };
    if (summary && !present) return base; // nothing to approve — not worth an app-server

    const client = this.clientFactory({ binaryPath, cwd: root });
    try {
      await client.start();
      const snap = await this.snapshot(client, root, files);
      const state = summary ? { ...snap.state, hooks: [] } : snap.state;
      if (summary) this.summaryMemo.set(root, { state, at: this.now(), stamp });
      return state;
    } catch (error) {
      if (isUnsupported(error)) return { ...base, availability: 'unsupported' };
      const message = error instanceof Error ? error.message : 'Codex hook read failed.';
      log.warn(`Codex hook state read failed: ${message}`);
      return { ...base, availability: 'probe-failed', errorMessage: message };
    } finally {
      await client.shutdown().catch(() => {
        /* best-effort teardown */
      });
    }
  }

  /** config/read (trust) → hooks/list when trusted → the state. Throws on any RPC failure. */
  private async snapshot(client: CodexHookClient, root: string, knownFiles?: string[]): Promise<Snapshot> {
    const { files, present } = knownFiles ? { files: knownFiles, present: knownFiles.length > 0 } : await this.hookFiles(root);
    const read = (await client.request('config/read', { cwd: root, includeLayers: true })) as
      | { layers?: ConfigLayer[] | null }
      | undefined;
    const layers = read?.layers ?? [];
    const userLayer = layers.find((l) => l.name?.type === 'user');
    const projectLayers = layers.filter((l) => l.name?.type === 'project');
    // Prefer this project's own `.codex` layer; a parent folder's layer speaks for it otherwise.
    const ownLayer = projectLayers.find((l) => l.name?.dotCodexFolder && samePath(l.name.dotCodexFolder, path.join(root, '.codex')));
    const judged = ownLayer ?? projectLayers[0];

    let projectTrust: CodexProjectTrust = 'not-applicable';
    let trustTarget: string | undefined;
    if (judged) {
      if (judged.disabledReason) {
        projectTrust = 'untrusted';
        trustTarget = judged.disabledReason.match(TRUST_TARGET_RE)?.[1] ?? root;
      } else {
        projectTrust = 'trusted';
      }
    }

    let hooks: CodexHookCard[] = [];
    let warnings: string[] = [];
    let errors: Array<{ path: string; message: string }> = [];
    if (projectTrust !== 'untrusted') {
      const listed = (await client.request('hooks/list', { cwds: [root] })) as
        | { data?: Array<{ hooks?: RawHook[]; warnings?: unknown[]; errors?: Array<{ path?: unknown; message?: unknown }> }> }
        | undefined;
      const entry = listed?.data?.[0];
      hooks = (entry?.hooks ?? []).map(toCard).filter((c): c is CodexHookCard => c !== null);
      warnings = (entry?.warnings ?? []).filter((w): w is string => typeof w === 'string');
      errors = (entry?.errors ?? []).map((e) => ({ path: str(e.path) ?? '', message: str(e.message) ?? '' }));
    }

    const pending = hooks.filter(isPending);
    const pendingCount = projectTrust === 'untrusted' ? null : pending.length;
    const needsAttention = present && (projectTrust === 'untrusted' || (pendingCount ?? 0) > 0);
    const signature = needsAttention ? await this.signature(projectTrust, pending, files) : null;

    return {
      state: {
        availability: 'ok',
        hasProjectHookFiles: present,
        hookFiles: files,
        projectTrust,
        ...(trustTarget !== undefined ? { trustTarget } : {}),
        hooks,
        warnings,
        errors,
        pendingCount,
        needsAttention,
        signature,
      },
      userVersion: str(userLayer?.version),
      userConfig: isObject(userLayer?.config) ? userLayer.config : {},
    };
  }

  /**
   * Same pending set ⇒ same value. Trusted: the sorted `key:hash` list of the
   * pending hooks. Untrusted (Codex lists nothing): the hook files' bytes.
   */
  private async signature(trust: CodexProjectTrust, pending: CodexHookCard[], files: string[]): Promise<string> {
    if (trust !== 'untrusted') {
      return sha256('pending\n' + pending.map((c) => `${c.key}:${c.currentHash}`).sort().join('\n'));
    }
    const parts: Buffer[] = [Buffer.from('untrusted\n')];
    for (const file of files) {
      parts.push(Buffer.from(`${path.basename(file)}\n`));
      parts.push(await fs.readFile(file).catch(() => Buffer.alloc(0)));
    }
    return sha256(Buffer.concat(parts));
  }
}

export const codexHookTrustService = new CodexHookTrustService();
