# SubHarness 2.3.1

A patch release on the 2.3 line: Codex and Claude accounts no longer have an
"active account", Quick Access shows each account's email, plan and usage, and
subagents start on the account with the most limit left.

Earlier notes: [2.3.0](https://github.com/MrLordCat/SubHarness/blob/38d9eea/docs/RELEASE_NOTES.md),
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

- 2.0.5 and later offer 2.3.1 at their next update check; Quick Access →
  **Updates** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.3.1-<platform>.vsix`), then **Developer: Reload
  Window**.
- **Switch Codex Account**, **Switch Claude Account** and the settings
  `llamacpp.codexActiveAccount` and `llamacpp.claudeActiveAccount` are gone;
  VS Code shows a leftover setting as unknown, and it can be deleted.
- The Remote web client is unchanged; nodividin.ee needs no new client.

## Accounts

- Every account's models were already in the model picker; the active
  account only decided which account subagents tried first and whose usage
  Quick Access showed. A stale value could make a window run on another
  account without saying so: on one computer it named an account that did
  not exist there, and the window used the built-in one.
- Subagents now start on the account with the most limit left (the more used
  of its 5-hour and weekly windows), then follow the account list; a used-up
  account still steps aside.
- Account rows in Quick Access show the email, plan and usage, for example
  `in…@example.com · Connected (Team) · 98%`, and a click opens that
  account's status. With several accounts each row holds its own usage
  windows, and the Codex or Claude row lists every account's percent.
  Providers Manager shows one line per account.
- The email is read on this computer (from the Codex app-server and Claude's
  `.claude.json`) and is shown only there; it is never logged or sent.
- **Sign In**, **Sign Out** and **Show Status** for Codex and Claude ask
  which account when there are several. The general **Sign In** row under
  **Claude Accounts** is gone; each account has its own.

## Diagnostics

- The `claude.rate_limit` and `claude.usage_snapshot` log events and a new
  `codex.usage_snapshot` event name the account they belong to.
- The Live Report showed a connected Codex account as a warning.
