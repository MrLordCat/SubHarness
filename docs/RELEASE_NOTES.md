# SubHarness 2.3.7

Patch 2.3.7 stops self-cleaning from cutting HTTP models' chats far below the
documented 60% of the ceiling, makes the thinking level apply from the next
request (also when picked on the phone), sends nodividin models only the
reasoning values their templates take, and fits the Remote chat to a phone.

Earlier notes: [2.3.6](https://github.com/MrLordCat/SubHarness/blob/6121b18/docs/RELEASE_NOTES.md),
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

- 2.0.5 and later offer 2.3.7 at their next update check; Quick Access →
  **Updates** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.3.7-<platform>.vsix`), then **Developer: Reload
  Window**.
- The Remote web client changed (phone layout). nodividin.ee shows it once it
  serves the 2.3.7 client; nothing else in the protocol changed.
- No new settings.

## Fixes

- Self-cleaning kept every chat within 70% of
  `llamacpp.providerSwitchContextTokens` (175,000 estimated tokens by
  default), a limit only Claude, Codex, Cursor and Coco need because they
  replay a new session within it. On a nodividin model, which counts about
  half the chat's estimate, a 236K context came down to 75K. HTTP models
  (llama.cpp, nodividin, OpenCode, DeepSeek, API profiles) are now cleaned to
  60% of the ceiling; the native agents keep the replay limit.
- The thinking level picked during a long turn now applies from the turn's
  next tool round instead of the next message.
- A thinking level picked on the phone is stored for the model of the chat
  open on the phone, not for the window's active chat model.
- nodividin models no longer receive `reasoning_effort: "medium"`, which the
  Qwen4 and NemoChonk templates reject (the request failed as
  MODEL_UNAVAILABLE). High is `xhigh` on Qwen4 and `max` on NemoChonk, Medium
  keeps the template default there, and None turns NemoChonk's reasoning off
  through a budget of 0. See "Thinking level" in [nodividin models](NODIVIDIN.md).
- A subagent call that names this window's own project as `project` is told to
  leave `project` out, so the model starts the task here instead of repeating
  it.

## Remote on a phone

- On screens up to 600px wide the chat title and the project line share one
  header row next to Back, messages and the composer go edge to edge without
  frames, and the model, thinking, tools and status controls are smaller and
  take two rows. Desktop and the VS Code chat view are unchanged.
