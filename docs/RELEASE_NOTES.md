# SubHarness 2.1.5

A patch release on the 2.1 line that also brings the 2.1.4 development build.
The SubHarness chat now uses the context window its model has: it cleans its
history near the model's ceiling instead of at 200–260K tokens, and a long
turn is cleaned between its tool rounds. Chat compaction with the DeepSeek API
as the primary server no longer falls back for a missing key.

Earlier notes: [2.1.3](https://github.com/MrLordCat/SubHarness/blob/8192f185e1517f41e2e0f6e6e88c9324629bf48c/docs/RELEASE_NOTES.md),
[2.1.0 and before](https://github.com/MrLordCat/SubHarness/blob/1d11dd2682eb41be560d7ae9c7f271c90b55def3/docs/RELEASE_NOTES.md).
Every change is listed in the [changelog](https://github.com/MrLordCat/SubHarness/blob/main/CHANGELOG.md).

## Upgrade notes

- 2.0.5 and later offer 2.1.5 at their next update check; Quick Access →
  **SubHarness** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.1.5-win32-x64.vsix` or
  `llama-vscode-chat-v2.1.5-linux-x64.vsix`), then **Developer: Reload
  Window**.
- `llamacpp.chatContextBudget` is now an optional cap. Its default (1048576)
  leaves the ceiling to the model; a value set before still caps the chat.
  Remove it from `settings.json` to let the chat use the model's window.

## Context cleaning at the model's ceiling

- The chat cleans its context when a request would fill 90% of the model's
  context window: about 423K tokens of a 470.6K Codex Sol window, 421K of
  DeepSeek's 468K. Before, it cleaned at the fixed `llamacpp.chatContextBudget`
  (200K by default) back to about 110–150K, so a chat on a 470K model started
  nearly every message with a cleaning.
- A running turn is checked before each tool round after the first, so a long
  turn is cleaned when it reaches the ceiling instead of at the next message.
  The summary may also cover the turn's own earlier tool rounds; the newest
  rounds that fit stay verbatim, and the next request starts the provider's
  session again from the cleaned history. A cleaning that does not pay off is
  tried again only once the chat has grown by a tenth of the ceiling.
- A cleaning brings the history down to about 60% of the ceiling, at most 70%
  of `llamacpp.providerSwitchContextTokens`, which a new provider session
  replays. Raise that setting to keep more after a cleaning.
- Moving to another subscription account of the same model (for example
  `codex` → `codex::second` when a limit runs out) no longer cuts the chat
  down to about 110K. A history the new session can replay whole stays as it
  is; a longer one keeps up to 70% of `llamacpp.providerSwitchContextTokens`.

## Fixes

- Chat compaction uses the primary API key when the primary server is the
  official DeepSeek API and no separate DeepSeek key is set, instead of
  falling back with "No DeepSeek API key is set."
