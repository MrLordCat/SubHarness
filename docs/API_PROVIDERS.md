# API Providers

> **Renamed in 1.14.2**: the manager is now the unified **Providers Manager** —
> Local LLM, DeepSeek, Codex, Claude, and custom API profiles share one window.
> Offline providers are hidden from Quick Access and reappear when they come
> back online; the reason for being offline is shown in the manager.

SubHarness can load models from multiple OpenAI-compatible HTTP APIs at
the same time. Profiles are managed from:

`Quick Access → Providers → Providers Manager`

Each enabled profile contributes its discovered models to the SubHarness chat
model picker alongside Local LLM and DeepSeek.

## Profile Fields

| Field | Purpose |
|---|---|
| Name | Human-readable source label shown beside discovered models |
| Base URL | API root, with or without a trailing version segment such as `/v1` |
| API format | Controls request fields: OpenAI-compatible, DeepSeek native, or llama.cpp |
| Model family | Controls context/output/reasoning defaults independently from API format |
| Context | Discovered automatically from the model catalog or runtime; choose a smaller working limit with the card's slider after saving |
| Enabled | Adds or removes the profile from discovery without deleting it |
| API key | Optional Bearer token stored only in VS Code SecretStorage |

The add/edit form does not require a context size. For example, when the API
reports a 1,000,000-token model window, choose 500,000 with **Working context**.
**Use automatic context** restores the discovered maximum. Each model still
uses its own limit when a provider offers models with different windows.
If no maximum is reported, the card labels its safe fallback explicitly.
Existing saved context values become working caps; editing the connection
preserves them. Presets do not override discovered context limits.

### Choose a model

Models are chosen in the SubHarness chat's model picker, which groups them by
provider, has a search box and shows each provider's limit state
([CHAT.md](CHAT.md)). API profiles remain separate even when their names match;
an enabled profile with an unavailable catalog stays visible with zero models.
Choosing a model updates the current chat without sending a message.

### Cursor billing

Cursor balance and budget integration was removed in 1.17.15. The Admin API
requires additional administrative access that ordinary chat credentials do not
provide. Quick Access and Providers Manager do not display a Cursor balance or
request an Admin token, and no background budget requests are made.
Check billing in the Cursor dashboard. Chat keys, models, context settings and
per-request token metrics continue to work independently of billing access.

### Cursor official API

`https://api.cursor.com/v1` supplies the [Cursor model catalog](https://cursor.com/docs/cloud-agent/api/endpoints).
Choose the **Cursor** preset or **Cursor SDK (VS Code tools)** API
format in Providers Manager. Existing profiles on `api.cursor.com` are detected
automatically and retain their saved key, profile ID and enable/disable control.
The profile discovers available models and their supported configuration values;
reported context windows feed the same working-context slider as other profiles.
When Cursor does not report a numeric maximum, the card labels the fallback.

When a model reports reasoning levels, **Thinking Effort** appears next to the
model in the native chat input. Values and defaults come from Cursor's catalog,
including variant-only metadata. The bridge translates the native
`reasoningEffort` option to Cursor's original parameter name (`effort`,
`reasoning_effort`, `thinking_level`, etc.) before starting the SDK run.
Models whose catalog has no supported reasoning levels do not show this picker.

