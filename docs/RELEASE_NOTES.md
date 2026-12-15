# SubHarness 2.3.0

A stable release that tidies up SubHarness before its VS Code Marketplace
listing: a simpler Quick Access where providers that need attention stay
visible, packages for macOS and Linux arm64, fixes for starred models and the
second Claude account disappearing, for subagent models a provider renamed
and for a window freeze caused by agent searches, and documentation rewritten
for new users.

Earlier notes: [2.2.8](https://github.com/MrLordCat/SubHarness/blob/c141ba4/docs/RELEASE_NOTES.md),
[2.2.7](https://github.com/MrLordCat/SubHarness/blob/9da3de3/docs/RELEASE_NOTES.md),
[2.2.6](https://github.com/MrLordCat/SubHarness/blob/dc656f9/docs/RELEASE_NOTES.md),
[2.2.5](https://github.com/MrLordCat/SubHarness/blob/46a66c6/docs/RELEASE_NOTES.md),
[2.2.4](https://github.com/MrLordCat/SubHarness/blob/0503d556de2d108f88fec738a8b9dc40f5f70794/docs/RELEASE_NOTES.md),
[2.2.3](https://github.com/MrLordCat/SubHarness/blob/64f4238/docs/RELEASE_NOTES.md),
[2.2.2](https://github.com/MrLordCat/SubHarness/blob/32797d6/docs/RELEASE_NOTES.md),
[2.2.0](https://github.com/MrLordCat/SubHarness/blob/77a9aca/docs/RELEASE_NOTES.md),
[2.1.7](https://github.com/MrLordCat/SubHarness/blob/05891cd/docs/RELEASE_NOTES.md),
[2.1.0 and before](https://github.com/MrLordCat/SubHarness/blob/1d11dd2682eb41be560d7ae9c7f271c90b55def3/docs/RELEASE_NOTES.md).
Every change is listed in the [changelog](https://github.com/MrLordCat/SubHarness/blob/main/CHANGELOG.md).

## Upgrade notes

- 2.0.5 and later offer 2.3.0 at their next update check; Quick Access →
  **SubHarness** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.3.0-<platform>.vsix`), then **Developer: Reload
  Window**.
- Quick Access rows moved: providers are under **Providers**, usage and the
  Live Report under **Usage**, context and model defaults under **Models &
  Context**, and the update rows under **Updates**.
- **SubHarness: Manage Primary Server** is gone; set the local server with
  **Set Local Server URL**. **Set Primary API Key** is now **Set Local Server
  API Key**.
- The approval rules `llamacpp.chat.dangerousCommands` count only in your
  user settings now. If you kept your own rules in a workspace's
  `.vscode/settings.json`, move them to your user settings.
- The Remote web client is unchanged; nodividin.ee needs no new client.

## Quick Access

- Eight groups: **Providers** (Local LLM, DeepSeek, Codex, Claude, Coco, your
  API profiles, **Manage API Providers…**, **Refresh Models**),
  **Subagents**, **Usage** (Live Report, usage by provider, Experiments),
  **Models & Context** (Context and Model Defaults, with readable mode
  names), **Memory**, **Remote**, **Diagnostics** and **Updates**.
- A provider that is off, offline, not signed in or missing its runtime stays
  in the list with its state and the actions that fix it, instead of
  disappearing.
- Claude accounts sit under **Claude Accounts**, like **ChatGPT Accounts**
  for Codex. Context settings are no longer repeated for every provider, and
  the report window is called **Live Report** everywhere.

## Fixes

- Starred models and the second Claude account sometimes vanished from the
  model picker. A provider whose model list fails to load keeps its last list
  for up to 30 minutes, a Claude login that seems gone is checked again
  before the account counts as signed out, and a starred model that is not
  available now stays in the picker, dimmed, under **Starred, unavailable
  now**.
- With a second Codex or Claude account active, the provider list showed the
  first account's state, for example "not signed in" while the second account
  worked.
- A model its provider renamed fell off the subagent list: OpenCode renamed
  DeepSeek V4.1 Flash 1017 to 1214. Subagent choices now follow the model.
- An agent's search over a minified file could freeze the VS Code window.
  The chat's terminals now cut `rg` lines over 500 characters.
- Security: a repository's `.vscode/settings.json` could replace or empty the
  approval rules for dangerous terminal commands; they are read from your
  user settings only.

## Platforms

- Packages for macOS (Apple silicon and Intel) and Linux arm64 join Windows
  x64 and Linux x64, and the update check picks the package for your
  platform. The macOS packages pass the test suite in CI; they have not been
  tried by hand on a Mac yet, so please report problems.
- The release also builds the VS Code Marketplace packages (marked Preview);
  they are published later. A Marketplace copy will update through VS Code
  and never check GitHub.

## Documentation

- The README opens with a quick start for new users and has a Privacy
  section: SubHarness itself sends no telemetry. The Cursor and shared
  context guides are in English, the architecture guide covers Remote, and
  defaults and Quick Access paths are corrected throughout.
- Coco, provider probes and web tools identify themselves as SubHarness.
