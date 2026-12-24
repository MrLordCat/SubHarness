# SubHarness 2.3.6

Patch 2.3.6 adds a built-in **nodividin** provider: with the nodividin sign-in
that Remote uses and API access, the shared model on nodividin's GPUs appears
in the model picker with no key or setting, and you can start one when none is
running. It also stops two VS Code windows from signing each other out when
they refresh the nodividin sign-in at the same time.

Earlier notes: [2.3.5](https://github.com/MrLordCat/SubHarness/blob/e2b5265/docs/RELEASE_NOTES.md),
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

- 2.0.5 and later offer 2.3.6 at their next update check; Quick Access →
  **Updates** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.3.6-<platform>.vsix`), then **Developer: Reload
  Window**.
- The Remote web client is unchanged since 2.3.4; nodividin.ee needs no new
  client.
- New setting `llamacpp.enableNodividin` (on by default). A window that never
  signed in to nodividin sends nothing to api.nodividin.ee.

## nodividin models

- Sign in with the nodividin account (Quick Access → **Providers** →
  **nodividin**, **SubHarness: Sign In to nodividin for Its Models**, or the
  Remote sign-in; Remote itself can stay off). An account with API access sees
  the running model, for example **Qwen4 35B (nodividin)**, with the context of
  its current run.
- When no model runs, **Start a nodividin model** in the picker (or **Start a
  Model…** in Quick Access) asks for a model, then a context size. Both lists
  come from the server's catalog; sizes a model cannot run are shown with the
  reason. A notification follows the start until the model is ready. Only you
  start a model; a chat request never does.
- Waiting for a starting model or a full queue follows the server's
  `Retry-After` and shows in the status bar. A stopped model, another running
  model, no API access or an expired sign-in end the turn with what to do
  next. A prompt longer than the running context is compacted and sent again.
  These codes are handled the same way when the server reports them inside the
  stream before the first token; once part of the answer is shown, an error
  ends it and nothing is sent again.
- Requests run one at a time per window. Quick Access shows the model, its
  context, the queue and when it stops, and reads the server only while it is
  on screen. Only the person who started a model can stop it.
- See [nodividin models](NODIVIDIN.md).

## Fixes

- Two VS Code windows refreshing the nodividin sign-in at the same time could
  spend its rotating refresh token twice and sign each other out, Remote
  included. The windows now take turns through a lock in the extension's
  global storage and adopt the token another window has just refreshed.
- An error a server sends inside an open answer stream (`data: {"error":…}`)
  now ends the turn with that error instead of an empty answer.