Chat uses the official [Cursor TypeScript SDK](https://cursor.com/docs/sdk/typescript)
in local mode. Inference runs on Cursor's servers. Commands, edits, questions
and other actions use tools enabled in the SubHarness chat: the SDK callback
waits while the chat displays the tool call and VS Code handles any required
approval, then resumes with its result.
The SDK's built-in filesystem, shell and web tools are excluded. Project/user
configuration and external MCP servers are not loaded into this bridge.

The bridge instruction is included in the request text. It does not use the
SDK's `systemPrompt` override, which some Cursor runtimes reject as
`unknown option '--system-prompt'`. Failed runs report Cursor's original error
message and code, with credentials redacted, instead of only `status error`.

Cursor models advertise **Tools** and **Vision**, so the chat gives them its
tools and attached images. The SDK requires Node.js
22.13 or newer in the extension
host and its supported platform package (Windows x64, Linux/macOS x64 or arm64).
It loads only when Cursor is used; the JSONL store avoids a node:sqlite dependency.
On unsupported hosts the Cloud Agents transport remains a chat-only fallback
and the models do not advertise Tools. Cancelling stops the active SDK run;
profile/key changes and stale tool results cannot resume another conversation.
Compatible gateways remain ordinary OpenAI-compatible profiles. There is no
separate Cursor enable setting or key store.

Cursor SDK sessions stay warm between user messages and restore completed
native checkpoints after reload, using an atomic disk binding in addition to
workspaceState. Interrupted follow-ups retain the prior completed checkpoint.
Native resume failure preserves that checkpoint and sends no inference request;
it never silently starts a full-history replay. The shared visible Chat journal supports switching
from Codex/Coco/Claude and returning to Cursor with foreign turns retained.
Automatic multi-prompt history imports are disabled. Each user request starts
one SDK run; native model/tool iterations can still occur within it. Unmatched
history branches stop before inference and preserve the completed session.
A cold transfer is prepared by the shared token-budget planner
([shared context](SHARED_CONTEXT.md)) from the history the chat's self-cleaning
left ([`llamacpp.chatContextBudget`](CHAT.md)); the old
`llamacpp.cursorMaxColdHistoryChars` character limit is deprecated and ignored.
A request that alone exceeds the budget stops before inference and retains a
full archive. `llamacpp.cursorMaxHistoryImportParts` is deprecated and ignored.
The Cloud fallback rejects oversized history explicitly instead of dropping
early messages.
Native SDK cache read/write counters feed profile metrics and diagnostics,
independently of billing permissions. See [Cursor](CURSOR.md)
for storage, verification and finite-context limitations.

### OpenCode Go

The **OpenCode Go** preset (`https://opencode.ai/inference/go/openai/v1`)
uses an [OpenCode Go](https://opencode.ai/docs/console/go/) subscription
through its OpenAI-compatible endpoint. OpenCode allows other coding agents to
use Go with a personal API key (`oc_sk_…`, Console → Account → Personal API
keys); the key is stored like any other profile key. The Console's
**Headless / CI** tab (`opencode auth login opencode`) signs in the OpenCode
CLI itself and is not used here. A workspace owner chooses the key's
permissions: **Restricted** with **Models › Request** and **Usage › Read**
(or **All**). Without Usage › Read the chat works, but Quick Access shows "Key
cannot read usage" and a used-up window arrives as an ordinary 429 error.

- **Models.** Only the ids in `llamacpp.openCodeModels` are offered in the
  model picker and as subagents; the default is `deepseek-v4.1-flash`
  (DeepSeek V4.1 Flash 1017). An empty list offers every paid chat model.
  Free models answer 403 outside OpenCode, and decision, embedding and
  tool-less models cannot run the chat, so they are never offered. The
  catalog supplies each model's name, context and output limits, image input
  and its reasoning levels, which become the **Thinking Effort** picker; the
  picked level is sent as `reasoning_effort`.
- **Working context.** Like Cursor, an OpenCode profile follows the shared
  working context of Codex, Claude and Coco (Provider Context → Shared
  Context), capped by the model's window, instead of its own slider; switching
  between them keeps the same context size.
- **Requests.** Go asks other agents to identify themselves and to keep one
  session per conversation for routing and prompt caching. Every request sends
  `User-Agent: SubHarness/<version> (…)` and `x-opencode-session:
  subharness-<chat id>`; a subagent run sends its own session
  (`subharness-chat-subagent-<run id>`), and requests outside a chat share
  one session per window. OpenCode has no llama.cpp `/apply-template`, so
  prompt tokens are estimated locally instead of being uploaded for counting.
- **Limits.** Quick Access shows **Go usage**: the 5-hour, weekly and monthly
  meters of `GET /inference/go/v1/usage` with their resets; the chat's limits
  chip and popup show them as **5h**, **Week** and **Month** under the
  profile's name, plan **Go**. When OpenCode
  refuses a request with 429 and a meter is used up, the request is not
  retried: the chat shows "OpenCode Go weekly limit reached. It resets at …",
  waits for the reset like a Codex or Claude limit, and the next requests are
  refused at once without reaching OpenCode. The meters are read again every
  two minutes, so a reset or Extra Usage lifts the block early. Subagent
  calls to an OpenCode model answer at once with the reset time.
- **Accounting.** Responses report the charge (`usage.cost`, 0 within Go) and
  the share of the monthly allowance (`usage.opencode.allowance`); both are
  logged with each turn, and `opencode.tokens.cache_read` feeds the cache hit
  rate. Cache diagnostics compare each step of a chat or a subagent run with
  the previous one; a miss behind an unchanged prefix is reported as a partial
  upstream cache inside OpenCode, not a cold start.
- **Refusals.** Other refusals keep OpenCode's explanation in the error, for
  example a model blocked by the workspace's privacy settings. DeepSeek models
  need **Global** under Settings → Privacy → Regions in the OpenCode Console.

Pay-as-you-go Console credits work the same way with the base URL
`https://opencode.ai/inference/openai/v1`; that base has no usage meters.

The API format and model family are deliberately separate. For example, a
DeepSeek model routed through OpenRouter normally uses:

- API format: **OpenAI-compatible**
- Model family: **DeepSeek**

This keeps the gateway payload standard while retaining DeepSeek-specific
context and output behavior.

## Endpoint Rules

The manager accepts `http://` and `https://` URLs. Credentials, query strings,
and fragments are rejected. Versioned roots are supported directly:

- `https://api.openai.com/v1`
- `https://openrouter.ai/api/v1`
- `https://company.example/openai/v1`

When the URL already ends in a version segment, SubHarness appends
`/models` and `/chat/completions` directly. Otherwise it inserts `/v1`.
The official DeepSeek host keeps its native endpoint layout.

## Storage and Isolation

Profile metadata is stored in extension `globalState`, so the same list is
available across VS Code workspaces. API keys use one SecretStorage entry per
profile.

The manager receives only a `hasApiKey` flag. It never reads a saved secret
back into HTML or JavaScript. Editing a profile with an empty key field preserves
its current key; the explicit **Delete saved API key** option removes it.
Deleting a profile removes both metadata and its SecretStorage entry.

Every profile has a stable source ID. Model catalogs, runtime context probes,
and in-flight discovery are keyed by that ID as well as endpoint information,
so two accounts on the same gateway do not share extension caches.

## Compatibility

The current custom profile path targets services that implement:

- `GET /models` in OpenAI-compatible shape;
- streaming `POST /chat/completions`;
- optional `Authorization: Bearer …`.

The **OpenAI-compatible** format omits llama.cpp-only fields such as
`cache_prompt`, `chat_template_kwargs`, and `thinking_budget_tokens`.
The **DeepSeek native** and **llama.cpp** formats retain their provider-specific
payloads.

Azure deployment URLs and `api-key` headers, arbitrary custom headers,
non-streaming-only APIs, and endpoints without model discovery are not yet
represented by the generic profile schema.
