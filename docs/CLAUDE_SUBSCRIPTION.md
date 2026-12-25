# Claude Subscription Provider

## Scope

The SubHarness chat offers supported Claude subscription profiles in its model
picker. Selecting one starts or resumes an official Claude Agent SDK `Query`.

The model list is the one the installed Claude runtime reports
(`Query.supportedModels()`), so a new Anthropic model appears after the runtime
knows it, without an extension update. The answer is cached for 30 minutes, a
failed query falls back to Opus 5.6 and Sonnet 5.6 and is retried after two
minutes. Alias rows (`default`, `opus`, `sonnet`…) collapse into the concrete
model they resolve to, each model keeps the effort levels the runtime reports,
and a model the runtime marks as billed from usage credits (Fable) is offered
in the picker but never stands in for the subscription in the subagent list.

Claude authentication, subscription limits, model execution, and persisted SDK
transcripts remain owned by the official Claude Code runtime. The extension
does not read Claude credential files.

## Runtime

The Claude runtime (`claude`, `claude.exe` on Windows, about
100 MB to download and 330 MB on disk) is not part of the VSIX. It must match
the Agent SDK version exactly, so the extension downloads the platform package
`@anthropic-ai/claude-agent-sdk-<platform>` of that version from npm (sha512
checked, the binary must answer `--version`) into
`<globalStorage>/claude-runtime/<version>/`:

- a few seconds after startup, in the background, when the Claude provider is
  enabled, some Claude account is signed in and no runtime is found, so
  existing users get it right after an update without a prompt;
- before sign-in, after a confirmation;
- from `SubHarness: Install Claude Runtime` (Quick Access → **Providers** →
  **Claude** shows **Claude Runtime: Not installed** while it is missing).

The runtime is looked up in this order: `llamacpp.claudeCliPath`, the Anthropic
Claude Code extension's `resources/native-binary`, the platform package in
`node_modules` (development and tests), the downloaded runtime of the SDK's
version, and, while that one downloads after an update, the newest other
downloaded version. Older versions are removed after a new install unless a
running process still uses them. Without a runtime a Claude request fails at
once and names the install command.

## Sign-in

The Claude Code extension is not needed. `SubHarness: Sign In to Claude
Subscription` runs the runtime (see above) as `claude auth login --claudeai` in a terminal:
it opens the browser and may ask for a code. When several Claude accounts are
configured, the command asks which account to sign in. When the command ends or
the terminal closes, `claude auth status` gives the result. Only `loggedIn`,
`authMethod`, `subscriptionType` and `apiProvider` are kept; the organisation is
dropped. The account email shown in Quick Access is read locally from
`.claude.json` and never logged. A method other than `claude.ai` means API
billing and gets a warning. A new sign-in may be another account, so open and
durable sessions are dropped.

`SubHarness: Sign Out of Claude Subscription` runs `claude auth logout`.
Claude Code keeps one login per config folder; for the built-in account
(`~/.claude`) this also signs out the Claude Code extension and the CLI. Quick
Access → **Providers** → **Claude** → **Claude Accounts** also has Sign In,
Sign Out and Remove for each account. `SubHarness: Show Claude Subscription
Status` shows the state and usage windows of one account and asks which account
when there are several.

## Several Accounts

Quick Access → **Providers** → **Claude** → **Claude Accounts** → **Add
Account…** asks for a short id and a name, reloads the window and opens the
sign-in by itself. By hand, with a reload afterwards:

```json
"llamacpp.claudeAccounts": [
  { "id": "work", "label": "Work" }
]
```

The model picker shows a group per account: Claude 1 is the built-in
`~/.claude` account, then Claude 2 and so on. Signing out of an added account
leaves the built-in login, and the Claude Code extension, alone.

`llamacpp.claudeAccounts` adds subscriptions beside the built-in one, each
with its own `CLAUDE_CONFIG_DIR` (default `~/.claude-<id>`). Every CLI process
of such an account — chat sessions, usage probes, `claude auth login`, `status`
and `logout` — runs with that variable, so the login, `.claude.json` and the
session files stay apart. The extension has one provider per account; the
built-in account keeps the `claude::<model>` ids and stored sessions, the others
use `claude::<id>::<model>` and state keys ending in `.account.<id>`. A session
of one account cannot resume under another, so a chat that moves to the other
subscription starts a new session from the chat history, as on a provider
switch. Every account's models are in the model picker. The Quick Access
account rows show each account's email, plan and usage, and with several
accounts each account row holds its own usage windows. Subagents list each
Claude model once and start on the account with the most limit left, then on
the others in list order; a used-up account steps aside.

## Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| `llamacpp.enableClaudeSubscription` | `true` | Advertise Claude subscription models. |
| `llamacpp.claudeAccounts` | `[]` | Extra Claude subscriptions, each with its own `CLAUDE_CONFIG_DIR` (machine scope). |
| `llamacpp.claudeMaxOutputTokens` | `32000` | Maximum output tokens advertised for Claude models; live model and subscription limits still apply. |
| `llamacpp.claudeMaxInputChars` | `4000000` | Hard character cap when initializing a new Claude session; a lower safe cap may be derived from the working-context target. |
| `llamacpp.claudeReasoningEffort` | `auto` | Default reasoning effort; the per-chat Thinking Effort selector takes precedence. |
| `llamacpp.claudeCliPath` | empty | Explicit Claude Code CLI binary. Empty uses the Anthropic extension binary, the SDK platform package, the downloaded runtime of the SDK version, or the newest other downloaded runtime (see Runtime). |
| `llamacpp.claudeCacheKeepAliveEnabled` | `true` | Keep the Anthropic prompt cache warm while idle with minimal turns. |
| `llamacpp.claudeCacheKeepAliveMs` | `2700000` (45 min) | Interval between keep-alive turns; values above 55 minutes are clamped. |
| `llamacpp.claudeCacheKeepAliveMaxIdleMs` | `7200000` (2 h) | Stop keep-alive after this long without a real Claude turn. |
| `llamacpp.claudeCacheKeepAliveIgnoreUsageLimit` | `false` | Continue keep-alive past the 90% usage-limit auto-pause. |
| `llamacpp.claudeResumeFallbackPolicy` | `safe` | Automatic full-input replay after a failed durable resume: `safe`, `never` or `always`. |
| `llamacpp.claudeResumeFallbackMaxInputTokens` | `256000` | Largest estimated input `safe` mode may replay. |
| `llamacpp.claudeResumeFallbackMaxUsagePercent` | `95` | Highest fresh five-hour usage percentage allowed for a safe cold replay. |
| `llamacpp.claudeMaxAgentTurns` | `0` | Cap on Agent SDK model segments per outer turn; `0` disables the cap. |
| `llamacpp.claudeMaxCumulativeInputTokens` | `10000000` | Cumulative input-token circuit breaker per outer turn. |

## Chat Tool Boundary

One `ClaudeAgentSession` owns a long-lived Agent SDK query and an asynchronous
user-message queue. Its runtime configuration is deliberately restrictive:

- built-in Claude Code tools are empty;
- setting sources, plugins, and skills are empty;
- `strictMcpConfig` is enabled;
- one SDK MCP server named `vscode` proxies the tools advertised by the current
  SubHarness chat request;
- `canUseTool` allows only `mcp__vscode__*` names and denies every other action.

The execution path is:

```text
SubHarness chat + selected Claude model
  -> ClaudeChatModelProvider
  -> persistent Claude Agent SDK Query
  -> mcp__vscode__* request
  -> LanguageModelToolCallPart
  -> SubHarness chat tool card, policy, and approval
  -> LanguageModelToolResultPart
  -> matching SDK MCP promise resolves
  -> the same Agent SDK Query continues
```

The extension therefore keeps Claude's reasoning/tool-selection loop native to
the Agent SDK while keeping executable actions visible and controlled by the
SubHarness chat. A tool step marked `completed` means that the matching VS Code tool result
returned to the SDK; Live Report does not inspect or retain its body.

## Extended Context

The provider runs the platform-specific Agent SDK runtime and starts every
model with the official `[1m]` model suffix. Claude follows
`llamacpp.sharedContextLength`, the working context shared with Codex, Coco and
Cursor, bounded to 258,400 through 967,000 tokens. It is not only VS Code
metadata: it is also passed to Claude Code as
`CLAUDE_CODE_AUTO_COMPACT_WINDOW`. The upper bound leaves provider headroom
below the raw one-million-token model window.

