import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import {
  AuthConfig,
  AuthConfigError,
  MIN_PASSWORD_LENGTH,
  PasswordValidationResult,
} from '@hammoc/shared';

const HAMMOC_DIR = '.hammoc';
const CONFIG_FILE = 'config.json';
const BCRYPT_ROUNDS = 10;
/** bcrypt reads only this many bytes of its input and silently ignores the rest. */
const BCRYPT_MAX_INPUT_BYTES = 72;
/**
 * How often the config file is re-checked for a version written by another
 * process while anything is subscribed to version changes (see
 * {@link onSecretVersionChange}). One stat per tick.
 */
const SECRET_VERSION_POLL_MS = 2_000;

function configFilePath(): string {
  return path.join(os.homedir(), HAMMOC_DIR, CONFIG_FILE);
}

/**
 * What actually goes into bcrypt. A password longer than bcrypt's 72-byte input
 * is digested first, so every byte of it counts — otherwise a change that only
 * edits the tail beyond byte 72 "succeeds" while the old password keeps
 * matching the new hash. Base64 SHA-256 is 44 ASCII bytes: inside the limit,
 * no NUL bytes. Passwords within the limit are hashed as-is, exactly as before.
 */
function bcryptInput(password: string): string {
  return Buffer.byteLength(password, 'utf8') > BCRYPT_MAX_INPUT_BYTES
    ? crypto.createHash('sha256').update(password, 'utf8').digest('base64')
    : password;
}

/**
 * Write config.json readable by its owner only. It holds the session signing
 * key — whoever can read it can mint a signed-in cookie — next to the password
 * hash and a saved API key, so another account on a shared Linux machine must
 * not be able to read it. On Windows the mode only toggles the read-only flag,
 * which 0o600 leaves off; the profile ACL does the protecting.
 *
 * Written to a temp file in the same directory and renamed over the target:
 * an in-place rewrite that died mid-write (ENOSPC, a killed process) left a
 * truncated file, and a truncated config reads as "no password, no API key,
 * session version 1" — the password hash, the session key and the saved API
 * key all gone at once. The temp file is always new, so its creation mode is
 * the final mode; the rename never exposes the target with wider permissions.
 * Every writer of config.json goes through here.
 */
export function writeAuthConfigFile(data: unknown): void {
  const dir = path.join(os.homedir(), HAMMOC_DIR);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const file = configFilePath();
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // The temp file may never have been created.
    }
    throw err;
  }
}

/**
 * Process-wide cache of the config's secretVersion. Login stamps this value
 * into the session and the session middleware compares every request against
 * it, so a password change (which bumps the version on disk AND here)
 * invalidates every previously issued cookie immediately — no restart window
 * in which a stolen session keeps working. Module-level on purpose: several
 * AuthConfigService instances exist, but the version is one per process.
 *
 * The cache is keyed on the config file's mtime+size, so a change written by
 * ANOTHER process — `hammoc --reset-password` run while this server is up —
 * is picked up on the next request, or within {@link SECRET_VERSION_POLL_MS}
 * while open WebSocket connections are subscribed, instead of waiting for a
 * restart.
 *
 * The version never moves backwards within a process. Revocation rests on it
 * rising: a config that vanished or became unreadable used to read as version
 * 1 again, so a cookie stamped 1 and revoked by a later password change was
 * accepted again. A missing or unreadable config instead counts as one more
 * revocation (every session issued so far dies), and a config whose version
 * trails what this process already honoured is read at the higher value.
 */
let cachedSecretVersion: { version: number; stamp: string } | null = null;

const secretVersionListeners = new Set<() => void>();
let secretVersionPoll: ReturnType<typeof setInterval> | null = null;

function configStamp(): string {
  try {
    const stat = fs.statSync(configFilePath());
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'missing';
  }
}

/**
 * Record the version on disk and tell listeners when it moved. Listeners end
 * what the old version authorized beyond a single request — the open
 * WebSocket connections.
 */
function adoptSecretVersion(version: number, stamp: string = configStamp()): void {
  const previous = cachedSecretVersion?.version;
  cachedSecretVersion = { version, stamp };
  if (previous === undefined || previous === version) return;
  for (const listener of secretVersionListeners) {
    try {
      listener();
    } catch {
      // One failing listener must not keep the others from revoking.
    }
  }
}

export function getCurrentSecretVersion(): number {
  // Stamp taken BEFORE the read: a write landing in between leaves a newer
  // stamp on disk than the one cached, so the next call reads again.
  const stamp = configStamp();
  if (cachedSecretVersion === null || cachedSecretVersion.stamp !== stamp) {
    const previous = cachedSecretVersion?.version;
    const config = new AuthConfigService().getConfig();
    const version = config
      ? Math.max(config.secretVersion || 1, previous ?? 1)
      : previous === undefined ? 1 : previous + 1;
    adoptSecretVersion(version, stamp);
  }
  return cachedSecretVersion!.version;
}

