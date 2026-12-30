/**
 * ISSUE-193: what the G2 accessory keeps on disk, in the Hammoc data folder (`~/.hammoc`,
 * HAMMOC_HOME_OVERRIDE-aware).
 *
 *   - `g2.json`             — on/off, relay address, the glasses settings (the bridge's
 *                             glasses-settings.json) and the voice usage (its stt-usage.json)
 *   - `g2-credentials.json` — secrets only: the Soniox API key and the host identity (Ed25519
 *                             key pair, room id, E2E key)
 *
 * Two files for the reason backup-credentials.json exists (backupSettingsService): backups
 * exclude secrets per FILE (backupPlan CREDENTIAL_EXCLUSIONS), so secrets get a file of their
 * own. After a restore the credentials are simply absent: the identity is minted again (phones
 * pair again) and the Soniox key is entered again — credentials are re-issued, not restored.
 *
 * Writes are temp-file + rename, serialized in-process. The credentials file is written owner-only
 * (0600), like the session secret in config.json; on Windows the profile ACL protects both.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { getHammocHomeRoot } from '../../utils/harnessPaths.js';
import { createLogger } from '../../utils/logger.js';
import { newE2eKey } from './e2e.js';
import { DEFAULT_SETTINGS, SETTING_OPTIONS, type GlassesSettings, type SettingKey } from './protocol.js';

const log = createLogger('g2');

export const G2_SETTINGS_FILE = 'g2.json';
export const G2_CREDENTIALS_FILE = 'g2-credentials.json';
export const DEFAULT_RELAY_URL = 'wss://relay.hammoc.dev';
/** Region prefix of the room id. Fixed from the start so regions can be added later (design 9.4). */
export const RELAY_REGION = 'ap';

/** G2 microphone audio: 16kHz × 16bit mono = 32,000 bytes per second. */
const BYTES_PER_SECOND = 32_000;

export interface RelayIdentity {
  /** `<region>-<base64url(SHA-256(public key))>` */
  room: string;
  /** Ed25519 public key, 32 bytes (base64url). */
  publicKey: string;
  /** Ed25519 private key, PKCS#8 DER (base64url). */
  privateKey: string;
  /** E2E key (base64url, 32 bytes). Handed to the plugin by pairing. */
  e2eKey: string;
}

/** Voice sent to recognition, accumulated (Soniox bills by audio length — an estimate for the glasses). */
export interface SttUsage {
  seconds: number;
  count: number;
  /** When counting started (ISO). */
  since: string;
}

interface SettingsFile {
  enabled: boolean;
  /** Absent = DEFAULT_RELAY_URL. */
  relayUrl?: string;
  glasses: GlassesSettings;
  sttUsage: SttUsage;
}

interface CredentialsFile {
  sonioxApiKey?: string;
  identity?: RelayIdentity;
}

/** A relay address the plugin accepts: the pairing format requires `wss://` (shared/pairing.ts). */
export function isValidRelayUrl(value: string): boolean {
  if (!/^wss:\/\//i.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'wss:' && url.hostname.length > 0 && !url.search && !url.hash;
  } catch {
    return false;
  }
}

export function mintIdentity(region = RELAY_REGION): RelayIdentity {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return {
    room: `${region}-${createHash('sha256').update(raw).digest('base64url')}`,
    publicKey: raw.toString('base64url'),
    privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
    e2eKey: newE2eKey(),
  };
}

function isIdentity(value: unknown, region: string): value is RelayIdentity {
  const id = value as Partial<RelayIdentity> | undefined;
  return (
    typeof id?.room === 'string' &&
    id.room.startsWith(`${region}-`) &&
    typeof id.publicKey === 'string' &&
    typeof id.privateKey === 'string' &&
    typeof id.e2eKey === 'string'
  );
}

function isAllowedSetting(key: SettingKey, value: string | null): boolean {
  return SETTING_OPTIONS[key].some((o) => o.value === value);
}

export class G2Store {
  private settings: SettingsFile = G2Store.defaults();
  private credentials: CredentialsFile = {};
  private loaded = false;
  private writeChain: Promise<void> = Promise.resolve();

  private static defaults(): SettingsFile {
    return {
      enabled: false,
      glasses: { ...DEFAULT_SETTINGS },
      sttUsage: { seconds: 0, count: 0, since: new Date().toISOString() },
    };
  }

