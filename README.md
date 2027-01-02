<p align="center"><img src="assets/subharness-logo.png" alt="SubHarness: AI agent tooling" width="520"></p>

# SubHarness for VS Code

An AI coding agent in one VS Code chat for the subscriptions and models you
already have: Codex with your ChatGPT plan, Claude with your Claude plan,
Cursor, Snowflake Coco, OpenCode Go, DeepSeek, nodividin, OpenAI-compatible
APIs and local llama.cpp servers. Pick any of them for the next message: the chat keeps
one working context across models, runs its tools with approval prompts and
hands bounded steps to subagents on cheaper models. Quick Access puts
connections, model settings and diagnostics in one sidebar.

**Quick start:** [install](#install) SubHarness, open **Quick Access** from the
SubHarness icon in the activity bar, sign in to a source under **Providers**,
then pick its model in the chat in the secondary side bar.

SubHarness is an independent open-source project, not affiliated with OpenAI,
Anthropic, Cursor, Snowflake, DeepSeek or OpenCode. Codex and Claude run
through their official clients (Codex CLI, Claude Code) with your own sign-in.

[![GitHub release](https://img.shields.io/github/v/release/MrLordCat/SubHarness?label=release)](https://github.com/MrLordCat/SubHarness/releases/latest)
[![License](https://img.shields.io/github/license/MrLordCat/SubHarness)](LICENSE)
[![CI](https://github.com/MrLordCat/SubHarness/actions/workflows/ci.yml/badge.svg)](https://github.com/MrLordCat/SubHarness/actions/workflows/ci.yml)

## The chat

The chat lives in the secondary side bar, next to the other agent chats: click
its **SubHarness** icon there. The first start opens it once. **SubHarness:
Open Chat in Editor** opens the same chat as an editor tab.

<p align="center"><img src="assets/chat.png" alt="A SubHarness chat at work: folded tool calls, three subagents on cheaper models, the todo list, changed files with Keep and Undo, and the input with model, thinking level, 5-hour limit and context" width="760"></p>

<p align="center"><sub>The screenshots show the real interface with sample data.</sub></p>

## Key features

### Models and limits

- **Every subscription in one picker.** Codex with a ChatGPT account, Claude,
  Cursor, Snowflake Coco, OpenCode Go, DeepSeek, nodividin, custom APIs and
  local llama.cpp servers, with search and stars. Several ChatGPT and Claude
  accounts work side by side.
- **Limits that wait for you.** The limits bar shows the selected
  subscription's 5-hour window; click it for every provider and its reset
  time. When that window stops a Codex or Claude answer, the chat continues it
  by itself after the reset, also in a background chat and after a reload.
  With a second subscription the limit card offers **Continue on Codex 2** or
  **Continue on Claude 2**.
- **One working context.** Switching models hands the conversation over,
  compacted when it is too long. A long chat cleans itself before it fills the
  model's window, so you do not need to start a new one, and the full history
  stays in the chat. The ring in the input shows how full the context is;
  click it for the exact numbers, the prompt cache and the settings. See
  [long chats](docs/CHAT.md#long-chats).
- **nodividin models.** With a nodividin sign-in and API access, the shared
  model on nodividin's GPUs appears in the picker with no key or setting. If
  none is running, you can start one. See [nodividin models](docs/NODIVIDIN.md).

| Model picker | Limits | Context |
| :---: | :---: | :---: |
| <img src="assets/model-picker.png" alt="Model picker with starred models of Codex, Claude, OpenCode Go, nodividin and a local server" width="240"> | <img src="assets/subscription-limits.png" alt="Codex and Claude 5-hour and weekly windows with reset times, and the DeepSeek balance" width="240"> | <img src="assets/context-settings.png" alt="Context size, prompt cache hits, and the shared context and model switch sliders" width="240"> |

### Agent work

- **Subagents on cheaper models.** The agent hands bounded steps to cheaper
  models such as DeepSeek Flash or GPT-6-Luna: up to three in parallel, in the
  background while it keeps working, or kept open for follow-up tasks with
  their own context. Each report lists the files the subagent changed. You
  choose the models on the **Subagents** page.
- **Tools with approvals.** Files, search, terminals, project checks,
  questions to you and a todo list, plus tools of other extensions and MCP
  servers when you enable them. Dangerous commands and changes outside the
  workspace ask first; **Always allow** approves that kind of action for every
  workspace.
- **Keep/Undo and diffs.** Every file a turn changed, subagents' edits
  included, waits for Keep or Undo. The agent, or a reviewer subagent, can
  read the same changes as a diff.
- **Shared memory.** Preferences, decisions and project facts the agent saves
  reach every model in later chats.

<p align="center"><img src="assets/subagents.png" alt="Three finished subagents; the first is open and shows its prompt, steps and report" width="760"></p>

### Writing and reading

- **`@` attaches a file, `/` runs a command.** `@` finds workspace files by
  name or path. `/new`, `/model`, `/compact`, `/export`, `/memory` and
  `/plugins` act on the chat and are never sent to the model.
- **Images both ways.** Paste or attach pictures, and see the ones the agent
  puts in its answer or gets from a tool; a click enlarges them.
- **A readable history.** Finished tool calls fold into one line, answers name
  the model that wrote them, and file links open in the editor.
- **Keep going while it works.** Send more messages during a run, edit a sent
  message, or let several chats run in the background; the system notifies you
  when one finishes or needs an approval.
- **Your theme.** Colors come from the VS Code theme with a green accent;
  `"llamacpp.chatAccent": "theme"` keeps the theme's own.

<p align="center"><img src="assets/chat-input.png" alt="Typing @rate in the input lists the matching workspace files" width="760"></p>

<p align="center"><img src="assets/commands.png" alt="Typing / in the input lists the commands /new, /model, /compact, /export and /memory" width="400"></p>

### Beyond the chat

- **Remote.** Open the chats you share on your phone or in a browser at
  nodividin.ee: follow an answer, send messages, approve commands, answer
  questions. Chats are end-to-end encrypted between your devices, and Remote
  is off until you turn it on. The agent of one project can also hand a task
  to another project open in another VS Code window. See [Remote](docs/REMOTE.md).
- **Plugins.** Ask the agent for a live panel in the chat, such as the speed of
  a llama.cpp server it started, for a repair of a command that keeps failing,
  or for other colours; it writes and installs the plugin itself, without a
  reload. A plugin that fails is turned off and the chat goes on. See [Plugins](docs/PLUGINS.md).
- **Live Report.** Usage, cache, context and slow steps in a live page, with a
  Health tab for provider checks and the use of each subscription window.

See [the chat guide](docs/CHAT.md) for everything the chat does.

## Install

Requires **VS Code 1.131+** on Windows x64; releases are built for Windows
only.

Download `llama-vscode-chat-v<version>-win32-x64.vsix` from
[Releases](https://github.com/MrLordCat/SubHarness/releases/latest). Open Extensions → **…** →
**Install from VSIX…**, or run
`code --install-extension llama-vscode-chat-v<version>-win32-x64.vsix`, then
**Developer: Reload Window**. This copy updates itself from GitHub; see
[Updates](#updates). A VS Code Marketplace listing is planned.

Each source you enable needs its own account or key: a ChatGPT account
for Codex, a Claude account for Claude, a DeepSeek API key, a Snowflake
connection for Coco (with the Snowflake VS Code extension installed), a
nodividin.ee account with Remote access for Remote, or an API key for an API
profile. The Cursor SDK needs Node.js 22.13+ in the extension host; Coco's
automatic SDK transport needs Node.js 22.22+ and uses ACP on older hosts.
Codex CLI and the Claude runtime are downloaded on first use.

### First run

1. Click the **SubHarness** icon in the activity bar to open **Quick Access**.
2. Open **Providers** and enable or sign in to the sources you need. Run
   **SubHarness: Sign In to Codex Subscription** (downloads the Codex CLI if
   needed), **SubHarness: Sign In to Claude Subscription** (downloads the
   Claude runtime if needed), **SubHarness: Configure DeepSeek**, or add an API
   profile under **Providers → Manage API Providers…**.
3. Run **SubHarness: Refresh Models** and pick a model in the chat's model
   picker.
4. Open the SubHarness chat in the secondary side bar and send a message.

### Updates

A VSIX from GitHub Releases updates itself. It checks the latest GitHub release
every 5 hours (30 minutes after a check that could not reach GitHub) and offers
a newer version; manual checks ask GitHub at most once every 5 minutes. Quick
Access → **Updates** shows the installed version and the time of the last
check, with **Check for Updates**, **Install Update** and the automatic update
mode (**SubHarness Updates**). The setting `llamacpp.autoUpdate` is `notify`
(default), `install` (download, verify and install, then offer a reload) or
`off` (manual checks only). The package is downloaded only from this
repository's releases and is installed only when its SHA-256 digest matches the
release. An older release never replaces a newer local build.

**Provider Runtime Updates** checks once a day for newer Claude Code,
Snowflake and OpenAI Codex extensions that your enabled providers use and for
the Codex CLI that SubHarness downloaded. A copy from the VS Code Marketplace,
once it is published, will update through VS Code instead, and its **SubHarness
Updates** row will open the extension's page.

### Upgrading from older versions

Versions before 2.0.5 do not recognize the new repository name: install the
latest release once from [Releases](https://github.com/MrLordCat/SubHarness/releases/latest),
then updates arrive as before.

## Connect a model

Open **Quick Access** from the SubHarness icon in the activity bar, enable the
sources under **Providers**, configure one below, then run **SubHarness:
Refresh Models** (or **Providers → Refresh Models**). Select its model in the
chat's model picker.

| Source | Setup |
| --- | --- |
| Local llama.cpp / compatible server | Start the server, then run **Set Local Server URL** (`Providers → Local LLM`) |
| Custom API, including OpenRouter, Cloudflare and Cursor | **Providers → Manage API Providers…** → add a profile and API key |
| OpenCode Go | **Manage API Providers…** → preset **OpenCode Go** → personal API key from the OpenCode Console; `llamacpp.openCodeModels` picks the models (DeepSeek V4.1 Flash by default) |
| DeepSeek | Run **Configure DeepSeek** and enter the API key (`Providers → DeepSeek`) |
| Codex with a ChatGPT account | Run **Sign In to Codex Subscription**. It checks `llamacpp.codexCliPath`, the CLI bundled with the OpenAI extension, the downloaded Codex CLI and `codex` on PATH, and offers to download the official Codex CLI when none is found |
| Claude | Uses your own Claude Code installation and your own Claude sign-in; run **Sign In to Claude Subscription**. The runtime downloads from npm on first use (the Claude Code extension is not needed); **Providers → Claude → Claude Runtime** shows when it is missing |
| Snowflake Coco | Install the Snowflake extension, configure a CLI connection, then check **Providers → Coco** |
| nodividin | Sign in with the nodividin account (**Providers → nodividin**, or the Remote sign-in); an account with API access sees the running model, and **Start a nodividin model** in the picker starts one. See [nodividin models](docs/NODIVIDIN.md) |

Command names above use the **SubHarness:** prefix. Accounts, model access
and server availability are required separately. API keys are stored in VS Code
SecretStorage; subscription sign-in is handled by the corresponding runtime.

### Several ChatGPT or Claude subscriptions

One window can use several accounts of the same provider. In Quick Access open
**Providers** → **Codex** → **ChatGPT Accounts** (or **Claude** → **Claude
Accounts**) and pick **Add Account…**: enter a short id (`work`) and a name,
reload when asked, and the sign-in opens by itself. Each account keeps its own
login folder, sessions and limits.

The model picker shows a group per account, such as Codex 1 and Codex 2, each
with its own limits. Subagents start on the account with the most limit left.
Details: [Codex accounts](docs/CODEX_SUBSCRIPTION.md#several-accounts),
[Claude accounts](docs/CLAUDE_SUBSCRIPTION.md#several-accounts).

### Snowflake Coco

Coco uses the CLI's credentials, so it may require a separate browser sign-in.
Its commands run in visible `Coco` terminals where you can type, interrupt or
close them. Images and reasoning choices depend on the connected runtime.
Coco keeps conversation sessions across requests and reloads and reports
native token and cache usage. See [Coco setup and behavior](docs/COCO.md).

## Privacy

SubHarness itself collects no telemetry or analytics. Provider SDKs and CLIs
it starts (Codex CLI, Claude Code, Cursor SDK, Snowflake SDK) follow their own
vendors' policies.

The extension sends network requests only to:

- the model providers you enable: a local llama.cpp server (on your machine),
  DeepSeek, Codex (ChatGPT/OpenAI), Claude (Anthropic), Cursor, Snowflake
  Coco, OpenCode Go or your API profiles;
- the GitHub Releases API for self-updates of a GitHub VSIX copy;
- the VS Code Marketplace extension query for provider runtime updates;
- the npm registry when downloading the Codex CLI or Claude runtime;
- `api.nodividin.ee` (and `id.nodividin.ee` to refresh the sign-in), only
  while you are signed in to nodividin and `llamacpp.enableNodividin` is on.
  A window that never signed in sends nothing there;
- `remote.nodividin.ee` and `id.nodividin.ee` (sign-in), only while Remote is
  on or while you sign in. Remote is off by default and
  makes no network connection while off. Chats and saved copies are
  end-to-end encrypted (X25519, Ed25519, HKDF, AES-GCM); the relay only routes
  sealed envelopes and stores sealed blobs, so it sees connection metadata but
  not chat content. See [Remote](docs/REMOTE.md).

Agent tools such as `fetch_webpage` can access the network when the model asks
them to, and so can the code of plugins you or the agent installed.

Data stays local. API keys, tokens and Remote device keys are stored in VS Code
SecretStorage. Chats, Keep/Undo snapshots, attachments and chat history are
stored in VS Code workspace storage. Logs (`logs/*.jsonl`), shared memory,
session state, usage history, the downloaded Codex CLI and the Claude runtime
are stored in the extension's global storage. Subscription sign-in is handled
by Codex CLI and Claude Code's own login. To show whether a Claude account is
signed in, the extension only checks that Claude Code's credentials file exists
and reads the account id and email from `.claude.json`; the email is shown
only in Quick Access and Providers Manager, never logged. It never reads,
stores or sends Codex or Claude tokens.

## Documentation

- Chat: [the chat guide](docs/CHAT.md), [agent instructions](docs/AGENT-INSTRUCTIONS.md),
  [plugins](docs/PLUGINS.md), [Remote](docs/REMOTE.md).
- Providers: [APIs](docs/API_PROVIDERS.md), [Codex](docs/CODEX_SUBSCRIPTION.md),
  [Claude](docs/CLAUDE_SUBSCRIPTION.md), [Cursor](docs/CURSOR.md), [Coco](docs/COCO.md),
  [nodividin](docs/NODIVIDIN.md).
- Long conversations: [shared context](docs/SHARED_CONTEXT.md),
  [tokens, reasoning and cache](docs/TOKENS_REASONING_CACHE.md), [memory](docs/MEMORY.md),
  [knowledge verification](docs/KNOWLEDGE_VERIFICATION.md),
  [diagnostics](docs/RELIABILITY_DIAGNOSTICS.md).
- Development: [architecture](docs/ARCHITECTURE.md), [Quick Access](docs/QUICK_ACCESS.md),
  [Debian desktop in Docker](docs/DEBIAN_GUI.md), [work plan](docs/WORK_PLAN_AGENTS.md).
- [Security policy](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [Release notes](docs/RELEASE_NOTES.md).

## Development

See [development and release workflow](docs/DEVELOPMENT_WORKFLOW.md) and
[provider contracts](docs/ARCHITECTURE.md#provider-contracts) for the current
maintenance contracts.

**Latest release: 2.5.0. Current build: 2.5.0.**

```sh
npm ci
npm run compile
npm run check:metadata
npm run lint
npm test              # 2433 extension-host tests passed on VS Code 1.143.1 in the 2.5.0 build
npm run package       # builds the local VSIX
code --install-extension ./llama-vscode-chat-2.5.0.vsix --force
```

The extension ID is `mrlordcat.llama-vscode-chat`; settings and commands retain
the `llamacpp.*` namespace. CI tests every push on Windows and Linux; a release
publishes the Windows x64 package. Tagging and publishing require an explicit release request; see
[AGENTS.md](AGENTS.md) and [the release script](scripts/stable-release.sh).

[MIT License](LICENSE)
