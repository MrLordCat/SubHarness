# Quick Access

Quick Access is the extension's control tree. The root keeps Providers Manager,
API profile cards, built-in providers, Token Usage, experiments, Subagents, model
behavior, memory and diagnostics in their existing order.

Provider cards show connection and provider-specific actions. API cards also
show live metrics belonging to that exact saved source. Token Usage contains
Today and Last 7 Days for every recorded category, including API profiles.
API history is aggregated; current context and throughput remain per profile.

The common metrics renderer uses Tokens (live/last), Prompt Cache, Context and
Throughput when available. Estimated counters keep their estimate marker.
A missing counter remains unreported instead of being displayed as zero.

Coco has its own Tokens, Prompt Cache and Context usage rows and Token Usage
history category. The context row uses the last measured window when available.
Its input and cache counters come from ACP prompt results, including history
imports; they are not inferred from context occupancy or session reuse.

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

Each render captures provider snapshots once. Child expansion reads the
already-built tree and does not fetch accounts again. Empty child arrays are
leaf rows without a misleading expansion arrow. A profile-read failure leaves
the other root sections usable and marks Providers as unavailable.

The current visibility policy is preserved: unavailable built-in providers
are hidden until they recover, while Coco keeps its reconnect controls.
API profiles remain inspectable with their state. Models and their reasoning
levels are chosen in the SubHarness chat's model picker ([CHAT.md](CHAT.md)).

The **Subagents** group shows the models on the subagent list by provider, with
their availability and reasoning (Auto or the level you picked) and their
description in the tooltip. A click on the group or on a model opens the
**Subagents** page, where models are added and removed and their descriptions
and reasoning change; the group counts models that appeared after your last
change and wait to be added. See [Subagents in CHAT.md](CHAT.md#subagents).

The **Remote** group turns SubHarness Remote on or off and, while it is on,
shows its status, the nodividin account (click to sign out, or **Sign In to
nodividin**), **Link This Device** while this VS Code waits to be linked, and
once it is online **Link Another Device**, **Devices**, the number of shared
chats and the connected viewers (click to disconnect them all). See
[Remote](REMOTE.md).

The last root group, **SubHarness**, shows the installed version, the last
update check with the latest stable release, Check for Updates, Install Update
or Reload Window when an update applies, and the Automatic Updates mode.
`ExtensionUpdater` owns the check state in global storage, so every window shows
the same last check; one window at a time downloads and installs.

**Provider Updates** in the same group checks once a day for newer Claude Code,
Snowflake and OpenAI Codex extensions whose providers are enabled, and for the
Codex CLI the extension downloaded. It offers Update, Later and Skip These
Versions; `llamacpp.providerUpdates` turns the automatic check off while Check
Provider Updates still works.

Implementation boundaries:

- `quick-access-items.ts`: TreeItem identity, icons and shared metric rows.
- `quick-access.ts`: section composition, captured state and provider controls.
- `ApiProviderService`: cached profile metadata and background account requests.
- `ProviderSnapshot` / `ProviderRuntimeMetrics`: source-owned data.