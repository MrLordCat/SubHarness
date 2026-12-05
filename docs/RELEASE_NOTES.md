# SubHarness 2.2.4

A patch release on the 2.2 line for the Remote list on a phone or in a
browser: each shared chat shows the start of its last message, open windows
come first, and closed ones fold away.

Earlier notes: [2.2.3](https://github.com/MrLordCat/SubHarness/blob/64f4238/docs/RELEASE_NOTES.md),
[2.2.2](https://github.com/MrLordCat/SubHarness/blob/32797d6/docs/RELEASE_NOTES.md),
[2.2.0](https://github.com/MrLordCat/SubHarness/blob/77a9aca/docs/RELEASE_NOTES.md),
[2.1.7](https://github.com/MrLordCat/SubHarness/blob/05891cd/docs/RELEASE_NOTES.md),
[2.1.0 and before](https://github.com/MrLordCat/SubHarness/blob/1d11dd2682eb41be560d7ae9c7f271c90b55def3/docs/RELEASE_NOTES.md).
Every change is listed in the [changelog](https://github.com/MrLordCat/SubHarness/blob/main/CHANGELOG.md).

## Upgrade notes

- 2.0.5 and later offer 2.2.4 at their next update check; Quick Access →
  **SubHarness** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.2.4-win32-x64.vsix` or
  `llama-vscode-chat-v2.2.4-linux-x64.vsix`), then **Developer: Reload
  Window**.
- Previews come from the VS Code window: a window before 2.2.4 lists its chats
  without them.
- nodividin.ee shows the new list with the new web client:
  `scripts/update-subharness-remote-web.ps1 -Version 2.2.4 -Prune`.

## Remote list

- Each shared chat shows the start of its last finished message as one line
  of plain text, "You: " for your own. It changes when a message is sent or an
  answer ends, not while an answer streams, and at most every two seconds. An
  answer a reload interrupted is not shown.
- Open VS Code windows come first, the projects with the newest chats on top.
  Closed windows fold into an **Offline** section with the time they were last
  seen; it opens by itself while no window is online and otherwise keeps your
  choice.
- A closed project shows its three newest chats and **Show all** for the rest.
- With very many shared chats, live presence leaves the previews out rather
  than go over the relay's 64 KiB limit; the offline copy keeps them.
