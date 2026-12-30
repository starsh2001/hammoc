/**
 * ISSUE-193: what the G2 accessory keeps on disk — secrets apart from settings, identity minted
 * once and kept, validation of the relay address and the glasses settings.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPublicKey, verify, createPrivateKey, sign } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_RELAY_URL, G2_CREDENTIALS_FILE, G2_SETTINGS_FILE, G2Store, isValidRelayUrl } from '../g2Store.js';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

describe('G2Store', () => {
  let home: string;
  const savedOverride = process.env.HAMMOC_HOME_OVERRIDE;

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'g2-store-'));
    process.env.HAMMOC_HOME_OVERRIDE = home;
  });

  afterEach(async () => {
    if (savedOverride === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
    else process.env.HAMMOC_HOME_OVERRIDE = savedOverride;
    await fs.rm(home, { recursive: true, force: true });
  });

  const readJson = async (name: string) => JSON.parse(await fs.readFile(path.join(home, '.hammoc', name), 'utf8'));

  it('starts off, on the default relay, with no key', async () => {
    const store = new G2Store();
    await store.load();
    expect(store.enabled).toBe(false);
    expect(store.relayUrl).toBe(DEFAULT_RELAY_URL);
    expect(store.sonioxApiKey).toBeUndefined();
    expect(store.glasses()).toEqual({ permissionMode: null, model: null, effort: null, voiceNote: 'on' });
  });

  it('keeps secrets out of g2.json and settings out of g2-credentials.json', async () => {
    const store = new G2Store();
    await store.load();
    await store.setEnabled(true);
    await store.setSonioxApiKey('soniox-secret-key');
    const id = await store.identity();

    const settingsText = await fs.readFile(path.join(home, '.hammoc', G2_SETTINGS_FILE), 'utf8');
    expect(settingsText).not.toContain('soniox-secret-key');
    expect(settingsText).not.toContain(id.privateKey);
    expect(settingsText).not.toContain(id.e2eKey);

    const creds = await readJson(G2_CREDENTIALS_FILE);
    expect(creds.sonioxApiKey).toBe('soniox-secret-key');
    expect(creds.identity.room).toBe(id.room);
    expect(creds).not.toHaveProperty('enabled');
  });

  it('mints the identity once: a room derived from the public key, a 32-byte E2E key, a working key pair', async () => {
    const store = new G2Store();
    await store.load();
    const id = await store.identity();
    expect(id.room).toMatch(/^ap-[A-Za-z0-9_-]{43}$/);
    expect(id.e2eKey).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // The relay verifies the host's signature with the public key it was given.
    const priv = createPrivateKey({ key: Buffer.from(id.privateKey, 'base64url'), format: 'der', type: 'pkcs8' });
    const pub = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(id.publicKey, 'base64url')]), format: 'der', type: 'spki' });
    const msg = Buffer.from(`g2-relay-auth:${id.room}:nonce`);
    expect(verify(null, msg, pub, sign(null, msg, priv))).toBe(true);

    // A second store reads the same identity back.
    const again = new G2Store();
    await again.load();
    expect((await again.identity()).room).toBe(id.room);
  });

  it('resetIdentity mints a new room and E2E key', async () => {
    const store = new G2Store();
    await store.load();
    const before = await store.identity();
    const after = await store.resetIdentity();
    expect(after.room).not.toBe(before.room);
    expect(after.e2eKey).not.toBe(before.e2eKey);
    expect((await readJson(G2_CREDENTIALS_FILE)).identity.room).toBe(after.room);
  });

  it('accepts only wss:// relay addresses; null returns to the default', async () => {
    expect(isValidRelayUrl('wss://relay.example.com')).toBe(true);
    expect(isValidRelayUrl('ws://relay.example.com')).toBe(false);
    expect(isValidRelayUrl('https://relay.example.com')).toBe(false);
    expect(isValidRelayUrl('wss://relay.example.com/?room=x')).toBe(false);

    const store = new G2Store();
    await store.load();
    await expect(store.setRelayUrl('ws://insecure')).rejects.toThrow();
    await store.setRelayUrl('wss://my-relay.example.com');
    expect(store.relayUrl).toBe('wss://my-relay.example.com');
    await store.setRelayUrl(null);
    expect(store.relayUrl).toBe(DEFAULT_RELAY_URL);
    expect(await readJson(G2_SETTINGS_FILE)).not.toHaveProperty('relayUrl');
  });

  it('takes a glasses setting only within its options, and persists it', async () => {
    const store = new G2Store();
    await store.load();
    expect(await store.setGlassesSetting('voiceNote', null)).toBe(true);
    expect(await store.setGlassesSetting('voiceNote', 'off')).toBe(false);
    expect(await store.setGlassesSetting('__ping__' as never, null)).toBe(false);

    const again = new G2Store();
    await again.load();
    expect(again.glasses().voiceNote).toBeNull();
  });

  it('accumulates voice usage in seconds of 16kHz 16-bit mono', async () => {
    const store = new G2Store();
    await store.load();
    await store.addSttBytes(64_000);
    await store.addSttBytes(0);
    expect(store.sttUsage()).toMatchObject({ seconds: 2, count: 1 });
  });

  it('ignores a credentials identity of another region (minted again)', async () => {
    await fs.mkdir(path.join(home, '.hammoc'), { recursive: true });
    await fs.writeFile(
      path.join(home, '.hammoc', G2_CREDENTIALS_FILE),
      JSON.stringify({ identity: { room: 'eu-x', publicKey: 'a', privateKey: 'b', e2eKey: 'c' } }),
    );
    const store = new G2Store();
    await store.load();
    expect((await store.identity()).room.startsWith('ap-')).toBe(true);
  });
});
