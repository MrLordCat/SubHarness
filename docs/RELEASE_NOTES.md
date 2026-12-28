# SubHarness 2.4.0

Stable release 2.4.0 makes the shared memory safe with several VS Code windows
and better at finding entries, opens the chat at once, saves the agent steps,
and brings gestures and one joined input sheet to the phone. It contains every
2.3.x patch.

Earlier notes: [2.3.14](https://github.com/MrLordCat/SubHarness/blob/7f7c0a9/docs/RELEASE_NOTES.md),
[2.3.12](https://github.com/MrLordCat/SubHarness/blob/edbd427/docs/RELEASE_NOTES.md),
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

- **Reload every VS Code window after the update.** A window that still runs an
  older version writes the shared memory the old way and can drop entries that
  other windows saved.
- **Windows x64 only.** GitHub releases carry no macOS and Linux packages.
- 2.0.5 and later offer 2.4.0 at their next update check; Quick Access →
  **Updates** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.4.0-win32-x64.vsix`), then **Developer: Reload
  Window**.
- The Remote web client changed. nodividin.ee shows the new phone layout and
  gestures once it serves the 2.4.0 client.
- Two new settings: `llamacpp.keepAwake` (on) and
  `llamacpp.memoryReviewTokens` (30,000; 0 turns the reviews off).

## Shared memory

- Fixed: with two windows open, each wrote its own old copy and so removed or
  rolled back what the other one had saved. Changes now apply to the current
  file under a lock, and the other windows pick them up.
- Entries have search keywords in English and the user's language, and word
  endings no longer matter, so a Russian request finds an English entry.
- A request gets at most four entries about its subject, besides the pinned
  ones.
- A backup is made once a day and before clearing or reviewing. **Restore
  Shared Memory** brings deleted or changed entries back.
- When a project's memory grows over 30,000 tokens, the agent is asked once a
  day to merge duplicates and drop what is outdated. **Review Shared Memory
  with the Agent** does it on request.

## Chat and tools

- The chat opens at once with the models of the last start and is loaded in the
  background when VS Code starts.
- The computer does not go to sleep on its own while an agent works. After a
  sleep the time limits of Claude and `run_checks` go on instead of running
  out at once.
- `read_file` takes several files and ranges in one call, `grep_search` can
  show lines around a match, and calls that only read run side by side.
- Fixed: a terminal command could return without its last output.
- Fixed: editing a closed file that is not UTF-8 damaged its other characters;
  such an edit is now refused.
- Fixed: `rename_symbol` could rename another symbol when the given line did
  not match.
- The package has 779 files instead of 3,055.

## Phone and browser

- Swipe right to go back, swipe down to close a sheet or an image or to hide
  the keyboard, pull the chat list to refresh it.
- The todo list, changed files, approvals, open subagents and queued messages
  are rows of one sheet with the input.
- Keep, Undo, Allow and Deny are large enough for a finger, and Stop no longer
  covers the time of a running subagent.

## Already in the 2.3.x patches

- The nodividin provider, a choice of how much context a cleaning keeps, and
  cleaned history that reaches running Claude and Codex sessions.
- Commands with `/`, files with `@`, images in answers and the redesigned chat
  and pages.
- Context settings, starred models and wide sheets on a phone.
