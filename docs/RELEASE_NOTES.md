# SubHarness 2.1.7

A patch release on the 2.1 line. SubHarness connects to an OpenCode Go
subscription: its models work in the chat and as subagents, its 5-hour,
weekly and monthly limits show beside Codex and Claude, and a used-up limit
waits for the reset like theirs. Cache diagnostics of API subagents now compare
each step with the previous one instead of reporting every step as a cold
start.

Earlier notes: [2.1.6](https://github.com/MrLordCat/SubHarness/blob/0c2bff9/docs/RELEASE_NOTES.md),
[2.1.5](https://github.com/MrLordCat/SubHarness/blob/bd3daf0/docs/RELEASE_NOTES.md),
[2.1.3](https://github.com/MrLordCat/SubHarness/blob/8192f185e1517f41e2e0f6e6e88c9324629bf48c/docs/RELEASE_NOTES.md),
[2.1.0 and before](https://github.com/MrLordCat/SubHarness/blob/1d11dd2682eb41be560d7ae9c7f271c90b55def3/docs/RELEASE_NOTES.md).
Every change is listed in the [changelog](https://github.com/MrLordCat/SubHarness/blob/main/CHANGELOG.md).

## Upgrade notes

- 2.0.5 and later offer 2.1.7 at their next update check; Quick Access →
  **SubHarness** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.1.7-win32-x64.vsix` or
  `llama-vscode-chat-v2.1.7-linux-x64.vsix`), then **Developer: Reload
  Window**.

## OpenCode Go

- Providers Manager has an **OpenCode Go** preset. Paste a personal API key
  from the OpenCode Console (Models › Request, and Usage › Read for the
  limits). DeepSeek models need **Global** under Settings → Privacy → Regions
  in the Console.
- Only the models in `llamacpp.openCodeModels` are offered, DeepSeek V4.1
  Flash 1017 by default, in the model picker and as subagents. Their context,
  output limit, image input and reasoning levels come from OpenCode's catalog;
  an OpenCode subagent runs at `high` reasoning unless a level is set.
- Every request names SubHarness and keeps one `x-opencode-session` per chat
  and per subagent run, so OpenCode routes and caches the conversation.
- The chat's limits chip and popup show the **5h**, **Week** and **Month**
  windows under the profile's name; Quick Access shows them as **Go usage**.
  A request refused because a window is used up is not retried: the chat shows
  when the limit resets and continues then, and later requests and subagent
  calls are refused at once without reaching OpenCode.
- The profile follows the shared working context of Codex, Claude and Coco,
  capped by the model window. OpenCode's refusals keep its own explanation,
  for example a model blocked by the workspace's regions.

## Fixes

- API subagent runs (OpenCode, DeepSeek, local) had no conversation key, so
  every step was logged as a cold start and the memory block was picked again
  on each tool round. A run now keys its steps in memory, without writing
  anything to disk.
- When the model picker opens on starred models, **No starred models** names
  the providers it hides completely, such as one just connected.