/**
 * The version a write of `existing` must carry to revoke every session issued
 * so far — one above both the file's own value and what this process honours
 * (they differ after the config vanished, see {@link cachedSecretVersion}).
 */
function nextSecretVersion(existing: AuthConfig | null): number {
  return Math.max(existing?.secretVersion || 1, getCurrentSecretVersion()) + 1;
}

/**
 * Subscribe to secret-version changes (a password change in this process, or
 * one written by another process). Returns the unsubscribe function.
 *
 * While anyone is subscribed the config file is re-checked every
 * {@link SECRET_VERSION_POLL_MS}: the subscribers are the open WebSocket
 * connections, and those make no HTTP request on their own — waiting for "the
 * next request" left a socket opened with a stolen cookie chatting after the
 * owner ran `--reset-password` from another process, for as long as nobody
 * loaded a page.
 */
export function onSecretVersionChange(listener: () => void): () => void {
  secretVersionListeners.add(listener);
  if (secretVersionPoll === null) {
    secretVersionPoll = setInterval(() => {
      try {
        getCurrentSecretVersion();
      } catch {
        // A failed check is retried on the next tick.
      }
    }, SECRET_VERSION_POLL_MS);
    secretVersionPoll.unref?.();
  }
  return () => {
    secretVersionListeners.delete(listener);
    if (secretVersionListeners.size === 0 && secretVersionPoll !== null) {
      clearInterval(secretVersionPoll);
      secretVersionPoll = null;
    }
  };
}

/** Test seam: forget the cached version so each case reads its own config. */
export function resetSecretVersionCacheForTests(): void {
  cachedSecretVersion = null;
}

/**
 * 패스워드 설정 관리 서비스
 * @description ~/.hammoc/config.json 파일을 통해 패스워드를 관리
 */
export class AuthConfigService {
  /**
   * 설정 파일 경로 반환
   */
  getConfigPath(): string {
    return configFilePath();
  }

  /**
   * 설정 디렉토리가 없으면 생성
   */
  ensureConfigDirectory(): void {
    const configDir = path.join(os.homedir(), HAMMOC_DIR);
    if (!fs.existsSync(configDir)) {
      // Owner-only, like the secrets written into it (see writeAuthConfigFile).
      fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    }
  }

  /**
   * 패스워드가 설정되어 있는지 확인
   */
  isPasswordConfigured(): boolean {
    const configPath = this.getConfigPath();
    if (!fs.existsSync(configPath)) {
      return false;
    }

    try {
      const config = this.getConfig();
      return config !== null && !!config.passwordHash;
    } catch {
      return false;
    }
  }

  /**
   * 패스워드 유효성 검증
   */
  validatePassword(password: string): PasswordValidationResult {
    if (!password || password.length === 0) {
      return {
        valid: false,
        error: 'PASSWORD_EMPTY',
      };
    }

    if (password.length < MIN_PASSWORD_LENGTH) {
      return {
        valid: false,
        error: 'PASSWORD_TOO_SHORT',
      };
    }

    return { valid: true };
  }

  /**
   * 패스워드 설정 (최초 설정)
   * 세션 시크릿도 함께 생성
   */
  async setPassword(password: string): Promise<void> {
    const validation = this.validatePassword(password);
    if (!validation.valid) {
      throw new AuthConfigError(validation.error as 'PASSWORD_EMPTY' | 'PASSWORD_TOO_SHORT');
    }

    this.ensureConfigDirectory();

    const hash = await bcrypt.hash(bcryptInput(password), BCRYPT_ROUNDS);
    // Read AFTER the hash and write with no await in between: a config read
    // before the hash and written after it put back whatever it saw, erasing an
    // API key saved (or a version bumped) while bcrypt ran.
    const existingConfig = this.getConfig();
    const now = new Date().toISOString();
    // Preserve existing session secret if server already generated one via getSessionSecret()
    const sessionSecret = existingConfig?.sessionSecret || crypto.randomBytes(32).toString('hex');

    // Spread the existing config FIRST: config.json also carries fields other
    // surfaces persist (e.g. anthropicApiKey from /api/config/api-key), and a
    // from-scratch object here silently wiped them on every password set.
    const config: AuthConfig = {
      ...existingConfig,
      passwordHash: hash,
      createdAt: existingConfig?.createdAt || now,
      updatedAt: now,
      sessionSecret,
      // Never below what this process already honours — a setup after the
      // config vanished must not restart the count that revocation rests on.
      secretVersion: Math.max(existingConfig?.secretVersion || 1, getCurrentSecretVersion()),
    };

    writeAuthConfigFile(config);
    adoptSecretVersion(config.secretVersion ?? 1);
  }

