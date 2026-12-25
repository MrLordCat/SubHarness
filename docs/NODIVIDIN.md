# nodividin models

nodividin runs one shared model at a time on its own GPUs at
`https://api.nodividin.ee/v1`. SubHarness lists that model in the chat's model
picker for accounts with API access. It uses the nodividin sign-in that Remote
uses, so there is no key to enter and no setting to change. Remote itself can
stay off.

## Use the running model

1. Sign in: **SubHarness: Sign In to nodividin for Its Models**, Quick Access →
   **Providers** → **nodividin** → **Sign In to nodividin**, or the Remote
   sign-in. One sign-in serves both.
2. If a model is running, it appears in the model picker as, for example,
   **Qwen4 35B (nodividin)**, with the context of this run (128K, 256K or 475K).
   Pick it and chat.

An account without API access sees no models. The picker then offers
**Request nodividin API access**, which opens <https://nodividin.ee/api>.
SubHarness waits ten minutes before it asks the server again.

### Thinking level

The level in the composer (None, Low, Medium, High) applies from the next
request, also in the middle of a running turn. Each model's chat template takes
its own `reasoning_effort` values and fails the request on any other value, so
SubHarness sends what that model takes:

| Model | None | Low | Medium | High |
|---|---|---|---|---|
| Qwen4 35B | thinking off, budget 0 | `low`, 512 | template default (`high`), 2,048 | `xhigh`, 16,384 |
| Qwen3.8 27B | thinking off, budget 0 | `low`, 512 | `medium`, 2,048 | `high`, 16,384 |
| NemoChonk 95B | `low`, budget 0 | `low`, 512 | template default (`high`), 2,048 | `max`, 16,384 |

The number is `thinking_budget_tokens`, a hard cut of the reasoning. NemoChonk
ignores `enable_thinking`, so only the budget of 0 turns its reasoning off. A
model not in the table gets only `low` and `high`, which every template takes.
Changing the level changes the start of the prompt (the system message on Qwen,
the model settings on NemoChonk), so the next request reads the whole
conversation again; the budget alone costs nothing.

## Start a model

If no model is running, the picker shows **Start a nodividin model**. Quick
Access → **Providers** → **nodividin** has **Start a Model…** as well. First
choose a model, then a context size. Both lists come from the server's catalog
(`GET /runtime/catalog`). A size the model cannot run is listed under **Not
available** with the reason: beyond this model's limit, not tested yet, not
installed, or turned off. A notification follows the start (planning, loading
the model, warming up) until the model is ready.

- Only you start a model. A chat request never starts one, and neither does
  SubHarness by itself.
- Everyone with API access shares the running model. It stops after an hour
  without requests.
- When the owner is using the GPUs, or launches are closed, the start is
  explained and not sent.
- Only the person who started a model can stop it (**Stop Model**, after a
  confirmation).

## While a request waits

Every request streams. While the model is starting, the queue is full or other
requests are ahead, the window status bar shows **nodividin: waiting, N ahead**,
**starting …** or **busy, trying again in N s**. The queue's keep-alive
comments never end a request.

- A starting model is waited for (up to 15 minutes), following the server's
  `Retry-After`.
- A full queue is retried after the server's `Retry-After`, up to five times.
- Other failures are not retried. A stopped model, for example, ends the turn
  with a pointer to **Start a nodividin model**. If another model is running,
  the picker is refreshed and the message says to pick that model.
- A prompt longer than the running context is compacted and sent once more,
  like with any other provider.
- One request per VS Code window runs at a time; the server queues the rest.
- The server opens the stream before the request reaches the model, so a
  refusal it finds later arrives inside the stream, before any token: a
  prompt that is too long, or a model that stopped or began to start while the
  request waited. Such an error is handled like the same code sent as an HTTP
  status; without `Retry-After` the wait is 5 seconds. An event the error cut
  off in the middle is skipped.
- Once part of the answer is shown, an error ends the answer with its message,
  and nothing is sent again.

## Status and settings

Quick Access → **Providers** → **nodividin** shows the account, the running
model with its context, the queue, when it stops, and who started it. It reads
`/runtime` every 20 seconds, and only while Quick Access is on screen. While a
model starts or stops it reads every 2.5 seconds, and while a request waits in
the queue every 15 seconds.

| Setting | Default | Meaning |
| --- | --- | --- |
| `llamacpp.enableNodividin` | `true` | List the nodividin model while signed in |

Commands (all start with **SubHarness:**): Sign In to nodividin for Its
Models, Start a nodividin Model, Stop the nodividin Model, Request nodividin
API Access, Refresh nodividin, Turn the nodividin Source On or Off. Sign out in
Quick Access → **Remote**; signing out removes the models at once.

## Privacy and the sign-in

- The access token stays in VS Code SecretStorage, as Remote's sign-in does.
  It is sent only in the `Authorization` header to `api.nodividin.ee`, never
  written to logs, settings or prompts, and never kept with the model source.
- A window that was never signed in sends nothing to `api.nodividin.ee`.
- The sign-in's refresh token rotates. VS Code windows of one profile share it
  through a lock in the extension's global storage (`nodividin-auth/`), so only
  one window refreshes at a time and the others adopt its new token. The lock
  holds random IDs only, no tokens. Before this, two windows refreshing at once
  could sign each other out.

## Development

`SUBHARNESS_NODIVIDIN_API` points the provider at another server, for example a
local one. The tests use the in-process fake in
`src/test/nodividin-fake-server.ts`. Code: `src/nodividin/api.ts` (the client
and the error codes), `src/nodividin/service.ts` (access, runtime, start, stop
and waiting) and `src/nodividin/source-adapter.ts` (the picker source).
