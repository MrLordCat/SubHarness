# SubHarness 2.3.2

Patch 2.3.2 makes long subagent runs and agent terminals dependable: parallel
API requests no longer wait for each other, a stopped or failed subagent stays
reachable, PowerShell terminals stop picking up a stray `с` before each
command, and a long run cleans its own context instead of breaking the prompt
cache.

Earlier notes: [2.3.1](https://github.com/MrLordCat/SubHarness/blob/d5b382f/docs/RELEASE_NOTES.md),
[2.3.0](https://github.com/MrLordCat/SubHarness/blob/38d9eea/docs/RELEASE_NOTES.md),
[2.2.8](https://github.com/MrLordCat/SubHarness/blob/c141ba4/docs/RELEASE_NOTES.md),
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

- 2.0.5 and later offer 2.3.2 at their next update check; Quick Access →
  **Updates** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.3.2-<platform>.vsix`), then **Developer: Reload
  Window**.
- The Remote web client is unchanged; nodividin.ee needs no new client.
- On Windows, the one-time setup of an agent PowerShell terminal adds two
  PSReadLine key bindings (Ctrl+Shift+F12 to clear the prompt line and
  Ctrl+с to cancel it); no shell profile is changed.
- `llamacpp.claudeResumeFallbackMaxUsagePercent` now defaults to 95 (was 80);
  an explicit value in your settings is kept.

## Subagents

- Each HTTP source has its own request lane: a local llama.cpp server still
  takes one request at a time, while DeepSeek, OpenCode and API profiles run
  up to four requests at once. Parallel subagents and the chat no longer wait
  for each other; queue log events name the lane.
- A subagent that is stopped or fails keeps its conversation under its id
  (`sa-…`, or the `bg-…` id of a background run). The main agent sees it in
  `<open_subagents>` as stopped or failed with its last step, and can tell it
  to continue, or to stop and report what it has done. One nobody addresses
  closes after three turns, and at six open subagents the oldest kept one
  gives way. Background reports that finished before a **Stop** arrive with
  the next message.
- `subagent` with the id of a running subagent sends it a message; it reads
  the message after its current step and keeps working. **Stop** on a running
  subagent's card or in **Open subagents** stops only that subagent, while the
  main agent keeps working and is told which id to continue.
- A long run replaces its own older tool results with stubs once its request
  passes half its model's input window (or the chat budget when that is
  lower), so the provider does not compact every request and break the prompt
  cache. After a 401, 402 or 403, the DeepSeek compaction summary pauses for
  30 minutes instead of retrying on every compaction.
- A dropped connection (`terminated`, `ECONNRESET`, 502–504) is retried up to
  three times after 2, 8 and 20 seconds; limit, payment and auth errors still
  fail at once.
- A subagent card now counts every step and shows the newest 200
  (`N steps (last 200 shown)`).

## Terminals

- Agent terminals no longer come to the front on every command; they open in
  the terminal list. A terminal whose shell integration does not start while
  hidden is shown once.
- Before every command in PowerShell the prompt line is cleared with
  Ctrl+Shift+F12 (bound by the one-time setup to `RevertLine`), and the
  localized Ctrl+C chord cancels the line. This removes the stray `с` that
  broke agent commands on a Russian keyboard layout (`сecho`, `сrg`). A
  result names any characters the shell still received in front of a command.
- A terminal kept busy by a command the tool did not start (the rest of a
  broken multi-line command, for example) counts as hung after a quiet minute
  and is replaced before a new one opens; at the limit of four, the oldest
  idle terminal gives way.

## Claude and Codex

- The Claude replay guard's default is now 95% of five-hour usage (was 80%):
  a blocked durable resume no longer stops a chat at 80% while quota remains.
  `llamacpp.claudeResumeFallbackMaxUsagePercent` still accepts 0–100.
- A Codex CLI update now keeps the version the running app-server still uses
  (the next update removes it). Deleting it mid-run removed
  `codex-code-mode-host.exe` and left Codex subagents without tools until a
  reload.
