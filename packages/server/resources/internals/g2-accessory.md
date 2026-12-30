# G2 Glasses Accessory Storage

Two files in Hammoc's data folder (`~/.hammoc/`, or the folder `HAMMOC_HOME_OVERRIDE` points to). `Read` does not expand `~` — use the absolute home path.

## `~/.hammoc/g2.json` — settings (backed up)

```json
{
  "enabled": true,
  "relayUrl": "wss://…",            // absent = default wss://relay.hammoc.dev
  "glasses": { "permissionMode": null, "model": null, "effort": null, "voiceNote": "on" },
  "sttUsage": { "seconds": 0, "count": 0, "since": "<ISO>" }
}
```

- `glasses.*` — the settings chosen on the glasses. `null` means "Hammoc setting" (nothing is sent, so the usual session → project → global chain applies). `model` / `effort` apply to the glasses' turn only; `permissionMode` ends up as the session's remembered mode in `<project>/.hammoc/session-permissions.json`.
- `sttUsage` — an estimate of voice audio sent to Soniox (16 kHz × 16-bit mono = 32,000 bytes per second).

## `~/.hammoc/g2-credentials.json` — secrets only (never backed up)

- `sonioxApiKey` — the user's Soniox API key. The phone never receives it; Hammoc issues a single-use temporary key per utterance.
- `identity` — the relay host identity: Ed25519 key pair, room id `ap-<base64url(SHA-256(public key))>`, and the 32-byte end-to-end key handed to the phone by the pairing QR.

Written owner-only (0600). It is in the backup's credential exclusion list next to `backup-credentials.json`. **Do not read it to the user, copy it, or paste its values anywhere** — the identity is the key to this Hammoc from the glasses.

## Lifecycle

- Both files are read once when the server starts and then kept in memory; every change goes through the Settings screen (or the glasses) and is written temp-file + rename. A hand edit while the server runs is not picked up and is overwritten by the next write — change these settings from **Settings › Accessories › G2** instead.
- No identity on disk (first use, or after a restore that brought `g2.json` back without the credentials file) → a new identity is minted: phones must pair again, and the Soniox key must be entered again.
- **Create new keys** replaces the identity (new room id and end-to-end key), so previously paired phones can no longer connect.
- There is one identity per Hammoc, not one per phone — a pair of glasses works through a single phone.
