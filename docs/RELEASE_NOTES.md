# SubHarness 2.3.12

Patch 2.3.12 gives the chat and the extension's pages a cleaner look with
nodividin's accent color, adds `/` commands, `@` files and images in answers,
and fixes saving on the Shared Memory page. It includes the unreleased builds
2.3.8 to 2.3.11.

Earlier notes: [2.3.7](https://github.com/MrLordCat/SubHarness/blob/e275b8c/docs/RELEASE_NOTES.md),
[2.3.6](https://github.com/MrLordCat/SubHarness/blob/6121b18/docs/RELEASE_NOTES.md),
[2.3.5](https://github.com/MrLordCat/SubHarness/blob/e2b5265/docs/RELEASE_NOTES.md),
[2.3.4](https://github.com/MrLordCat/SubHarness/blob/82dea8e/docs/RELEASE_NOTES.md),
[2.3.3](https://github.com/MrLordCat/SubHarness/blob/5e50872/docs/RELEASE_NOTES.md),
[2.3.2](https://github.com/MrLordCat/SubHarness/blob/b3261f9/docs/RELEASE_NOTES.md),
[2.3.1](https://github.com/MrLordCat/SubHarness/blob/d5b382f/docs/RELEASE_NOTES.md),
[2.3.0](https://github.com/MrLordCat/SubHarness/blob/38d9eea/docs/RELEASE_NOTES.md),
[2.2.8](https://github.com/MrLordCat/SubHarness/blob/c141ba4/docs/RELEASE_NOTES.md),
[2.2.7](https://github.com/MrLordCat/SubHarness/blob/9da3de3/docs/RELEASE_NOTES.md),
[2.2.6](https://github.com/MrLordCat/SubHarness/blob/dc656f9/docs/RELEASE_NOTES.md),
[2.2.5](https://github.com/MrLordCat/SubHarness/blob/46a66c6/docs/RELEASE_NOTES.md),
[2.2.4](https://github.com/MrLordCat/SubHarness/blob/0503d556de2d108f88fec738a8b9dc40f5f70794/docs/RELEASE_NOTES.md),
[2.2.3](https://github.com/MrLordCat/SubHarness/blob/64f4238/docs/RELEASE_NOTES.md),
[2.2.2](https://github.com/MrLordCat/SubHarness/blob/32797d6/docs/RELEASE_NOTES.md),
[2.2.0](https://github.com/MrLordCat/SubHarness/blob/77a9aca/docs/RELEASE_NOTES.md),
[2.1.7](https://github.com/MrLordCat/SubHarness/blob/05891cd/docs/RELEASE_NOTES.md),
[2.1.0 and before](https://github.com/MrLordCat/SubHarness/blob/1d11dd2682eb41be560d7ae9c7f271c90b55def3/docs/RELEASE_NOTES.md).
Every change is listed in the [changelog](https://github.com/MrLordCat/SubHarness/blob/main/CHANGELOG.md).

## Upgrade notes

- **Windows x64 only.** GitHub releases no longer carry macOS and Linux
  packages, so installs there find no update.
- 2.0.5 and later offer 2.3.12 at their next update check; Quick Access →
  **Updates** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.3.12-win32-x64.vsix`), then **Developer: Reload
  Window**.
- If you saved entries on the Shared Memory page before, check them: every
  save there replaced the previous one (see Fixes). The memory popup in the
  chat was not affected.
- New setting `llamacpp.chatAccent`: `nodividin` (default) uses sage green for
  buttons, selection, focus and progress; `theme` keeps the VS Code theme's
  accents. High-contrast themes always keep their colors.
- The Remote web client changed (new look, images, `/model`, `/compact`).
  nodividin.ee shows it once it serves the 2.3.12 client.

## Chat

- The composer's controls fit one line of icons: thinking level, tools, limits
  and a ring for the used context. Send and Stop share one button.
- Finished tool calls and thinking fold into one line, such as "12 actions,
  1 error, edited 2, read 7"; a click opens it.
- `/` at the start of a message lists commands: `/new`, `/model`, `/compact`,
  `/export` and `/memory`. `/compact` cleans the context at once.
- `@` finds workspace files by name or path and attaches the chosen one.
- Answers and tool results show images, and attached pictures have thumbnails.
  A click enlarges them. Pictures on the web stay links.
- Hovering an answer shows the model that wrote it next to the time.
- Short animations for messages, popups and opened blocks; "reduce motion"
  turns them off.

## Pages

- Subagents, Shared Memory, Providers Manager, Provider Context and Live
  Report share the chat's look. Subagents shows one line per model, and its
  description opens on demand.

## Fixes

- Saving on the Shared Memory page always wrote to the same wrong entry
  instead of the edited or a new one. An emptied expiry date is now cleared,
  and a refused save keeps the typed text.
- **Run health check** in the Live Report worked only once until the page was
  reopened.
- The **Open subagents** panel changed only when the chat was opened again.
- The context ring shows the new size right after a cleaning.

## Security

- A link in an answer to a network share (`\\server\share`) made the extension
  check that path, for which Windows signs in to the server. Such paths
  outside the workspace are no longer touched.
