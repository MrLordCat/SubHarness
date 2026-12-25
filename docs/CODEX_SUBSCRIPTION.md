# Codex Subscription Provider

The SubHarness chat can expose models from an existing ChatGPT/Codex
subscription alongside local OpenAI-compatible and DeepSeek models.

This is a provider integration inside the SubHarness chat, not a separate
participant in another chat UI. Selecting a discovered Codex model in the
SubHarness chat's model picker,
including a model with the native `xhigh` effort option, is the intended entry
point. When multiple accounts are configured, SubHarness lists each in a
numbered Codex group with its own limits; the Quick Access account rows show
each account's email, plan and usage, and the Sign In and Show Status commands
ask which account to use. Subagents list each Codex model once and start on the
account with the most limit left, then on the others in list order, while a
used-up account steps aside; an open subagent moves the same way with its
conversation.

## What Subscription Access Means

ChatGPT subscription access is not an OpenAI API key. The extension launches
the official `codex app-server --stdio` process and uses its JSON-RPC surface.
Codex owns browser login, refresh tokens, model discovery, rate limits, and the
inner reasoning/tool-selection loop. Command, search, file, web, memory, MCP,
and other actions remain owned by the SubHarness chat, which runs them as its
own tools.

The extension never reads, copies, logs, or stores the contents of
`~/.codex/auth.json`. It validates `account/read` and requires
`account.type == "chatgpt"`, then keeps that validated state for at most five
minutes and invalidates it on logout or app-server restart. API-key and Bedrock
sessions are deliberately rejected by this provider so they cannot cause
unexpected metered API usage.

Official references:

- [Using Codex with a ChatGPT plan](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan)
- [Codex app-server protocol](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md)

## Runtime Architecture

```text
SubHarness chat (agent loop)
  -> CompositeChatModelProvider
     -> codex:: model routing
     -> local codex app-server over JSONL/stdin
        -> ChatGPT-managed Codex service
        -> dynamic tool selection
           -> tool-call part returned to the SubHarness chat
              -> SubHarness chat tool card and approval
              -> tool result resumes the same app-server turn
```

The SubHarness chat owns the visible chat history. With `persistProviderSessions`
enabled, the first provider request creates a durable Codex thread and stores
only its id plus validation fingerprints in VS Code workspace state. Native
tool-result rounds reuse the live thread, while a completed matching thread can
be reattached after a VS Code reload and receive only the new user turn. If the
stored thread is missing or its conversation anchor no longer matches, the
provider safely starts a new thread with the current full SubHarness chat history.
Before any paid `turn/start`, the provider verifies that app-server honored the
requested durable/ephemeral mode. Cross-process restoration uses the official
`thread/resume` operation; metadata-only `thread/read` is never treated as a
resume. Run `npm run test:codex-persistence` to validate this contract without
starting a model turn or consuming subscription quota.

Codex owns the inner agent loop. Through the app-server experimental
`dynamicTools` protocol, it selects directly from the tools advertised by the
SubHarness chat request. The provider emits the selection as a
`LanguageModelToolCallPart` and suspends the current provider response while the
app-server turn stays alive. The SubHarness chat renders and executes the tool through
its agent loop. The following provider round contains the native
result and resolves the still-pending app-server dynamic tool request. Parallel
requests are emitted together and resume only after every matching result is
available. The original Codex turn continues directly: there is no interrupt,
second `turn/start`, serialized continuation prompt, or full-history prefill.
Current models call these tools from code-mode `exec` scripts. The thread sets
`features.code_mode.default_exec_yield_time_ms` to 10 minutes, so a script waits
for the native result instead of yielding after 30 s and making the model poll
with `wait`, where every poll is a full-context model call. Run
`node scripts/codex-code-mode-smoke.mjs --durable --variant=default,yield` to
measure this against the installed CLI. It sends two small model turns.
Continuations are matched by unique native tool call ids, time out after 24
hours if abandoned, and are never persisted as chat history. If the SubHarness
chat adds or removes advertised tools while a call is running, the active turn
keeps its original catalog until completion instead of restarting with the full
history.

The SubHarness chat can advertise a large catalog whose size depends on the installed
extensions, attached MCP servers, workspace policy, and the tools enabled in
the chat.
By default, the provider marks uncommon schemas with app-server
`deferLoading` inside the `vscode_deferred` namespace, while keeping workspace
reads, searches, terminal commands, edits, web verification, user input, and
planning immediately visible. Codex's built-in tool search loads a deferred
schema only when it is needed. Disable
`llamacpp.codexDeferNonCoreTools` if an older custom CLI does not support this
experimental app-server field. Outer tools named `apply_patch` and `view_image`
use the eager `vscode_native` namespace to avoid colliding with the Codex
built-ins while preserving SubHarness chat execution and tool cards.

