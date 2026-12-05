# SubHarness 2.2.5

A patch release on the 2.2 line for the Remote list: a wider view on
desktop, search across chats, and easier keyboard navigation.

Earlier notes: [2.2.4](https://github.com/MrLordCat/SubHarness/blob/0503d556de2d108f88fec738a8b9dc40f5f70794/docs/RELEASE_NOTES.md),
[2.2.3](https://github.com/MrLordCat/SubHarness/blob/64f4238/docs/RELEASE_NOTES.md),
[2.2.2](https://github.com/MrLordCat/SubHarness/blob/32797d6/docs/RELEASE_NOTES.md),
[2.2.0](https://github.com/MrLordCat/SubHarness/blob/77a9aca/docs/RELEASE_NOTES.md),
[2.1.7](https://github.com/MrLordCat/SubHarness/blob/05891cd/docs/RELEASE_NOTES.md),
[2.1.0 and before](https://github.com/MrLordCat/SubHarness/blob/1d11dd2682eb41be560d7ae9c7f271c90b55def3/docs/RELEASE_NOTES.md).
Every change is listed in the [changelog](https://github.com/MrLordCat/SubHarness/blob/main/CHANGELOG.md).

## Upgrade notes

- 2.0.5 and later offer 2.2.5 at their next update check; Quick Access →
  **SubHarness** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.2.5-win32-x64.vsix` or
  `llama-vscode-chat-v2.2.5-linux-x64.vsix`), then **Developer: Reload
  Window**.
- nodividin.ee shows the new list with the new web client:
  `scripts/update-subharness-remote-web.ps1 -Version 2.2.5 -Prune`.
  The Remote protocol remains version 1.

## Remote list

- On a wide screen the list fills the page until a chat opens, then stays
  beside the chat. **Close chat** returns to the full list. On a phone,
  **Back** returns to the list.
- Search by chat title, message preview or project. Offline matches stay
  visible; Escape clears the search. Placeholder rows appear while connecting.
- The selected chat is marked in the list. Keyboard focus follows the chat
  when it opens or closes, and stays on visible controls while viewing a file.
  Reduced-motion settings turn off the new transitions.
