# Quick Access

Quick Access is the extension's control tree. Its root has eight groups:
**Providers**, **Subagents**, **Usage**, **Models & Context**, **Memory**,
**Remote**, **Diagnostics** and **Updates**. Remote and Updates appear when the
extension provides their status.

**Providers** contains the built-in sources (Local LLM, DeepSeek, Codex, Claude,
Coco, nodividin), one row per enabled API profile, generic provider snapshots, **Manage API
Providers…** and **Refresh Models**. A built-in provider is never hidden because
it is offline: the row stays visible with its state ("Off", "Offline", "Not
signed in", "Runtime missing") and keeps its recovery actions (Endpoint, account
Sign In, Install Runtime, Codex CLI) inside. The Providers root description counts sources
as online only when connected, reports offline, not-signed-in, paused and
checking sources separately, and counts enabled API profiles, for example
"3 online · 1 offline · 2 API profiles" or "2 online · 2 checking".

Provider cards show connection and provider-specific actions. An API profile
card opens the Providers Manager when clicked and shows live metrics belonging to
that exact saved source, its balance when available and the maximum context. Only
the profile row opens the Providers Manager; the balance, its detail rows and
Maximum Context are informational. The effective working context is in the
provider tooltip; all context controls live under Models & Context.

**Codex** and **Claude** each keep a **ChatGPT Accounts** / **Claude Accounts**
section. Its description counts accounts and signed-in ones ("2 accounts · 1
signed in"). Each account row shows the account's email, plan and usage (for
example "me@example.com · Connected (Plus) · 0%"), has Sign In and Sign Out of
its own, and opens that account's subscription status when clicked; the palette
Sign In and Show Status commands ask which account when there are several.
With one account the provider row shows the usage windows and keeps the live
usage line. With two or more accounts the provider row lists each account's
usage ("Connected · Default 0% · Work 98%"), and each account row holds its own
limit windows instead. Every account's models are in the chat model picker;
subagents list each model once and start on the account with the most limit
left first.

