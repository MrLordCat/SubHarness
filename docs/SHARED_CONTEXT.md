# Shared provider context

The purpose of switching models is to continue the same working chat with
another provider after a rate limit, with the same requirements, decisions and
action results.

## History source

Every adapter (Codex, Coco, Cursor, Claude, HTTP/local) receives the SubHarness
chat's messages as they are: the chat sends the full history already compacted
by its own compaction. `CompositeChatModelProvider` does not refill it from the
workspace journal; the chat's self-cleaning owns that reduction.

The journal remains the full transcript of the visible chat: message types,
tool calls and results, original images. Prompts link to it ("Complete visible
Chat transcript"), and it shows which model answered last: after a provider
switch the native session starts again.

## First request to a native provider

Before the first request of a new provider the chat runs self-cleaning
(`llamacpp.chatContextBudget`, [CHAT.md](CHAT.md)); it decides which history
remains, and the planner below distributes that history across the shared
budget.

Codex, Coco and Cursor use `context/provider-handoff.ts`:

1. The shared history budget is computed after reserves for output, tool
   schemas, native instructions and headroom.
2. Old long tool results are shortened by one policy. If the history is still
   large, a deterministic summary of older context from the same generator
   used for Codex is used, plus a recent tail.
3. The current request and current images are kept whole. If they do not fit by
   themselves, the request stops before inference instead of being silently
   truncated.
4. The full original stays in the shared journal and archive. Historical images
   are available as exact files by link; their base64 is not duplicated in the
   prompt.

Separate cold-start character limits no longer exist: the shared token budget
chooses the content. Protocol encoding, the service prompt and available backend
capabilities remain provider-specific. The same source context does not mean
the same wire JSON or tokenizers.

## Configuration

`llamacpp.sharedContextLength` is one working context **in tokens** for Codex,
Claude, Coco and Cursor. A value of `0` inherits `codexWorkingContextTarget`,
keeping the previous Codex choice: for example, a legacy
`codexWorkingContextTarget` of 475000 is inherited while `sharedContextLength`
is 0. The same reserves are subtracted, so the history budget itself is smaller
than this number. A smaller real window of the selected model or profile remains
the physical limit; the extension cannot increase it.

The limit is changed with one slider in **Quick Access → Models & Context →
Context → Shared Context** (the Provider Context panel). Claude and Codex no
longer have separate sliders. The panel shows the effective value of each
provider. Each adapter advertises the window `min(limit, real model window)` in
its model information, so the chat's context indicator is the same after a
switch. The Cursor profile shows the shared value instead of its own slider;
other API profiles keep their slider.

### Codex window

Codex has the smallest window among native agents, and it depends on the model:
values differ by model and change as Codex updates its catalog. At the time of
writing, some models report 475,000 tokens and others 258,400. The window comes
from Codex's own model catalog (`models_cache.json` in `CODEX_HOME`, `~/.codex`
by default): `context_window × effective_context_window_percent`. It is
therefore known right after reload, before the first turn. The value Codex
reports during a turn (`modelContextWindow`) takes precedence over the catalog.
`llamacpp.codexContextLength` remains a fallback only for a model missing from
the catalog.

The Provider Context panel shows the window and source of each Codex model and
the largest window.

`llamacpp.sharedContextFollowCodex` (off by default, toggle in the panel): the
shared context equals the window of the newest Codex Sol model for which Codex
reported a window size in the catalog or during a turn. For example, with known
windows for 6.1 Sol and 6.2 Sol, 6.2 Sol is chosen. Luna, Terra and other Codex
models do not affect the choice. While the Sol window is unknown, the slider
value applies. Each model remains limited by its own window. An open panel
updates the window without redrawing; unsaved changes remain. The checkbox is
applied with the Apply button. A window change rewrites the Claude and Coco
prompt cache once, like a manual slider change.

The estimate is shared and conservative: UTF-8 bytes / 2 for text, a separate
reserve for images and message wrappers. This is an **estimate**, not an exact
tokenizer of a particular model. Usage/cache values across several model
iterations cannot be divided by the source text length to get an exact
characters-per-token ratio.

After a native session starts, only new deltas and tool results are sent; the
saved native history is not sent in full again on every turn. After a reload its
ID is used. With a smaller window the summary may be shorter, but the source and
preparation rules remain shared; the full archive does not disappear.

## Native auto-compaction

Inside an already running session the backend compacts history itself. The limit
is passed to its native mechanism so a long session does not grow beyond the
shared budget:

| Provider | Mechanism | Behavior |
| --- | --- | --- |
| Codex | `model_auto_compact_token_limit` in `thread/start` and `thread/resume` | Sent only if the limit is below 90% of the real window; otherwise Codex's default threshold applies. |
| Claude | `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | The limit is bounded to 258,400–967,000 tokens, which the 1M variant of Opus 5 supports. |
| Coco | `CORTEX_AGENT_SUMMARIZATION_TRIGGER_THRESHOLD` at CLI start | Share of the model window, 0.20–0.99. The server further limits it: 75% for windows of 1M and more, 90% for smaller ones. |
| Cursor | — | The limit sets the budget of the transferred history; the extension does not configure an internal Cursor threshold. |

The Coco threshold is set at process start. When the limit changes, idle
processes with the old threshold are released; the next turn loads the saved
native session by ID. A process with an active request is not interrupted: it
switches to the new threshold after the turn completes. Models of all providers
are updated in VS Code immediately; active Cursor requests are not interrupted.

## Cursor status

A Cursor profile is considered online if its model catalog loaded successfully
with an API key within the last 15 minutes, even when a separate availability
probe did not answer. The Cursor probe uses the same 15-second timeout as catalog
loading. The reason for the Offline status is visible in the profile tooltip in
Quick Access. Other API profiles still follow the probe result.

## Long-running Coco turns

When the Coco CLI fails a request, the original error is preserved for late tool
results in the current Extension Host, and the close reason is recorded in
`coco.turn.failed`. The transport does not automatically repeat completed
actions. To continue an interrupted native session, a new user turn is needed;
repeating the old tool batch does not start a new run.

There is no expiry timer for a **pending tool**: an approval or a long tool counts
as active work. An explicit cancellation, a provider switch in the same chat and
closing the extension still release the process. Releasing an already completed
idle process differs from losing native history: the next turn loads the saved
ID.

Coco anchors are stable across text part boundaries and editor context updates.
Compatible older fingerprints migrate without a new cold prefill. Summary path
scanning is bounded to a fragment of 32,768 characters and lines of 2,048
characters; the full text stays in the archive.