  /**
   * 패스워드 검증
   */
  async verifyPassword(password: string): Promise<boolean> {
    const config = this.getConfig();
    if (!config) {
      return false;
    }

    if (await bcrypt.compare(bcryptInput(password), config.passwordHash)) return true;
    // A hash written before long passwords were digested was made from the raw
    // (truncated) password — keep it verifiable until the next change replaces it.
    return bcryptInput(password) !== password && bcrypt.compare(password, config.passwordHash);
  }

  /**
   * 패스워드 재설정 (패스워드 변경)
   * 패스워드 변경 시 세션 시크릿도 함께 갱신하여 모든 기존 세션을 무효화
   * [Source: Story 2.4 - Task 3]
   * @returns requireRestart: true (서버 재시작 필요)
   */
  async resetPassword(newPassword: string): Promise<{ requireRestart: boolean }> {
    const validation = this.validatePassword(newPassword);
    if (!validation.valid) {
      throw new AuthConfigError(validation.error as 'PASSWORD_EMPTY' | 'PASSWORD_TOO_SHORT');
    }

    if (!this.getConfig()) {
      throw new AuthConfigError('CONFIG_NOT_FOUND');
    }

    const hash = await bcrypt.hash(bcryptInput(newPassword), BCRYPT_ROUNDS);
    // Read AFTER the hash, then build and write with no await in between, so
    // this read-modify-write cannot interleave with another one. Read before
    // the hash, two overlapping changes both wrote "version n+1" (the second
    // password then left the first one's sessions alive, with no socket
    // revocation), and an API key saved while bcrypt ran was written away.
    const existingConfig = this.getConfig();
    if (!existingConfig) {
      throw new AuthConfigError('CONFIG_NOT_FOUND');
    }
    const now = new Date().toISOString();
    const newSecret = crypto.randomBytes(32).toString('hex');

    // Atomically save password and session secret together. Spread the
    // existing config first — other persisted fields (anthropicApiKey etc.)
    // must survive a password change.
    const config: AuthConfig = {
      ...existingConfig,
      passwordHash: hash,
      createdAt: existingConfig.createdAt,
      updatedAt: now,
      sessionSecret: newSecret,
      secretVersion: nextSecretVersion(existingConfig),
    };

    writeAuthConfigFile(config);
    // Live invalidation: the session middleware compares sessions against this
    // version, so every pre-change cookie dies NOW, not at the next restart —
    // and the change listeners drop the WebSocket connections those cookies opened.
    adoptSecretVersion(config.secretVersion ?? 1);

    return { requireRestart: true };
  }

  /**
   * 세션 시크릿 조회 (없으면 생성)
   * [Source: Story 2.4 - Task 2]
   */
  async getSessionSecret(): Promise<string> {
    const config = this.getConfig();

    if (config?.sessionSecret) {
      return config.sessionSecret;
    }

    // Generate new secret if not exists
    const secret = crypto.randomBytes(32).toString('hex');
    this.ensureConfigDirectory();

    const newConfig: AuthConfig = {
      ...config,
      passwordHash: config?.passwordHash || '',
      createdAt: config?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      sessionSecret: secret,
      secretVersion: Math.max(config?.secretVersion || 1, getCurrentSecretVersion()),
    };

    writeAuthConfigFile(newConfig);
    adoptSecretVersion(newConfig.secretVersion ?? 1);
    return secret;
  }

  /**
   * 세션 시크릿 갱신 (모든 세션 무효화)
   * [Source: Story 2.4 - Task 3]
   */
  async rotateSessionSecret(): Promise<string> {
    const config = this.getConfig();
    if (!config) {
      throw new AuthConfigError('CONFIG_NOT_FOUND');
    }

    const newSecret = crypto.randomBytes(32).toString('hex');

    const updatedConfig: AuthConfig = {
      ...config,
      sessionSecret: newSecret,
      secretVersion: nextSecretVersion(config),
      updatedAt: new Date().toISOString(),
    };

    writeAuthConfigFile(updatedConfig);
    adoptSecretVersion(updatedConfig.secretVersion ?? 1);
    return newSecret;
  }

  /**
   * 설정 파일 읽기
   */
  getConfig(): AuthConfig | null {
    const configPath = this.getConfigPath();
    if (!fs.existsSync(configPath)) {
      return null;
    }

    try {
      const content = fs.readFileSync(configPath, 'utf-8');
      return JSON.parse(content) as AuthConfig;
    } catch {
      return null;
    }
  }
}
