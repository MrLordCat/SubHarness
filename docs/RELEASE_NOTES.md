# SubHarness 2.3.14

Patch 2.3.14 fixes context cleaning in Claude and Codex chats, lets you choose
how much of the context a cleaning keeps, and makes the chat's input much
easier to use on a phone. It includes the unreleased build 2.3.13.

Earlier notes: [2.3.12](https://github.com/MrLordCat/SubHarness/blob/edbd427/docs/RELEASE_NOTES.md),
[2.3.7](https://github.com/MrLordCat/SubHarness/blob/e275b8c/docs/RELEASE_NOTES.md),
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

- **Windows x64 only.** GitHub releases carry no macOS and Linux packages.
- 2.0.5 and later offer 2.3.14 at their next update check; Quick Access →
  **Updates** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.3.14-win32-x64.vsix`), then **Developer: Reload
  Window**.
- The Remote web client changed. nodividin.ee shows the new phone layout once
  it serves the 2.3.14 client. Context settings and stars from a phone also
  need 2.3.14 in the VS Code window.
- Coming from a version before 2.3.12: check the entries you saved on the
  Shared Memory page, because every save there replaced the previous one.

## Context

- Fixed: a cleaning in the middle of an answer did not reach Claude and Codex.
  The chat showed "Context cleaned 428k → 168k", but the session went on with
  the full history until Claude compacted it by itself to a few thousand
  tokens. The cleaned history now starts a new session at once.
- Claude and Codex keep about 60% of the ceiling after a cleaning instead of
  at most 175,000 estimated tokens.
- **Keep after cleaning** in the context popup and on the Provider Context page
  (`llamacpp.chat.cleaningTarget`, 20 to 80%) changes that share.
- **Compact now** in the context popup does the same as `/compact`.
- Fixed: after a window reload the saved session of an added Claude account
  was never found, so the chat went on with a shortened history.

## Phone and browser

- The model, thinking, limits and context popups are sheets as wide as the
  screen, with larger targets. The limit always shows its number.
- The context settings can be changed and models starred from there. The
  settings are the computer's own, so a change applies to every chat on it.
- On a touch screen Enter starts a new line; the Send button sends.
- The model list opens without raising the on-screen keyboard.
- The Tools button, which had no effect there, is gone.

## Chat

- The model picker switches between **Starred** and **All** at the top and
  shows each model's context window and a bar for each provider's limit.
- The limits popup lists the chat's own subscription first.
- A `run_checks` call reads "Ran checks: compile, test".
