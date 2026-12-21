# SubHarness 2.3.3

Patch 2.3.3 fixes parallel requests on one provider corrupting each other's
streamed tool calls on DeepSeek, OpenCode and API profiles
(`arguments are not a valid JSON object`, `unknown tool: <missing>`), which
ended subagent runs before they could report.

Earlier notes: [2.3.2](https://github.com/MrLordCat/SubHarness/blob/b3261f9/docs/RELEASE_NOTES.md),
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

- 2.0.5 and later offer 2.3.3 at their next update check; Quick Access →
  **Updates** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.3.3-<platform>.vsix`), then **Developer: Reload
  Window**.
- The Remote web client is unchanged; nodividin.ee needs no new client.
- No settings changed; the fix is inside the extension.

## Subagents and providers

- The chat and parallel subagents share one provider instance. 2.3.2 let
  several requests to a remote API run at once, but the streaming parser kept
  its tool-call buffers, completed-call indices, thinking buffers, tool-call
  guard and reasoning scope in shared fields. A second request reset the first
  request's buffer mid-tool-call, mixed its arguments at the same index and
  swapped the tool catalog, so a round failed with `arguments are not a valid
  JSON object` or `unknown tool: <missing>` and the subagent stopped.
- Each request now parses its stream with its own state, tool-call guard and
  reasoning scope; parallel DeepSeek, OpenCode and API-profile subagents again
  run independently (up to four requests per remote source, one at a time for
  a local llama.cpp server).
- Regression tests cover two interleaved streams on one provider with
  different tool sets and separate reasoning scopes between concurrent
  requests. Quick Access → **Diagnostics** → **Stream Logging** still captures
  raw SSE chunks when diagnosing a provider.