Open **Quick Access → Models & Context → Context → Shared Context** (or the
chat's context popup) to change the shared working context. A changed value
applies to a new SDK session; durable transcripts remain eligible for restore.
The cold-start serializer scales up to the chosen target while retaining a
provider/tool reserve. Live context details show both the selected target and
the raw limit returned by `getContextUsage()`.

## Session Reuse

Every logical turn records one of these modes:

| Mode | Meaning |
|---|---|
| `new` | No compatible in-memory or persisted SDK session matched; full input starts a new query. |
| `warm` | The existing in-memory query receives only the latest user turn. |
| `restored` | A validated persisted SDK session was found and resumed after process reload. |
| `resume-fallback` | Persisted resume failed before usable output; a fresh query retries with bounded full input. |

In-memory SDK sessions stay alive for 24 hours without user activity, and
armed rollover intents stay valid for 24 hours, so a pause or reload within a
day does not drop the live session.

Durable mappings contain session ids, hashes, SubHarness conversation identity,
turn index, conversation fingerprints, and timestamps in VS Code workspace
state. Claude message transcripts remain in the official Agent SDK session
store. The model, workspace, on-disk SDK transcript, and advancing conversation
must remain compatible before reuse. A changed current tool
catalog or reasoning profile does not by itself force a cold start: the Agent
SDK resumes with the current request's allowlisted tools and configuration.
Completed mappings remain eligible for seven days. Mappings written before
SubHarness chat turn indices were available migrate on the next advancing turn even if
the SubHarness chat compacted or rewrote the visible history during reload.

An unfinished JavaScript tool promise cannot survive Extension Host shutdown.
Reload at that boundary uses the validated fallback rather than pretending the
old tool call is still executable.

## Live Report Metrics

The provider emits a stable request id when a logical Claude turn starts and
upserts that same Live Report row until it reaches `completed`, `failed`,
`timed_out`, or `interrupted`. Native tool-result provider re-entry does not
create a second logical turn.

Agent SDK messages supply the following evidence:

- stream events: first model activity, first visible text, visible/thinking
  character progress, and running lifecycle;
- assistant `usage`: one model segment with fresh input,
  `cache_read_input_tokens`, `cache_creation_input_tokens`, output tokens, and
  `output_tokens_details.thinking_tokens`;
- result `usage`: authoritative aggregate input, cache read, cache creation,
  output, duration, and model-turn count;
- MCP delegation: ordered tool steps, names, status, and round-trip duration;
- `getContextUsage()`: raw provider limit, SDK usable limit, total tokens, and
  the SDK-provided context categories.

The cache percentage is `cache read / (fresh + cache read + cache creation)`.
Cache creation is shown separately: it is paid input that may become reusable
on a later model segment or turn, not an immediate cache hit.

The context snapshot arrives asynchronously after the terminal result and is
upserted into the same completed row. It is never copied from an older running
turn. Reports store counts, timings, tool names, lifecycle, request/session
identifiers, and context categories; they do not store prompts or tool-result
bodies.

### SubHarness context usage

After the visible text or native tool call on every completed provider response
boundary, the provider emits a `LanguageModelDataPart` with MIME type `usage`.
This includes each native-tool boundary and the terminal Agent SDK result, so
The SubHarness chat can update its context usage display throughout the turn.
The payload follows the OpenAI-compatible shape:

- `prompt_tokens` is fresh input plus cache-read and cache-creation input from
  the final assistant model segment;
- `prompt_tokens_details.cached_tokens` is that segment's cache-read input;
- `completion_tokens` is that segment's output;
- `total_tokens` is prompt plus completion tokens.

The final segment represents current context occupancy. The Agent SDK result's
aggregate counters can sum multiple model/tool steps and are therefore retained
for Live Report, usage history, and billing analysis instead of being sent as a
single native context value. The native denominator comes from the model's
advertised `maxInputTokens + maxOutputTokens`, capped by
the shared working context and refreshed when `getContextUsage()` reports a
different raw provider limit.

## Cancellation And Failure

- VS Code cancellation interrupts the active SDK query and finalizes the
  logical turn as interrupted.
- No completed response or no SDK activity for 90 seconds finalizes it as timed
  out and sends an SDK interrupt.
- API errors, stream termination, or session disposal finalize running model
  and tool steps with the corresponding terminal status.
- A queued tool call remains part of the same logical turn and is emitted on
  the next VS Code provider segment.

## Known Boundaries

- Tool availability still depends on the active SubHarness chat tool catalog,
  workspace trust and policy, installed extensions, and enabled connectors or
  MCP integrations.
- Subscription and context probes use Agent SDK control APIs whose exact fields
  can change with the installed official runtime; the provider validates and
  bounds the values it displays.
- Live Report observes transport completion. It cannot independently judge
  whether a tool result was semantically useful to Claude.