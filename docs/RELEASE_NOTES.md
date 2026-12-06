# SubHarness 2.2.7

A patch release on the 2.2 line for the Remote list: projects keep their
places instead of jumping to the top each time one of their chats answers.

Earlier notes: [2.2.6](https://github.com/MrLordCat/SubHarness/blob/dc656f9/docs/RELEASE_NOTES.md),
[2.2.5](https://github.com/MrLordCat/SubHarness/blob/46a66c6/docs/RELEASE_NOTES.md),
[2.2.4](https://github.com/MrLordCat/SubHarness/blob/0503d556de2d108f88fec738a8b9dc40f5f70794/docs/RELEASE_NOTES.md),
[2.2.3](https://github.com/MrLordCat/SubHarness/blob/64f4238/docs/RELEASE_NOTES.md),
[2.2.2](https://github.com/MrLordCat/SubHarness/blob/32797d6/docs/RELEASE_NOTES.md),
[2.2.0](https://github.com/MrLordCat/SubHarness/blob/77a9aca/docs/RELEASE_NOTES.md),
[2.1.7](https://github.com/MrLordCat/SubHarness/blob/05891cd/docs/RELEASE_NOTES.md),
[2.1.0 and before](https://github.com/MrLordCat/SubHarness/blob/1d11dd2682eb41be560d7ae9c7f271c90b55def3/docs/RELEASE_NOTES.md).
Every change is listed in the [changelog](https://github.com/MrLordCat/SubHarness/blob/main/CHANGELOG.md).

## Upgrade notes

- 2.0.5 and later offer 2.2.7 at their next update check; Quick Access →
  **SubHarness** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.2.7-win32-x64.vsix` or
  `llama-vscode-chat-v2.2.7-linux-x64.vsix`), then **Developer: Reload
  Window**.
- The change is in the web client: nodividin.ee shows it once the new client
  is installed there with
  `scripts/update-subharness-remote-web.ps1 -Version 2.2.7 -Prune`.

## Remote

- Projects in the Remote list no longer change places. They were sorted by
  their newest chat, so a project jumped to the top each time one of its chats
  answered. They are now sorted by name. Chats inside a project stay newest
  first, and closed windows stay in the **Offline** section at the end.
