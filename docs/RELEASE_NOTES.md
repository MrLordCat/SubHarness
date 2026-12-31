# SubHarness 2.4.4

Release 2.4.4 brings plugins: the agent of any project can write one and install
it into this chat at once, without a reload.

Earlier notes: [2.4.3](https://github.com/MrLordCat/SubHarness/blob/dd9ece4/docs/RELEASE_NOTES.md)
and, listed there, every release before it. Every change is in the
[changelog](https://github.com/MrLordCat/SubHarness/blob/main/CHANGELOG.md).

## Upgrade notes

- **Reload every VS Code window after the update.** Plugins need no reload of
  their own afterwards.
- **Plugins run with your rights.** The agent installs them without asking, and
  their code runs as a normal process on your computer, like a command the agent
  runs. A plugin that only came with a repository never runs by itself.
- **Not on phones and in the browser yet.** Remote does not show plugin views
  and colours. Changes to tool calls, tools and instructions work there too.
- **Windows x64 only.** GitHub releases carry no macOS and Linux packages.
- 2.0.5 and later offer 2.4.4 at their next update check; Quick Access →
  **Updates** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.4.4-win32-x64.vsix`), then **Developer: Reload
  Window**.

## Plugins

Ask the agent, for example: "show the metrics of my llama.cpp server in the
chat". It reads the [plugin guide](https://github.com/MrLordCat/SubHarness/blob/main/docs/PLUGINS.md)
with the new `plugins` tool, writes the files, tests them and installs the
plugin. A plugin can:

- show a live view with its own layout, charts and buttons: in the newest
  answer, under the row of its command, or above the input;
- change, answer or stop a tool call before it runs, and change its result, for
  example to repair a command that keeps failing on your computer;
- give the agent tools and instructions;
- set the chat's colours for dark and light themes.

The plug button at the top of the chat, or `/plugins`, lists active and inactive
plugins and what each one does, with a switch, the log, updates, the version
before and removal. A plugin is installed for one project or for all projects on
this computer.

## When a plugin fails

- An error, a hang, a crash or too much memory turns the plugin off at once in
  every window. Its views, tools and colours go, a call it was asked about runs
  as without it, and a warning says why. **Fix with the agent** hands the error
  to the agent.
- Three calls in a row that fail after a plugin changed them turn it off too.
- An update that does not start is not installed; the version before stays
  active.
- A changed command still goes through your rules for dangerous commands, so the
  approval card shows what will really run. The result names the plugin that
  changed it.
- The layout of a plugin has no script and loads nothing, so it cannot reach the
  chat or an approval.