**Subagents** shows the models on the subagent list by provider, with their
availability and reasoning (Auto or the level you picked) and their description
in the tooltip. Clicking the group or any model opens the **Subagents** page,
where models are added and removed and their descriptions and reasoning change;
the group counts models that appeared after your last change and wait to be
added. See [Subagents in CHAT.md](CHAT.md#subagents).

**Usage** is the single spending and performance group. It contains **Live
Report**, **Reset Session Metrics**, the per-provider usage groups (**Local**,
**DeepSeek**, **Codex**, **Claude**, **Coco**, **API profiles**), the
**Experiments** subgroup and **Clear Usage History**. Each provider group
contains Today and Last 7 Days for every recorded category, including API
profiles. API history is aggregated; current context and throughput remain per
profile. Each period shows Requests, Input Tokens, Output Tokens and Cache Hit;
uncached input, zero-cache reads and any extra provider counters (cache writes,
reasoning output, model turns, provider time) are under **Details**. Metric rows
such as Last Request are informational and have no command. The **Live Report**
webview (also `SubHarness: Open Live Report`) shows cache, performance, errors,
provider health and subscription windows. Experiments are developer
baseline/delegated comparisons using the same task label and repository state;
Codex savings exclude child-provider tokens.

The common metrics renderer uses Tokens (live/last), Prompt Cache, Context and
Throughput when available. Estimated counters keep their estimate marker.
A missing counter remains unreported instead of being displayed as zero.

**Models & Context** groups the shared context settings and model defaults.
**Context** has Shared Context, Context on Model Switch and Compaction Target.
**Model Defaults** has Thinking Mode, Local Reasoning Cap, Tool Calling Mode,
Tool Result Format and Knowledge Verification, with readable mode labels instead
of raw setting values. Individual providers no longer repeat Working Context
rows; their tooltips show the effective value.

**Memory** opens Shared Memory when clicked and keeps Memory Health, Review with
the Agent, Restore Entries and, when entries exist, Clear All Entries.

Coco has its own Tokens, Prompt Cache and Context metric rows (with Throughput
when available), the static **Context Window** row, and a usage history
category. The **Context Window** row uses "measured" or "fallback" in its
description and uses the last measured window when available. Its input and
cache counters come from ACP prompt results, including history imports; they are
not inferred from context occupancy or session reuse. The Coco root row opens
the connection status check.

The **nodividin** row shows the shared model's state: Signed out, No API access,
Sign-in expired, No model running, Starting (with its stage), or the running
model with its context, queue and stop time. Inside are **Source** (on/off),
the account, **Sign In** or **Request API Access** when needed, **Model**,
**Start a Model…** while nothing runs, **Stop Model** for the person who
started it, and **Refresh**. While Quick Access is on screen the row reads the
server every 20 seconds; while it is hidden it does not read the server. See
[nodividin models](NODIVIDIN.md).

Cursor SDK usage appears on its saved API profile and in the aggregate API
history category. Live Report distinguishes Cursor from Claude, shows
new/warm/restored mode and separates fresh input, cache reads and cache writes.
Native Cursor input already includes cache reads/writes; the adapter counts
them once and checks SDK totals for the known duplicate-cache representation.
First cold starts are labelled separately from failed session reuse. A warm
session does not itself prove a server cache hit. Older aggregates are retained.
No SDK context-occupancy counter is inferred from cumulative billed tokens.
Details and verification: [Cursor continuity](CURSOR.md).

Supported account balances load in the background. The tree displays profile
metadata and cached values immediately, then updates after the request finishes.
Cached values carry a refresh hint. Provider cache TTL and the existing minute
timer control refreshes. Missing balance endpoints are briefly cached to avoid
render loops. Cursor has no balance or budget row and makes no billing requests;
its chat credentials do not grant the required Admin API access.

Each render captures provider snapshots once. The API profile list is read once
before the Providers group is built. Child expansion reads the already-built
tree and does not fetch accounts again. Empty child arrays are leaf rows without a
misleading expansion arrow. A profile-read failure leaves the other root
sections usable and marks Providers as unavailable.

Providers stay visible while offline with their state and recovery actions; API
profiles remain inspectable with their state. Models and their reasoning levels
are chosen in the SubHarness chat's model picker ([CHAT.md](CHAT.md)).

The **Remote** root opens the Remote actions menu. It turns SubHarness Remote on
or off and, while it is on, keeps the status summary on the root row, shows the
**nodividin Account** row (opens the Remote menu; sign-out stays in that menu) or
**Sign In to nodividin**, **Link This Device** while this VS Code waits to be
linked, and once it is online **Link Another Device**, **Devices**, the number of
shared chats and the connected viewers (click to disconnect them all). See
[Remote](REMOTE.md).

**Diagnostics** contains **Logs** (Latest Log, Logs Folder, Copy Latest Log
Path, File Logging, Stream Logging) and **Status Bar** (Throughput, Context).
Its root description shows the last throughput and context summary.

**Updates** shows the installed version in its root description, the last update
check with the latest stable release, Check for Updates, Install Update or Reload
Window when an update applies, **SubHarness Updates** for the automatic update
mode, and **Provider Runtime Updates**. `ExtensionUpdater` owns the check state
in global storage, so every window shows the same last check; one window at a
time downloads and installs.

A Marketplace build shows `v<version> · Marketplace` instead: its **SubHarness
Updates** row says "Through VS Code" and opens the extension's page in the
Extensions view, which installs updates, while **Provider Runtime Updates** stays
as above; there are no last-check, install or automatic-mode rows.

**Provider Runtime Updates** checks once a day for newer Claude Code, Snowflake
and OpenAI Codex extensions whose providers are enabled, and for the Codex CLI
the extension downloaded. It offers Update, Later and Skip These Versions;
`llamacpp.providerUpdates` turns the automatic check off while Check Provider
Updates still works.

Implementation boundaries:

- `quick-access-items.ts`: TreeItem identity, icons and shared metric rows.
- `quick-access.ts`: section composition, captured state and provider controls.
- `ApiProviderService`: cached profile metadata and background account requests.
- `ProviderSnapshot` / `ProviderRuntimeMetrics`: source-owned data.
