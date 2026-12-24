<p align="center"><img src="assets/subharness-logo.png" alt="SubHarness: AI agent tooling" width="520"></p>

# SubHarness for VS Code

An AI coding agent in one VS Code chat for the subscriptions and models you
already have: Codex with your ChatGPT plan, Claude with your Claude plan,
Cursor, Snowflake Coco, OpenCode Go, DeepSeek, OpenAI-compatible APIs and
local llama.cpp servers. Pick any of them for the next message: the chat keeps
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

<p align="center"><img src="assets/chat-input.png" alt="The chat input: todo list, changed files with Keep and Undo, model, thinking level, tools, the 5-hour limit, cache hit and context size" width="760"></p>

## Key features

- **Every subscription in one picker.** Codex with a ChatGPT account, Claude,
  Cursor, Snowflake Coco, OpenCode Go, DeepSeek, custom APIs and local
  llama.cpp servers.
  The picker groups models by provider, has search and stars, and shows each
  provider's 5-hour and weekly limits or its balance. Several ChatGPT and
  Claude accounts work side by side.
- **Limits that wait for you.** The limits chip shows the selected
  subscription's window; click it for every provider and its reset time. When
  the 5-hour Codex or Claude window stops an answer, the chat continues it by
  itself after the reset, also in a background chat and after a reload. With a
  second subscription the limit card offers **Continue on Codex 2** or
  **Continue on Claude 2**.
- **Subagents on cheaper models.** The agent hands bounded steps to cheaper
  models such as DeepSeek Flash or GPT-6-Luna: up to three in parallel, in the
  background while it keeps working, or kept open for follow-up tasks with
  their own context. Each report lists the files the subagent changed. A model
  whose limit is used up answers at once instead of starting.
- **Tools with approvals.** Files, search, terminals, project checks
  (`run_checks`), questions to you and a todo list, plus tools of other
  extensions and MCP servers when you enable them. Dangerous commands and
  changes outside the workspace ask first; **Always allow** approves that kind
  of action once, for every workspace.
- **Keep/Undo and diffs.** Every file a turn changed, subagents' edits
  included, waits for Keep or Undo. `changes_diff` gives the agent, or a
  reviewer subagent, the same changes as a diff.
- **One working context.** Switching models hands the conversation over,
  compacted when it is too long. A long chat cleans itself when a request
  would fill 90% of the model's context window or the `llamacpp.chatContextBudget`
  cap (1,048,576 tokens by default), whichever is lower: stale tool results
  and then older turns leave the model's context, and the full history stays
  in the chat. You do not need to start a new chat. Cleaning brings the history
  down to about 60% of that ceiling, at most 70% of
  `llamacpp.providerSwitchContextTokens`; the budget is at least 64,000 tokens,
  and 0 turns cleaning off. The counter shows the prompt size against the
  window, **cache N%** the prompt-cache hit.
- **Chats in the background.** Several chats run at once. The header badge
  counts running, waiting and finished chats, and the system notifies you when
  a turn finishes or needs an approval while VS Code is not focused.
- **Remote.** Open the chats you share on your phone or in a browser at
  nodividin.ee: follow an answer, send messages, approve commands, answer
  questions. Chats are end-to-end encrypted between your devices, and Remote
  is off until you turn it on. The agent of one project can also hand a task
  to another project open in another VS Code window. See [Remote](docs/REMOTE.md).
- **nodividin models.** With the same nodividin sign-in and API access, the
  shared model on nodividin's GPUs appears in the model picker with no key or
  setting. If none is running, pick a model and a context (128K, 256K or 475K)
  to start one. See [nodividin models](docs/NODIVIDIN.md).
- **Shared memory.** Preferences, decisions and project facts the agent saves
  reach every model in later chats.
- **Everyday work:** attachments and pasted images, editing sent messages,
  queued messages while the agent works, chat history, and clickable file
  links in answers.
- **Live Report.** Shows usage, cache, context and slow steps in a live
  webview, with a Health tab for provider checks.

| Model picker | Subscription limits | Context settings |
| :---: | :---: | :---: |
| <img src="assets/model-picker.png" alt="Model picker grouped by provider, with stars, limits and a used-up Codex week" width="240"> | <img src="assets/subscription-limits.png" alt="Codex and Claude 5-hour and weekly windows with reset times, and the DeepSeek balance" width="240"> | <img src="assets/context-settings.png" alt="Shared context and model switch sliders" width="240"> |

<p align="center"><img src="assets/subagents.png" alt="Three DeepSeek Flash subagents finished in parallel, each with its steps and time" width="760"></p>

See [the chat guide](docs/CHAT.md).

## Install

Requires **VS Code 1.131+** on Windows x64, macOS (Apple silicon or Intel) or
Linux (x64 or arm64). Other platforms get the extension without the Cursor
provider.

