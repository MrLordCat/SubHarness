# SubHarness 2.2.6

A patch release on the 2.2 line for Remote: very long chats open on a phone,
the **⇄** chats of tasks from other projects no longer pile up, and windows
of different versions work together more smoothly.

Earlier notes: [2.2.5](https://github.com/MrLordCat/SubHarness/blob/46a66c6/docs/RELEASE_NOTES.md),
[2.2.4](https://github.com/MrLordCat/SubHarness/blob/0503d556de2d108f88fec738a8b9dc40f5f70794/docs/RELEASE_NOTES.md),
[2.2.3](https://github.com/MrLordCat/SubHarness/blob/64f4238/docs/RELEASE_NOTES.md),
[2.2.2](https://github.com/MrLordCat/SubHarness/blob/32797d6/docs/RELEASE_NOTES.md),
[2.2.0](https://github.com/MrLordCat/SubHarness/blob/77a9aca/docs/RELEASE_NOTES.md),
[2.1.7](https://github.com/MrLordCat/SubHarness/blob/05891cd/docs/RELEASE_NOTES.md),
[2.1.0 and before](https://github.com/MrLordCat/SubHarness/blob/1d11dd2682eb41be560d7ae9c7f271c90b55def3/docs/RELEASE_NOTES.md).
Every change is listed in the [changelog](https://github.com/MrLordCat/SubHarness/blob/main/CHANGELOG.md).

## Upgrade notes

- 2.0.5 and later offer 2.2.6 at their next update check; Quick Access →
  **SubHarness** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.2.6-win32-x64.vsix` or
  `llama-vscode-chat-v2.2.6-linux-x64.vsix`), then **Developer: Reload
  Window**.
- The fixes for long chats and for the **⇄** chats work in the window that
  serves the chat or takes the tasks, so update those windows. Long chats open
  with the web client already on nodividin.ee.
- nodividin.ee shows the clear messages for older windows with the new web
  client: `scripts/update-subharness-remote-web.ps1 -Version 2.2.6 -Prune`.

## Remote

- A phone or browser could not open a very long shared chat. The window sent
  the whole chat at once, tens of MB for a long one, which did not cross the
  relay before the viewer stopped waiting after 20 seconds, so it tried again
  and again. A long chat now opens with its newest turns that fit 4 MiB and a
  note saying how many messages the view starts with; new messages follow live
  as before, and VS Code keeps the whole chat.
- Windows of different versions and the web client work together more
  smoothly. A window lists in its presence what it can do; for older windows
  this follows from their version. Attaching or opening a file in a chat of an
  older window, and a connection check or diagnosis of one, now say at once
  which version that window needs. Before, the paperclip did nothing, and the
  others waited until they gave up.

## Tasks between projects

- The **⇄** chats that tasks from other projects start no longer pile up. A
  window keeps the three with the newest activity and deletes older ones when a
  new task arrives and shortly after it starts. A chat the window shows, one a
  device follows, and one that still works or waits for an answer stay. Tasks
  added to your own chats never count.
