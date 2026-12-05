# SubHarness 2.2.3

A patch release on the 2.2 line. Large shared chats get their offline copies
at last, a phone or browser can attach pictures and files and open the files
an answer links to, and a task to another project can go into one of its
existing chats.

Earlier notes: [2.2.2](https://github.com/MrLordCat/SubHarness/blob/32797d6/docs/RELEASE_NOTES.md),
[2.2.1](https://github.com/MrLordCat/SubHarness/blob/157c950/docs/RELEASE_NOTES.md),
[2.2.0](https://github.com/MrLordCat/SubHarness/blob/77a9aca/docs/RELEASE_NOTES.md),
[2.1.7](https://github.com/MrLordCat/SubHarness/blob/05891cd/docs/RELEASE_NOTES.md),
[2.1.0 and before](https://github.com/MrLordCat/SubHarness/blob/1d11dd2682eb41be560d7ae9c7f271c90b55def3/docs/RELEASE_NOTES.md).
Every change is listed in the [changelog](https://github.com/MrLordCat/SubHarness/blob/main/CHANGELOG.md).

## Upgrade notes

- 2.0.5 and later offer 2.2.3 at their next update check; Quick Access →
  **SubHarness** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.2.3-win32-x64.vsix` or
  `llama-vscode-chat-v2.2.3-linux-x64.vsix`), then **Developer: Reload
  Window**.
- Update every VS Code window that serves Remote chats or takes tasks:
  attachments from a phone, opening files and tasks into existing chats need
  2.2.3 in that window.
- nodividin.ee needs the new web client for attachments and opening files:
  `scripts/update-subharness-remote-web.ps1 -Version 2.2.3 -Prune`.

## Remote

- Offline copies of shared chats over about 900,000 characters never reached
  the relay: each part of the upload went out as a request of its own and
  timed out. All parts now go under one request, so large chats, and the
  shortened copies of chats over 16 MiB, are saved.
- Pictures and files can be attached on a phone or in a browser. The paperclip
  opens the device's own file chooser, the camera too, and pasting or dropping
  works in a browser. A photo over 3.75 MB, more than models take, is scaled
  down first, in the VS Code chat too. A phone can attach only the files it
  sent itself, never other files of the computer.
- A file an answer links to, such as a Markdown report, opens on the phone or
  in the browser: Markdown formatted, other text as is, with **Back** through
  the files opened from it. Only text files inside the window's folders open
  this way, at most 1 MiB, and not files whose names suggest secrets.
- Linking names its two codes the way nodividin.ee does: the link code the
  new device shows, and the comparison code both screens show. Device
  fingerprints read like the site's (`AbCd EfGh IjKl MnOp`), the lists explain
  how to share a chat with **⇅**, and a VS Code that is not linked yet says so
  once, with **Link This Device…**.
- A sign-in asks for `email` and the scopes the relay publishes, and the
  nodividin sign-in page opens in VS Code's language when the site has it
  (English, Estonian, Russian).

## Tasks between projects

- A task can go into one of the other project's existing chats, so its agent
  works with what that chat already knows. `remote_projects` with `project`
  lists that window's newest chats, and `subagent` with `project` and `chat`
  (an id or a unique title) adds the task; it runs on that chat's model.
- The task goes into the chat as a message marked **⇄ Task from** the
  project. While the chat works, the task waits and then runs as a turn of its
  own, and the card says it is queued. Stop withdraws a task that still waits,
  or stops only the task's turn. The report names that turn's answer and the
  files it changed.
- The other window keeps its open chat and shows a notice with **Open**, or
  the **Accept** question in `ask` mode. An older window is reported as such,
  and no new chat starts instead.