Download the VSIX for your platform from
[Releases](https://github.com/MrLordCat/SubHarness/releases/latest), named
`llama-vscode-chat-v<version>-<platform>.vsix` (`win32-x64`, `darwin-arm64`,
`darwin-x64`, `linux-x64` or `linux-arm64`). Open Extensions → **…** →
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

### Two ChatGPT subscriptions in one window

Codex keeps every credential, thread and limit window under `CODEX_HOME`
(`~/.codex` by default). Adding an account gives it its own home and its own
Codex process, so both logins coexist.

Open Quick Access → **Providers** → **Codex** → **ChatGPT Accounts** and pick **Add Account…**:
enter a short id (`work`) and a name, and the window offers to reload. After the
reload the ChatGPT sign-in page opens by itself. The same group holds everything
afterwards:

- each account row shows its email, plan and usage; **Sign In** (or **Sign In
  Again**) and **Sign Out** act on that account only, so signing out of one
  keeps the other signed in;
- clicking an account row shows the status of that account, and the
  **SubHarness: Sign In to Codex Subscription** and **SubHarness: Show Codex
  Subscription Status** commands ask which account when there are several;
- with two or more accounts each account row holds its own 5-hour and weekly
  limit windows; with one account they stay on the Codex row;
- **Remove Account** takes an account out of the list; its `~/.codex-<id>`
  folder and login stay on disk, so adding the same id again restores them;
- threads, the last used model and the usage windows are tracked per account,
  so the Subscriptions tab reports each subscription separately.

Accounts can also be declared by hand in settings; the home defaults to
`~/.codex-<id>` and is created on first use:

```json
"llamacpp.codexAccounts": [
  { "id": "work", "label": "Work" }
]
```

Reload the window after editing the list by hand.

With two or more accounts, the chat model picker shows a group for each:
Codex 1 is the built-in `~/.codex` account, followed by Codex 2, Codex 3 and
so on in account-list order. Each group shows its own 5-hour and weekly limits,
and the quota chip follows the selected model's account. Every account's models
are in the picker. The built-in account keeps the historical `codex::` model
ids.

Subagents list each Codex model once, for example `GPT-6-Luna (Codex)`, and
start on the account with the most limit left, then on the others in
account-list order; a used-up account steps aside. An open subagent whose
account runs out moves to the same model of another account with its
conversation. The subagent card names the account it ran on (`GPT-6-Luna (Codex 2)`).

### Two Claude subscriptions in one window

Claude works the same way. Claude Code keeps the login, its state and the
sessions of an account under one config folder (`~/.claude` by default), so an
added account gets its own `CLAUDE_CONFIG_DIR` (`~/.claude-<id>`), and every
Claude process of that account runs with it. Quick Access → **Providers** →
**Claude** → **Claude Accounts** → **Add Account…** asks for an id and a name,
reloads the window and opens the sign-in by itself; **Claude Accounts** then
shows an account row for each account with its email, plan and usage, plus
Sign In, Sign Out and Remove for each account. Clicking an account row shows
that account's status, and the **SubHarness: Sign In to Claude Subscription**
and **SubHarness: Show Claude Subscription Status** commands ask which account
when there are several. With two or more accounts each account row holds its
own usage windows. By hand:

```json
"llamacpp.claudeAccounts": [
  { "id": "work", "label": "Work" }
]
```

The picker shows a group per account (Claude 1 is the built-in `~/.claude`
account, then Claude 2 …) with its own limits. Every account's models are in
the picker. Subagents list each Claude model once, `Opus 5.5 (Claude)`, and
start on the account with the most limit left, then on the others in list
order; a used-up account steps aside. Signing out of an added account leaves
the built-in login, and the Claude Code extension, alone.

When a limit stops an answer and another subscription of the same provider has
room, the limit card offers **Continue on Claude 2** (or **Codex 2**): the chat
takes that subscription's model and continues the answer like Retry.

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
them to.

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
  [Remote](docs/REMOTE.md).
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

**Latest release: 2.3.6. Current build: 2.3.6.**

```sh
npm ci
npm run compile
npm run check:metadata
npm run lint
npm test              # 2055 extension-host tests passed on VS Code 1.143.1 in the 2.3.6 build
npm run package       # builds the local VSIX
code --install-extension ./llama-vscode-chat-2.3.6.vsix --force
```

The extension ID is `mrlordcat.llama-vscode-chat`; settings and commands retain
the `llamacpp.*` namespace. Release CI builds and tests Windows/Linux packages
separately. Tagging and publishing require an explicit release request; see
[AGENTS.md](AGENTS.md) and [the release script](scripts/stable-release.sh).

[MIT License](LICENSE)
