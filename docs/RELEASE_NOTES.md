# SubHarness 2.2.1

A patch release on the 2.2 line that makes Remote hold up. A window whose
relay connection dropped a few times stopped serving phones and tasks from
other projects until **Reload Window**; it now recovers on its own. Tasks from
your other VS Code windows start at once by default.

Earlier notes: [2.2.0](https://github.com/MrLordCat/SubHarness/blob/77a9aca/docs/RELEASE_NOTES.md),
[2.1.7](https://github.com/MrLordCat/SubHarness/blob/05891cd/docs/RELEASE_NOTES.md),
[2.1.0 and before](https://github.com/MrLordCat/SubHarness/blob/1d11dd2682eb41be560d7ae9c7f271c90b55def3/docs/RELEASE_NOTES.md).
Every change is listed in the [changelog](https://github.com/MrLordCat/SubHarness/blob/main/CHANGELOG.md).

## Upgrade notes

- 2.0.5 and later offer 2.2.1 at their next update check; Quick Access →
  **SubHarness** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.2.1-win32-x64.vsix` or
  `llama-vscode-chat-v2.2.1-linux-x64.vsix`), then **Developer: Reload
  Window**.
- Update every machine that serves Remote chats: the window is the side that
  closes stale viewers.
- nodividin.ee installs the new web client with
  `scripts/update-subharness-remote-web.ps1 -Version 2.2.1 -Prune`.
- `llamacpp.remote.acceptTasks` now defaults to `allow`. Set it to `ask` to
  confirm each task, or `off` to decline them.

## Remote

- A window that reconnects to the relay closes the channels its viewers had
  opened, and they reopen the chat at the new address. Before, their close
  went to the old address, the window kept them, and after eight it turned
  every phone and every task away.
- A phone, a browser or a window following a task resumes its channel on its
  own after a reconnect and gets what it missed, instead of a chat that
  silently stopped updating.
- A viewer the relay reports as gone, such as a phone that lost its network,
  is let go after two minutes. A new viewer over the limit replaces the one
  heard from longest ago instead of being refused.
- A web page that is closed closes its channels; a page restored from the
  browser's back/forward cache reloads. The web client sends only the commands
  a viewer may send, so drafts stay on the page.
- Other windows see the full list of task models after a reload: the list is
  published again whenever it changes, so DeepSeek, OpenCode or a second
  Claude account no longer go missing.
- Approvals and questions of a task chat can be answered in that window or on
  a linked phone or browser; the subagent card says so.
- Less noise and work: a refused command is logged once per viewer, an
  unreachable peer once per absence, and an offline copy of a chat already
  over 16 MiB is no longer encrypted on every change.
