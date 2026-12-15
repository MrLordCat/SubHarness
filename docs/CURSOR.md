# Cursor: chat history, sessions and cache

Cursor works through the official `@cursor/sdk` in local mode: inference runs on
Cursor's servers, while commands, edits and other actions are executed by
SubHarness chat tools. Built-in shell/filesystem/web tools, external MCP servers
and project settings are not loaded into this bridge. Profile, key and model
catalog are described in [API_PROVIDERS.md](API_PROVIDERS.md).

## Native session

The extension keeps a separate SDK agent for the combination of workspace,
profile, key, model/parameters, working folder and conversation ID. The next
request continues the same agent and sends only new messages; returning after
another provider adds its new turns and tool results. Completed own calls are
not executed again.

After reload the extension calls `Agent.resume` with the completed session ID
and current callback tools and sends only new messages. If resume is refused,
the last completed checkpoint is kept and the reason is shown; automatic
replacement of recovery with a full prefill is forbidden. Editing or rewinding a
branch incompatible with saved anchors stops before inference, and the
completed session is kept.

Unfinished messages stay in the visible journal and are added after the last
completed checkpoint. If all native tool calls already received results, the
checkpoint of the failed run is kept for the next explicit user message; with
pending results it is not accepted. Repeating the same batch of results returns
the original error, including after reload, without a new SDK run. Updating the
tool catalog, parameter order and host-context updates by themselves do not
reset the native state; repacked TextParts do not change canonical user
anchors, so when a saved last anchor exists only the continuation is sent.

## Cold handoff and switching

On the first transition from Codex, Coco or Claude, the chat passes the visible
history as is; the chat's self-cleaning shortens it first
(`llamacpp.chatContextBudget`, [CHAT.md](CHAT.md)). Cursor prepares the cold
handoff with the shared [context](SHARED_CONTEXT.md) planner in tokens: one SDK
run without imports or ACKs; the current request and current images are kept
whole, and the full original and old images go to an archive whose path the
model can see.

A warm/restored session sends only new deltas; on every SDK request the path to
the current JSON journal of the whole visible chat is available, so after native
compaction the model can reread exact details through VS Code tools. The model's
finite window and server-side compaction still apply. The chat-only Cloud
fallback has no local tools for the archive and explicitly rejects context
overflow instead of silently dropping history.

## Usage and cache

The source is `RunResult.usage` of the official `@cursor/sdk`. Native results
confirm that `inputTokens` already includes cache read/write, and the SDK helper
`totalTokens` may add the cache again and is not used in calculations. For
example, input 224,876, read 4,121, write 220,751 mean **4 fresh tokens**.
Missing or invalid counters remain unreported; when usage is partially missing,
the sum is marked estimated. Cumulative usage is not turned into context
occupancy.

- `modelSegments: 1` means one SDK run, not one model call: within one run the
  SDK may perform several model/tool iterations.
- Cache-write tokens mean processing with a cache write and include new
  material; this is not a measure of the lost old prefix.
- A zero `coldRewriteTokens` in an old JSON is the default when detail is
  absent, that is "not reported", not "there was no rewrite".
- `toolCatalogHash` and `toolCatalogChanged` compare effective SDK descriptions
  and schemas with the previous completed run; key order and callback functions
  are excluded. A tool catalog change breaks the cache prefix, so diagnostics
  show it separately.

A warm/restored session by itself does not prove a cache hit: the cache is
served by the server, its TTL and the reason for a low hit rate are unknown. The
Codex/Coco cache is not moved into Cursor; the available history is moved. Live
Report shows Cursor session mode, fresh input, cache read, cache creation and
the cache read share, as well as the reason for continuing or starting a new
session; the number of SDK prompts is not presented as the number of internal
backend calls. Quick Access → **Providers** shows Tokens, Prompt Cache and
Throughput for the matching API profile.

## Recovery after Premature close

The `Premature close` error of the SDK Connect transport does not report a cause
or usage. On the next new message the extension matches additional SDK events
with completed results of the visible history by name, arguments and count; on
a match the checkpoint is restored, and missing completed results are passed as
history without re-execution. A missing result, conflicting arguments,
duplicates and indistinguishable calls block recovery; service records store
only call IDs.

## Storage

Workspace storage contains `cursor-sdk/` (the native JSONL store and archives)
and `chat-history/` (the shared visible journal, including images). These are
local copies of chat content, not repository files; deleting workspace storage
deletes them. After startup, native agents (with runs and checkpoints) not used
for 30 days and archives unchanged for 30 days are deleted; agents in
`completed-sessions.json` stay. The SDK is loaded for this only if `cursor-sdk/`
contains files older than 30 days. `chat-history/` keeps journals unchanged for
30 days, and the folder is limited to 100 MB (oldest first, files younger than 7
days are not touched).

Workspace state and `cursor-sdk/completed-sessions.json` contain only IDs,
hashes of user anchors/configuration, a reference to the completed native
checkpoint and a time. The disk record is atomic and finishes before the next
request is sent; if workspace state is lost it restores the binding. During
inference the last completed checkpoint stays saved marked as inflight. At most
32 checkpoints for 7 days are kept; up to 8 idle agents in memory, idle timeout
30 minutes. The original error journal keeps up to 32 records of 512 call IDs;
records older than a day are not restored. The profile API key stays in
SecretStorage and is not written to a checkpoint.
