# Reliability And Diagnostics

## Tool-Call Guard

The provider validates every streamed tool call against the exact catalog sent
in that request before creating a VS Code `LanguageModelToolCallPart`.

Deterministic repairs are deliberately narrow:

- remove an outer `json` code fence;
- extract one balanced JSON object from surrounding text;
- remove trailing commas outside strings;
- match an advertised tool name by case and remove outer backticks.

The guard does not invent required arguments, coerce types, rename properties,
or select a different tool. It checks required fields, primitive and array
types, enums, `anyOf`, item schemas, and `additionalProperties: false`. Unknown
tools and invalid arguments are rejected before execution.

When a rejection occurs before visible text or an executable tool part has
been emitted, the provider may retry the model with a short correction message.
`llamacpp.toolCallRepairMaxAttempts` bounds this path to at most two attempts;
the default is one. Correction messages are appended near the mutable end of
history so the stable cache prefix is retained.

Loop protection canonicalizes historical assistant tool calls and detects only
consecutive identical name/argument signatures. At the configured threshold it
adds a guard requiring the model to use the existing result, inspect an error,
change approach, or state the blocker. It does not silently suppress execution.

Reasoning-loop protection is separate from tool-loop protection. It inspects
only private streamed reasoning and stops an exact periodic suffix after several
kilobytes. When no visible answer or tool call has been emitted, the provider
rebuilds the chain as a clean summary and retries once. If recovery also loops,
the turn ends with a bounded guard message rather than consuming the full output
allowance.

Relevant settings:

```json
{
  "llamacpp.toolCallRepairEnabled": true,
  "llamacpp.validateToolCallSchema": true,
  "llamacpp.toolCallRepairMaxAttempts": 1,
  "llamacpp.toolLoopProtection": true,
  "llamacpp.toolLoopDetectionThreshold": 3,
  "llamacpp.reasoningLoopProtection": true,
  "llamacpp.reasoningLoopMinChars": 4096,
  "llamacpp.reasoningLoopRetryMaxAttempts": 1
}
```

## Provider Health Check

Run `SubHarness: Run Provider Health Check` from the Command Palette. It
performs read-only, non-generating checks:

- model discovery for each configured source;
- local llama.cpp runtime context from `/slots`;
- exact local prompt counting through `/apply-template` and `/tokenize`;
- local `cache_prompt`, API Direct, knowledge policy, memory, schema validation,
  repair, and loop-protection settings;
- DeepSeek cache/tokenizer expectations;
- warning for retired `deepseek-chat` and `deepseek-reasoner` aliases.

The result opens in the Live Report webview on its **Health** tab; no report
file is written. `FAIL` means a source is not currently usable, `WARN` means a
fallback or risky configuration is active, and `INFO` records expected
provider-specific behavior.

## Live Report

Run `SubHarness: Open Live Report` (or Quick Access → **Usage** → **Live
Report**) to open the live webview for metrics accumulated since extension
activation or the last reset. It updates
without replacing the webview document, preserving expanded rows and active
model/search/issues-only filters. Turn details use stable request ids, so a new
live turn cannot redirect an already open card; its viewport position is also
preserved across updates.

- prompt and cached prompt tokens with weighted cache-hit percentage;
- ordered prompt/cache blocks with an optional exploded view: every block gets
  its own full-width cached/uncached meter and exact total/read/miss/hit values,
  including blocks too small to inspect in the proportional overview;
- per-model cache health, miss classification, and best/worst turn visibility;
- first-model-event, first-visible-text, and generation throughput metrics;
- tool calls, native tool duration/breakdown, deterministic repairs,
  rejections, and correction retries;
- detected tool and reasoning loops, including clean-context retry counts;
- provider compaction and context-overflow retries;
- per-turn model id, transport, context budget, and exact/estimated source;
- Codex and Claude model usage segments and ordered live model/tool step
  timelines with running, completed, failed, timed-out, or cancelled status;
- Codex thread mode and lifecycle, plus separate processed cache cost and final
  continuation reuse. Catalog searches and delegated VS Code tools are counted
  separately, recovered cold startup segments remain visible without making a
  healthy continuation an issue, and eligible subagent turns link back to their
  parent request.
- Claude Agent SDK session mode, fresh/cache-read/cache-creation input, thinking
  tokens, native tool round trips, and asynchronous SDK context categories.

Reports contain metrics and model ids only. They do not retain message or tool
result bodies. The live report is saved as JSON at
`<globalStorage>/reports/session-quality-live.json` and updated automatically;
usage-experiment export writes Markdown and JSON files in the same folder on
demand. Use `SubHarness: Reset Session Metrics` before a controlled test.

## Usage Experiments

Use `SubHarness: Start Baseline Usage Experiment` and `SubHarness: Start
Delegated Usage Experiment` (also under Quick Access → **Usage** →
**Experiments**) with the exact same task label to compare two
routing strategies. Stop each run with `SubHarness: Stop and Export Usage
Experiment`; the tracker records bounded provider usage samples and exports a
Markdown/JSON comparison. This is intended for controlled repeated tasks, not
for comparing unrelated prompts or different model/effort settings.

## Repeatable Agent Benchmark

1. Reload VS Code after installing the VSIX.
2. Run the provider health check; its result is in the Live Report Health tab.
3. Reset session metrics.
4. Start a new chat, select the same model and Thinking Effort used for the
   baseline, and submit the exact same audit prompt.
5. Let the agent finish without manually compacting or changing models.
6. Open the Live Report and retain `session-quality-live.json` if needed.
   Usage-experiment exports write Markdown and JSON files. For an A/B routing
   comparison, also complete a matched Usage Experiment pair.
7. Compare evidence quality and task completion together with cache hit rate,
   first-token latency, tool retries/rejections, tool loops, compaction, and
   overflow recovery.

A better answer with bounded additional tool work is a useful improvement. A
longer answer or more tool calls alone is not.
