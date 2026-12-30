# SubHarness 2.4.1

Release 2.4.1 notices a Claude sign-in that has ended, lets subagents
summarize their earlier work instead of stopping on a full context, and brings
renaming and deleting chats to Remote.

Earlier notes: [2.4.0](https://github.com/MrLordCat/SubHarness/blob/6ac4e41/docs/RELEASE_NOTES.md)
and, listed there, every release before it. Every change is in the
[changelog](https://github.com/MrLordCat/SubHarness/blob/main/CHANGELOG.md).

## Upgrade notes

- **Reload every VS Code window after the update.** Renaming and deleting a
  chat from Remote works only in windows that run 2.4.1.
- **A Claude account may ask for a new sign-in.** Its sign-in had ended before;
  the extension now says so. Signing in closes that account's sessions, so do
  it while none of its chats is answering.
- **Windows x64 only.** GitHub releases carry no macOS and Linux packages.
- 2.0.5 and later offer 2.4.1 at their next update check; Quick Access →
  **Updates** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.4.1-win32-x64.vsix`), then **Developer: Reload
  Window**.
- The Remote web client changed. A site that embeds it shows the new actions
  once it serves the 2.4.1 client.

## Claude accounts

- Fixed: an account whose sign-in had reached its time limit still counted as
  signed in. Its models failed and its limits silently disappeared. The
  extension now asks `claude auth status`, moves subagents to another account
  and offers a new sign-in.
- The limits popup lists accounts without a working sign-in with a **Sign in**
  button, and says when a Claude sign-in ends within a day.

## Subagents

- Subagents summarize their earlier work, as the chat does, when they fill 75%
  of the model's context, between tasks and during a long run.
- Fixed: an open subagent was turned away with “context is nearly full” when
  its context was not half full.
- Fixed: a task in another project's chat was reported as finished, with an
  empty report, as soon as the user there wrote in that chat, although the
  work went on.
- Fixed: parallel tool calls of Codex were split, and the first one ran alone
  while the others waited for it. They run together now.

## Chat list and Remote

- Rename and delete shared chats from Remote, in the open chat and in the chat
  list. The page asks before it deletes; a deleted chat cannot be restored.
- Chats that other projects' agents started (⇄) are folded into one row,
  **Tasks from other projects**, at the end of the chat list, in VS Code and in
  Remote. The row opens by itself when such a chat waits for you.
- Fixed: the last message shown in the Remote chat list was the beginning of a
  long answer; it is now the text after the last tool call, without service
  notes.
- Fixed: starring a model in the picker scrolled the list back to the selected
  model.
- A site that embeds Remote with its own chat list gets `renameChat`,
  `deleteChat`, `canManageChats` and the project a task chat came from.
