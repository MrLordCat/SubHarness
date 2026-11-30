# SubHarness 2.1.6

A patch release on the 2.1 line. Answers, tables and selected text copy from
the chat with formatting for Slack, mail and documents, as Markdown or as plain
text. A message sent to a running Codex turn no longer ends the next turn with
"Stopped.", and SubHarness has a new logo.

Earlier notes: [2.1.5](https://github.com/MrLordCat/SubHarness/blob/bd3daf0/docs/RELEASE_NOTES.md),
[2.1.3](https://github.com/MrLordCat/SubHarness/blob/8192f185e1517f41e2e0f6e6e88c9324629bf48c/docs/RELEASE_NOTES.md),
[2.1.0 and before](https://github.com/MrLordCat/SubHarness/blob/1d11dd2682eb41be560d7ae9c7f271c90b55def3/docs/RELEASE_NOTES.md).
Every change is listed in the [changelog](https://github.com/MrLordCat/SubHarness/blob/main/CHANGELOG.md).

## Upgrade notes

- 2.0.5 and later offer 2.1.6 at their next update check; Quick Access →
  **SubHarness** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.1.6-win32-x64.vsix` or
  `llama-vscode-chat-v2.1.6-linux-x64.vsix`), then **Developer: Reload
  Window**.

## Copying from the chat

- Each answer has three buttons. **Copy** puts formatted text on the
  clipboard together with the Markdown: Slack, mail and documents keep bold,
  lists, links, code and tables, and editors get the Markdown. **Markdown**
  copies the Markdown only, **Text** copies the answer without markup.
- Text selected in the chat copies with Ctrl+C, formatted where the target
  takes formatting and as plain text elsewhere. A small toolbar over the
  selection copies it with formatting, as Markdown or as plain text.
- A table in an answer has its own **Copy** and **Markdown** buttons. **Copy**
  pastes into a spreadsheet as cells and into a document or mail as a table.
  A wide table scrolls sideways instead of squeezing its words, and task list
  items show as checkboxes.

## Fixes

- Ctrl+C did not copy text selected in a chat answer. The chat now runs the
  copy itself instead of waiting for VS Code to pass it on.
- A message sent to a running Codex turn could end the next turn with
  "Stopped." as soon as it started: the interrupted turn reported its end
  while the new one was starting, and the new turn took that end as its own.
  The new turn now follows only its own events.
- "Stopped." appears only after Stop. A turn the provider cancels by itself
  ends with an error and a Retry button, and a summary writer that cancels no
  longer ends the context cleaning it was part of.

## New logo

- The extension icon, the README header and the activity bar icon (a terminal
  over three subagent nodes) replace the bridge of AI Agent Bridge.
