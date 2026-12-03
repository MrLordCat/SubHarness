# SubHarness 2.2.0

A new stable line. SubHarness Remote opens the chats you share on your phone
or in a browser at nodividin.ee, end-to-end encrypted between your devices, and
lets the agent of one project hand a task to another project open in another
VS Code window. The chat's context popup now picks who writes the compaction
summary, so an OpenCode Go model can do it instead of DeepSeek's API. 2.2.0
also carries the fixes of 2.1.8, which was not released on its own.

Earlier notes: [2.1.7](https://github.com/MrLordCat/SubHarness/blob/05891cd/docs/RELEASE_NOTES.md),
[2.1.6](https://github.com/MrLordCat/SubHarness/blob/0c2bff9/docs/RELEASE_NOTES.md),
[2.1.5](https://github.com/MrLordCat/SubHarness/blob/bd3daf0/docs/RELEASE_NOTES.md),
[2.1.3](https://github.com/MrLordCat/SubHarness/blob/8192f185e1517f41e2e0f6e6e88c9324629bf48c/docs/RELEASE_NOTES.md),
[2.1.0 and before](https://github.com/MrLordCat/SubHarness/blob/1d11dd2682eb41be560d7ae9c7f271c90b55def3/docs/RELEASE_NOTES.md).
Every change is listed in the [changelog](https://github.com/MrLordCat/SubHarness/blob/main/CHANGELOG.md).

## Upgrade notes

- 2.0.5 and later offer 2.2.0 at their next update check; Quick Access →
  **SubHarness** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.2.0-win32-x64.vsix` or
  `llama-vscode-chat-v2.2.0-linux-x64.vsix`), then **Developer: Reload
  Window**.
- Remote is off after the update; nothing connects until you turn it on.
- Six deprecated settings are gone (`llamacpp.cocoMaxHistoryImportParts`,
  `llamacpp.cursorMaxHistoryImportParts`, `llamacpp.cursorMaxColdHistoryChars`,
  `llamacpp.codexCompactKeepLastTurns`, `llamacpp.claudeContextLength`,
  `llamacpp.toolLoopForceTextThreshold`). None was read any more; a leftover
  value in settings.json is ignored.

## SubHarness Remote

- Turn it on in Quick Access → **Remote** (`llamacpp.remote.enabled`) and run
  **SubHarness: Sign In to nodividin for Remote**. The status bar shows
  **Remote**; a click lists every action.
- Open `https://nodividin.ee/remote` on the phone, sign in, and enter the code
  it shows in **SubHarness: Link Another Device to Remote**. Both screens show
  the same six-digit code; confirm in VS Code. A device is linked once.
- **⇅** in the chat history shares a chat. While the window is open the phone
  follows it live: it sends messages, stops, retries, switches the model,
  approves commands (once; **Always allow** stays in VS Code), answers
  questions, keeps or undoes changes and starts new chats. When the window is
  closed, the last saved copy stays readable.
- Every device has its own keys and trusts another only through signed links;
  the relay at `remote.nodividin.ee` routes and stores only ciphertext.
- Linked phones and browsers get a notification when a shared chat finishes,
  waits for you or hits a limit (`llamacpp.remote.push`), once the relay
  delivers them.
- **Devices** renames this device or removes another. A device blocked on
  nodividin.ee is offered for removal; after a reset there the window forgets
  the account's devices and reconnects only when you ask.

The guide: [Remote](https://github.com/MrLordCat/SubHarness/blob/main/docs/REMOTE.md).

## Tasks between projects

- With Remote on in several VS Code windows, `remote_projects` lists the other
  projects, whether they take tasks and their models; `subagent` with
  `project` hands a task to one of them.
- The task runs there as a new shared chat **⇄ …** with that window's models
  and tools, and the subagent card here follows it to its report.
- `llamacpp.remote.acceptTasks` in the receiving window: `ask` (default:
  Accept, Show Task or Decline), `allow` or `off`.

## Compaction summary

- **Summary by** in the context popup (`llamacpp.chat.compactionModel`):
  **Automatic** keeps the old order (DeepSeek's API, a local llama.cpp model,
  the chat model); **The chat model** or a listed model, for example an
  OpenCode Go model, writes it without DeepSeek's API, so no DeepSeek key or
  balance is needed. The chat model takes over when the picked model fails.

## Fixes and changes

- Subagent runs keep their Codex threads and Claude sessions in memory only,
  so they no longer clutter the Codex and Claude Code history.
- From 2.1.8: a terminal command with Cyrillic or other non-ASCII text no
  longer waits until its timeout on Windows; PowerShell terminals switch to
  UTF-8 first. A command the shell has not started after five seconds is
  reported, and `send_to_terminal` with `interrupt` frees the terminal.
- From 2.1.8: the default shutdown rule asks only where a command starts, so a
  search for "shutdown" runs without asking.
- From 2.1.8: an approval card raised by a subagent names the subagent, and a
  background subagent waiting for a card is reported to the main agent.