  private dir(): string {
    return getHammocHomeRoot();
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    const saved = await this.readJson<Partial<SettingsFile>>(G2_SETTINGS_FILE);
    const base = G2Store.defaults();
    if (saved) {
      base.enabled = saved.enabled === true;
      if (typeof saved.relayUrl === 'string' && isValidRelayUrl(saved.relayUrl)) base.relayUrl = saved.relayUrl;
      for (const key of Object.keys(DEFAULT_SETTINGS) as SettingKey[]) {
        const value = saved.glasses?.[key];
        if (saved.glasses && key in saved.glasses && isAllowedSetting(key, value ?? null)) base.glasses[key] = value ?? null;
      }
      const u = saved.sttUsage;
      if (u && typeof u.seconds === 'number' && typeof u.count === 'number' && typeof u.since === 'string') base.sttUsage = { ...u };
    }
    this.settings = base;
    const creds = await this.readJson<CredentialsFile>(G2_CREDENTIALS_FILE);
    this.credentials = {
      ...(typeof creds?.sonioxApiKey === 'string' && creds.sonioxApiKey ? { sonioxApiKey: creds.sonioxApiKey } : {}),
      ...(isIdentity(creds?.identity, RELAY_REGION) ? { identity: creds.identity } : {}),
    };
    this.loaded = true;
  }

  get enabled(): boolean {
    return this.settings.enabled;
  }

  get relayUrl(): string {
    return this.settings.relayUrl ?? DEFAULT_RELAY_URL;
  }

  get sonioxApiKey(): string | undefined {
    return this.credentials.sonioxApiKey;
  }

  glasses(): GlassesSettings {
    return { ...this.settings.glasses };
  }

  sttUsage(): SttUsage {
    return { ...this.settings.sttUsage };
  }

  /** The host identity, minted (and saved) on first use. A new identity is a new room. */
  async identity(): Promise<RelayIdentity> {
    if (!this.credentials.identity) {
      this.credentials.identity = mintIdentity();
      await this.saveCredentials();
    }
    return this.credentials.identity;
  }

  async setEnabled(enabled: boolean): Promise<void> {
    this.settings.enabled = enabled;
    await this.saveSettings();
  }

  /** null = back to the default relay. */
  async setRelayUrl(url: string | null): Promise<void> {
    if (url === null || url === DEFAULT_RELAY_URL) delete this.settings.relayUrl;
    else if (isValidRelayUrl(url)) this.settings.relayUrl = url;
    else throw new Error('relay address must be a wss:// URL');
    await this.saveSettings();
  }

  async setSonioxApiKey(key: string | null): Promise<void> {
    if (key) this.credentials.sonioxApiKey = key;
    else delete this.credentials.sonioxApiKey;
    await this.saveCredentials();
  }

  /** Mints a new room and E2E key. Phones paired with the old one can no longer connect. */
  async resetIdentity(): Promise<RelayIdentity> {
    this.credentials.identity = mintIdentity();
    await this.saveCredentials();
    return this.credentials.identity;
  }

  /** One glasses setting; false for an unknown key or a value outside its options. */
  async setGlassesSetting(key: SettingKey, value: string | null): Promise<boolean> {
    if (!(key in DEFAULT_SETTINGS) || !isAllowedSetting(key, value)) return false;
    this.settings.glasses[key] = value;
    await this.saveSettings();
    return true;
  }

  /** Adds one recognition's audio bytes to the usage. */
  async addSttBytes(bytes: number): Promise<void> {
    if (!(bytes > 0)) return;
    this.settings.sttUsage.seconds += bytes / BYTES_PER_SECOND;
    this.settings.sttUsage.count += 1;
    await this.saveSettings();
  }

  private saveSettings(): Promise<void> {
    return this.enqueue(G2_SETTINGS_FILE, this.settings, false);
  }

  private saveCredentials(): Promise<void> {
    return this.enqueue(G2_CREDENTIALS_FILE, this.credentials, true);
  }

  private enqueue(name: string, value: unknown, secret: boolean): Promise<void> {
    const text = `${JSON.stringify(value, null, 2)}\n`;
    const next = this.writeChain.then(() => this.writeAtomic(name, text, secret));
    this.writeChain = next.catch((err) => log.warn(`could not write ${name}: ${err instanceof Error ? err.message : String(err)}`));
    return next;
  }

  private async writeAtomic(name: string, text: string, secret: boolean): Promise<void> {
    const dir = this.dir();
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, name);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, text, { encoding: 'utf8', ...(secret ? { mode: 0o600 } : {}) });
    try {
      await fs.rename(tmp, file);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  private async readJson<T>(name: string): Promise<T | null> {
    try {
      return JSON.parse(await fs.readFile(path.join(this.dir(), name), 'utf8')) as T;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn(`could not read ${name}, starting from defaults: ${err instanceof Error ? err.message : String(err)}`);
      }
      return null;
    }
  }
}
