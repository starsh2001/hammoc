![Hammoc showing the next GroveSpec task on desktop and a question in Hami on mobile, using the Aurora Notes sample project](docs/manual-site/assets/hammoc-workspace.webp)

<h1 align="center">Your projects. Your way. Anywhere.</h1>

<p align="center">
  Hammoc is an open-source workspace for building software with Claude, Codex, or both.<br>
  Run it on your own machine. Pick up where you left off in any browser.
</p>

<p align="center">
  <a href="#quick-start"><strong>Quick&nbsp;Start</strong></a> ·
  <a href="docs/manual-site/assets/hammoc-intro-en.mp4">45s&nbsp;tour&nbsp;(MP4)</a> ·
  <a href="#built-with-hammoc">90s&nbsp;demo</a> ·
  <a href="docs/MANUAL.md">Manual</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/hammoc"><img src="https://img.shields.io/npm/v/hammoc" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/hammoc"><img src="https://img.shields.io/npm/dm/hammoc" alt="npm downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/starsh2001/hammoc" alt="License"></a>
</p>

## Why Hammoc?

Your agent is adding search to a notes app. You've just left your desk when it asks, *“Should I search titles only, or the full text too?”*

Answer from your phone and the agent continues on your computer. **[Hami](docs/MANUAL.md#58-hami--representative-agent)** brings questions, approval requests, and run results from all your projects into one inbox.

Back at your desk, open the same conversation, inspect the Git diff, and run the tests. Want a second opinion? Ask another agent to review the change.

## Quick Start

You'll need **Node.js 22 or later**, a browser, and access to **Claude or Codex**. Hammoc handles the CLI setup for you.

```bash
npx hammoc
```

1. Open the **setup link** in your terminal. It fills in the one-time code for you.
2. Choose a display name or skip it. Set a password of at least 12 characters.
3. Connect one engine. You can add the other later in **Settings → Account**.
   - **Claude** — Sign in with a supported Claude subscription or enter an Anthropic API key.
   - **Codex** — Select **Install** to download Hammoc's copy of Codex, then sign in with ChatGPT.
4. Choose a project folder now or add one later. Once you've opened a project, try asking the agent to show you around.

   > Where does this app start, and which tests cover that code? Walk me through the files without changing anything.

**To continue on your phone**, leave Hammoc running on your computer. On the same trusted network, open `http://<computer-ip>:3000` in your phone's browser. [Installing the mobile web app](docs/MANUAL.md#14-mobile-access) requires [HTTPS](docs/MANUAL.md#17-https--tls).

[Installation](docs/MANUAL.md#11-installation) · [CLI options](docs/MANUAL.md#15-cli-options) · [Troubleshooting](docs/MANUAL.md#16-troubleshooting)

## Orchestrating Claude and Codex

Each conversation uses one engine. With **[Script Runner](docs/MANUAL.md#17-script-runner-hammocscript)**, you can pass one agent's findings to another, run independent checks in parallel, or repeat a review after a fix. Write the workflow in JavaScript or ask an agent to turn your plan into a script.

Suppose you're planning CSV export for a team notes app. Before writing any code, ask Claude which notes to exclude and Codex what to test.

Open **Script Runner → Write your own**, paste this example, and select **Dry run** to preview both branches with simulated replies.

```js
const feature = 'Let admins export shared notes from their team as CSV.';

async function review(engine, question) {
  const session = await api.session({ engine });
  return session.prompt(`${feature} ${question} Answer without using tools.`);
}

const [access, tests] = await api.parallel([
  () => review('claude', 'Which notes must stay out of the export?'),
  () => review('codex', 'Suggest three tests for the CSV contents.'),
]);

return { access, tests };
```

If you have only one engine connected, use its name in both calls. Choose **Run** for real replies, then open either conversation under **Work & conversations**.

Script Runner needs npm's optional dependencies. If the tab reports that the runtime is unavailable, see the [setup guide](docs/MANUAL.md#1611-script-runner-runtime-unavailable).

[HammocScript API](docs/MANUAL.md#179-script-api-reference) · [Pause and resume](docs/MANUAL.md#173-pause--resume--abort) · [Migrating from Queue Runner](docs/MANUAL.md#9-queue-runner)

## GroveSpec, WeaveDoc, and BMad

Hammoc includes three optional workflows. You can enable one per project and use it with either engine.

- **[GroveSpec](docs/MANUAL.md#117-grovespec-dashboard)** breaks a software spec into work packages. See which requirements a change covers and how it was verified. Start the next task yourself or let the agent continue in a loop.
- **[WeaveDoc](docs/MANUAL.md#118-weavedoc-dashboard)** connects claims in a document to passages in your source material. When sources disagree, resolve the conflict on the board and see which documents need another review.
- <a id="bmad-method-v4-integration"></a>**[BMAD-METHOD V4](docs/MANUAL.md#111-what-is-bmad-method)** provides specialized agents for planning, development, and QA. Track each story on the project board as it moves through review.

## Built with Hammoc

> I built most of Hammoc using Hammoc. Hammoc Launcher was built entirely through GroveSpec’s autonomous agent loop.
>
> — [@starsh2001](https://github.com/starsh2001), creator of Hammoc

### Adding CSV export to Aurora Notes

The recording follows a feature from the first design questions to the final Git diff. Codex added CSV export to a sample team notes app, and all 12 tests passed. During review, Claude noticed that the Unicode test used only ASCII characters.

[![Claude's review in Hammoc shows why the Unicode test passed without exercising non-ASCII text. Open the 90-second walkthrough.](docs/manual-site/assets/hammoc-review.webp)](docs/manual-site/assets/hammoc-case-en.mp4)

Codex corrected the test, and all 12 passed again. A separate check of the downloaded CSV confirmed it contained all five shared notes, with no private notes or notes from other teams.

**[Watch the 90-second walkthrough (MP4)](docs/manual-site/assets/hammoc-case-en.mp4)** · [Captions (VTT)](docs/manual-site/assets/hammoc-case-en.vtt)

The video combines recorded runs and replays of completed conversations, with waits edited out.

## Features

| In the workspace | What you can do |
| --- | --- |
| [Conversations](docs/MANUAL.md#2-chat) | Attach images, review tool calls, and respond to permission requests. Claude also accepts PDFs. |
| [Agent settings](docs/MANUAL.md#53-project-settings) | Set the model and permissions for a project. See how [Codex sessions](docs/MANUAL.md#227-codex-engine-sessions) differ. |
| [Sessions](docs/MANUAL.md#3-sessions) | Search past conversations, [fork a session](docs/MANUAL.md#221-session-fork) to try another approach, or export it as Markdown. |
| [Project board](docs/MANUAL.md#10-project-board) | Track issues in a list or on a Kanban board. Swipe between columns on your phone. |
| [Files](docs/MANUAL.md#6-file-explorer--editor) and [Git](docs/MANUAL.md#7-git) | Edit files, preview Markdown and HTML, inspect diffs, and stage and commit changes. |
| [Terminal](docs/MANUAL.md#8-terminal) | Run commands in multiple terminal tabs on your local network. |
| [Harness Workbench](docs/MANUAL.md#12-harness-workbench) | Configure skills, MCP servers, hooks, and project instructions. Share a bundle with teammates. |
| [Schedules](docs/MANUAL.md#1324-prompt-schedules) and [notifications](docs/MANUAL.md#1313-notifications) | Schedule a prompt for later or set it to repeat. Get notified when work needs your attention. |
| [Even Realities G2](docs/MANUAL.md#1329-accessories--g2-glasses) | Pair your glasses to read agent replies and answer questions. |

## Security, privacy, and backups

Anyone signed in to Hammoc can run commands on the host through chat. **Keep Hammoc on a trusted network or VPN.** Read the [remote access guide](docs/MANUAL.md#16-remote-access-reverse-proxy) before setting up a tunnel or reverse proxy.

- **[Privacy policy](PRIVACY.md)** — Hammoc stores [settings and conversation records](docs/MANUAL.md#1610-data-locations) on your machine. Prompts and files you share go to your AI provider. Optional integrations may receive data such as notification previews.
- **[Hami](docs/MANUAL.md#58-hami--representative-agent)** — If both engines are connected, Hami can retry a message with the other provider after an error or usage limit. This is on by default. You can turn it off in Hami's settings.
- **[Encrypted backups](docs/MANUAL.md#1323-session-backup)** — Schedule backups of conversations, settings, attachments, and [archived projects](docs/MANUAL.md#59-archiving-a-project) to a local folder, NAS, S3-compatible storage, or Google Drive. **Back up source files in active projects separately.**

## Development

Hammoc uses React and Vite for the client, Express and Socket.IO for the server, and a shared TypeScript package. For development, use the latest Node.js 22 patch release (22.13.0 or later).

```bash
git clone https://github.com/starsh2001/hammoc.git
cd hammoc
npm install
npm run build -w packages/shared
npm run dev
```

Open [localhost:5173](http://localhost:5173). If you're editing the shared package, run `npm run dev -w packages/shared` in a second terminal.

Run `npm test`, `npm run typecheck`, and `npm run lint` to check your changes. Use `npm run build` for a production build.

[Keyboard shortcuts](docs/MANUAL.md#14-keyboard-shortcuts) · [Environment variables](docs/MANUAL.md#15-environment-variables) · [Report an issue](https://github.com/starsh2001/hammoc/issues)

## License

Hammoc is licensed under [AGPL-3.0-only](LICENSE).
