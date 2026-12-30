# Hammoc Privacy Policy

_Last updated: 2026-12-25_

Hammoc runs on your own computer or server. You do not need an account with the Hammoc developer. Your conversations and backups are not uploaded to the developer.

## What Hammoc collects

Hammoc has no telemetry, analytics, crash reporting or advertising. The public homepage and privacy page do not connect to your workspace or Google account. Their hosting provider may log web requests, including your IP address, according to its own policy.

## Where your data goes

Your server stores settings, conversation records and credentials. You manage local data on that machine. Depending on the features you choose, data may also go to external services.

- **AI engines** — prompts and files you share in a conversation go to the engine you selected (Anthropic Claude or OpenAI Codex), under that provider's own terms and privacy policy.
- **Backup destinations** — when you set up backups, your encrypted backup data goes to the destination you choose (a local folder, a NAS, S3-compatible storage or Google Drive).
- **Software downloads** — Hammoc may download engine and backup tools (for example from the npm registry or GitHub releases) when you install or update them.
- **Optional integrations** — if you enable notifications or other integrations, the services you choose may receive the data needed to deliver them, such as message previews.

## Google Drive

Connecting Google Drive is optional and available in builds that support Drive backup. If you select it, you authorize Hammoc through Google. Hammoc asks only for the `drive.file` permission. It uses files and folders it creates for backup and does not scan the rest of your Drive.

- **Account and folder details.** Hammoc reads your account email when available to identify the connected account. It reads folder names, IDs and parent relationships so you can choose or create a backup folder. The email, selected folder name and ID are saved in your server's backup settings.
- **Authentication.** Your server stores the Google refresh token and backup password in its backup credentials file. It uses the token with Google to obtain short-lived access tokens in memory. The backup process excludes the credentials file.
- **Backup contents.** Conversations, settings, attachments and optional file history can contain personal information, code and backup destination details. Hammoc encrypts the contents on your machine with your backup password before uploading them to your Drive. It uses Drive to store, list, verify and restore these backups.
- **AI tools.** When an AI agent checks backup status, the tool result may send the connected email, folder name, ID and repository path to your selected AI provider. This result does not include Google tokens or the backup password. Backup and restore do not require an AI agent.

## Retention and deletion

Your server keeps the saved connection details while the destination is configured. To keep the option to restore, first save your backup password and machine ID separately.

1. In **Settings → Backup**, select **Disconnect** to stop scheduled backups and remove the saved destination and credentials from this server. A backup already in progress may finish.
2. To withdraw Google's authorization, remove Hammoc in [Google Account connections](https://myaccount.google.com/permissions).
3. Existing backups in Drive remain until you delete them. Hammoc does not automatically purge them. To remove them, delete the backup folder in Drive and permanently delete it from the trash. Disconnecting does not erase past conversations or copies you have restored.

Hammoc's use of information received from Google APIs adheres to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including the Limited Use requirements.

## Contact

For questions about this policy, use [Hammoc on GitHub](https://github.com/starsh2001/hammoc/issues). Issues are public. Do not include personal data, login codes, tokens, passwords or backup files.
