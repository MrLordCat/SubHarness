# SubHarness 2.3.5

Patch 2.3.5 takes the Claude model list from the installed Claude runtime
instead of a list built into the extension: Opus 5.6, Sonnet 5.6 and Haiku 5.5
appear in the picker and in the subagent list without an extension update.

Earlier notes: [2.3.4](https://github.com/MrLordCat/SubHarness/blob/82dea8e/docs/RELEASE_NOTES.md),
[2.3.3](https://github.com/MrLordCat/SubHarness/blob/5e50872/docs/RELEASE_NOTES.md),
[2.3.2](https://github.com/MrLordCat/SubHarness/blob/b3261f9/docs/RELEASE_NOTES.md),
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

- 2.0.5 and later offer 2.3.5 at their next update check; Quick Access →
  **Updates** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.3.5-<platform>.vsix`), then **Developer: Reload
  Window**.
- The Remote web client is unchanged since 2.3.4; nodividin.ee needs no new
  client.
- No settings changed. Which Claude models you see now depends on your Claude
  runtime: the Anthropic Claude Code extension's binary, a path in
  `llamacpp.claudeCliPath`, or the runtime SubHarness downloads. A chat pinned
  to a model the runtime no longer offers falls back to a listed one.

## Claude models

- The provider asks the installed Claude runtime for its model list
  (`Query.supportedModels()`) when it advertises models, and caches the answer
  for 30 minutes. Until then, and when the query fails, it offers Opus 5.6 and
  Sonnet 5.6 and retries after two minutes; a failure never changes the
  provider's status.
- Alias rows (`default`, `opus`, `sonnet`, `haiku`) collapse into the model
  they resolve to, the `[1m]` context tag is stripped from the id and names
  follow the runtime (`Opus 5.6 (Claude)`, `Sonnet 5.6 (Claude)`). Models of
  one line are listed newest first.
- Each model's **Thinking Effort** choices are the effort levels the runtime
  reports for it instead of a guess from the model name, and every listed
  model accepts images.
- A model the runtime marks as billed from usage credits (Fable) stays in the
  picker with a "Claude usage credits, not the subscription" note, but is
  never offered as a subagent stand-in for the subscription.
- Claude behavior that assumed the Opus line now follows each model's own
  line, so Sonnet gets its weekly `seven_day_sonnet` limit window and its own
  observed context, not Opus numbers.