Codex follows the single shared working context (`llamacpp.sharedContextLength`);
change it in Quick Access → **Models & Context** → **Context** → **Shared Context**
(or the chat's context popup). It never claims to enlarge
the physical model window: the selected target is capped to the latest
`modelContextWindow` returned by app-server. For a cold full-history start, the
provider subtracts explicit output, dynamic-tool-schema, developer-instruction,
and safety reserves, then compacts semantic SubHarness chat history only above
the remaining budget.

Completed durable conversation threads stay available for up to seven days
(maximum 16), matching Claude session retention. Reuse first checks the complete SHA-256 history and answer
digests. The SubHarness chat forwards a stable conversation id and turn index
so the provider can tolerate rewritten service, tool, or rendered prompt history
while still requiring an advancing turn and the exact prior
answer. Without that conversation id and turn index, a conservative fallback
ignores mutable tool plumbing but requires the complete bounded suffix of
recent semantic user messages. Model, workspace, sandbox, approval policy, and app-server process
generation must still match. The dynamic tool catalog may drift: a reused thread retains the
catalog and namespace routes supplied at `thread/start`, while the provider
allows only the intersection with the current SubHarness chat request. Newly advertised
tools wait for a fresh thread; removed, re-namespaced, and schema-changed tools
are unavailable. Editing a recent user request, regenerating an answer, changing
runtime configuration, restarting Codex, or missing the cache starts a fresh
thread with the bounded full SubHarness chat history.
Quick Access reports both the in-process thread-reuse ratio and the last
prompt-cache percentage returned by Codex. Body-free
codex.chat.thread_reuse_miss events categorize reuse failures without logging
conversation ids, text, or hashes.

This design also supports tools that the SubHarness chat advertises only in its
own catalog, including the chat's terminal implementation. Native calls use
the session's own permission level, terminal auto-approval rules, and `Bypass
Approvals`. While delegation is active, internal Codex command and file approval
requests are declined without an extra modal prompt so Codex can select the
matching outer tool instead.

If Codex nevertheless starts an internal action, the bridge rejects it and
waits for the app-server interrupt to settle. The provider then starts one
bounded recovery turn on the same thread with an explicit native-tool reminder.
The prohibited action never executes, completed SubHarness chat tool results are not
repeated, and the visible transcript is not replayed into a cold replacement
thread.

Agent commentary and reasoning summaries stream into the SubHarness chat's
thinking block. Final answer text and server token usage stream to the chat's
response stream.

## Live Diagnostics

`SubHarness: Open Live Report` (also Quick Access → **Usage** → **Live Report**)
updates while a Codex turn is running.
One logical user turn is upserted instead of duplicated across native tool
result rounds. The report includes:

- app-server model usage segments with input, cached input, output, reasoning,
   total tokens, and cache-hit percentage;
- ordered model/tool steps with running, completed, failed, timed-out, or
   cancelled state and native tool duration;
- separate processed cache cost across every model segment and final or
   continuation-segment reuse, so an uncached first segment does not hide a
   healthy cached continuation;
- a separate cold Codex startup count, so a recovered 0% first segment remains
   visible without marking the entire logical turn unhealthy;
- thread mode, reuse-miss reason, lifecycle phase, and terminal detail;
- first-model-event and first-visible-text latency;
- context-window, compaction, serialized-message, and tool-schema budgets;
- exact rollout-derived metrics when a durable rollout is available, with a
   live-notification fallback for ephemeral or not-yet-persisted turns.

Records contain metrics and request identifiers, not message or tool-result
bodies. The live report is saved as JSON at
`<globalStorage>/reports/session-quality-live.json`.

### New user turn while a native tool is still running

If the SubHarness chat forwards a newer user turn while the same conversation is waiting on
a chat tool (including a running `subagent`), the provider interrupts the
pending Codex app-server turn and marks its Live Report record terminal. When
the model, runtime, tool catalog, process generation, and conversation identity
still match, the provider starts the new user turn on that same app-server
thread and sends only the latest user tail. It does not serialize the whole VS
Code transcript into a new cold thread.

The extension cannot forcibly terminate the implementation behind a SubHarness chat
tool card after ownership has passed to the chat. It can stop waiting for
that result, reject a late continuation, and unblock the Codex thread. A native
tool that remains unresolved for 24 hours is recorded as `timed_out` rather
than staying `running` forever.

## Setup

The provider resolves the executable in this order:

1. the account's `cliPath`, then `llamacpp.codexCliPath`
2. Codex bundled with the official `openai.chatgpt` VS Code extension
3. the Codex CLI downloaded by **Install or Update Codex CLI**
4. `codex` on `PATH` (on Windows only `codex.exe`; an npm `codex.cmd` shim
   cannot be started without a shell)

When none is found, `SubHarness: Sign In to Codex Subscription` offers to
download the CLI first. `SubHarness: Install or Update Codex CLI` (also in
Quick Access → **Providers** → **Codex** and the Providers Manager) downloads the latest
`@openai/codex` platform package from `registry.npmjs.org`, about 185 MB, and
unpacks only `vendor/<target>` without the voice runtime, about 530 MB, into
`<globalStorage>/codex-cli/<version>`. The tarball must come from the registry
host over HTTPS and match the registry's sha512 `dist.integrity`; entries that
leave the folder are refused, and the new binary must answer `--version`
before `current.json` points to it. A newer version replaces the older one; a
running app-server switches to it after Reload Window.

Use `SubHarness: Sign In to Codex Subscription` for a managed browser OAuth
flow. An existing ChatGPT session created with `codex login` is shared
automatically. When several Codex accounts are configured, the command asks
which account to sign in. Signing out from the extension also signs out that
shared local Codex CLI session.

Use `SubHarness: Show Codex Subscription Status` to verify the ChatGPT plan and
current Codex rate-limit window. When several Codex accounts are configured, it
asks which account to show. OAuth tokens are not shown or written to extension
logs; the account email appears only in the Quick Access account rows so you
can tell accounts apart.

## Several Accounts

Codex keeps every credential, thread and limit window under `CODEX_HOME`
(`~/.codex` by default). An added account gets its own home (`~/.codex-<id>`)
and its own Codex process, so the logins coexist.

Quick Access → **Providers** → **Codex** → **ChatGPT Accounts** → **Add
Account…** asks for a short id and a name and offers to reload the window;
after the reload the ChatGPT sign-in opens by itself. In the same group:

- each account row shows its email, plan and usage, and a click shows its
  status; **Sign In** and **Sign Out** act on that account only;
- with two or more accounts each row holds its own 5-hour and weekly windows;
  with one account they stay on the Codex row;
- **Remove Account** takes the account out of the list. Its folder and login
  stay on disk, so adding the same id again restores them.

Accounts can also be declared in settings; reload the window afterwards:

```json
"llamacpp.codexAccounts": [
  { "id": "work", "label": "Work" }
]
```

The model picker shows a group per account: Codex 1 is the built-in `~/.codex`
account and keeps the `codex::` model ids, then Codex 2 and so on in list
order. Threads, the last used model and the usage windows are tracked per
account, also in the Live Report's Subscriptions tab. Subagents list each model
once, for example `GPT-6-Luna (Codex)`; the card names the account it ran on
(`GPT-6-Luna (Codex 2)`).

## Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| `llamacpp.enableCodexSubscription` | `true` | Advertise subscription-backed Codex models. |
| `llamacpp.codexCliPath` | empty | Optional explicit Codex executable; empty uses the OpenAI extension copy, the downloaded CLI or `codex` on PATH. |
| `llamacpp.codexAccounts` | `[]` | Extra ChatGPT subscriptions, each with its own `CODEX_HOME` (machine scope). |
| `llamacpp.codexReasoningEffort` | `auto` | Use model default or a supported effort. |
| `llamacpp.codexReasoningSummary` | `auto` | Thinking summary detail. |
| `llamacpp.codexFastServiceTier` | `false` | Request priority service when offered; uses quota faster. |
| `llamacpp.persistProviderSessions` | `true` | Resume completed Codex and Claude sessions across reloads. |
| `llamacpp.codexEphemeralThreads` | `false` | Force Codex threads to stay in-memory and disable cross-reload resume. |
| `llamacpp.codexContextLength` | `258400` | Fallback window for a model missing from Codex's `models_cache.json`; the catalog and server-reported model context take precedence. |
| `llamacpp.sharedContextLength` | `0` | Shared working context for Codex, Claude, Coco and Cursor, capped to the model window. Below 90% of that window it is also sent as `model_auto_compact_token_limit`. `0` inherits `codexWorkingContextTarget`. |
| `llamacpp.sharedContextFollowCodex` | `false` | Use the window of the newest Codex Sol model with a known window as the shared context (see [shared context](SHARED_CONTEXT.md#codex-window)). |
| `llamacpp.codexWorkingContextTarget` | `258400` | Legacy value, used only while `sharedContextLength` is `0`. |
| `llamacpp.codexMaxInputChars` | `900000` | Serialized conversation hard cap after token-aware compaction. |
| `llamacpp.codexMaxToolResultChars` | `12000` | Per-result history cap that preserves more conversational turns. |
| `llamacpp.codexDeferNonCoreTools` | `true` | Keep core coding tools eager and load uncommon schemas through Codex tool search. |
| `llamacpp.codexMaxOutputTokens` | `32768` | Reply reserve advertised to the SubHarness chat. |
| `llamacpp.codexCacheKeepAliveEnabled` | `false` | Keep the Codex prompt cache warm while idle with minimal turns; off by default because Codex is billed per token. |
| `llamacpp.codexCacheKeepAliveMs` | `2700000` (45 min) | Interval between keep-alive turns. |
| `llamacpp.codexCacheKeepAliveIgnoreUsageLimit` | `false` | Continue keep-alive past the 90% usage-limit auto-pause. |

The model catalog supplies the supported Thinking Effort values dynamically.
The native per-chat selector takes precedence over the global default. If an
effort is unavailable for a selected model, the provider falls back to that
model's catalog default.

Codex actions use the SubHarness chat's tool loop. The provider
forces the internal runtime to `read-only` plus `on-request`, disables built-in
action capabilities, declines internal permission requests, and interrupts a
turn if an internal action still appears. There is intentionally no opt-out.
The thread sets `include_permissions_instructions = false`: Codex's own
permissions message ("The sandbox only permits reading files", ask for
escalation) made models and subagents refuse edits they can make with the
dynamic SubHarness chat tools. The sandbox itself still fences the internal tools.

## Troubleshooting

### No Codex models in the picker

Run `SubHarness: Show Codex Subscription Status`. A valid state is
`Connected (<plan>)`. Then run `SubHarness: Refresh Models`.

If the status says `API auth blocked`, run `codex logout`, then sign in with a
ChatGPT account through `codex login` or the extension command. This provider
does not use `OPENAI_API_KEY`.

### Codex CLI cannot be started

Run `SubHarness: Install or Update Codex CLI`, install the official OpenAI
extension, or set an absolute `llamacpp.codexCliPath`. After changing the path,
reload VS Code and refresh models. The install logs
`codex.cli_install.start` and `codex.cli_install.done`.

### Commands or searches remain inside the thinking block

A command routed through the native bridge produces `codex.chat.tool_delegated`
and a normal SubHarness tool card. The SubHarness chat then executes it using the current
session approval mode. `codex.internal_tool.declined` or
`codex.internal_tool.blocked` means the runtime attempted a forbidden internal
path; the provider denied or interrupted it instead of executing invisibly.

### Chat tool delegation is unavailable

Dynamic calls arriving after one native card detaches but before its result
resumes the turn are queued and logged as `codex.chat.tool_delegation_queued`.
They are shown in the next native tool segment. A remaining
`codex.chat.tool_delegation_unavailable` event includes an explicit reason;
`detached-without-pending-turn` indicates an unrelated call with no valid
SubHarness chat result round to resume and is intentionally rejected.

### Clarification questions appear as plain chat text

The chat's `ask_questions` tool is advertised immediately, alongside file and
terminal tools, and the provider instructs Codex to use its card for clarification
and user choices. It does not require deferred tool discovery. If a contributed
question tool is named `request_user_input`, it is exposed under `vscode_native`
to avoid a collision with Codex's own collaboration-mode-dependent tool.
The question tool must stay enabled in the chat's tool list.

### No visible thoughts during a long pause

Codex's readable summaries (`item/reasoning/summaryTextDelta`) and raw reasoning
text (`item/reasoning/textDelta`, when supported) stream into Chat's thinking
block. When a reasoning item starts without readable content, the block shows
**Codex is reasoning…**. This is an activity status, not generated model text.
The runtime may supply no readable reasoning even with `codexReasoningSummary`
set to `auto`. High reasoning effort can still take time before the next answer
or tool call.

### Context display differs from the runtime

Before telemetry arrives the provider uses `codexContextLength` as a fallback;
afterwards the server-reported window is authoritative and can vary by model.
Measured usage from `thread/tokenUsage/updated` updates native Chat during the
turn. The latest snapshot is replayed when native tools return, including a
snapshot that arrived while Chat was executing a tool. Known context is also
reported at the start of a subsequent turn in the same runtime thread.

The indicator uses the last model request's tokens, not the thread's cumulative
billing totals, and can decrease after compaction. Until the first measurement
is available it may show zero; an activity status does not invent token counts.

### Input exceeds 1048576 characters

The SubHarness chat may pass a long conversation containing large tool results as more than one
million serialized characters even when its token indicator is still below the
model context window. The provider keeps the first and newest messages, omits
older middle history, and truncates the newest message only as a last resort.
Before dropping messages it bounds individual historical tool results, which
usually keeps all user and assistant turns available.
`llamacpp.codexMaxInputChars` defaults to `900000` as a final hard character
cap after token-aware compaction. The `codex.chat.start` log event records the
model window, selected working target, message budget and every reserve, plus
original/final character counts and omitted or truncated content. Images
belonging to omitted history messages are not resent.


