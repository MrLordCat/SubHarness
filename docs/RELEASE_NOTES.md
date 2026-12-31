# SubHarness 2.4.3

Release 2.4.3 is for long working sessions: a compacted chat keeps the facts
about finished work, long commands report their end by themselves, Claude reads
most files in one call, and one GPU is not given to two commands.

Earlier notes: [2.4.1](https://github.com/MrLordCat/SubHarness/blob/1f5d579/docs/RELEASE_NOTES.md)
and, listed there, every release before it. Every change is in the
[changelog](https://github.com/MrLordCat/SubHarness/blob/main/CHANGELOG.md).

## Upgrade notes

- **Reload every VS Code window after the update.** A lock is seen only by
  windows that run 2.4.3, and a window on an older version takes none.
- **A GPU lock needs a rule or a request.** Add your commands to
  `llamacpp.chat.commandLocks`, for example
  `{ "gpu": ["\\bllama-(?:server|bench|cli)\\b"] }`, or tell the agent to use
  `lock: "gpu"`. Nothing is locked by default.
- **The memory clean-up picks its own model.** It takes the first model of the
  subagent list. Set `llamacpp.memoryReviewModel` to another model id if you
  want a different one.
- **Windows x64 only.** GitHub releases carry no macOS and Linux packages.
- 2.0.5 and later offer 2.4.3 at their next update check; Quick Access →
  **Updates** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.4.3-win32-x64.vsix`), then **Developer: Reload
  Window**.
- 2.4.2 was a local build; its fix is part of this release.

## Long chats

- A compaction summary carries facts the extension collects itself, without a
  model: `git status`, `git diff --stat`, the last commits, the files edited
  with tools, and the last commands with their exit code and the end of their
  output. A summary that leaves out finished work no longer hides it. The block
  takes at most 8,000 characters; without git the summary is written as before.

## Terminals

- `run_in_terminal` has a `background` mode for long builds, tests and
  measurements. The agent goes on working, and the exit code and the end of the
  output reach it by themselves. Servers and watchers (`async`) never hold the
  answer open.
- `read_terminal` waits up to an hour in one call instead of a minute.
- Results say when the command started and how long it took.
- Fixed: the window title PowerShell sets stuck to terminal output as
  `:\Program Files\…\pwsh.exe`.
- Locks for what a computer has once, such as its GPU: one command at a time
  holds a lock, across chats, subagents and VS Code windows. A crashed window
  leaves none behind.

## Claude

- Claude gets up to 40,000 characters of one tool result instead of 16,000.
  Long subagent reports arrive whole too: the Claude CLI moved results over
  50,000 characters into a file the model cannot open.

## Shared memory

- The review of a memory that outgrew its limit runs as a task of its own on a
  cheap model and no longer inside your request.
- `llamacpp_delete_memory` deletes up to 100 entries in one call, and
  `llamacpp_store_memory` warns when it cuts a title at 160 characters.

## Copying

- Fixed: text selected inside one table cell copied as nothing. It now copies
  as that text; a selection over several cells still copies as a table.
