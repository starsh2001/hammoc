![Desktop and mobile previews of Hammoc with sample GroveSpec progress and a question in Hami](docs/manual-site/assets/hammoc-workspace.webp)

<h1 align="center">Your projects. Your way. Anywhere.</h1>

<p align="center">
  Run Claude, Codex, or both on your own machine. Coordinate their work from any browser.<br>
  Hammoc brings conversations, scripts, code review, and approvals into one open-source workspace.
</p>

<p align="center">
  <a href="#quick-start"><strong>Quick&nbsp;Start</strong></a> ·
  <a href="docs/manual-site/assets/hammoc-intro-en.mp4">45s&nbsp;tour&nbsp;(MP4)</a> ·
  <a href="#grovespec-weavedoc-and-bmad">Project&nbsp;workflows</a> ·
  <a href="#built-with-hammoc">90s&nbsp;demo</a> ·
  <a href="docs/MANUAL.md">Manual</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/hammoc"><img src="https://img.shields.io/npm/v/hammoc" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/hammoc"><img src="https://img.shields.io/npm/dm/hammoc" alt="npm downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/starsh2001/hammoc" alt="License"></a>
</p>

## Why Hammoc?

The image above pairs desktop and mobile previews of Aurora Notes, a sample project. Imagine your agent is adding search to that app. You've just left your desk when it asks, *“Should I search titles only, or the full text too?”*

Answer from your phone and the agent continues on your computer. **[Hami](docs/MANUAL.md#58-hami--representative-agent)** brings questions, approval requests, and run results from all your projects into one inbox.

Back at your desk, open the same conversation, inspect the Git diff, and run the tests. Ask another agent to review the change, or save the steps as a [script](#orchestrating-claude-and-codex) for the next feature.

## Quick Start

You'll need **Node.js 22 or later** with npm, a browser, and access to **Claude or Codex**. Choose one way to start the server.

### Hammoc Launcher for Windows

[Hammoc Launcher](https://github.com/starsh2001/hammoc-launcher) is the official tray app for **Windows x64**. It runs the server in the background while you work in your browser.

1. **[Download HammocLauncher.exe](https://github.com/starsh2001/hammoc-launcher/releases/latest/download/HammocLauncher.exe)** and double-click it to start the server.
2. Right-click the Hammoc icon in the Windows system tray. On your first run, open **Status and Log** to find the **Setup code**.
3. Choose **Open Hammoc** from the tray menu. You can also [restart or update the server](docs/MANUAL.md#18-hammoc-launcher-for-windows) from this menu.

The executable is unsigned. See the [release notes and checksum](https://github.com/starsh2001/hammoc-launcher/releases/latest). If Windows blocks it, use the terminal command below.

### From the terminal

```bash
npx hammoc
```

Open the **setup link** printed in the terminal to fill in the one-time code automatically.

### First-time setup

1. Choose a display name or skip it.
2. Set a password of at least 12 characters. If the setup code field is empty, enter the code from **Status and Log** or the terminal.
3. Connect one engine. You can add the other later in **Settings → Account**.
   - **Claude** — Sign in with a supported Claude subscription or enter an Anthropic API key.
   - **Codex** — Select **Install** to download Hammoc's copy of Codex, then sign in with ChatGPT.
4. Choose a project folder now or add one later. Once you've opened a project, try asking the agent to show you around.

   > Where does this app start, and which tests cover that code? Walk me through the files without changing anything.

**To continue on your phone**, keep the server running on the same trusted network. Launcher starts in PC-only mode, so [enable network access](docs/MANUAL.md#14-mobile-access) first. If you ran `npx hammoc` with the defaults, open `http://<computer-ip>:3000` on your phone. Installing the mobile web app requires [HTTPS](docs/MANUAL.md#17-https--tls).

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

Choose one optional methodology per project. All three work with Claude or Codex.

| What do you need to know? | Start with |
| --- | --- |
| Which features depend on the code I'm changing? | **[GroveSpec](https://github.com/starsh2001/grovespec)** keeps a tree of specs tied to your code. Open the [dashboard](docs/MANUAL.md#117-grovespec-dashboard) to see what a change touches, review its tests, or run the next work package. |
| Which facts can my agents use today? | **[WeaveDoc](https://github.com/starsh2001/weavedoc)** keeps facts, sources, and decisions together. Inspect the [evidence](docs/MANUAL.md#118-weavedoc-dashboard), settle conflicts in a conversation, and let other projects consult the same knowledge base. |
| Who plans, builds, and checks each story? | <a id="bmad-method-v4-integration"></a>**[BMAD-METHOD V4](docs/MANUAL.md#111-what-is-bmad-method)** gives you specialized agents for planning, development, and QA. Follow the stories on the project board. |

Choose **New project → Methodology** when creating a project. For an existing project without a methodology, open the card's **⋮** menu and choose **Install methodology**. Open **Overview** to get started.

### GroveSpec in Hammoc

Suppose you want to change how an expense tracker stores amounts. Open the storage spec in the tree, then check which commands rely on it. In this example, Add, List, and Report all use the same record format.

![The expense tracker in Hammoc with five built specs and links to the project brief, conventions, and spec files](docs/manual-site/assets/hammoc-grovespec.webp)

*Hammoc 2.1 showing the five specs in GroveSpec’s [expense tracker example](https://github.com/starsh2001/grovespec/tree/v1.0.0/examples/expense-cli).*

### WeaveDoc in Hammoc

A contract promises delivery in seven business days. An email says fourteen. WeaveDoc puts both deadlines on hold. Expand **Evidence** to read the supplier's exact words, then open the conflict on the board to start a conversation and record your decision.

![Hammoc showing two contested delivery deadlines and a 30-day payment term available for use](docs/manual-site/assets/hammoc-weavedoc.webp)

*Hammoc 2.1 showing a sample contract and supplier email. The 30-day payment term remains usable under the standard setting, with its verification still pending.*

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
