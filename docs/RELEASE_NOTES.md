# SubHarness 2.2.8

A patch release on the 2.2 line: a **Subagents** page to choose which models
subagents use, with their descriptions and reasoning; a daily check for
updates of the provider extensions and the downloaded Codex CLI; and a fix for
compaction summaries that a summary model answered instead of writing.

Earlier notes: [2.2.7](https://github.com/MrLordCat/SubHarness/blob/9da3de3/docs/RELEASE_NOTES.md),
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

- 2.0.5 and later offer 2.2.8 at their next update check; Quick Access →
  **SubHarness** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.2.8-win32-x64.vsix` or
  `llama-vscode-chat-v2.2.8-linux-x64.vsix`), then **Developer: Reload
  Window**.
- Paid per-use API models (Cursor and other gateways) leave the subagent list.
  If your agents used one as a subagent, add it again on the **Subagents**
  page.
- The Remote web client is unchanged; nodividin.ee needs no new client.

## Subagents

- The **Subagents** page (Quick Access → **Subagents**, or **SubHarness:
  Subagents**) lists every model of every provider. Add a model to the
  subagent list or remove it, for example a DeepSeek API model without
  balance; rewrite the description the main agent reads to choose a model;
  pick the reasoning level a subagent runs with. Auto keeps the deepest level
  for Codex and DeepSeek and the provider's default for the others.
- Until your first change the list holds the newest Codex Luna and Terra,
  DeepSeek, Claude, OpenCode Go and local models. After it, models that appear
  later stay off until you add them; the page and Quick Access count them as
  new. Codex Sol, Astra and older versions can now be added too.
- Quick Access → **Subagents** shows the models on the list with their
  availability and reasoning and their description in the tooltip; a click
  opens the page.

## Provider updates

- Once a day SubHarness checks the Claude Code, Snowflake and OpenAI Codex
  extensions of enabled providers and the Codex CLI it downloaded. Provider
  extensions do not update themselves when VS Code's automatic extension
  updates are off, and an old Codex CLI does not list new models: GPT-6.3
  Astra needs Codex CLI 0.177.3 or later.
- One notification offers **Update**, **Later** and **Skip These Versions**.
  Quick Access → **SubHarness** → **Provider Updates** shows the state and
  checks on demand; `llamacpp.providerUpdates` turns the daily check off.

## Compaction

- A summary model (OpenCode DeepSeek, a Codex model) sometimes answered the
  newest turns of the chat instead of summarizing them, and compaction fell
  back with "compaction summary is missing required sections". The request to
  write the summary now follows the evidence, headings written as
  `# Objective`, `**Objective**` or `Objective:` are accepted, and the log
  keeps the start of a rejected answer.
