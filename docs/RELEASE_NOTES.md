# SubHarness 2.2.2

A patch release on the 2.2 line for tasks between projects. A task to another
VS Code window now survives a reload of the window that sent it, can carry
files both ways, sends the other agent's questions to the agent that asked for
the work, and may come back once. An agent can check the connection to the
other windows and read their recent Remote events without a model running.

Earlier notes: [2.2.1](https://github.com/MrLordCat/SubHarness/blob/157c950/docs/RELEASE_NOTES.md),
[2.2.0](https://github.com/MrLordCat/SubHarness/blob/77a9aca/docs/RELEASE_NOTES.md),
[2.1.7](https://github.com/MrLordCat/SubHarness/blob/05891cd/docs/RELEASE_NOTES.md),
[2.1.0 and before](https://github.com/MrLordCat/SubHarness/blob/1d11dd2682eb41be560d7ae9c7f271c90b55def3/docs/RELEASE_NOTES.md).
Every change is listed in the [changelog](https://github.com/MrLordCat/SubHarness/blob/main/CHANGELOG.md).

## Upgrade notes

- 2.0.5 and later offer 2.2.2 at their next update check; Quick Access →
  **SubHarness** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.2.2-win32-x64.vsix` or
  `llama-vscode-chat-v2.2.2-linux-x64.vsix`), then **Developer: Reload
  Window**.
- Update every machine that takes tasks. The connection check, remote
  diagnostics and files need 2.2.2 on both sides: a window on 2.2.1 shows as
  "older than 2.2.2", and a task with files to it is refused with a hint to
  update.
- New setting `llamacpp.remote.projectDescription`: a sentence on what the
  project is, for the agents of your other windows. Left empty, the project's
  `package.json` description or the start of its README is used.
- The web client changes nothing visible. nodividin.ee can install it with
  `scripts/update-subharness-remote-web.ps1 -Version 2.2.2 -Prune`.

## Tasks between projects

- A task keeps running in the other window when the window that sent it
  reloads, and so does a remote subagent kept open with `keepOpen`. After the
  reload the agent sees it among its open subagents, and `subagent` with its
  id collects the report without sending the prompt again.
- `subagent` with `project` takes `files`: up to 20 workspace files, 10 MiB in
  all. The other project gets them in `.subharness/remote/<task>/in/`, and the
  files its agent puts in `out/` come back with the report. The folder keeps
  itself out of git. A file that links outside the workspace is refused.
- A question the other agent asks goes to the agent that sent the task first.
  The `subagent` call returns with the question, and a call with the same
  `subagentId` answers it. The user there can still answer first. Approvals
  always stay with the user.
- A chat that runs a task can hand one task back to the window that sent it,
  for work that belongs there, and to no other project. The chat that runs the
  returned task hands nothing on.
- `remote_projects` is short and says more: online windows first, closed ones
  on one line, long model lists cut, and for each window its SubHarness
  version and what the project is.
- `remote_projects` with `check: true` checks the connection to the windows:
  whether each answers and how fast, its version, task mode and running chats.
  With `project` and `diagnose: true` it shows that window's recent Remote
  events, names, times and codes only, so an agent can find why a window drops
  or declines. No model runs for either.
- Until the other window starts a task, its card says what it waits for: the
  hand-over, the user's **Accept** there, or a window that cannot be reached.
- Fixed: a task whose turn ended on a tool call reported "The task finished
  without a report"; the report now carries the turn's last text or error.
- Fixed: a VS Code window without a folder offered its models for tasks; it
  still shares its chats but takes no tasks.
- Fixed: two windows of one project on one machine had the same name, so
  neither could get a task; they are now told apart as `name@machine#key`.

## Subagents

- Subagents on Codex and DeepSeek reason at the deepest level their model
  offers: Extra high for Codex Luna and Terra, Max for DeepSeek, also through
  OpenCode. Tasks from other projects run at that level too. Other models keep
  their default.

## Remote

- A shared chat over 16 MiB gets an offline copy with its newest turns that
  fit and a note saying how many messages it holds. Before, it had none, and a
  phone could not open it while its window was closed.
